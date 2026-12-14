# serve-sim

The `npx serve` of Apple Simulators.

Host your simulator for use with Agent tools like Codex, Cursor, or Claude Desktop — locally, over your LAN, or host on a remote mac and tunnel anywhere.

```sh
npx @expo/serve-sim
# → Preview at http://localhost:3200
```

https://github.com/user-attachments/assets/fbf890f4-c8c7-4684-82be-d677b8a188f8

`serve-sim` captures the simulator's IOSurface through an in-process Swift addon, exposes it over HTTP or WebRTC, and serves a React preview UI with simulator input. It works with any booted iOS Simulator — no Xcode plugin and no instrumentation in your app.

## Features

- Low-latency SimulatorKit capture with a 60 Hz IOSurface seed poll and configurable WebRTC cadence.
- Swipe from the bottom to go home.
- gestures like pinch to zoom by holding the option key.
- Simulator logs live in the Logs drawer in the preview, and `serve-sim` also
  serves them at `/.sim/logs` for tools that send the session bearer token.
  Forwarding this high-volume stream to the browser console is opt in: append
  `?logs=1` to the preview URL.
- Recent simulator actions are available in the browser tools panel and `serve-sim event-log`.
- Drag and drop videos and images to add them to the simulator device.
- Keyboard commands and hot keys are forwarded to the simulator, including CMD+SHIFT+H to go home.
- Apple Watch, iPad, and iOS support.
- Network capture: decrypt and inspect a simulator's HTTPS traffic (see [Network capture](#network-capture)).

## Log scopes

