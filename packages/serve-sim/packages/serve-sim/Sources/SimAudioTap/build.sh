#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/simaudio}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk macosx --show-sdk-path)"
BIN="$OUT_DIR/serve-sim-audio-tap"

# Core Audio process taps (CATapDescription) need macOS 14.2.
# The Info.plist gives the permission prompt a bundle identifier and a reason.
xcrun --sdk macosx swiftc \
    -target arm64-apple-macos14.2 \
    -sdk "$SDK" \
    -swift-version 5 \
    -O \
    -import-objc-header "$HERE/atomics.h" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist" \
    -o "$BIN" \
    "$HERE"/*.swift

codesign -s - -f "$BIN"

echo "Built: $BIN"
