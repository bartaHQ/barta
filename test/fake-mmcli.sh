#!/bin/sh
# Stands in for ModemManager's mmcli: logs every call, serves one received SMS until deleted.
echo "$*" >> "$FAKE_LOG"
case "$*" in
  *--messaging-list-sms*)
    if grep -q "delete-sms=/org/freedesktop/ModemManager1/SMS/7" "$FAKE_LOG"; then echo '{"modem.messaging.sms":[]}'
    else echo '{"modem.messaging.sms":["/org/freedesktop/ModemManager1/SMS/7"]}'; fi ;;
  *"-s /org/freedesktop/ModemManager1/SMS/7"*)
    echo '{"sms":{"content":{"number":"+6421999","text":"Login failed? Code 5678"},"properties":{"state":"received","timestamp":"2026-12-17T10:00:00+13:00"}}}' ;;
  *--messaging-create-sms-with-text=*)
    for a in "$@"; do case $a in --messaging-create-sms-with-text=*) echo "text: $(cat "${a#*=}")" >> "$FAKE_LOG" ;; esac; done
    echo '{"modem":{"messaging":{"created-sms":"/org/freedesktop/ModemManager1/SMS/9"}}}' ;;
  *--send*) echo "successfully sent the SMS" ;;
  *--messaging-delete-sms=*) echo "successfully deleted SMS from modem" ;;
esac
