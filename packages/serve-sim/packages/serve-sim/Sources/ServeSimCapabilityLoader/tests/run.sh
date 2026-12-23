#!/bin/bash
# Compiles and runs the capability loader parsing tests on the host, then runs clang's
# static analyzer over the shipped source. The dylib itself is built for the
# simulator; this builds the same code for the host so it can be exercised
# without a device.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$(mktemp -d)"
trap 'rm -rf "$OUT_DIR"' EXIT

xcrun clang -dynamiclib -O1 -Wall -Wextra -Werror \
    -o "$OUT_DIR/libServeSimHostProbe.dylib" \
    "$HERE/host-probe.c"

xcrun clang \
    -std=c11 \
    -g -O1 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -fsanitize=address,undefined \
    -fno-omit-frame-pointer \
    -fno-sanitize-recover=all \
    -DSERVE_SIM_TEST_DYLIB="\"$OUT_DIR/libServeSimHostProbe.dylib\"" \
    -o "$OUT_DIR/capability-loader-test" \
    "$HERE/capability-loader-test.c"

"$OUT_DIR/capability-loader-test"

xcrun clang \
    -std=c11 -g -O1 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all \
    -o "$OUT_DIR/significant-time-change-test" \
    "$HERE/significant-time-change-test.c"

"$OUT_DIR/significant-time-change-test"

xcrun clang \
    -g -O1 -fobjc-arc \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all \
    -framework Foundation \
    -o "$OUT_DIR/time-zone-capability-test" \
    "$HERE/../../ServeSimTimeZone/tests/time-zone-capability-test.m"

# Without a zone file in the environment, the constructor of the included dylib stays inert.
env -u SERVE_SIM_TIME_ZONE_FILE "$OUT_DIR/time-zone-capability-test"

xcrun clang \
    -std=c11 -g -O1 \
    -Wall -Wextra -Werror -Wconversion -Wshadow \
    -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all \
    -Wl,-U,_serve_sim_startup \
    -o "$OUT_DIR/clock-capability-test" \
    "$HERE/../../ServeSimClock/tests/clock-capability-test.c"

"$OUT_DIR/clock-capability-test"

# clang --analyze exits 0 even when it reports, and -Werror does not change that,
# so the findings themselves are the signal.
ANALYSIS="$OUT_DIR/analysis.txt"
if ! xcrun clang \
    --analyze \
    -Xclang -analyzer-output=text \
    -std=c11 \
    -Wall -Wextra -Wconversion -Wshadow \
    -o "$OUT_DIR/analysis" \
    "$HERE/../serve-sim-capability-loader.c" > "$ANALYSIS" 2>&1; then
  cat "$ANALYSIS"
  echo "clang analyzer failed" >&2
  exit 1
fi

if [ -s "$ANALYSIS" ]; then
  echo "analyzer findings:"
  cat "$ANALYSIS"
  exit 1
fi

echo "analyzer clean"
