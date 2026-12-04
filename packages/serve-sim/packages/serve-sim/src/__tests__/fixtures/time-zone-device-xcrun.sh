#!/bin/sh
case "$*" in
  "simctl list devices booted -j" | "simctl list devices -j")
    printf '%s\n' "$TIME_ZONE_DEVICE_LIST"
    ;;
  "simctl spawn $TIME_ZONE_BOOTED_DEVICE launchctl setenv TZ Asia/Tokyo")
    printf 'set %s\n' "$TIME_ZONE_BOOTED_DEVICE" > "$TIME_ZONE_DEVICE_WRITE"
    ;;
  *)
    printf 'Unexpected xcrun arguments: %s\n' "$*" >&2
    exit 1
    ;;
esac
