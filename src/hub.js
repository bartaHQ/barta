import { DurableObject } from "cloudflare:workers";
import installSh from "./install.sh";
import adminHtml from "./admin.html";

const PHONE = /^\+?[0-9]{3,15}$/;
const DAY = 86_400_000;
const STATES = ["Pending", "Processed", "Sent", "Delivered"];
const enc = (s) => new TextEncoder().encode(s);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const random = (bytes = 32) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc(s)));
const hmac = async (key, data, hash = "SHA-256") =>
  crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", typeof key === "string" ? enc(key) : key, { name: "HMAC", hash }, false, ["sign"]), enc(data));
const base64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const rfc2822 = (ms) => ms && new Date(ms).toUTCString().replace("GMT", "+0000");
const TWILIO_STATUS = { Pending: "queued", Processed: "sending", Sent: "sent", Delivered: "delivered", Failed: "failed" };
const TELNYX_STATUS = { ...TWILIO_STATUS, Failed: "sending_failed" };
const telnyxError = (status, detail) => Response.json({ errors: [{ code: String(status), title: "Error", detail }] }, { status });
const twilioError = (status, code, message) => Response.json({ code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status }, { status });
// rough GSM-7 / UCS-2 segment count
const segments = (text) => {
  const [single, multi] = /^[\x20-\x7e\n\r]*$/.test(text) ? [160, 153] : [70, 67];
  return String(text.length <= single ? 1 : Math.ceil(text.length / multi));
};
const parseBody = (text, type) => {
  try {
    return (type ?? "").includes("form") ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text);
  } catch {
    return null;
  }
};
// webhooks must be https; plain http only to localhost, for local testing
const LOCAL_OR_HTTPS = /^(https:\/\/|http:\/\/localhost[:/])/;
const SNS_NS = "http://sns.amazonaws.com/doc/2010-03-31/";
const snsXml = (status, inner) => new Response(`<?xml version="1.0"?>\n${inner}`, { status, headers: { "content-type": "text/xml" } });
const snsFault = (status, code, message) =>
  snsXml(status, `<ErrorResponse xmlns="${SNS_NS}"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>${crypto.randomUUID()}</RequestId></ErrorResponse>`);
const iso = (ms) => ms && new Date(ms).toISOString();
const fail = (status, message) => Response.json({ code: status, message }, { status });
const basicPassword = (b64) => {
  try {
    return atob(b64).split(":").slice(1).join(":");
  } catch {
    return null;
  }
};

