#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
bash "$HERE/ServeSimProbe/build.sh"
bash "$HERE/ServeSimLaunchFixture/build.sh"
bash "$HERE/ServeSimCrashFixture/build.sh"
bash "$HERE/ServeSimAudioFixture/build.sh"
bash "$HERE/SimPasteboardFixture/build.sh"
bash "$HERE/SimNetProbe/build.sh"
bash "$HERE/ServeSimNetworkRequestFixture/build.sh"
bash "$HERE/SimPermissionsFixture/build.sh"
