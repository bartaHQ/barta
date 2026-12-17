#!/bin/sh
# End to end: local hub (wrangler dev) + real agent + fake gsmctl. Needs npm deps, cargo and jq.
set -eu
cd "$(dirname "$0")/.."
T=$(mktemp -d)
H=http://localhost:8799
ADMIN="Authorization: Bearer admin"
JSON="content-type: application/json"

(cd agent && cargo build -q --release)
npx wrangler dev --port 8799 --persist-to "$T/state" --var ADMIN_TOKEN:admin --var WEBHOOK_SIGNING_KEY:whk >"$T/dev.log" 2>&1 &
DEV=$!
AGENT=
AGENT2=
trap 'kill $DEV $AGENT $AGENT2 2>/dev/null; rm -rf "$T"' EXIT
until curl -sf $H/3rdparty/v1/health >/dev/null; do sleep 1; done

CODE=$(curl -sf -X POST -H "$ADMIN" $H/admin/pairings | jq -r .code)
KEYS=$(curl -sf -X POST -H "$ADMIN" $H/admin/keys)
KEY=$(echo "$KEYS" | jq -r .key)
export BARTA_CONFIG="$T/barta.json" BARTA_GSMCTL="$PWD/test/fake-gsmctl.sh" FAKE_LOG="$T/gsmctl.log"
agent/target/release/barta-agent pair ws://localhost:8799/agent "$CODE"
agent/target/release/barta-agent &
AGENT=$!
sleep 2

echo "smtp2go send"
curl -sf -H "X-Smtp2go-Api-Key: $KEY" -H "$JSON" -d '{"destination":["+64211234567"],"content":"hi from smtp2go"}' $H/v3/sms/send | jq -e '.data.total_sent == 1' >/dev/null
echo "smsgate send"
ID=$(curl -sf -u "barta:$KEY" -H "$JSON" -d '{"phoneNumbers":["+64211234568"],"textMessage":{"text":"hi from smsgate"}}' $H/api/3rdparty/v1/messages | jq -r .id)
sleep 4
grep -q -- "-S -s +64211234567 hi from smtp2go" "$FAKE_LOG"
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/messages/"$ID" | jq -e '.state == "Sent"' >/dev/null
echo "send failure"
ID=$(curl -sf -u "barta:$KEY" -H "$JSON" -d '{"phoneNumbers":["+64211234569"],"textMessage":{"text":"no sim"}}' $H/api/3rdparty/v1/messages | jq -r .id)
sleep 3
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/messages/"$ID" | jq -e '.state == "Failed"' >/dev/null
echo "inbound sms"
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/inbox | jq -e '.[0].contentPreview == "Code 1234"' >/dev/null
grep -q -- "-S -d 3" "$FAKE_LOG"
echo "mmcli driver"
CODE2=$(curl -sf -X POST -H "$ADMIN" $H/admin/pairings | jq -r .code)
DEV2=$(BARTA_CONFIG="$T/mm.json" agent/target/release/barta-agent pair ws://localhost:8799/agent "$CODE2" | awk '{print $NF}')
BARTA_CONFIG="$T/mm.json" BARTA_MMCLI="$PWD/test/fake-mmcli.sh" FAKE_LOG="$T/mmcli.log" agent/target/release/barta-agent &
AGENT2=$!
sleep 2
ID=$(curl -sf -u "barta:$KEY" -H "$JSON" -d "{\"phoneNumbers\":[\"+64211234574\"],\"textMessage\":{\"text\":\"hi, from 'mmcli'\"},\"deviceId\":\"$DEV2\"}" $H/api/3rdparty/v1/messages | jq -r .id)
sleep 4
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/messages/"$ID" | jq -e '.state == "Sent"' >/dev/null
grep -qF "text: hi, from 'mmcli'" "$T/mmcli.log"
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/inbox | jq -e 'any(.[]; .contentPreview == "Login failed? Code 5678")' >/dev/null
grep -q "delete-sms=/org/freedesktop/ModemManager1/SMS/7" "$T/mmcli.log"
curl -sf -H "$ADMIN" $H/admin/devices | jq -e --arg d "$DEV2" '.[] | select(.id == $d) | .caps.driver == "mmcli"' >/dev/null
echo "twilio sdk + signed status callback"
# official provider sdks, installed together (a later --no-save install would prune the earlier ones)
(cd "$T" && npm install --silent --no-save twilio@5 telnyx @aws-sdk/client-sns @vonage/server-sdk >/dev/null 2>&1)
export NODE_PATH="$T/node_modules" H KEY T
node -e '
  const twilio = require("twilio");
  require("http").createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const ok = twilio.validateRequest("whk", req.headers["x-twilio-signature"], "http://localhost:8798/cb", Object.fromEntries(new URLSearchParams(body)));
      require("fs").writeFileSync(process.env.T + "/cb", ok ? "valid" : "invalid");
      res.end();
    });
  }).listen(8798);
  setTimeout(() => process.exit(), 15000);
