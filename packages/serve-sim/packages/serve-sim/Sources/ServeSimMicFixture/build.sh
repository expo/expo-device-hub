#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/mic-fixture}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
APP="$OUT_DIR/ServeSimMicFixture.app"

rm -rf "$APP"
mkdir -p "$APP"

xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -fobjc-arc \
    -O2 \
    -Wall -Wextra -Werror -Wconversion -Wshadow -Wno-unused-parameter \
    -framework UIKit -framework Foundation -framework AVFoundation -framework AudioToolbox -framework Accelerate -framework CoreGraphics \
    -o "$APP/ServeSimMicFixture" \
    "$HERE/serve-sim-mic-fixture.m"

cp "$HERE/Info.plist" "$APP/Info.plist"
codesign --force --sign - --timestamp=none "$APP" >/dev/null

echo "$APP"
