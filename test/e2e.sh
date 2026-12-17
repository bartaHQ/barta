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
trap 'kill $DEV $AGENT 2>/dev/null; rm -rf "$T"' EXIT
until curl -sf $H/3rdparty/v1/health >/dev/null; do sleep 1; done

CODE=$(curl -sf -X POST -H "$ADMIN" $H/admin/pairings | jq -r .code)
KEY=$(curl -sf -X POST -H "$ADMIN" $H/admin/keys | jq -r .key)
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
echo "auth"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Smtp2go-Api-Key: nope' -H "$JSON" -d '{}' $H/v3/sms/send)" = 401 ]
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST $H/admin/keys)" = 401 ]
echo "e2e ok"
