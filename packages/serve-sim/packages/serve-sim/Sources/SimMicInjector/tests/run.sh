#!/bin/bash
# Compiles and runs the SimMicInjector tests on the host, with the address and
# undefined-behavior sanitizers. The dylib itself is built for the Simulator;
# this builds the same code for the host so it runs without a device. Then it
# builds the real dylib both ways and checks which one reads the diagnostic
# overrides.
#
# Usage: run.sh [source-dir]
#   source-dir  the sources to test, in place of this checkout's (to run the
#               tests against another revision). The tests stay these.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${1:-$HERE/..}"
SRC="$(cd "$SRC" && pwd)"
OUT_DIR="$(mktemp -d)"
BINARIES=(source-test source-test-diagnostic hal-test main-test main-test-diagnostic)
cleanup() {
  for name in "${BINARIES[@]}"; do rm -f "$OUT_DIR/$name"; done
  for kind in release diagnostic; do
    rm -f "$OUT_DIR/$kind/libSimMicInjector.dylib"
    [ ! -d "$OUT_DIR/$kind" ] || rmdir "$OUT_DIR/$kind"
  done
  rmdir "$OUT_DIR"
}
trap cleanup EXIT

FAILED=0
compile() {
  local out="$1"
  shift
  xcrun clang \
      -O1 \
      -Wall -Wextra -Werror -Wconversion -Wshadow \
      -fsanitize=address,undefined \
      -fno-omit-frame-pointer \
      -fno-sanitize-recover=all \
      -I "$SRC" \
      -o "$OUT_DIR/$out" \
      "$@"
}
# check <binary> <scenario> [args...]
check() {
  local binary="$1"
  shift
  if "$OUT_DIR/$binary" "$@"; then
    echo "PASS $binary $*"
  else
    echo "FAIL $binary $*"
    FAILED=1
  fi
}

# Each test includes the source file it tests through -I, so SRC selects it.
compile source-test "$HERE/simmic-source-test.c"
compile source-test-diagnostic -DSIMMIC_DIAGNOSTICS=1 "$HERE/simmic-source-test.c"
compile hal-test "$HERE/simmic-hal-test.c"
compile main-test -Wl,-U,_serve_sim_startup "$HERE/simmic-main-test.c" "$SRC/simmic-main.c"
compile main-test-diagnostic -DSIMMIC_DIAGNOSTICS=1 -Wl,-U,_serve_sim_startup \
    "$HERE/simmic-main-test.c" "$SRC/simmic-main.c"

for frames in 1024 2048; do
  for ms in 75 78 80; do
    check source-test short-clip "$ms" "$frames"
    check source-test short-clip-two-parts "$ms" "$frames"
  done
  check source-test window-covers-writer "$frames"
  check source-test late-reader-joins-live "$frames"
  check source-test restart-same-stream-joins-live "$frames"
  check source-test restart-new-stream-catches-up "$frames"
done
for frames in 512 1024 4096; do
  check source-test late-writes-keep-file "$frames" 48000
  check source-test late-writes-stream-joins-live "$frames"
done
for frames in 512 1024; do
  check source-test late-writes-keep-file "$frames" 44100
done
check source-test idle-ring-replaced
check source-test idle-ring-replaced-same-pid
check source-test idle-ring-kept
check source-test zeroed-magic-is-lost
check source-test active-stale-ring-replaced
check source-test tone-env
check source-test-diagnostic tone-env

check hal-test device-stop
check hal-test usage-refused
check hal-test usage-malformed
check hal-test many-ioprocs

SIMMIC_DIRECT=1 check main-test direct-env
SIMMIC_DIRECT=1 check main-test-diagnostic direct-env

# The real dylib. build.sh fails a release build that reads a diagnostic
# override; a diagnostic build must still have them.
has_override() {
  strings -a "$1" | grep -q -E '^SIMMIC_(DIRECT|SOURCE|TONE_HZ)$'
}
if bash "$SRC/build.sh" "$OUT_DIR/release" > /dev/null &&
    ! has_override "$OUT_DIR/release/libSimMicInjector.dylib"; then
  echo "PASS release dylib has no diagnostic overrides"
else
  echo "FAIL release dylib has no diagnostic overrides"
  FAILED=1
fi
if SIMMIC_DIAGNOSTICS=1 bash "$SRC/build.sh" "$OUT_DIR/diagnostic" > /dev/null 2>&1 &&
    has_override "$OUT_DIR/diagnostic/libSimMicInjector.dylib"; then
  echo "PASS diagnostic dylib has the diagnostic overrides"
else
  echo "FAIL diagnostic dylib has the diagnostic overrides"
  FAILED=1
fi

if [ "$FAILED" -ne 0 ]; then
  echo "SimMicInjector tests failed" >&2
  exit 1
fi
echo "SimMicInjector tests passed"
