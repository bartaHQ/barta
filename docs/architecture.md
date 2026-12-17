# Architecture

baRTA (relay Text Anywhere) turns a SIM in your own hardware into an SMS API.

```
your app ──HTTPS──▶ Cloudflare Worker ──▶ Hub (Durable Object, SQLite)
  SMSGate API                                  ▲
  SMTP2GO API                                  │ WSS, dialled OUT by the device
  Twilio, Telnyx, SNS, Vonage APIs             │
                                         barta-agent (on the TRB140)
                                               │
                                       gsmctl / mmcli ──▶ SIM
```

## Pieces

- **Worker** (`src/`). Plain JavaScript. Routes requests to one Hub.
- **Hub** (`src/hub.js`). One Durable Object. Stores keys, devices and messages in its SQLite. Holds every device socket.
- **Agent** (`agent/`). One small Rust binary on the device. Dials out, sends SMS, forwards received SMS. Drivers: `gsmctl` (Teltonika RutOS) and `mmcli` (ModemManager on any Linux). It picks whichever exists.

## APIs

- **Native API = SMSGate's 3rd-party API.** Its client libraries (Go, JS, PHP, Python, Rust) work as-is. Base: `/api/3rdparty/v1` or `/3rdparty/v1`.
- **SMTP2GO compat.** `POST /v3/sms/send`. Swap the base URL and key. Nothing else changes.
- **Twilio compat.** Messages create and fetch, signed status callbacks. Official SDKs need one line to change host.
- **Telnyx compat.** `POST /v2/messages`, `GET /v2/messages/{id}`. The official SDK only needs `TELNYX_BASE_URL`.
- **AWS SNS compat.** `Publish` with SigV4. The official SDKs only need `AWS_ENDPOINT_URL_SNS` and the key's AWS credentials.
- **Vonage compat.** `POST /sms/json`. The SDKs take a REST host option.

## Device link

- The agent opens `wss://<worker>/agent`. The device never listens on a port.
- The Hub accepts it with WebSocket hibernation. Idle sockets cost nothing on the free plan.
- Frames are JSON:

| From | Frame |
|---|---|
| hub | `{"t":"send","id","to","text"}` |
| hub | `{"t":"ack","ref"}` (inbound stored) |
| hub | `{"t":"paired","id","token"}` |
| agent | `{"t":"hello","v":1,"caps":["sms"]}` |
| agent | `{"t":"sent","id","to"}` / `{"t":"failed","id","to","error"}` |
| agent | `{"t":"recv","ref","from","text","at"}` |

- Pending messages flush when the device connects.

## Security

- **No inbound ports.** No router, VLAN or firewall changes.
- **Pairing.** Admin makes a one-time code (10 min, single use). The agent trades it for a device token.
- **Secrets at rest.** Device tokens and API keys are random 32 bytes. The Hub stores only SHA-256 hashes.
- **Revocation.** Delete the device or key. Its next request fails.
- **Per-SIM daily cap** (`DAILY_LIMIT`, default 500). Limits damage from a leaked key. Keeps carriers from banning the SIM.
- **No shell.** The agent runs `gsmctl` with argv. Numbers must match `^\+?[0-9]{3,15}$`.
- **Signed webhooks.** SMSGate style: `X-Signature` = hex HMAC-SHA256(body + `X-Timestamp`).
- **No message logging.** Bodies and numbers never go to logs.
- **Device hardening** (TRB140). Firmware 7.24.3 or newer (CVE-2026-82104). WebUI and SSH off on WAN.

## Free-tier budget

- Workers: 100,000 requests/day. Durable Objects: 100,000 requests/day. Socket messages bill at 20:1.
- One SMS ≈ 1 request + 1 socket frame in. Ceiling ≈ 90,000 SMS/day. Real SIMs hit carrier limits far sooner.

## Setup (target: 5 steps)

1. Click **Deploy to Cloudflare**. Set `ADMIN_TOKEN`.
2. Create a pairing code.
3. Paste the install line into the TRB140 (System → Maintenance → CLI, or SSH).
4. Create an API key.
5. Point your app at the Worker URL with that key.

## Later, prepared for now

- `caps` in `hello` lets a device later offer more than SMS (e.g. an exit node).
- One Hub is the ceiling (~1,000 req/s). Shard one Hub per tenant when hosting for others.
- Public OTP number pools are out. Owner-only inbox and invite-only sharing only.
