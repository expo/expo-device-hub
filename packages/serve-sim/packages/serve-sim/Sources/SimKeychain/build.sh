#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/simkc}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
DYLIB="$OUT_DIR/libSimKeychain.dylib"
STARTUP_DYLIB="$OUT_DIR/libSimKeychainStartup.dylib"

# The capability loader dlopens this inside the app, so it runs with the app's
# keychain entitlements and may link Foundation and Security.
xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -dynamiclib \
    -fobjc-arc \
    -O2 \
    -Wall -Wextra -Werror -Wshadow \
    -framework Foundation \
    -framework Security \
    -install_name "@rpath/libSimKeychain.dylib" \
    -o "$DYLIB" \
    "$HERE/sim-keychain.m"

echo "Built: $DYLIB"
file "$DYLIB"

# Startup shim inserted device-wide via DYLD_INSERT_LIBRARIES; must link only libSystem.
xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -dynamiclib \
    -O2 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -Wl,-U,_serve_sim_startup \
    -install_name "@rpath/libSimKeychainStartup.dylib" \
    -o "$STARTUP_DYLIB" \
    "$HERE/sim-keychain-startup.c"

echo "Built: $STARTUP_DYLIB"
file "$STARTUP_DYLIB"

LINKED="$(otool -L "$STARTUP_DYLIB" | awk '/^\t/ {print $1}')"
if echo "$LINKED" | grep -v -e '^@rpath/libSimKeychainStartup\.dylib$' -e '^/usr/lib/libSystem\.B\.dylib$'; then
  echo "Startup keychain shim must link only libSystem" >&2
  exit 1
fi
