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

# SIMMIC_DIAGNOSTICS=1 makes a diagnostic build, which also reads SIMMIC_DIRECT
# and SIMMIC_SOURCE=tone (simmic-main.c). Never release one: those go around
# the loader's scope check and the helper's source rules (LLP 0007, LLP 0026).
DIAGNOSTICS="${SIMMIC_DIAGNOSTICS:-0}"
if [ "$DIAGNOSTICS" != "0" ] && [ "$DIAGNOSTICS" != "1" ]; then
  echo "SIMMIC_DIAGNOSTICS must be 0 or 1, not '$DIAGNOSTICS'" >&2
  exit 1
fi

# Apple silicon simulators run arm64 processes; no Intel slice is shipped.
# Only simmic_get_hook_health is exported (for test fixtures, via dlsym).
xcrun --sdk iphonesimulator clang \
    -arch arm64 \
    -mios-simulator-version-min=15.0 \
    -isysroot "$SDK" \
    -dynamiclib \
    -O2 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    "-DSIMMIC_DIAGNOSTICS=$DIAGNOSTICS" \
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

# The release dylib must not read the diagnostic overrides.
DIAGNOSTIC_ENV="$(strings -a "$DYLIB" | grep -E '^SIMMIC_(DIRECT|SOURCE|TONE_HZ)$' || true)"
if [ "$DIAGNOSTICS" = "1" ]; then
  echo "DIAGNOSTIC BUILD (SIMMIC_DIRECT, SIMMIC_SOURCE=tone): do not release $DYLIB" >&2
elif [ -n "$DIAGNOSTIC_ENV" ]; then
  echo "The release SimMicInjector must not read diagnostic overrides; it has:" >&2
  echo "$DIAGNOSTIC_ENV" >&2
  exit 1
fi
