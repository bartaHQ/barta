// Receives barta webhooks on :8797 and checks each format's signature with that provider's own SDK.
// Writes "<format> <event> valid|invalid" lines to $T/hooks. Needs NODE_PATH with twilio, telnyx, @vonage/server-sdk.
const crypto = require("crypto");
const fs = require("fs");
const twilio = require("twilio");
const Telnyx = require("telnyx");
const { Vonage } = require("@vonage/server-sdk");

const SECRET = "whk";
const telnyx = new (Telnyx.default ?? Telnyx)({ apiKey: "unused" });
const vonage = new Vonage({ apiKey: "unused", apiSecret: "unused" });

const checks = {
  async sg(req, body) {
    const json = JSON.parse(body);
    const sig = crypto.createHmac("sha256", SECRET).update(body + req.headers["x-timestamp"]).digest("hex");
    return [json.event, sig === req.headers["x-signature"]];
  },
  async tw(req, body) {
    const params = Object.fromEntries(new URLSearchParams(body));
    return [params.SmsStatus, twilio.validateRequest(SECRET, req.headers["x-twilio-signature"], "http://localhost:8797/tw", params)];
  },
  async tx(req, body) {
    const event = await telnyx.webhooks.unwrap(body, { headers: req.headers, key: process.env.TELNYX_PUBLIC_KEY }).catch(() => null);
    return [event?.data?.event_type ?? JSON.parse(body).data.event_type, !!event];
  },
  async vn(req, body) {
    const { sig, ...params } = JSON.parse(body);
    return [params.status ?? "inbound", vonage.sms.verifySignature(sig, params, SECRET, "SHA256HMAC")];
  },
};

require("http")
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", async () => {
      const name = req.url.slice(1);
      const [event, ok] = await checks[name](req, body).catch((e) => [String(e.message), false]);
      fs.appendFileSync(`${process.env.T}/hooks`, `${name} ${event} ${ok ? "valid" : "invalid"}\n`);
      res.end();
    });
  })
  .listen(8797);
setTimeout(() => process.exit(), 40000);
