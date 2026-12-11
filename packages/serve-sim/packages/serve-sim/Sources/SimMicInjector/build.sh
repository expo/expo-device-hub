#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$HERE/../../dist/simmic}"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
DYLIB="$OUT_DIR/libSimMicInjector.dylib"

# The hooked CoreAudio HAL functions are weak flat-namespace imports, resolved
# at run time, so the dylib links no framework. dyld's __interpose section in
# simmic-hal.c replaces them; nothing patches GOT slots or stubs.
HAL_FUNCTIONS=(
  AudioObjectGetPropertyData
  AudioObjectGetPropertyDataSize
  AudioObjectHasProperty
  AudioObjectIsPropertySettable
  AudioObjectSetPropertyData
  AudioObjectAddPropertyListener
  AudioObjectRemovePropertyListener
  AudioDeviceCreateIOProcID
  AudioDeviceCreateIOProcIDWithBlock
  AudioDeviceDestroyIOProcID
  AudioDeviceStart
  AudioDeviceStop
)
UNDEFINED=(-Wl,-U,_serve_sim_startup)
for f in "${HAL_FUNCTIONS[@]}"; do
  UNDEFINED+=("-Wl,-U,_$f")
done

# Apple silicon simulators run arm64 processes; no Intel slice is shipped.
# Only simmic_get_hook_health is exported (for test fixtures, via dlsym).
xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -dynamiclib \
    -O2 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    "${UNDEFINED[@]}" \
    -Wl,-exported_symbol,_simmic_get_hook_health \
    -install_name "@rpath/libSimMicInjector.dylib" \
    -o "$DYLIB" \
    "$HERE/simmic-main.c" \
    "$HERE/simmic-hal.c" \
    "$HERE/simmic-source.c"

echo "Built: $DYLIB"
file "$DYLIB"

# Startup capabilities must link only libSystem (LLP 0007).
LINKED="$(otool -L "$DYLIB" | awk '/^\t/ {print $1}' | sort -u)"
UNEXPECTED="$(echo "$LINKED" | grep -v -e '^@rpath/libSimMicInjector\.dylib$' -e '^/usr/lib/libSystem\.B\.dylib$' || true)"
if [ -n "$UNEXPECTED" ]; then
  echo "SimMicInjector must link only libSystem; it also links:" >&2
  echo "$UNEXPECTED" >&2
  exit 1
fi
