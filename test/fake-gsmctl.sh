#!/bin/sh
# Stands in for Teltonika's gsmctl: logs every call, serves one inbox SMS until deleted.
# Like the real one, it reports a send error on stderr and exits 0.
echo "$*" >> "$FAKE_LOG"
case "$*" in
  "-S -l all")
    grep -q -- "-S -d 3" "$FAKE_LOG" || printf 'Index: 3\nDate: 2026-12-17 10:00:00\nSender: +6421000000\nText: Code 1234\nStatus: unread\n'
    # a second SMS once the test asks for it
    [ -f "$FAKE_LOG.more" ] && ! grep -q -- "-S -d 5" "$FAKE_LOG" && printf 'Index: 5\nDate: 2026-12-17 11:00:00\nSender: +6421000005\nText: Hook test\nStatus: unread\n'
    true ;;
  *"no sim"*) echo "[gsmctl_send_sms:22] error: ERROR: Called out method not supported" >&2 ;;
  *) echo "OK" ;;
esac
