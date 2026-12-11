#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/simmic}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk macosx --show-sdk-path)"
BIN="$OUT_DIR/serve-sim-mic-helper"

xcrun --sdk macosx clang \
    -arch arm64 \
    -mmacosx-version-min=14.0 \
    -isysroot "$SDK" \
    -fobjc-arc -fmodules \
    -Wall -Wextra -Werror -Wno-unused-parameter \
    -framework Foundation \
    -framework AVFoundation \
    -O2 \
    -o "$BIN" \
    "$HERE/main.m"

codesign -s - --force --timestamp=none "$BIN"

echo "Built: $BIN"
file "$BIN"
