# Device Hub client UI E2E

This suite mounts the existing `src/Dashboard.tsx`, its shared UI components and
the built `@expo/hub-client`. It uses real browser WebRTC/WebSockets, real
serve-sim, and the existing native `ServeSimLaunchFixture` to prove input reaches
UIKit. The fixture serves one pinned device through Hub's discovery protocol;
vendored serve-sim URLs use the production client URL adapter.
The native fixture records software-keyboard appearance so shifted typing waits
for UIKit readiness as well as WebSocket admission.

It covers advancing H264 video, native keyboard/shifted characters, refused and
delayed admission recovery, gesture cancellation on blur, pooled native controls
and subscription reconnects after both a close and a silent OPEN connection, and
video/input recovery after a backend restart. The blur assertion has a negative
regression test that injects stale movement during the native end wait.

## Run

Install dependencies and build the client/UI packages:

```sh
bun install --frozen-lockfile
bun run --filter '@expo/hub-client' build
bun run --filter '@expo/hub-components' build
```

Build serve-sim and its existing native fixture on macOS with Xcode:

```sh
cd packages/serve-sim/packages/serve-sim
bun run build.ts
bash Sources/ServeSimLaunchFixture/build.sh
```

From the repository root, point the suite at a dedicated Simulator you created
and booted for this run:

```sh
HUB_E2E_UDID=<owned-booted-udid> bun run --filter expo-device-hub test:e2e:client
```

The default runner opens isolated headless Chrome. Set `HUB_E2E_BROWSER` to its
executable when it is not at the default macOS path. To use the collaborative
browser instead, run with `--interactive` and open the printed URL. The same
browser scenarios run automatically; there are no manual assertion steps. The first page claims
scenario ownership before mounting the Dashboard. The printed URL carries a per-run
bootstrap key in its fragment; the page removes it from the address bar before
claiming ownership. The key is not served in HTML or included in wire evidence.
The claim requires this key; fault controls and result submission require the
claimed run ID. Unclaimed requests cannot launch or restart the fixture. Duplicate runner pages show a static
rejection without opening device/control sockets, running faults or submitting results.
Restart the CLI for a new run.

```sh
cd packages/expo-device-hub
HUB_E2E_UDID=<owned-booted-udid> bun run test:e2e:client --interactive
```

Missing device, native build or browser prerequisites fail the run. This is an
explicit macOS/native lane; ordinary `bun test` does not run or silently skip it.
The runner uses free loopback ports, a private serve-sim state directory and an
isolated browser profile. It stops only its own server/browser and leaves the
caller-owned Simulator booted.

The printed evidence directory retains `verification.json`, `native-fixture.tsv`,
`wire.json`, `backend.log` and the dashboard bundle. Headless runs also save
`dashboard.png`; collaborative runs can record the same UI using the preview.
Subscription recovery requires fresh native sample timestamps to reach all three rendered Activity charts; upstream traffic alone cannot pass. Negative harness tests reject unavailable, stale and paused charts and samples from the retired connection.

Wire evidence omits tokens and typed text; native fixture text is test input only.

Check the harness with:

```sh
cd packages/expo-device-hub
bun run typecheck:e2e:client
../@expo/hub-client/node_modules/.bin/oxlint scripts/e2e
../@expo/hub-client/node_modules/.bin/oxfmt --check scripts/e2e
```

## Boundaries

The entry mounts the production dashboard with Bun and the same Tailwind plugin;
it does not exercise Expo's exported shell or Hub's real host discovery server.
DOM keyboard/pointer events are dispatched through production React handlers.
Shifted typing includes Shift down/up, matching the desktop event sequence;
OS focus/trusted-event delivery needs separate browser interaction coverage.
The pause/resume case dispatches `visibilitychange` while the page stays visible;
it proves the visibility handler resumes the same peer, not a real background cycle.
The proxy deliberately faults input/control connections. It does not replace
WebRTC, fabricate decoded frames, or stub native input results.

Full token-gated session replacement, decoder stalls with continuing RTP,
Safari/iPad and Android remain separate acceptance work. A complete middleware
restart can change its authentication identity; the restart case currently proves
video/input recovery, while subscription recovery is checked on a dropped control
connection and a silent OPEN channel with the same middleware identity.

## Audio version skew (LLP 0032)

`audio-skew.ts` runs the real `useWebRtcStream` in headless Chrome against a real
serve-sim (`HUB_E2E_UDID`) and/or a real serve-emu (`HUB_E2E_EMULATOR_SERIAL`) from
this checkout. The browser always offers a recvonly audio m-line. A server that sends
no audio must still deliver video, and the browser must never report a device audio
track. Set one or both variables to devices you booted; the suite never boots one.
It fails on purpose once the servers of this checkout send audio: then run it against a
build from before the audio layers. It stops serve-sim with `serve-sim --kill`, never
with SIGKILL.

```sh
HUB_E2E_UDID=<owned-booted-udid> HUB_E2E_EMULATOR_SERIAL=<owned-emulator-serial> \
  bun run --filter expo-device-hub test:e2e:audio-skew
```

The iOS run needs the serve-sim build above. The Android run starts serve-emu from
source with `bun`.

## Audio playback (LLP 0032)

`audio-playback.ts` runs the real `useWebRtcStream`, `DeviceScreen`, `useDeviceAudio` and
`AudioControls` in headless Chrome with the autoplay rule that needs a user gesture. A sender
tab on another origin stands in for a server that sends a tone and video. Real mouse clicks
check that the controls start muted with no path to the speakers, show the "playing sound"
sign, unmute in the click, play again without a click when the browser suspends or closes
the audio context, remember the volume but not the unmute, send no touch to the device, and
stay hidden when the answer accepts audio but no audio arrives. It needs Chrome
and no device.

```sh
bun run --filter expo-device-hub test:e2e:audio-playback
```
