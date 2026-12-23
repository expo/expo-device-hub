<p align="center">
  <a href="https://github.com/expo/expo-device-hub">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/expo/expo-device-hub/main/assets/expo-device-hub-banner-dark-2x.png">
      <img alt="Expo Device Hub" src="https://raw.githubusercontent.com/expo/expo-device-hub/main/assets/expo-device-hub-banner-light-2x.png" width="838">
    </picture>
  </a>
</p>

# expo-device-hub

**Expo Device Hub** is an [Expo DevTools plugin](https://docs.expo.dev/debugging/devtools-plugins/)
that lets you preview and control your iOS simulators and Android emulators right from
the browser — without leaving your development workflow. When you run `expo start`, the
Hub adds a device dashboard where you can watch a live stream of any device, interact
with it, and manage which devices are running from one place.

## Features

- Live stream of iOS simulators and Android emulators in your browser.
- Interact directly — tap, swipe, scroll, and type into the device.
- Boot, shut down, and add devices without opening Xcode or Android Studio.
- Follows your system light/dark theme, and can flip the device's appearance too.
- Feed an Android emulator's camera a PNG from the inspector's Camera section.
- Play an audio file or your browser's microphone into an Android emulator's microphone from the inspector's Microphone section.
- Point an emulator or simulator at a coordinate from the inspector's Location section.
- Grant, revoke, and reset the foreground app's permissions from the inspector's Permissions section (iOS and Android).

> iOS simulators require macOS with Xcode. Android emulators require the Android SDK
> (`emulator`, `adb`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/expo/expo-device-hub/main/assets/expo-device-hub-dashboard-dark-2x.png">
    <img alt="The Expo Device Hub dashboard with the device lists, the current app, and an iPhone Duo that is partially open in the 3D preview" src="https://raw.githubusercontent.com/expo/expo-device-hub/main/assets/expo-device-hub-dashboard-light-2x.png" width="838">
  </picture>
</p>

## Installation

> Using the Hub inside an Expo app requires **Expo SDK 57** or newer.

```sh
npx expo install expo-device-hub
```

## Usage

Start your project as usual:

```sh
npx expo start
```

Expo Device Hub registers itself as a DevTools plugin, so a link to it appears in your
terminal when the dev server starts:

```
› Expo Device Hub: http://localhost:8081/_expo/plugins/expo-device-hub
```

## CLI

The Hub also runs outside of `expo start` as a standalone server — useful when you want
the device dashboard without a running Expo project:

```sh
npx expo-device-hub
```

### Require a token

When the Hub is reachable from the network, start it with `--require-token`, the same flag
as in `serve-sim`. The CLI mints a session token and prints links that carry it:

```
$ npx expo-device-hub --host 0.0.0.0 --require-token
Expo Device Hub ready

  Local:   http://localhost:3400/?token=<token>
  Network: http://192.168.1.20:3400/?token=<token>
```

Opening a link trades the token for an HttpOnly cookie and removes it from the address bar.
After that, the dashboard, the Hub API, the iOS and Android backends, and every WebSocket
need the token. A page load without it shows a form to enter it. Scripts send
`Authorization: Bearer <token>`. `/healthz` and `/readyz` stay open for probes. Anyone who has
the token can control the devices, so share a link only with people who may.

Only the Hub itself may frame a gated page. To let another site embed it, pass
`--frame-ancestor <origin>` once for each origin, for example `https://*.expo.dev`.

### Allow another origin

A page on another origin can show devices with `@expo/hub-client`. To let it read the Hub's
responses and control the devices, pass `--cors-origin <origin>` once for each origin:

```sh
npx expo-device-hub --require-token --cors-origin https://example.com
```

The flag applies to iOS and Android, and takes the same values as serve-sim's `--cors-origin`:
an `http` or `https` origin, or a subdomain wildcard such as `https://*.expo.dev`. A wildcard
covers subdomains only, not `https://expo.dev` itself. With `--require-token`, the page also
sends the token.

### Restrict a session to one device

```sh
npx expo-device-hub --platform ios --single-device <simulator-udid>
npx expo-device-hub --platform android --single-device <adb-serial>
```

Start the device before opening the Hub. The session stays bound to that ID,
including after a disconnect. The left sidebar stays: it lists only that device,
above its inspector. The dashboard shows no device lifecycle controls: no boot,
create, Shut down, Start or Remove. HTTP and control sockets reject other devices,
device creation, and device deletion. The HTTP API still accepts shutdown of that
device, and boot of the original iOS simulator. Android AVD launch actions are
disabled because an AVD name does not pin an adb serial.
WebKit DevTools is unavailable in this mode because its bridge cannot reliably
associate targets with a simulator UDID.

### Record an Android session

Recording is opt-in and starts with the Hub, even when no browser viewer is connected.
It records one booted Android emulator without audio. There are no recording controls
in the Hub UI.

When AIM is the video source, the Hub records the booted device selected by
`--single-device` and `--aim-video-socket` even if discovery lists it as physical.
The recording shares the viewer stream's resolution, frame rate and bit rate. If the
device is unavailable or AIM capture cannot start, the Hub logs a warning and continues
without a recording.

From a built checkout, with `adb`, `ffmpeg`, and `ffprobe` on your path, run this from
the repository root. Choose a fresh output directory and boot exactly one emulator first.
With zero or several booted emulators the Hub starts without recording and logs a warning.

```sh
node packages/expo-device-hub/dist/server/cli.mjs \
	--platform android \
	--android-recording-directory /tmp/my-android-session
```

To stop, send `SIGTERM` to the Hub process, not its process group, and wait for exit.
Signaling the whole group can kill the encoder before the recording finishes.

EAS stops the recording before it signals the process. Set
`EXPO_DEVICE_HUB_RECORDING_CONTROL_TOKEN` and send
`POST /_eas/android-recording/stop` with `Authorization: Bearer <token>`. The route answers
200 when a recording was published, 409 with the reason when nothing was recorded, and 401
for every request when the variable is unset. Three variables override the limits:
`EXPO_DEVICE_HUB_RECORDING_MAX_BYTES` (default 4 GiB), `EXPO_DEVICE_HUB_RECORDING_MAX_DURATION_MS`
(default one hour) and `EXPO_DEVICE_HUB_RECORDING_MIN_FREE_BYTES` (default 256 MiB). An invalid
value stops the Hub at startup with the variable name in the error.
On success, `recordings.json` in the output directory lists a subdirectory containing
`recording.mp4` and `session.json`. Failed recordings leave the manifest empty.

With `--experimental-emulator-capture` and an emulator that runs the capture agent, the agent
encodes the recording on its own, apart from the live stream. The recording then needs no
settings: it uses the emulator's native resolution, the display's refresh rate from the AVD
(`hw.lcd.vsync`, 60 on the usual profiles, at most 120) and 8 Mbit/s, in the panel orientation,
with a keyframe at least once a second. Three variables change that at the start:
`EXPO_DEVICE_HUB_RECORDING_MAX_DIMENSION` (0 for native, or 16 to 4096),
`EXPO_DEVICE_HUB_RECORDING_FPS` (1 to 120) and `EXPO_DEVICE_HUB_RECORDING_BITRATE` (100000 to
50000000). Stream settings, the stream source, viewers, rotation, folds and the device options do
not end such a recording, and the Hub keeps every control available while it runs; the recording
status that `/api` reports has `independent: true`. `session.json` has a `deviceStates`
timeline with the UI orientation, and for a foldable the display and the hinge angle. When the
emulator shuts down or goes away, the recording finishes at once with
`stopReason: "device-ended"`, and the stop request publishes it. LLP 0023 in the repository's
`llp/` folder describes it.

A foldable emulator, such as the Pixel 9 Pro Fold, can fold and unfold while it records with
the default gRPC capture. The Hub records it on one fixed canvas that fits both displays and
centers the shown display on it. `session.json` then has a `deviceStates` timeline with the
display (`inner` or `outer`), its place on the canvas, the hinge angle, and the UI orientation at
each change, and the video has a keyframe at least once a second. The Hub reads the hinge over the
emulator's gRPC controller every 100 ms. The recording status that `/api` reports has
`followsFold: true`. With scrcpy capture,
a fold still ends the recording, and the Hub refuses fold commands while it records. LLP 0018
in the repository's `llp/` folder describes the canvas and the timeline.

Without the capture agent, the recording takes the stream's packets. Keep the emulator's
orientation and capture settings unchanged during such a recording; the Hub locks those
controls meanwhile. Rotation invalidates it. A capture failure does not: the Hub restarts the
capture and the recording continues when the encoder configuration is unchanged. The gap
appears as a held frame. The MP4 is fragmented, so a
forced kill leaves a `recording.mp4.partial` that plays up to the last keyframe before
the kill, about 10 seconds of an active screen at the default keyframe interval. A failed
or timed-out finalization leaves the same file. The Hub does not publish it; EAS uploads it
as a partial recording with the reason from `session.json`.

To verify recording and MP4 playback from the repository root, run:

```sh
bun packages/expo-device-hub/scripts/verify-android-recording.ts grpc-screenshot endpoint
```

## Acknowledgements

Device streaming and control are powered by two vendored, Apache-2.0-licensed
dependencies, bundled from Expo's forks. Each fork's license travels with the
vendored code:

- **[`@expo/serve-sim`](https://github.com/expo/expo-device-hub/tree/main/packages/serve-sim)** —
  iOS simulator streaming and input; a fork of
  [EvanBacon/serve-sim](https://github.com/EvanBacon/serve-sim).
  License: [`vendor/serve-sim/LICENSE`](./vendor/serve-sim/LICENSE).
- **[`@expo/serve-emu`](https://github.com/expo/expo-device-hub/tree/main/packages/serve-emu)** —
  Android emulator streaming and input; a fork of
  [jiunshinn/serve-emu](https://github.com/jiunshinn/serve-emu).
  License: [`vendor/serve-emu/LICENSE`](./vendor/serve-emu/LICENSE).

## License

MIT — see [LICENSE](./LICENSE).

Bundled dependencies keep their own licenses under [`vendor/`](./vendor); see
[Acknowledgements](#acknowledgements) above.

## Device inventory API

`GET /api/devices` returns available iOS simulators with usage history and Android
devices with successful boot history or a current connection. Automation callers
can request `/api/devices?includeUnusedIos=true` to also include available iOS
simulators that have never been used or whose plist history cannot be read. Their
`lastUsedAt` remains optional; discovery errors are still returned in `errors`.

`includeUnusedIos` defaults to false and accepts `true` or `1` to enable it. It
can be combined with `booted=true` (or `booted=1`) to return only running devices.
The configured platform and single-device session restrictions still apply, and
Android discovery is unchanged. The dashboard and WebSocket recents keep their
existing history-based behavior.
