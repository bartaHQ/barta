#!/bin/sh
# Installs barta-agent on an OpenWrt / RutOS device.
# Usage: wget -qO- https://{{HOST}}/install.sh | sh -s <pairing-code>
set -e
CODE="$1"
[ -n "$CODE" ] || { echo "usage: sh -s <pairing-code>"; exit 1; }

case "$(uname -m)" in
  armv7*) TARGET=armv7-unknown-linux-musleabihf ;;
  aarch64) TARGET=aarch64-unknown-linux-musl ;;
  x86_64) TARGET=x86_64-unknown-linux-musl ;;
  *) echo "no barta-agent build for $(uname -m) yet"; exit 1 ;;
esac

BIN=/usr/local/bin/barta-agent
URL="https://github.com/{{RELEASES}}/releases/latest/download/barta-agent-$TARGET"
fetch() { curl -fsSL "$1" -o "$2" 2>/dev/null || wget -qO "$2" "$1"; }

mkdir -p /usr/local/bin
fetch "$URL" "$BIN.new"
fetch "$URL.sha256" /tmp/barta-agent.sha256
# ponytail: checksum guards corruption only; sign releases when there are outside contributors
[ "$(sha256sum "$BIN.new" | cut -d' ' -f1)" = "$(cut -d' ' -f1 /tmp/barta-agent.sha256)" ] || { echo "checksum mismatch"; rm -f "$BIN.new"; exit 1; }
chmod 755 "$BIN.new" && mv "$BIN.new" "$BIN"

"$BIN" pair "wss://{{HOST}}/agent" "$CODE"

[ -f /etc/rc.common ] || { echo "paired. run $BIN under your service manager"; exit 0; }
cat > /etc/init.d/barta <<'INIT'
#!/bin/sh /etc/rc.common
START=99
USE_PROCD=1
start_service() {
  procd_open_instance
  procd_set_param command /usr/local/bin/barta-agent
  procd_set_param respawn
  procd_close_instance
}
INIT
chmod 755 /etc/init.d/barta
/etc/init.d/barta enable
# survive firmware upgrades that keep settings
for f in "$BIN" /etc/barta.json /etc/init.d/barta /etc/rc.d/S99barta; do
  grep -qx "$f" /etc/sysupgrade.conf 2>/dev/null || echo "$f" >> /etc/sysupgrade.conf
done
/etc/init.d/barta restart
echo "barta-agent running"