// append-only: each entry runs once, in order; never edit one that has shipped
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS keys(id TEXT PRIMARY KEY, hash TEXT UNIQUE, name TEXT, created INTEGER);
   CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, hash TEXT UNIQUE, caps TEXT, last_seen INTEGER, created INTEGER);
   CREATE TABLE IF NOT EXISTS pairings(hash TEXT PRIMARY KEY, expires INTEGER);
   CREATE TABLE IF NOT EXISTS sms(id TEXT, phone TEXT, device TEXT, body TEXT, state TEXT, error TEXT, created INTEGER, expires INTEGER, PRIMARY KEY(id, phone));
   CREATE INDEX IF NOT EXISTS sms_device ON sms(device, state);
   CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, device TEXT, sender TEXT, body TEXT, received INTEGER);
   CREATE TABLE IF NOT EXISTS webhooks(id TEXT PRIMARY KEY, url TEXT, event TEXT);
   CREATE TABLE IF NOT EXISTS callbacks(id TEXT PRIMARY KEY, url TEXT, account TEXT);`,
  `ALTER TABLE webhooks ADD COLUMN format TEXT NOT NULL DEFAULT 'smsgate';
   ALTER TABLE webhooks ADD COLUMN account TEXT;`,
];

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)");
    const done = Number(this.sql.exec("SELECT v FROM meta WHERE k = 'schema'").toArray()[0]?.v ?? 0);
    ctx.storage.transactionSync(() =>
      MIGRATIONS.slice(done).forEach((m, i) => {
        this.sql.exec(m);
        this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('schema', ?)", String(done + i + 1));
      }),
    );
    // keepalives are answered without waking the hub
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api(?=\/3rdparty\/)/, "");
    if (path === "/agent") return this.agent(req);
    if (path === "/install.sh") return this.installScript(url);
    if (path === "/admin") return new Response(adminHtml, { headers: { "content-type": "text/html", "x-frame-options": "DENY" } });
    if (path === "/3rdparty/v1/health") return Response.json({ status: "pass", version: "0.1.0", checks: {} });
    if (path.startsWith("/admin/")) return this.admin(req, path.split("/").slice(2), url);

    const raw = req.method === "POST" ? await req.text() : "";
    const body = parseBody(raw, req.headers.get("content-type"));
    if (path === "/" && req.method === "POST") return this.sns(req, raw, body);
    const authed = await this.keyOk(req, body);
    if (path === "/v3/sms/send" && req.method === "POST") return this.smtp2go(authed, body);
    if (path === "/sms/json" && req.method === "POST") return this.vonage(authed, body);
    const twilio = path.match(/^\/2010-04-01\/Accounts\/([^/]+)\/Messages(?:\/([^/]+))?\.json$/);
    if (twilio) return authed ? this.twilio(req.method, twilio[1], twilio[2], body) : twilioError(401, 20003, "Authenticate");
    const telnyx = path.match(/^\/v2\/messages(?:\/([^/]+))?$/);
    if (telnyx) return authed ? this.telnyx(req.method, telnyx[1], body) : telnyxError(401, "Authentication failed");
    if (!authed) return fail(401, "unauthorized");
    if (path.startsWith("/3rdparty/v1/")) return this.smsgate(req.method, path.split("/").slice(3), body, url);
    return fail(404, "not found");
  }

  // any of: X-Smtp2go-Api-Key, api_secret or api_key in body, Bearer, Basic (password = key)
  async keyOk(req, body) {
    const auth = req.headers.get("authorization") ?? "";
    const key =
      req.headers.get("x-smtp2go-api-key") ??
      body?.api_secret ??
      body?.api_key ??
      (auth.startsWith("Bearer ") ? auth.slice(7) : auth.startsWith("Basic ") ? basicPassword(auth.slice(6)) : null);
    return !!key && this.sql.exec("SELECT 1 FROM keys WHERE hash = ?", await sha256(key)).toArray().length > 0;
  }

  async admin(req, [what, id], url) {
    const given = req.headers.get("authorization") ?? "";
    if (!this.env.ADMIN_TOKEN || (await sha256(given)) !== (await sha256(`Bearer ${this.env.ADMIN_TOKEN}`))) return fail(401, "unauthorized");
    const route = `${req.method} ${what}`;

    if (route === "POST keys") {
      const key = `bk_${random()}`;
      const { name = "" } = await req.json().catch(() => ({}));
      this.sql.exec("INSERT INTO keys VALUES (?, ?, ?, ?)", key.slice(3, 11), await sha256(key), name, Date.now());
      const id = key.slice(3, 11);
      return Response.json({ id, key, aws: { accessKeyId: `BK${id}`, secretAccessKey: await this.awsSecret(id) } });
    }
    if (route === "GET keys") return Response.json(this.sql.exec("SELECT id, name, created FROM keys").toArray());
    if (route === "GET webhook-keys") return Response.json({ telnyxPublicKey: (await this.telnyxKeys()).publicKey });
    if (route === "GET devices")
      return Response.json(
        this.sql.exec("SELECT id, name, caps, last_seen FROM devices").toArray().map((d) => ({ ...d, caps: JSON.parse(d.caps ?? "{}"), online: this.ctx.getWebSockets(d.id).length > 0 })),
      );
    if (route === "DELETE keys") this.sql.exec("DELETE FROM keys WHERE id = ?", id);

    if (route === "POST pairings") {
      const code = random(12);
      this.sql.exec("DELETE FROM pairings WHERE expires < ?", Date.now());
      this.sql.exec("INSERT INTO pairings VALUES (?, ?)", await sha256(code), Date.now() + 600_000);
      return Response.json({ code, install: `wget -qO- https://${url.host}/install.sh | sh -s ${code}` });
    }
    if (route === "DELETE devices") {
      this.sql.exec("DELETE FROM devices WHERE id = ?", id);
      for (const ws of this.ctx.getWebSockets(id)) ws.close(1008, "revoked");
    }
    return route.startsWith("DELETE") ? new Response(null, { status: 204 }) : fail(404, "not found");
  }

  installScript(url) {
    const script = installSh.replaceAll("{{HOST}}", url.host).replaceAll("{{RELEASES}}", this.env.RELEASES);
    return new Response(script, { headers: { "content-type": "text/plain" } });
  }

  // the device dials out; we never reach in
  async agent(req) {
    if (req.headers.get("upgrade") !== "websocket") return fail(426, "websocket expected");
    const pairCode = req.headers.get("x-pair-code");
    let id;
    let token;
    if (pairCode) {
      const ok = this.sql.exec("DELETE FROM pairings WHERE hash = ? AND expires > ? RETURNING 1", await sha256(pairCode), Date.now()).toArray().length;
      if (!ok) return fail(401, "bad or expired pairing code");
      id = random(8);
      token = `bd_${random()}`;
      const name = req.headers.get("x-device-name") || id;
      this.sql.exec("INSERT INTO devices (id, name, hash, created) VALUES (?, ?, ?, ?)", id, name, await sha256(token), Date.now());
    } else {
      const auth = req.headers.get("authorization") ?? "";
      id = auth.startsWith("Bearer ") && this.sql.exec("SELECT id FROM devices WHERE hash = ?", await sha256(auth.slice(7))).toArray()[0]?.id;
      if (!id) return fail(401, "unauthorized");
    }

    for (const old of this.ctx.getWebSockets(id)) old.close(1000, "replaced");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [id]);
    if (token) server.send(JSON.stringify({ t: "paired", id, token }));
    this.seen(id);
    // resend what was in flight when the link dropped; the agent dedupes
    this.sql.exec("UPDATE sms SET state = 'Pending' WHERE device = ? AND state = 'Processed'", id);
    this.push(id);
    return new Response(null, { status: 101, webSocket: client });
  }

  seen(id) {
    this.sql.exec("UPDATE devices SET last_seen = ? WHERE id = ?", Date.now(), id);
  }

  // sends everything pending to the device, if it is online
  push(device) {
    const ws = this.ctx.getWebSockets(device)[0];
    if (!ws) return;
    this.sql.exec("UPDATE sms SET state = 'Failed', error = 'expired' WHERE device = ? AND state = 'Pending' AND expires <= ?", device, Date.now());
    for (const r of this.sql.exec("UPDATE sms SET state = 'Processed' WHERE device = ? AND state = 'Pending' RETURNING id, phone, body", device).toArray())
      ws.send(JSON.stringify({ t: "send", id: r.id, to: r.phone, text: r.body }));
  }

  async webSocketMessage(ws, raw) {
    const [device] = this.ctx.getTags(ws);
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    this.seen(device);
    if (m.t === "hello") this.sql.exec("UPDATE devices SET caps = ? WHERE id = ?", JSON.stringify({ caps: m.caps ?? [], fw: m.fw ?? null, driver: m.driver ?? null }), device);
    if (m.t === "sent" || m.t === "failed") {
      const state = m.t === "sent" ? "Sent" : "Failed";
      this.sql.exec("UPDATE sms SET state = ?, error = ? WHERE id = ? AND phone = ? AND device = ?", state, m.error ?? null, m.id, m.to, device);
      const e = { id: m.id, phone: m.to, at: Date.now(), error: m.error };
      this.notify(`sms:${m.t}`, device, e);
      const cb = this.sql.exec("SELECT url, account FROM callbacks WHERE id = ?", m.id).toArray()[0];
      if (cb) this.deliver({ ...cb, format: "twilio" }, `sms:${m.t}`, device, e);
    }
    if (m.t === "recv") {
      // ponytail: a lost ack means the agent resends and the inbox gets a duplicate
      const id = random(16);
      const at = Date.parse(m.at) || Date.now();
      this.sql.exec("INSERT INTO inbox VALUES (?, ?, ?, ?, ?)", id, device, m.from, m.text, at);
      ws.send(JSON.stringify({ t: "ack", ref: m.ref }));
      this.notify("sms:received", device, { id, phone: m.from, text: m.text, at });
    }
  }

  // ponytail: one attempt per webhook; add retries when someone misses events
  notify(event, device, e) {
    for (const hook of this.sql.exec("SELECT id, url, format, account FROM webhooks WHERE event = ?", event).toArray()) this.deliver(hook, event, device, e);
  }

  deliver(hook, event, device, e) {
    const send = this.render(hook, event, device, e).then((r) => r && fetch(hook.url, { method: "POST", ...r }));
    this.ctx.waitUntil(send.catch(() => {}));
  }

  // one event (`e`: id, phone, text, at, error) in the shape and signature each provider's apps expect
  async render(hook, event, device, e) {
    const key = this.env.WEBHOOK_SIGNING_KEY;
    const ts = String(Math.floor(Date.now() / 1000));
    const received = event === "sms:received";
    const failed = event === "sms:failed";

    if (hook.format === "telnyx") {
      const payload = received
        ? { record_type: "message", direction: "inbound", id: e.id, type: "SMS", from: { phone_number: e.phone }, to: [], text: e.text, received_at: iso(e.at), parts: Number(segments(e.text)) }
        : this.telnyxMessage(e.id);
      const type = received ? "message.received" : failed ? "message.finalized" : "message.sent";
      const body = JSON.stringify({ data: { event_type: type, id: crypto.randomUUID(), occurred_at: iso(e.at), payload, record_type: "event" }, meta: { attempt: 1, delivered_to: hook.url } });
      const { privateKey } = await this.telnyxKeys();
      const sig = base64(await crypto.subtle.sign("Ed25519", privateKey, enc(`${ts}|${body}`)));
      return { headers: { "content-type": "application/json", "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts }, body };
    }
    if (!key) return null;

    if (hook.format === "twilio") {
      const account = hook.account || "ACbarta";
      const status = failed ? "failed" : "sent";
      const params = received
        ? { AccountSid: account, ApiVersion: "2010-04-01", Body: e.text, From: e.phone, MessageSid: `SM${e.id}`, NumMedia: "0", NumSegments: segments(e.text), SmsMessageSid: `SM${e.id}`, SmsSid: `SM${e.id}`, SmsStatus: "received", To: "" }
        : { AccountSid: account, ApiVersion: "2010-04-01", From: "", MessageSid: e.id, MessageStatus: status, SmsSid: e.id, SmsStatus: status, To: e.phone, ...(failed && { ErrorCode: "30008" }) };
      const signed = hook.url + Object.keys(params).sort().map((k) => k + params[k]).join("");
      const sig = base64(await hmac(key, signed, "SHA-1"));
      return { headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig }, body: new URLSearchParams(params) };
    }

    if (hook.format === "vonage") {
      const time = new Date(e.at).toISOString().replace("T", " ").slice(0, 19);
      const base = { messageId: e.id, msisdn: e.phone.replace(/^\+/, ""), to: "", "message-timestamp": time, timestamp: ts, nonce: crypto.randomUUID() };
      const params = received
        ? { ...base, text: e.text, type: /^[\x20-\x7e\n\r]*$/.test(e.text) ? "text" : "unicode", keyword: e.text.split(/\s/)[0].toUpperCase() }
        : { ...base, "network-code": "", price: "0", status: failed ? "failed" : "accepted", scts: time.replace(/\D/g, "").slice(2, 12), "err-code": failed ? "99" : "0" };
      // Vonage signed webhooks, sha256hmac: sorted &key=value with & and = in values replaced by _
      params.sig = hex(await hmac(key, Object.keys(params).sort().map((k) => `&${k}=${String(params[k]).replace(/[&=]/g, "_")}`).join("")));
      return { headers: { "content-type": "application/json" }, body: JSON.stringify(params) };
    }

    const payload = received
      ? { messageId: e.id, message: e.text, sender: e.phone, receivedAt: iso(e.at) }
      : { messageId: e.id, recipient: e.phone, ...(failed ? { reason: e.error, failedAt: iso(e.at) } : { sentAt: iso(e.at) }) };
    const body = JSON.stringify({ deviceId: device, event, id: random(8), webhookId: hook.id, payload });
    return { headers: { "content-type": "application/json", "x-signature": hex(await hmac(key, body + ts)), "x-timestamp": ts }, body };
  }

  // barta's own Ed25519 pair for Telnyx-style signatures; apps verify with the public key from /admin/webhook-keys
  async telnyxKeys() {
    let jwk = JSON.parse(this.sql.exec("SELECT v FROM meta WHERE k = 'ed25519'").toArray()[0]?.v ?? "null");
    if (!jwk) {
      const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('ed25519', ?)", JSON.stringify(jwk));
    }
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const publicKey = btoa(atob(jwk.x.replace(/-/g, "+").replace(/_/g, "/")));
    return { privateKey, publicKey };
  }

  // shared by every API flavour; returns { error, status } or the message state
  queue(phones, text, { id = random(10), deviceId, ttl } = {}) {
    if (!Array.isArray(phones) || !phones.length || phones.length > 100 || !phones.every((p) => PHONE.test(p)))
      return { status: 400, error: "1-100 phone numbers like +64211234567" };
    if (typeof text !== "string" || !text.length || text.length > 1600) return { status: 400, error: "text must be 1-1600 characters" };

    const device = this.sql.exec("SELECT id FROM devices WHERE id = ? OR ? IS NULL ORDER BY last_seen DESC LIMIT 1", deviceId ?? null, deviceId ?? null).toArray()[0]?.id;
    if (!device) return { status: 503, error: "no device paired" };
    // per-SIM cap: limits a leaked key and keeps carriers from banning the SIM
    const today = this.sql.exec("SELECT count(*) AS n FROM sms WHERE device = ? AND created > ?", device, Date.now() - DAY).one().n;
    if (today + phones.length > Number(this.env.DAILY_LIMIT || 500)) return { status: 429, error: "daily limit reached for this SIM" };
    if (this.sql.exec("SELECT 1 FROM sms WHERE id = ?", id).toArray().length) return { status: 409, error: "message id exists" };

    const now = Date.now();
    for (const phone of phones) this.sql.exec("INSERT INTO sms VALUES (?, ?, ?, ?, 'Pending', NULL, ?, ?)", id, phone, device, text, now, ttl ? now + ttl * 1000 : null);
    this.push(device);
    return this.state(id);
  }

  state(id) {
    const rows = this.sql.exec("SELECT phone, device, state, error, created FROM sms WHERE id = ?", id).toArray();
    if (!rows.length) return null;
    const live = rows.filter((r) => r.state !== "Failed").map((r) => STATES.indexOf(r.state));
    return {
      id,
      deviceId: rows[0].device,
      state: live.length ? STATES[Math.min(...live)] : "Failed",
      isHashed: false,
      isEncrypted: false,
      recipients: rows.map((r) => ({ phoneNumber: r.phone, state: r.state, ...(r.error && { error: r.error }) })),
      states: {},
      createdAt: iso(rows[0].created),
    };
  }

  // Twilio: create and fetch Messages; `From` is ignored, the SIM decides
  twilio(method, account, sid, body) {
    if (method === "POST" && !sid) {
      if (!body?.Body) return twilioError(400, 21602, "Message body is required.");
      if (!PHONE.test(body.To ?? "")) return twilioError(400, 21211, `The 'To' number ${body.To ?? ""} is not a valid phone number.`);
      const id = `SM${random(16)}`;
      const r = this.queue([body.To], body.Body, { id });
      if (r.error) return twilioError(r.status, r.status === 429 ? 20429 : 21610, r.error);
      if (LOCAL_OR_HTTPS.test(body.StatusCallback ?? "")) this.sql.exec("INSERT INTO callbacks VALUES (?, ?, ?)", id, body.StatusCallback, account);
      return Response.json(this.twilioMessage(account, id), { status: 201 });
    }
    const msg = method === "GET" && sid && this.twilioMessage(account, sid);
    return msg ? Response.json(msg) : twilioError(404, 20404, "The requested resource was not found");
  }

  twilioMessage(account, sid) {
    const r = this.sql.exec("SELECT phone, body, state, error, created FROM sms WHERE id = ?", sid).toArray()[0];
    if (!r) return null;
    const uri = `/2010-04-01/Accounts/${account}/Messages/${sid}`;
    return {
      account_sid: account,
      api_version: "2010-04-01",
      body: r.body,
      date_created: rfc2822(r.created),
      date_sent: null,
      date_updated: rfc2822(r.created),
      direction: "outbound-api",
      error_code: r.state === "Failed" ? 30008 : null,
      error_message: r.error,
      from: null,
      messaging_service_sid: null,
      num_media: "0",
      num_segments: segments(r.body),
      price: null,
      price_unit: "USD",
      sid,
      status: TWILIO_STATUS[r.state],
      subresource_uris: { media: `${uri}/Media.json` },
      to: r.phone,
      uri: `${uri}.json`,
    };
  }

  // Telnyx: send and retrieve; `from` is ignored, the SIM decides
  // ponytail: no ed25519-signed webhooks yet; add when a Telnyx user needs delivery events
  telnyx(method, id, body) {
    if (method === "POST" && !id) {
      const r = this.queue([body?.to], body?.text, { id: crypto.randomUUID() });
      return r.error ? telnyxError(r.status === 503 ? 503 : r.status === 429 ? 429 : 422, r.error) : Response.json({ data: this.telnyxMessage(r.id) });
    }
    const msg = method === "GET" && id && this.telnyxMessage(id);
    return msg ? Response.json({ data: msg }) : telnyxError(404, "Resource not found");
  }

  telnyxMessage(id) {
    const r = this.sql.exec("SELECT phone, body, state, error, created FROM sms WHERE id = ?", id).toArray()[0];
    if (!r) return null;
    return {
      record_type: "message",
      direction: "outbound",
      id,
      type: "SMS",
      to: [{ phone_number: r.phone, status: TELNYX_STATUS[r.state] }],
      text: r.body,
      parts: Number(segments(r.body)),
      received_at: iso(r.created),
      sent_at: null,
      completed_at: null,
      errors: r.error ? [{ code: "40300", title: "Send failed", detail: r.error }] : [],
    };
  }

  // SigV4 needs the secret server-side, so derive it from ADMIN_TOKEN instead of storing it
  async awsSecret(id) {
    return hex(await hmac(this.env.ADMIN_TOKEN, `sns:${id}`));
  }

  // AWS SNS Publish (query protocol, SigV4); apps switch with AWS_ENDPOINT_URL_SNS alone
  async sns(req, raw, body) {
    const auth = (req.headers.get("authorization") ?? "").match(
      /^AWS4-HMAC-SHA256 Credential=BK([0-9a-f]{8})\/(\d{8})\/([a-z0-9-]+)\/sns\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/,
    );
    const amzDate = req.headers.get("x-amz-date") ?? "";
    const at = Date.parse(amzDate.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (!auth || !(Math.abs(at - Date.now()) < 900_000) || !this.sql.exec("SELECT 1 FROM keys WHERE id = ?", auth[1]).toArray().length)
      return snsFault(403, "InvalidClientTokenId", "The security token included in the request is invalid.");

    const [, id, date, region, signedHeaders, signature] = auth;
    const headers = signedHeaders.split(";").map((h) => `${h}:${(req.headers.get(h) ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
    const canonical = ["POST", new URL(req.url).pathname, "", headers, signedHeaders, await sha256(raw)].join("\n");
    const scope = `${date}/${region}/sns/aws4_request`;
    let key = enc(`AWS4${await this.awsSecret(id)}`);
    for (const part of [date, region, "sns", "aws4_request"]) key = await hmac(key, part);
    const expected = hex(await hmac(key, ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n")));
    if (!crypto.subtle.timingSafeEqual(enc(expected), enc(signature))) return snsFault(403, "SignatureDoesNotMatch", "The request signature does not match.");

    if (body?.Action !== "Publish" || !body.PhoneNumber) return snsFault(400, "InvalidParameter", "only Publish to a PhoneNumber is supported");
    const r = this.queue([body.PhoneNumber], body.Message);
    if (r.error) return snsFault(r.status === 429 ? 429 : 400, r.status === 429 ? "Throttling" : "InvalidParameter", r.error);
    return snsXml(200, `<PublishResponse xmlns="${SNS_NS}"><PublishResult><MessageId>${r.id}</MessageId></PublishResult><ResponseMetadata><RequestId>${crypto.randomUUID()}</RequestId></ResponseMetadata></PublishResponse>`);
  }

  // Vonage SMS API: always HTTP 200, the status field carries errors; api_secret = barta key
  vonage(authed, body) {
    const reply = (msg) => Response.json({ "message-count": "1", messages: [msg] });
    if (!authed) return reply({ status: "4", "error-text": "Bad Credentials" });
    const to = /^\d/.test(body?.to ?? "") ? `+${body.to}` : body?.to;
    const r = this.queue([to], body?.text, { id: random(9).toUpperCase() });
    if (r.error) return reply({ status: r.status === 429 ? "1" : "3", "error-text": r.error });
    return reply({ to: body.to, "message-id": r.id, status: "0", "remaining-balance": "0", "message-price": "0", network: "" });
  }

  // SMTP2GO POST /v3/sms/send
  smtp2go(authed, body) {
    const request_id = crypto.randomUUID();
    // ponytail: error_code values are best guesses; `sender` is ignored, the SIM decides
    const error = (status, error, error_code) => Response.json({ request_id, data: { error, error_code } }, { status });
    if (!authed) return error(401, "Invalid API key", "E_ApiResponseCodes.API_KEY_INVALID");
    const r = this.queue(body?.destination, body?.content);
    if (r.error) return error(r.status === 429 ? 429 : 400, r.error, "E_ApiResponseCodes.NON_VALIDATING_IN_PAYLOAD");
    return Response.json({ request_id, data: { statuses: { queued: r.recipients.length }, total_sent: r.recipients.length } });
  }

  // SMSGate 3rd-party API, the native API
  smsgate(method, [what, id], body, url) {
    const route = `${method} ${what}${id ? "/:id" : ""}`;
    const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 500);

    if (route === "POST messages") {
      const r = this.queue(body?.phoneNumbers, body?.textMessage?.text ?? body?.message, { id: body?.id, deviceId: body?.deviceId, ttl: body?.ttl });
      return r.error ? fail(r.status, r.error) : Response.json(r, { status: 202 });
    }
    if (route === "GET messages/:id") {
      const state = this.state(id);
      return state ? Response.json(state) : fail(404, "not found");
    }
    if (route === "GET devices")
      return Response.json(
        this.sql.exec("SELECT id, name, created, last_seen FROM devices").toArray().map((d) => ({ id: d.id, name: d.name, createdAt: iso(d.created), lastSeen: iso(d.last_seen) })),
      );
    if (route === "GET inbox")
      return Response.json(
        this.sql
          .exec("SELECT * FROM inbox ORDER BY received DESC LIMIT ?", limit)
          .toArray()
          .map((m) => ({ id: m.id, type: "SMS", sender: m.sender, contentPreview: m.body, createdAt: iso(m.received) })),
      );
    if (route === "GET webhooks") return Response.json(this.sql.exec("SELECT id, url, event, format FROM webhooks").toArray());
    if (route === "POST webhooks") {
      if (!this.env.WEBHOOK_SIGNING_KEY) return fail(503, "set WEBHOOK_SIGNING_KEY first");
      const format = body?.format ?? "smsgate";
      if (!LOCAL_OR_HTTPS.test(body?.url ?? "") || !/^sms:(received|sent|failed)$/.test(body?.event ?? "") || !/^(smsgate|twilio|telnyx|vonage)$/.test(format))
        return fail(400, "https url, event sms:received|sent|failed, format smsgate|twilio|telnyx|vonage");
      const hook = { id: body.id || random(8), url: body.url, event: body.event, format };
      this.sql.exec("INSERT OR REPLACE INTO webhooks VALUES (?, ?, ?, ?, ?)", hook.id, hook.url, hook.event, format, body.account ?? null);
      return Response.json(hook, { status: 201 });
    }
    if (route === "DELETE webhooks/:id") {
      this.sql.exec("DELETE FROM webhooks WHERE id = ?", id);
      return new Response(null, { status: 204 });
    }
    return fail(404, "not found");
  }
}
