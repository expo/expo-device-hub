#!/bin/sh
case "$*" in
  "simctl list devices booted -j" | "simctl list devices -j")
    printf '%s\n' "$TIME_ZONE_DEVICE_LIST"
    ;;
  "simctl spawn $TIME_ZONE_BOOTED_DEVICE launchctl getenv TZ")
    printf 'UTC\n'
    ;;
  "simctl spawn $TIME_ZONE_BOOTED_DEVICE launchctl print system/com.apple.SpringBoard")
    printf 'system/com.apple.SpringBoard = {\n\tstate = running\n\tpid = 100\n}\n'
    ;;
  "simctl spawn $TIME_ZONE_BOOTED_DEVICE launchctl setenv TZ Asia/Tokyo")
    printf 'set %s\n' "$TIME_ZONE_BOOTED_DEVICE" > "$TIME_ZONE_DEVICE_WRITE"
    ;;
  *)
    printf 'Unexpected xcrun arguments: %s\n' "$*" >&2
    exit 1
    ;;
esac
