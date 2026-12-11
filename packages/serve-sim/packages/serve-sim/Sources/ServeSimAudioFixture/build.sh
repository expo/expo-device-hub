#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# Test fixture only: package.json lists the dist/simaudio files one by one, so npm leaves it out.
APP="${1:-$HERE/../../dist/simaudio}/ServeSimAudioFixture.app"
mkdir -p "$APP"
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
xcrun --sdk iphonesimulator swiftc -target arm64-apple-ios15.0-simulator -sdk "$SDK" \
  -parse-as-library -O "$HERE/main.swift" -o "$APP/ServeSimAudioFixture"
cp "$HERE/Info.plist" "$APP/Info.plist"
codesign --force --sign - "$APP"
echo "$APP"
