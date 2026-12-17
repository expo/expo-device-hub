#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/mic-fixture}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
APP="$OUT_DIR/ServeSimMicFixture.app"

# Remove only the files that this script writes, so a wrong output folder
# never loses a tree. Remove a symbolic link first, so the build never writes
# through it into another bundle.
if [ -L "$APP" ]; then rm -f "$APP"; fi
if [ -L "$APP/_CodeSignature" ]; then rm -f "$APP/_CodeSignature"; fi
rm -f "$APP/ServeSimMicFixture" "$APP/Info.plist" "$APP/_CodeSignature/CodeResources"
if [ -d "$APP/_CodeSignature" ]; then rmdir "$APP/_CodeSignature"; fi
mkdir -p "$APP"

xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -fobjc-arc \
    -O2 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -framework UIKit -framework Foundation -framework AVFoundation -framework AudioToolbox -framework Accelerate \
    -o "$APP/ServeSimMicFixture" \
    "$HERE/serve-sim-mic-fixture.m"

cp "$HERE/Info.plist" "$APP/Info.plist"
codesign --force --sign - --timestamp=none "$APP" >/dev/null

echo "$APP"
