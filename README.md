# baRTA

**relay Text Anywhere.** Send and receive SMS through a SIM in your own hardware.

barta runs on the Cloudflare Workers free plan. A small agent on your 4G router dials out to it. Your apps call barta the way they already call SMTP2GO or SMSGate. No per-message fees, no sender registration, no open ports at home.

Supported today:
- Teltonika TRB140, and other RutOS routers with `gsmctl`.
- Any Linux box with a 4G modem and ModemManager, e.g. a Raspberry Pi with a USB dongle. Run `sudo apt install modemmanager` first.

## Setup

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bartaHQ/barta)

1. Click **Deploy to Cloudflare**. Set `ADMIN_TOKEN` and `WEBHOOK_SIGNING_KEY` to long random strings.
2. Open `https://<your-worker>/admin` and paste your `ADMIN_TOKEN`.
3. Click **Pair a device**. Paste the `install` line it shows into the router (or Pi) over SSH, as root.
4. Click **New API key**.
5. Point your app at `https://<your-worker>` with that key.

Prefer curl? Every button is one call. See [Admin](#admin).

## Use it

**Already on SMTP2GO?** Change the base URL to `https://<your-worker>/v3` and the API key. That's it.

```sh
curl https://<your-worker>/v3/sms/send \
  -H "X-Smtp2go-Api-Key: $KEY" -H "content-type: application/json" \
  -d '{"destination":["+64211234567"],"content":"Your code is 1234"}'
```

**Already on Twilio?** Keep the official SDK. Use any Account SID that starts with `AC`, your barta key as the auth token, and add one line:

```js
const client = require("twilio")("ACbarta", KEY);
client.api.baseUrl = "https://<your-worker>"; // Node
```

```python
client = Client("ACbarta", KEY)
client.api.base_url = "https://<your-worker>"  # Python
```

```php
// PHP: the base URL is protected, so swap the HTTP client
class Barta extends \Twilio\Http\CurlClient {
    public function request(string $method, string $url, ...$rest): \Twilio\Http\Response {
        return parent::request($method, str_replace('https://api.twilio.com', 'https://<your-worker>', $url), ...$rest);
    }
}
$client = new \Twilio\Rest\Client('ACbarta', $key, null, null, new Barta());
```

Sending and fetching messages work. Status callbacks carry `X-Twilio-Signature`; validate them with `WEBHOOK_SIGNING_KEY` as the auth token. `From` is ignored, since the SIM decides.

**Already on Telnyx?** No code change. Set two env vars:

```sh
TELNYX_BASE_URL=https://<your-worker>/v2
TELNYX_API_KEY=<your barta key>
```

Sending and retrieving messages work (checked with the Node SDK). For events, see [Webhooks](#webhooks).

**Already on AWS SNS?** No code change. Make a key and use its `aws` credentials:

```sh
AWS_ENDPOINT_URL_SNS=https://<your-worker>
AWS_ACCESS_KEY_ID=<aws.accessKeyId>
AWS_SECRET_ACCESS_KEY=<aws.secretAccessKey>
```

`Publish` to a `PhoneNumber` works. The secret is derived from `ADMIN_TOKEN`, so rotating that token rotates every AWS secret.

**Already on Vonage?** Point the SDK's REST host at barta and use your key as the API secret:

```js
new Vonage({ apiKey: "barta", apiSecret: KEY }, { restHost: "https://<your-worker>" }); // Node
```

```php
new \Vonage\Client($credentials, ['base_rest_url' => 'https://<your-worker>']); // PHP
```

Laravel's built-in SMS channel passes `config/vonage.php` to that client. Add `'base_rest_url' => env('VONAGE_BASE_REST_URL'),` to the config, then set the env var. For inbound SMS and receipts, see [Webhooks](#webhooks).

**New app?** Use the SMSGate API, so any [SMSGate client library](https://docs.sms-gate.app/integration/client-libraries/) works. Base URL `https://<your-worker>/api/3rdparty/v1`, Basic auth with any username and your key as the password.

```sh
curl https://<your-worker>/api/3rdparty/v1/messages -u "barta:$KEY" \
  -H "content-type: application/json" \
  -d '{"phoneNumbers":["+64211234567"],"textMessage":{"text":"Hello"}}'
```

Received SMS show up at `GET /api/3rdparty/v1/inbox`.

## Webhooks

Register one per event (`sms:received`, `sms:sent`, `sms:failed`). Add `format` to get it in the shape your app already parses:

```sh
curl https://<your-worker>/api/3rdparty/v1/webhooks -u "barta:$KEY" -H "content-type: application/json" \
  -d '{"url":"https://your.app/sms","event":"sms:received","format":"twilio"}'
```

| `format` | Looks like | Verify with |
|---|---|---|
| `smsgate` (default) | SMSGate webhook | `X-Signature`, HMAC-SHA256 with `WEBHOOK_SIGNING_KEY` |
| `twilio` | Twilio inbound SMS / status callback | `twilio.validateRequest`, auth token = `WEBHOOK_SIGNING_KEY` |
| `telnyx` | `message.received` / `message.sent` / `message.finalized` | Telnyx SDK `webhooks.unwrap`, public key from `GET /admin/webhook-keys` |
| `vonage` | Vonage inbound SMS / delivery receipt (JSON) | Vonage SDK `verifySignature`, algorithm SHA256HMAC, secret = `WEBHOOK_SIGNING_KEY` |

Each one is checked against the provider's official SDK in `test/e2e.sh`.

## Admin

| Call | Does |
|---|---|
| `POST /admin/pairings` | one-time device pairing code, valid 10 minutes |
| `POST /admin/keys` · `GET /admin/keys` · `DELETE /admin/keys/<id>` | API keys |
| `GET /admin/devices` | devices, firmware, online state |
| `GET /admin/webhook-keys` | public key for Telnyx-style webhook signatures |
| `DELETE /admin/devices/<id>` | revoke a device and drop its link |

All need `Authorization: Bearer $ADMIN_TOKEN`.

## Updating

- **The agent:** run the install line again, without the code. It keeps the pairing.
- **Forked?** Press **Sync fork** on GitHub. Cloudflare redeploys on its own.
- **Used the Deploy button?** Your copy has no link back here. Run `git pull https://github.com/bartaHQ/barta main` in it and push.

## Security

- The router only dials out. Nothing to open, forward or VLAN.
- Keys and device tokens are stored as SHA-256 hashes. Revoking is one call.
- Each SIM has a daily cap (`DAILY_LIMIT`, default 500).
- Keep the TRB140 on firmware 7.24.3 or newer, with WebUI and SSH off on WAN.

More in [docs/architecture.md](docs/architecture.md). Router hardening and recovery: [docs/trb140.md](docs/trb140.md).

## Coming next

Delivery reports from the carrier (today `sent` means the modem accepted it). More devices: Android, MikroTik, GL.iNet.

## Develop

```sh
npm install
sh test/e2e.sh   # local hub + real agent + fake gsmctl
```

Agent builds: `cd agent && cargo zigbuild --release --target armv7-unknown-linux-musleabihf`.

## License

[AGPL-3.0](LICENSE)