' &
node -e '
  const client = require("twilio")("ACbarta", process.env.KEY);
  client.api.baseUrl = process.env.H;
  (async () => {
    const m = await client.messages.create({ to: "+64211234570", from: "+6400", body: "hi from twilio", statusCallback: "http://localhost:8798/cb" });
    if (!/^SM[0-9a-f]{32}$/.test(m.sid)) throw new Error("bad sid " + m.sid);
    await new Promise((r) => setTimeout(r, 3000));
    const f = await client.messages(m.sid).fetch();
    if (f.status !== "sent") throw new Error("status " + f.status);
  })().catch((e) => { console.error(e.message); process.exit(1); });
'
grep -qx valid "$T/cb"
echo "telnyx sdk (env only)"
TELNYX_BASE_URL="$H/v2" TELNYX_API_KEY="$KEY" node -e '
  const Telnyx = require("telnyx");
  const client = new (Telnyx.default ?? Telnyx)();
  (async () => {
    const { data } = await client.messages.send({ from: "+6400", to: "+64211234571", text: "hi from telnyx" });
    await new Promise((r) => setTimeout(r, 3000));
    const got = await client.messages.retrieve(data.id);
    if (got.data.to[0].status !== "sent") throw new Error("status " + got.data.to[0].status);
  })().catch((e) => { console.error(e.message); process.exit(1); });
'

echo "aws sns sdk (env only)"
AWS_ENDPOINT_URL_SNS="$H" AWS_REGION=ap-southeast-2 AWS_ACCESS_KEY_ID=$(echo "$KEYS" | jq -r .aws.accessKeyId) AWS_SECRET_ACCESS_KEY=$(echo "$KEYS" | jq -r .aws.secretAccessKey) node -e '
  const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");
  new SNSClient({}).send(new PublishCommand({ PhoneNumber: "+64211234572", Message: "hi from sns" }))
    .then((r) => require("fs").writeFileSync(process.env.T + "/sns", r.MessageId))
    .catch((e) => { console.error(e.name, e.message); process.exit(1); });
'
sleep 3
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/messages/"$(cat "$T/sns")" | jq -e '.state == "Sent"' >/dev/null
AWS_ENDPOINT_URL_SNS="$H" AWS_REGION=ap-southeast-2 AWS_ACCESS_KEY_ID=$(echo "$KEYS" | jq -r .aws.accessKeyId) AWS_SECRET_ACCESS_KEY=wrong node -e '
  const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");
  new SNSClient({}).send(new PublishCommand({ PhoneNumber: "+64211234572", Message: "x" }))
    .then(() => process.exit(1), (e) => process.exit(e.name === "SignatureDoesNotMatch" ? 0 : 1));
'
echo "vonage sdk (restHost)"
# the sdk itself trips a node deprecation warning
NODE_NO_WARNINGS=1 node -e '
  const { Vonage } = require("@vonage/server-sdk");
  const vonage = new Vonage({ apiKey: "barta", apiSecret: process.env.KEY }, { restHost: process.env.H });
  vonage.sms.send({ to: "64211234573", from: "barta", text: "hi from vonage" })
    .then((r) => require("fs").writeFileSync(process.env.T + "/vonage", r.messages[0]["message-id"] ?? r.messages[0].messageId))
    .catch((e) => { console.error(e.message); process.exit(1); });
'
sleep 3
curl -sf -u "barta:$KEY" $H/api/3rdparty/v1/messages/"$(cat "$T/vonage")" | jq -e '.state == "Sent" and .recipients[0].phoneNumber == "+64211234573"' >/dev/null
echo "provider-format webhooks, checked with each sdk"
export TELNYX_PUBLIC_KEY=$(curl -sf -H "$ADMIN" $H/admin/webhook-keys | jq -r .telnyxPublicKey)
NODE_NO_WARNINGS=1 node test/hook-receiver.cjs &
for f in sg tw tx vn; do
  format=$(echo "sg:smsgate tw:twilio tx:telnyx vn:vonage" | tr ' ' '\n' | grep "^$f:" | cut -d: -f2)
  for e in received sent; do
    curl -sf -u "barta:$KEY" -H "$JSON" -d "{\"url\":\"http://localhost:8797/$f\",\"event\":\"sms:$e\",\"format\":\"$format\"}" $H/api/3rdparty/v1/webhooks >/dev/null
  done
done
touch "$FAKE_LOG.more"
curl -sf -u "barta:$KEY" -H "$JSON" -d '{"phoneNumbers":["+64211234575"],"textMessage":{"text":"hook send"}}' $H/api/3rdparty/v1/messages >/dev/null
sleep 14
[ "$(grep -c " valid$" "$T/hooks")" = 8 ] || { cat "$T/hooks"; exit 1; }
echo "admin"
curl -sf -H "$ADMIN" $H/admin/devices | jq -e '.[0].online and (.[0].caps.caps | index("sms"))' >/dev/null
curl -sf $H/admin | grep -q "ADMIN_TOKEN"
echo "auth"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Smtp2go-Api-Key: nope' -H "$JSON" -d '{}' $H/v3/sms/send)" = 401 ]
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST $H/admin/keys)" = 401 ]
echo "e2e ok"