`/logs` (or the middleware's `/.sim/logs`) keeps its all-process default.
Pass `scope=user-apps` to receive only unified-log records whose emitting
executable lives in an installed app container, including app extensions.
This includes background and subsequently installed apps, not just the foreground
app. System messages merely mentioning an app are excluded.

The filter applies to SSE, snapshots, and replay. The response header
`X-Serve-Sim-Log-Scope` acknowledges the selected scope; callers requiring app-only
logs should check it because older servers may ignore the parameter.
Replay cursors belong to a device, scope, and server lifetime. Do not reuse an
all-process cursor for a user-app stream. Each scope has a separate bounded
buffer and log-stream process, started on demand and stopped when idle.
This does not capture logs from before collection started or replace crash reports.

## Why?

Hosted simulators can be hard to test, `serve-sim` enables you to test the hosted infra locally first for faster iteration. When you're ready to host a simulator remotely, simply tunnel the served URL and users can interact with the simulator as if it were running locally on their device.

I develop the Expo framework, but this tool is completely agnostic to React Native and can be used for any iOS interaction you need.

## Install

Requires an Apple silicon (`arm64`) Mac with Xcode command line tools (`xcrun simctl`) and a [maintained Node.js LTS release](https://nodejs.org/en/about/previous-releases) (currently Node 20+). Older or end-of-life Node versions are not supported. `bun` is **not** required to run the CLI. Camera injection uses a host-side helper built for macOS 14+.

The bundled native addon, simulator tools, and host helpers are arm64-only.

The iPhone Duo simulator supports touch input, scrolling, and touch gestures on both the folded cover screen and the half-open or fully open inner screen. Frames and input follow the active display and its orientation; an app can still restrict its supported orientations.

Three shortcuts below the phone select Fully folded, Partially open, and Fully open.
At the top of Simulator settings in the Tools sidebar, the Fold pose dropdown
adds Laptop and Tent. The next rows provide a live 0–180° hinge slider with
decimal angle input and Table Mode, using the same controls as other settings.
Partially open uses Book: it and Laptop use a 90° hinge angle with different
physical orientations; Tent uses 80°.
Duo defaults to 3D using Apple's model from the host's Xcode installation,
with live displays and smooth folding, unfolding, and pose transitions.
Display pixels stay attached to their
physical panels as the model moves. Closed and Open face the viewer directly,
with the open model following the screen's portrait or landscape layout. Laptop
rests level and Tent presents the outside cover screen. The original `V68.usdz`
is loaded locally, without bundling Apple's model or downloading it. The view
respects the browser's reduced-motion preference. **Simulator → Preview mode**
switches between 2D and 3D; AX inspection also uses the flat view. See [hinge controls and display
selection](https://github.com/expo/expo-device-hub/blob/main/llp/0004-serve-sim-hinge-controls.explainer.md) for Device Hub's hidden
controls and the simulator APIs behind them.

## CLI

```
serve-sim [device...]                 Start preview server (default: localhost:3200)
serve-sim --no-preview [device...]    Stream in foreground without a preview server
serve-sim --disable-share [device...] Hide only the preview's Share button
serve-sim gesture '<json>' [-d udid]  Send a touch gesture
serve-sim button [name] [-d udid]     Send a button press (default: home)
serve-sim type <text> [-d udid]       Type text via the simulator keyboard
                                      (US keyboard only; also --stdin / --file <path>)
serve-sim rotate <orientation> [-d udid]
                                      portrait | portrait_upside_down |
                                      landscape_left | landscape_right
serve-sim hinge <fold|half|unfold|degrees> [-d udid]
                                      Set the hinge angle (0° folded, 180° unfolded)
serve-sim ca-debug <option> <on|off> [-d udid]
                                      Toggle a CoreAnimation debug flag
                                      (blended|copies|misaligned|offscreen|slow-animations)
serve-sim memory-warning [-d udid]    Simulate a memory warning
serve-sim software-keyboard [-d udid] Show or hide the on-screen keyboard
serve-sim event-log [-d udid]         Show recent simulator events
serve-sim capture har -o <path> [-d udid]
                                      Follow a live capture into HAR + JSON files
serve-sim keychain set <bundle-id> [key=value...] [--from-file <path|->] [--relaunch]
                                      Write values the app reads from its keychain
serve-sim keychain delete <bundle-id> <key...> [--relaunch]
                                      Delete keychain values
serve-sim keychain list <bundle-id>   List stored keys (never values)

serve-sim camera enable [-d udid] [source-options]
                                      Enable the camera for all apps without restarting them
serve-sim camera switch <placeholder|webcam|file> [arg] [-d udid]
                                      Hot-swap the running helper's source (no relaunch)
serve-sim camera mirror <auto|on|off> [-d udid]
                                      Hot-swap preview-layer mirror mode
serve-sim camera status [-d udid]     Print helper state as JSON ({alive, source, ...})
serve-sim camera --list-webcams       List host camera devices
serve-sim camera disable [-d udid]
                                      Stop the feed; apps keep the camera and see an interrupted session

Options:
  -p, --port <port>   Starting port (preview default: 3200; helper default: 3100)
      --detach        Spawn server and exit (daemon mode)
  -q, --quiet         JSON-only output
      --no-preview    Skip the web UI; stream in foreground only
      --network-capture
                      Record HTTP(S) for selected devices, including already booted ones
                      (requires mitmproxy; see Network capture below)
      --network-capture-proxy <url>
                      Forward captured traffic through an HTTP proxy (default: direct)
      --network-capture-field <field>
                      What to keep beyond metadata: header | query |
                      request-body | response-body (repeatable or
                      comma-separated; default: none)
      --codec <codec> HTTP stream codec: 'auto', 'h264', or 'mjpeg'
      --transport <http|webrtc>
                      Stream transport (default: http)
      --webrtc-codec <vp8|vp9|h264>
                      WebRTC video codec (default: h264)
      --stun-url <url[,url...]>
                      STUN URL(s) for WebRTC ICE
      --turn-url <url[,url...]>
                      TURN URL(s) for WebRTC ICE
      --turn-username <username>
                      TURN username
      --turn-credential <credential>
                      TURN credential
      --mjpeg-fps <fps>
                      MJPEG frame rate (1-120)
      --mjpeg-quality <quality>
                      MJPEG quality (0.05-1)
      --max-dimension <pixels>
                      Maximum captured width or height; 0 keeps native resolution
      --video-bitrate <bits-per-second>
                      H.264/WebRTC target bitrate
      --video-fps <fps>
                      H.264/WebRTC frame rate (1-140)
      --install-app-path <path>
                      Install a local .app after boot, before any requested launch
      --launch-app-identifier <id>
                      Bundle identifier of the app to launch once the
                      simulator boots
      --launch-arg <arg>
                      Argument passed to the app when it launches (repeatable)
      --open-url <url>
                      URL to open in the app after it launches
      --enable <capability>
                      Turn on a capability that is off by default (repeatable)
      --disable <capability>
                      Turn off a capability that is on by default (repeatable).
                      Capabilities: clipboard (on), networkCapture (off)
      --list [device] List running streams
      --kill [device] Kill running stream(s)

Camera options (used with `serve-sim camera enable`):
  -f, --file <path>          Image or video file (kind auto-detected from
                             extension/magic bytes; videos loop at native FPS)
      --webcam [name]        Live host webcam (defaults to the built-in
                             front camera when [name] is omitted)
      --mirror [on|off|auto] Override preview-layer mirroring (default: auto =
                             front mirrored, back not). Data-output buffers
                             are never auto-mirrored, matching AVF defaults.
      --no-mirror            Shortcut for --mirror off
      --build                Rebuild the dylib + helper from source
```

WebRTC uses HTTP for SDP signaling and RTP for video. Simulator input and screen
metadata continue over the existing helper WebSocket. ICE prefers a direct UDP
path when one is reachable, even if the page was loaded through a tunnel URL;
TURN is used as a fallback when direct/STUN candidates fail.
Starting with `--transport webrtc` locks the preview to WebRTC for the lifetime
of the server. The UI exposes only WebRTC codec and encoder controls, the
settings API rejects HTTP-only controls, and the MJPEG/AVCC endpoints return
`409 stream_transport_locked` instead of opening tunneled screen streams.
While a peer is connected, one publisher sends each new frame when it arrives,
up to 1.5 times the configured `--video-fps`, and repeats the latest frame at
`--video-fps` while the screen does not change. SimulatorKit change
callbacks are supplemented by a 60 Hz IOSurface seed poll; that poll is a
fallback cadence, not a capture FPS ceiling. The libwebrtc
source adapter uses a 1,000 FPS safety ceiling and the RTP sender has no separate
FPS cap, so neither can phase-collide with the publisher cadence.
Multiple WebRTC viewers can use the same simulator simultaneously. They share
one SimulatorKit capture source and, for H.264, one shared VideoToolbox encoder.
Each viewer retains its own peer connection, congestion controller, RTP stream,
and helper WebSocket. VP8 fallback keeps per-peer encoders. HTTP streams
continue to support multiple viewers as well.

See [WebRTC architecture](https://github.com/expo/expo-device-hub/blob/main/llp/0002-serve-sim-webrtc-architecture.explainer.md) for signaling and
control, and [Video pipeline and recording](https://github.com/expo/expo-device-hub/blob/main/llp/0001-serve-sim-video-pipeline.explainer.md) for capture,
scaling, hardware encoding, the recording contract, and measured limits.

See [API](https://github.com/expo/expo-device-hub/blob/main/llp/0003-serve-sim-http-api.spec.md) for the HTTP routes, authentication, CORS and the
WebSocket endpoints.

### Recording video

Start serve-sim for the simulator, then run:

```sh
serve-sim record-video --udid <udid> --output <empty-dir>
```

Send SIGINT to finish the recording. The command prints the path to
`session.json`, and the output directory contains `recording.mp4`. Sessions
started with `--require-token` use their bearer token for recording control;
sessions without it need no token.

### Examples

```sh
serve-sim                              # auto-detect booted sim, open preview
serve-sim "iPhone 16 Pro"              # target a specific device
serve-sim --detach                     # start a background helper, return JSON
serve-sim --list                       # show running streams
serve-sim --kill                       # stop all helpers

# Type text into the focused field
serve-sim type "Hello, world!"
echo "from stdin" | serve-sim type --stdin
serve-sim type --file ./snippet.txt

# Camera injection
serve-sim camera enable                            # animated placeholder
serve-sim camera enable --webcam                   # default webcam
serve-sim camera enable --webcam "MacBook Pro Camera"
serve-sim camera enable --file ~/Pictures/face.png # static image
serve-sim camera enable --file ~/Movies/loop.mp4   # looping video

# Hot-swap source on a running helper (no app relaunch)
serve-sim camera switch placeholder
serve-sim camera switch webcam
serve-sim camera switch ~/Movies/loop.mp4                  # auto-detects file kind

# Other helpers
serve-sim camera mirror on
serve-sim camera status                                    # JSON: alive, source, mirror
serve-sim camera --list-webcams
serve-sim camera disable
```

Multiple booted simulators are supported by passing several device names. With no device argument, serve-sim selects an existing stream, a booted simulator, or a default simulator to boot.

Supervisors can probe `GET /healthz` to confirm that the preview server is
listening and `GET /readyz` to wait until the selected simulator and native
capture session are ready. Both endpoints return JSON and disable caching.

### Additional simulator dylibs

Set `SERVE_SIM_ADDITIONAL_DYLIBS` to a colon-separated list of absolute dylib paths:

```sh
SERVE_SIM_ADDITIONAL_DYLIBS=/path/to/egress-guard.dylib serve-sim <udid>
```

Startup rejects relative, missing, or non-file paths before device operations.
Paths retain whitespace. This validates file existence, not library compatibility;
the caller must keep the libraries available for the session.

The libraries are passed into Simulator boot and added alongside the capability
loader for subsequent app launches. To affect processes started during boot, start
with a shut-down simulator. Already-running processes keep their current images.
The boot insert includes serve-sim's loader and inactive capture image so startup
capabilities keep working; capture still needs to be enabled through its controls.
The caller owns these libraries; session teardown preserves their insertion.

### Installing and launching apps

`--launch-app-identifier <bundle-id>` waits for Simulator boot to finish, then launches
an already-installed app before the preview becomes ready. To install a downloaded
build first, also pass `--install-app-path /path/to/Example.app`. The flags are
independent: you can install without launching, or install one app and launch
another already-installed app. Startup fails if boot, installation, launch or
opening the URL fails. Without the install flag, install the app beforehand.

```sh
serve-sim --launch-app-identifier host.exp.Exponent \
  --launch-arg -EXDevMenuIsOnboardingFinished --launch-arg 1 \
  --open-url exp://127.0.0.1:8081
```

`--launch-arg` is repeatable and maps to `simctl launch` process arguments. `--open-url`
runs `simctl openurl` after the app is up, and pre-approves custom URL schemes so the
Simulator does not ask for confirmation. This matters for `exp://` deep links on a headless host.

Launching from `serve-sim` rather than beforehand matters because a second `simctl launch`
on a running app is a no-op: it neither restarts the app nor applies new arguments. Owning
the launch is what lets `serve-sim` attach to the process from the start.

See [session startup](https://github.com/expo/expo-device-hub/blob/main/llp/0011-serve-sim-session-startup.explainer.md)
for the startup order, readiness boundary, and teardown ownership.

### Camera

`serve-sim camera enable` provides a single camera feed to all eligible apps on the simulator. Start a serve-sim session before opening the apps: its lightweight capability loader loads the camera implementation safely inside each app. Enable and Disable never launch or terminate apps and never modify camera permissions.

`serve-sim camera disable` stops the feed. Apps keep their cameras, as on a phone, and each running capture session is interrupted (`AVCaptureSessionWasInterruptedNotification` with reason `AVCaptureSessionInterruptionReasonVideoDeviceInUseByAnotherClient`). Enabling again ends the interruption, and frames resume in the same session. Apps get no device connection or disconnection notifications. Without a serve-sim session, Disable also removes the camera. The capability loader stays armed until the serve-sim session ends.

Source changes (`camera switch`) and mirror changes (`camera mirror`) update the same device-wide feed. A legacy bundle-id argument is accepted for compatibility but does not target or restart that app. `--restart` is rejected. Camera permission APIs retain their real values.

Select **Browser camera** in the preview to use the camera attached to the viewing device, including when serve-sim runs on a remote Mac. Click Enable and allow the browser camera prompt. Disable releases the browser camera and stops the simulator feed, so apps see an interrupted capture session. Closing the tab or losing its connection also stops the feed. Browser capture requires HTTPS or localhost. The host webcam source continues to use a camera attached to the Mac running serve-sim.

The native lifecycle and its validation are described in [the camera design](https://github.com/expo/expo-device-hub/blob/main/llp/0007.001-serve-sim-camera-lifecycle.explainer.md).

Sources:

- **placeholder** — animated programmatic frames (default).
- **file** — image (PNG/JPEG/HEIC/…) or video (mp4/mov/m4v/webm/…). The CLI sniffs the kind from the extension and falls back to magic bytes for files without an extension.
- **webcam** — live `AVCaptureDevice` on the host Mac (built-in, Continuity, external).
- **stream** — JPEG frames from the viewing browser over the authenticated control connection.

### Keychain

Anyone with the preview token can list keys, set values, and delete items from the preview.
Use HTTPS and WSS for remote previews. Pass `--disable keychain` if viewers should not
have this access. Without a token, Controls require a same-origin, loopback-only preview.

`serve-sim keychain set` writes values into an installed app's keychain, so a preview can start
signed in without app code that imports tokens. The default format matches
[`expo-secure-store`](https://docs.expo.dev/versions/latest/sdk/securestore/), so
`SecureStore.getItemAsync("accessToken")` returns the value:

```sh
echo '{"accessToken":"…","refreshToken":"…"}' | serve-sim keychain set com.example.app --from-file - --relaunch
serve-sim keychain list com.example.app
serve-sim keychain delete com.example.app refreshToken
```

- A running app can apply the change immediately. Expo SecureStore sets and Generic password
  or KeychainAccess sets and deletes can wait up to an hour for a closed app to open. Turning off Keychain or stopping the owning session removes unclaimed requests. If several previews share Keychain, use `--relaunch` for a closed app. SecureStore
  deletes and React Native Keychain or KeychainSwift sets and deletes need a reply from the helper.
  Open the app or use `--relaunch` to restart it and wait for the reply.
  Early native launch callbacks can read before the write; an app that caches that read needs
  another restart after acknowledgement.
- `--service` matches SecureStore's `keychainService` option, and `--access-group` its `accessGroup`.
- If several booted iOS Simulators match the command, select one with `-d <udid>`. If a SecureStore
  key's aliases span several access groups, select the intended group before deleting it.
- `--format` writes the layout of another library:
  - `generic-password --service <name>`: plain generic passwords; the key becomes the account.
  - `react-native-keychain [--username <name>]`: the key is the service that
    `getGenericPassword({ service })` reads, and the value is its password. Use the bundle ID for
    the library's default service. A set replaces the service's credential, as the library does.
  - `keychain-access [--service <name>]`: KeychainAccess's `Keychain(service:)`; the key becomes the
    account. Without `--service`, the bundle ID, as `Keychain()` uses. Only non-synchronizable
    items are supported; an existing iCloud-synchronizable item is not replaced.
  - `keychain-swift [--key-prefix <prefix>]`: List shows local string accounts without a service.
    Set and delete clear the matching account across services in the selected access group.
- The app must run in a serve-sim session, with the default `keychain` capability, and must have
  an `application-identifier` entitlement. Xcode and EAS simulator builds have one.
- Biometric-protected items are not supported. Values passed as `key=value` arguments are
  visible to other processes; prefer `--from-file`.

See [keychain](https://github.com/expo/expo-device-hub/blob/main/llp/0033-serve-sim-keychain.explainer.md) for how the write reaches the app.

## Network capture

Decrypts HTTPS from third-party apps on a simulator (local mitmproxy + trusted CA). Apple system apps such as Safari are left unproxied. Certificate-pinned apps will fail while capture is on. Apps already running when capture starts may miss requests or need a relaunch if they keep using existing network sessions.

```sh
# Metadata only (default). Headers and bodies are opt-in.
serve-sim --network-capture

# Include request and/or response bodies
serve-sim --network-capture --network-capture-field header,request-body,response-body

# Optional: follow the live stream into files you keep
serve-sim capture har -o ./capture.har
```

| Flag / command                    | What it does                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--network-capture`               | Start capture on selected devices, including already booted ones                                                                     |
| `--network-capture-proxy <url>`   | Forward captured traffic through one HTTP proxy, optionally with Basic credentials; `none` selects direct                            |
| `--network-capture-field <field>` | Keep `header`, `query`, `request-body`, and/or `response-body` beyond metadata (repeatable or comma-separated). Default: none        |
| `serve-sim capture har -o <path>` | Copy the session's recorded requests, then follow the live stream into a HAR (and JSON next to it). Keeps the newest 10,000 requests |

Use **Enable capture** in the tools panel to start without rebooting. Turning capture off restarts the simulator, so running apps cannot keep using a stopped proxy.

While capturing, the tools panel lists requests. Session files live under `$TMPDIR/serve-sim/capture-<udid>/` and are removed when capture stops. Capture HTTP routes require the preview session Bearer token.

Requires [mitmproxy](https://mitmproxy.org/) on the host. Relaunch apps after enabling so they pick up the proxy. Details on redaction and risks: [Network capture](https://github.com/expo/expo-device-hub/blob/main/llp/0005-serve-sim-network-capture.explainer.md).

Captured requests go direct unless `--network-capture-proxy http://host:port` names an upstream HTTP
proxy. Basic proxy authentication is supported with
`--network-capture-proxy http://user:password@host:port`. Set `none` to send captured traffic direct.
Configured upstreams require the preview server, so `--detach` and `--no-preview` are rejected.
Omitting the option or using `none` remains allowed in those modes.
macOS proxy settings, PAC files, and auto-discovery are not read.

Embedded middleware mounts share one capture runtime and upstream policy per process. Creating a
mount sets that policy for new capture sessions; omitting `networkCaptureProxy` resets it to direct.
Existing sessions keep their upstream until capture is restarted. Use separate processes when
mounts need different proxies.

## Connectors

`serve-sim` can be used with dev servers, browser, and AI editors for more seamless integration.

### Agent Skill

An [Agent Skill](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview) ships in [`skills/serve-sim`](skills/serve-sim) — it teaches AI coding agents (Claude Code, Cursor, Codex CLI, Gemini CLI, and any host implementing the open Agent Skills standard) how to drive a simulator through the CLI: taps, gestures, hardware buttons, rotation, camera injection, and handing the stream off to the host's preview pane.

```sh
bunx add-skill expo/serve-sim
```

See [`skills/serve-sim/README.md`](skills/serve-sim/README.md) for the full capability list.

### Claude Code Desktop

Create a `.claude/launch.json` and define a server:

```json
{
  "version": "0.0.1",
  "configurations": [
    {
      "name": "Apple",
      "runtimeExecutable": "npx",
      "runtimeArgs": ["serve-sim"],
      "port": 3200
    }
  ]
}
```

### Expo

Expo apps don't need to touch `metro.config.js` — the [`expo-device-hub`](https://github.com/expo/expo-device-hub) plugin uses `serve-sim` and sets up the device streaming for you.

```sh
npx expo install expo-device-hub
```

Then run `npx expo start` and open the simulator preview at:

```
http://localhost:8081/_expo/plugins/expo-device-hub
```

No other configuration needed.

## Restrict a session to one simulator

```sh
npx @expo/serve-sim --single-device <simulator-udid>
```

This boots and locks the preview to that exact simulator. The device sidebar
and its toggle are removed. HTTP routes, helper sockets, and control actions
reject other device targets, including `all` and `booted`. The same simulator
can reboot or reconnect without changing the session's device. This option
requires the preview server and cannot be combined with `--detach`, `--orphan`,
`--no-preview`, `--list`, or `--kill`. It can accompany `--adopt` when its UDID
matches the requested job device. The private handoff can select another device
or boot it inside the same server, then applies the restriction before success.

Embedded hosts can set `simMiddleware({ singleDevice: udid })`. This also enables
same-origin helper proxies; forward WebSocket upgrades as described below.
WebKit DevTools is disabled because the bridge cannot reliably associate its
targets with a simulator UDID. The restriction applies to this server's routes;
it does not prevent host tools or separately running servers from using devices.
Path-based `file.readBase64` and `app.infoPlist` actions remain host-scoped within
their existing allowed roots. They can read files belonging to another Simulator;
single-device mode is not a filesystem sandbox.

## Warm a server before a job

```sh
npx @expo/serve-sim <default-udid> <optional-second-udid> --orphan --port 3200 --require-token --transport webrtc
npx @expo/serve-sim <device-udid> --adopt --port 3200 --single-device <device-udid> --require-token --transport webrtc
```

The first device becomes ready before additional devices warm in the background.
Until adoption succeeds, an orphan accepts only health, readiness and authenticated
state probes; preview actions, input and subscriptions wait for its private owner.
Adoption keeps the server PID and port, selects or boots the exact job device, and
waits for its native stream and requested capture/recording setup. A claim stops
future background warmup. A device this process already prepared is handed over after
a bootstatus check; adoption of the first device does not wait for warmup of the others.
Unused devices are unpublished before the handoff and shut down in the background after
their warmup drains, using the same internal device lifecycle as the UI; the session stop
waits for them. A failed claim is consumed and requires stopping that server
before a cold start.

## Control egress for one Simulator

Pass an exact Simulator UDID with `--enable egressGuard` for block mode or
`--disable egressGuard` for pass-through. Both flags enroll the guard for the
life of the boot. Block mode refuses covered new remote connections and
addressed datagrams. Loopback and existing connections stay available.

To adopt a prepared resident session, select that same UDID with `--adopt`
and pass the job's egress flag explicitly. Ending serve-sim leaves enrollment
intact. Shut down the Simulator with its host controls; serve-sim can reclaim
the pinned enrollment after it confirms the boot has ended.

## Embed in your dev server

`@expo/serve-sim/middleware` is a **fetch-style** middleware. `simMiddleware(options)` returns a Web-standard request handler with a `.handleWebSocket` hook, so it mounts in any server that speaks `Request`/`Response` (Bun, Deno, Hono, a Node adapter, …). Run `serve-sim --detach` once to start the streaming helper, then wire the two entry points:

```ts
import { simMiddleware } from "@expo/serve-sim/middleware";

const middleware = simMiddleware({ basePath: "/.sim" });

// `server` is a stand-in for your runtime (Bun.serve, node:http + ws, Deno, …).

// HTTP — run every request through the middleware. It returns a Response for
// serve-sim's own routes (preview at /.sim, state at /.sim/api, SSE logs at
// /.sim/logs), or `undefined` — meaning "not mine", so fall through.
server.onRequest(async (request) => {
  return (await middleware(request)) ?? new Response("Not found", { status: 404 });
});

// WebSocket — the preview client runs execs, simulator settings, and the SSE
// side-channels over one socket at `<basePath>/exec-ws`, with no HTTP fallback.
// On upgrade, hand the request + accepted socket to handleWebSocket; it returns
// true once it owns the socket. `socket` is a `ws`-style WebSocket (Node's `ws`
// works as-is; other runtimes need a small adapter).
server.onUpgrade((request, socket) => {
  if (!middleware.handleWebSocket?.(request, socket)) socket.close();
});
```

The middleware reads the helper's state from `$TMPDIR/serve-sim/` and points the browser at the helper's stream, interaction WebSocket, and WebKit DevTools endpoints. By default those URLs target the helper's own port directly (the helper answers loopback origins), so a plain `app.use(...)` mount works without touching your server's WebSocket handling.

Opening a device sets up its clipboard reader through the capability loader, in the process that mounts the middleware. Set `clipboard: false` to remove that reader instead, or `clipboard: "unmanaged"` to leave it to the serve-sim session that owns the device. Await `middleware.dispose()` when the host server closes, to release the clipboard setup it owns. Clipboard reads never restart an app; an app already running before setup may need an explicit restart.

In the CLI and in the middleware, when `simctl pbpaste` fails, a clipboard read can ask the clipboard reader in the app. Before it asks, it grants that app pasteboard access with `simctl privacy`. A read that fails after the grant also leaves it. The grant stays in the simulator's privacy (TCC) database, also after a reboot. It replaces a Deny that `simctl privacy revoke` stored. While it stays, the app gets no "Allow Paste" prompt. iOS can still show a banner on a read, such as "Safari pasted from serve-sim-pasteboard". To return the app to the prompt, run `xcrun simctl privacy <udid> reset pasteboard <bundle-id>`. A later read through the clipboard reader grants access again. Do not use `revoke`. It stores a Deny, and pasteboard reads in the app then get empty text with no prompt. `clipboard: false` (`--disable clipboard` for the CLI) prevents the grant. The grant, prompt, banner, and revoke results above come from an iOS 26.4 simulator with Xcode 26.4. [Clipboard](https://github.com/expo/expo-device-hub/blob/main/llp/0010-serve-sim-clipboard.explainer.md#the-pasteboard-grant-stays) gives the details.

Copy in the preview toolbar (`POST /api/pasteboard?copy=1`) installs `ServeSimPasteboard.app` on the simulator and grants it pasteboard access. The app and the grant stay, and the app shows on the Home screen. `clipboard: false` (`--disable clipboard` for the CLI) does not prevent this. To remove the app, run `xcrun simctl uninstall <udid> com.expo.serve-sim-pasteboard`. The next Copy installs and grants it again.

### Single-port / remote proxying

To expose the preview to remote viewers behind a single port (the way standalone `serve-sim` does), pass `proxyHelpers: true`. The browser then reaches the stream, control socket, and DevTools through same-origin `/.sim/helper/<device>` and `/.sim/devtools` URLs, so the per-device helper port and inspect-webkit bridge can stay local to the host. This routes WebSockets through the middleware, so you must forward your server's `upgrade` events to `handleUpgrade`:

```ts
const middleware = simMiddleware({ basePath: "/.sim", proxyHelpers: true });

// Route HTTP requests through `middleware(request)` as above, and also forward
// raw upgrade events for helper and DevTools proxy sockets.
const server = listen();
server.on("upgrade", (req, socket, head) => middleware.handleUpgrade(req, socket, head));
```

If you enable `proxyHelpers` but don't wire `upgrade`, the page still loads video over HTTP but loses simulator input and DevTools (their sockets never reach the proxy). When terminating TLS at a reverse proxy, forward `X-Forwarded-Proto` so the helper URLs use `https`/`wss` and avoid mixed-content blocks.

## How it works

```
┌──────────────┐   IOSurface   ┌──────────────────────┐  HTTP / WebRTC  ┌─────────┐
│ iOS Simulator│ ────────────► │ serve-sim process    │ ──────────────► │ Browser │
└──────────────┘               │ Swift N-API capture  │                 └─────────┘
                               │ + Node middleware    │
                               └──────────────────────┘
                                          ▲
                                     state files in
                                   $TMPDIR/serve-sim/
```

The npm package ships the native capture addon and LiveKit WebRTC framework alongside the Node CLI. `bun` is needed to build the package, but not to run the published CLI.

## Development

The monorepo [Release workflow](../../../../.github/workflows/release.yml) builds and tests
`@expo/serve-sim` on GitHub's `macos-latest` runner before publishing. It checks
that the runner is `arm64` before starting the build.

```sh
bun install
bun run packages/serve-sim/build.ts                   # full production build
bash packages/serve-sim/Sources/build-test-fixtures.sh # simulator test fixtures
packages/serve-sim/Sources/SimNative/build.sh         # native addon only
bun run --filter @expo/serve-sim dev                  # watch mode
bun run --filter @expo/serve-sim tart-dev             # guest preview at localhost:3200
bun run --filter @expo/serve-sim tart-test -- <files> # bun test on the guest
```

### Tart guest

Run serve-sim **on a [tart](https://github.com/cirruslabs/tart) macOS VM** instead of the host. SSH as Unix user `expo` (not `tart exec` as admin), which matches how EAS-shaped VMs actually run.

Needs the `tart` CLI, a VM with Xcode (default name `tahoe-xcode`), and a built native addon.

```sh
bun run packages/serve-sim/build.ts
bun run --filter @expo/serve-sim tart-dev
# → Preview at http://localhost:3200
```

`tart-dev` starts the VM if needed, boots an iPhone 17, runs `bun run dev.ts` on the guest, and tunnels guest `:3200` to the host. Host port `3200` must be free. Ctrl-C stops the tunnel and the guest server.

`tart-test` uses the same guest, but runs `bun test` there. It stages package src onto the VM, boots an iPhone, and executes the files you pass over SSH as `expo`. Pass the files; with none it exits instead of running the whole guest suite.

```sh
bun run --filter @expo/serve-sim tart-test -- src/__tests__/foo.test.ts
bun run --filter @expo/serve-sim tart -- test src/__tests__/foo.test.ts
```

First run creates the `expo` user and copies bun onto the guest (`bun run --filter @expo/serve-sim tart -- setup` if you want that step alone).

The VM mounts this checkout at `/Volumes/My Shared Files/serve-sim`. If the VM was started from a different worktree, stop it and rerun from this one.

```sh
bun run --filter @expo/serve-sim tart -- ssh                 # shell as expo
```

`tart` also has `up`, `boot`, and `stage` if you need the pieces separately.

Env (all optional): `TART_VM=tahoe-xcode`, `TART_USER=expo`, `TART_SHARE_NAME=serve-sim`, `PORT=3200`.

### EAS preview of a CI package

`--package-version` pins serve-sim only on `--type web-preview-only`. The other session types use the flag for their own package (`agent-device`, `appium`, `argent`) and always run serve-sim at `latest`, so a serve-sim tarball URL breaks them.

The EAS [serve-sim tests workflow](../../../../.eas/workflows/sim-test.yml) packs
`serve-sim.tgz` for pull requests that change `packages/serve-sim` and uploads it as
`serve-sim-npm-package`. It packs before the tests run, so the tarball exists even when
they fail. Copy the download URL from the run, then pass it as `--package-version`.
Run these commands from an Expo project directory.

```sh
npx --yes eas-cli@latest workflow:runs --workflow sim-test.yml --limit 5

npx --yes eas-cli@latest workflow:view <workflow-run-id> --non-interactive --json \
  | jq -er '.jobs[].artifacts[]? | select(.name == "serve-sim-npm-package") | .downloadUrl'
```

`--non-interactive` requires the run ID as an argument. Without it, `workflow:view` prompts for a run. Without `--json`, it prints a Log URL for the run on the Expo dashboard, and each job lists its artifacts with a Download URL.

The download URL is signed and expires one hour after `workflow:view` returns it. The worker installs the package minutes after the session starts, so copy a fresh URL for each session. An expired URL fails in the job log, not in your terminal. The URL also appears in that log, so anyone who can read the run can download the artifact until the URL expires.

```sh
npx --yes eas-cli@latest simulator:start --platform ios --type web-preview-only --non-interactive \
  --name "serve-sim preview" \
  --package-version '<download-url>'
```

EAS runs `npx @expo/serve-sim@<value>`, so the flag takes any npm spec: a version, a tag, or a tarball URL. Quote the URL.

Install and launch an app at start with one of `--build-id`, `--application-archive-url`, or `--expo-go`. `--launch-arg` and `--open-url` need one of those. `--sdk-version` needs `--expo-go`.

```sh
npx --yes eas-cli@latest simulator:start --platform ios --type web-preview-only --non-interactive \
  --name "serve-sim preview" \
  --package-version '<download-url>' \
  --expo-go
```

EAS installs and launches the app before serve-sim starts. After the preview is up, drop an `.ipa` on the page to install another app. The page takes an `.ipa` or media, not an `.app` bundle or a build archive, so pass `--build-id` or `--application-archive-url` for those. Stop with `npx --yes eas-cli@latest simulator:stop`.

## Origin and attribution

`serve-sim` was created and open-sourced by [Evan Bacon](https://github.com/EvanBacon) in the [original serve-sim project](https://github.com/EvanBacon/serve-sim). This repository is an Expo-maintained fork. We are grateful to Evan for creating the project and making it available to the community.

See [NOTICE](NOTICE) for attribution details.

## License

Apache-2.0
