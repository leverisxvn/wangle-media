#!/bin/sh
# Wangle.AI Media pre-remove: delete the system-wide native messaging manifests.
for f in /etc/opt/chrome/native-messaging-hosts/ai.wangle.media.host.json \
         /etc/chromium/native-messaging-hosts/ai.wangle.media.host.json \
         /etc/opt/edge/native-messaging-hosts/ai.wangle.media.host.json \
         /usr/lib/mozilla/native-messaging-hosts/ai.wangle.media.host.json \
         /usr/lib64/mozilla/native-messaging-hosts/ai.wangle.media.host.json; do
  rm -f "$f"
done
exit 0
