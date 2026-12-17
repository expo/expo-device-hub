#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/simmic}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk macosx --show-sdk-path)"
BIN="$OUT_DIR/serve-sim-mic-helper"

# SIMMIC_HELPER_TEST_HOOKS=1 makes a test build. Its hooks make a step slow when a file name or
# an environment variable asks for it (main.m), so a test can put a second request inside that
# step. Never release one.
TEST_HOOKS="${SIMMIC_HELPER_TEST_HOOKS:-0}"
if [ "$TEST_HOOKS" != "0" ] && [ "$TEST_HOOKS" != "1" ]; then
  echo "SIMMIC_HELPER_TEST_HOOKS must be 0 or 1, not '$TEST_HOOKS'" >&2
  exit 1
fi

xcrun --sdk macosx clang \
    -arch arm64 \
    -mmacosx-version-min=14.0 \
    -isysroot "$SDK" \
    -fobjc-arc -fmodules \
    -Wall -Wextra -Werror -Wno-unused-parameter \
    "-DSIMMIC_HELPER_TEST_HOOKS=$TEST_HOOKS" \
    -framework Foundation \
    -framework AVFoundation \
    -O2 \
    -o "$BIN" \
    "$HERE/main.m"

# A release build must not contain the test hooks.
if [ "$TEST_HOOKS" = "0" ] &&
    strings -a "$BIN" | grep -q -E 'prep-delay|worker-stall|decode-stall|SIMMIC_TEST_'; then
  echo "error: the release helper contains test hooks" >&2
  rm -f "$BIN"
  exit 1
fi

codesign -s - --force --timestamp=none "$BIN"

echo "Built: $BIN"
file "$BIN"
