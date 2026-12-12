#!/bin/bash
# Compiles serve-sim-audio-tap's sources, without its main.swift, together with
# tests/main.swift and runs them. Needs no simulator and no macOS permission.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/.."
OUT_DIR="$(mktemp -d)"
BIN="$OUT_DIR/audio-tap-tests"
cleanup() {
  rm -f "$BIN"
  rmdir "$OUT_DIR"
}
trap cleanup EXIT

SOURCES=()
for file in "$SRC"/*.swift; do
  [ "$(basename "$file")" = main.swift ] || SOURCES+=("$file")
done

xcrun --sdk macosx swiftc \
    -target arm64-apple-macos14.2 \
    -swift-version 5 \
    -Onone \
    -import-objc-header "$SRC/atomics.h" \
    -o "$BIN" \
    "${SOURCES[@]}" "$HERE/main.swift"

"$BIN"
