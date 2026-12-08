<p align="center">
  <a href="https://github.com/expo/expo-device-hub">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/expo-device-hub-banner-dark-2x.png">
      <img alt="Expo Device Hub" src="assets/expo-device-hub-banner-light-2x.png" width="838">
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
- Folds the iPhone Duo: pick a pose or drag the hinge on a live 3D model of the device, or
  watch its active display flat in 2D.
- Folds Android emulators whose hinge moves from 0 to 180 degrees, such as the Pixel Fold:
  pick Fully folded, Partially open, or Fully open, or set any angle in between.
- Feed an Android emulator's camera a PNG from the inspector's Camera section.

> iOS simulators require macOS with Xcode. Android emulators require the Android SDK
> (`emulator`, `adb`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/expo-device-hub-dashboard-dark-2x.png">
    <img alt="The Expo Device Hub dashboard with the device lists, the current app, and an iPhone Duo that is partially open in the 3D preview" src="assets/expo-device-hub-dashboard-light-2x.png" width="838">
  </picture>
</p>

## Use in an Expo app

> Using the Hub inside an Expo app requires **Expo SDK 57** or newer.

Install the plugin:

```sh
npx expo install expo-device-hub
```

Then start your project as usual:

```sh
npx expo start
```

Expo Device Hub registers itself as a DevTools plugin, so a link to it appears in your
terminal when the dev server starts:

```
› Expo Device Hub: http://localhost:8081/_expo/plugins/expo-device-hub
```

## Use standalone

### Physical devices (experimental)

Connected Android phones need Android SDK platform-tools and authorized USB or
wireless debugging. Emulator command-line tools are optional for physical phones.
The Hub uses scrcpy for physical Android video and input.

Physical iPhones and iPads need an Apple Silicon Mac, Xcode 27 or later, Developer
Mode, and a trusted USB or Wi-Fi connection. Build the optional native
capture addon with Rust installed:

```sh
bun install --frozen-lockfile
bun run build
bun run --filter expo-device-hub build:ios-device
node packages/expo-device-hub/dist/server/cli.mjs --port 3344
```

The native build downloads a pinned, checksum-verified Callstack adapter and
compiles it locally; it does not require the Codex plugin to be installed.

For iOS Wi-Fi preview, connect once by USB, trust the Mac, and enable **Show this
iPhone/iPad when on Wi-Fi** in Finder. Keep both devices on the same network.
Xcode can discover a device over its own wireless tunnel even when this separate
Wi-Fi access is disabled; discovery alone does not guarantee preview access.
If the Finder option is already enabled but preview fails, reconnect by USB once
and retry after disconnecting it.

Open `http://localhost:3344`, then select a device under **iOS Devices** or
**Android Devices**. To preview a physical iOS device remotely, start the standalone Hub
with `--require-token` and use the link it prints. A host embedding Hub must supply
the socket's peer address to support tokenless local physical iOS preview.
Simulators and Emulators keep their own groups. Physical
iOS devices are identified from their hardware model; iPads show iPadOS. USB and
Wi-Fi icons show the discovered connection, with a label on hover. The existing
discovery loop automatically updates arrivals, departures, and connection changes.
Physical iOS uses HEVC WebCodecs; use a browser with HEVC support. It currently supports
live video, taps, drags and screenshots. Keyboard, hardware buttons, accessibility
inspection, recording and device settings are unavailable on physical iOS.
The capture adapter uses private CoreDevice services and is experimental.

Implementation, attribution and open review questions are in
[LLP 0031](llp/0031-physical-device-preview.explainer.md).

### Start the server

The Hub also runs outside of `expo start` as a standalone server — useful when you want
the device dashboard without a running Expo project:

```sh
npx expo-device-hub
```

### Screenshots in EAS sessions

Set `EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY` to save each preview screenshot as a file.
The browser download still works as before.
Both serve-sim and serve-emu write each captured PNG to a temporary file in that
directory, then rename it.
A saved file has a name such as `screenshot-2026-09-24T08-45-59-123Z-a1b2c3d4e5f6.png`.
The name contains the UTC capture time and a random suffix.
If the save fails, serve-sim or serve-emu logs the error to stderr and writes a `screenshot-<time>-<suffix>.failed.json` record with the file name, error, and time into the same directory. The EAS worker reports that record.
The screenshot response still returns the PNG.
Each screenshot response carries the save outcome in the `X-Expo-Screenshot-Artifact` header.
When the save fails, the serve-sim preview and the Device Hub dashboard show a notice after the download.
On iOS, serve-sim records each manual screenshot as a session event in the Events panel.
A failed save appears there as an error event with the reason.
The reason sent to the browser is only the error code, such as `ENOSPC`, or `unknown error`. The full error, with the path, goes only to the stderr line and the `.failed.json` record. The EAS worker reports that record in the job log.
A serve-sim preview opened on a loopback hostname keeps its Desktop save and does not use the directory.
Standalone previews without the environment variable keep their existing behavior.

The EAS worker in eas-cli build-tools sets the variable and uploads completed files.
Upload naming and retry behavior are documented in
[`deviceRunSessionScreenshots.ts`](https://github.com/expo/eas-cli/blob/main/packages/build-tools/src/steps/utils/deviceRunSessionScreenshots.ts).

## Repository structure

This is a [Bun](https://bun.sh) workspace orchestrated with [Turborepo](https://turbo.build).

| Package                                                                | What it is                                                                                                                                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/expo-device-hub`](packages/expo-device-hub)                 | The main DevTools plugin.                                                                                                                            |
| [`packages/@expo/hub-client`](packages/@expo/hub-client)               | Device-client hooks and types that own the connection to serve-sim / serve-emu and paint the live stream. See [_hub-client_](#hub-client) below.     |
| [`packages/@expo/hub-components`](packages/@expo/hub-components)       | Dependency-free UI kit (`Sidebar`, `StreamPanel`, `Button`, …) built on `@expo/styleguide` design tokens, so Hub matches the Expo dashboard website. |
| [`packages/@expo/hub-apple-utils`](packages/@expo/hub-apple-utils)     | Lists, creates, and boots Apple simulator devices via `simctl` (macOS only).                                                                         |
| [`packages/@expo/hub-android-utils`](packages/@expo/hub-android-utils) | Lists, creates, and boots Android emulators via `avdmanager` / `sdkmanager` / `emulator`.                                                            |
| [`packages/serve-sim`](packages/serve-sim)                             | Source for [`@expo/serve-sim`](https://www.npmjs.com/package/@expo/serve-sim), maintained and published from this monorepo.                          |
| [`packages/serve-emu`](packages/serve-emu)                             | Source for the `serve-emu` workspace package, maintained in this monorepo.                                                                           |
| [`example`](example)                                                   | A minimal Expo app with the plugin installed.                                                                                                        |

## Getting started

Install dependencies with Bun 1.3.14 and build every package once from the repo root:

```sh
bun install
bun run build   # turbo build across all packages
```

### Formatting

JavaScript and TypeScript use Oxfmt with double quotes, including JSX attributes,
as configured in `.oxfmtrc.json`. Oxfmt may choose the other quote when it avoids
escaping. `bun run format` formats all supported repository files, and
`bun run lint` checks their formatting before running the workspace linters.
The existing EAS Checks job runs the same lint command. Installed agent skills
and LLP tooling are excluded so their upstream copies and receipts stay intact.

### Run the example

The [`example`](example) app is a host Expo project that has `expo-device-hub`
installed as a DevTools plugin. Use it to see the Hub exactly as an end user would.

```sh
cd example
bun start       # or: bun run ios / bun run android / bun run web
```

### Develop

To iterate on the dashboard UI with Metro fast refresh, run `expo-device-hub` as a
**standalone Expo web app**:

```sh
cd packages/expo-device-hub
bun start          # expo start --web, on port 8081
```

This serves the [`Dashboard`](packages/expo-device-hub/src/Dashboard.tsx) component directly, so edits to the UI hot-reload without going through a host app.
A local "inception" DevTools module ([`modules/expo-device-hub`](packages/expo-device-hub/modules/expo-device-hub))
registers the plugin against itself, so the standalone app still gets the real
`/api/devices` backend while you develop.

> The device **server** is bundled (see [`scripts/build-plugin-server.ts`](packages/expo-device-hub/scripts/build-plugin-server.ts)),
> so hot reload covers the UI. After changing anything under
> [`src/server`](packages/expo-device-hub/src/server), rebuild it with
> `bun run build:server`.

### CI and Xcode support

The published packages build serve-sim's native code with Xcode 26, so they work for
users on Xcode 26 and Xcode 27. [LLP 0014](llp/0014-serve-sim-xcode-support-and-ci.decision.md)
has the full support statement.

| When                                               | What runs                                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| Every push to a PR                                 | Checks: lint and typecheck                                              |
| Every push to a PR that is ready for review        | serve-sim tests: the Xcode 26 build on the iOS 26 and iOS 27 Simulators |
| Every push to a draft PR with the `ci-ready` label | serve-sim tests, as above                                               |
| Every push to a PR with the `xcode-27` label       | Also an Xcode 27 build, tested on the iOS 27 Simulator                  |
| Every night on `main`                              | The Xcode 27 build, tested on the iOS 27 Simulator                      |

The serve-sim tests run only when a PR changes serve-sim or its CI files, and they use
several macOS machines. Open a PR as a draft while you iterate, and add `ci-ready`
only when you want a run.

## hub-client

[`@expo/hub-client`](packages/@expo/hub-client) is the **device-client layer**. The
two backends speak very different wire protocols — serve-sim streams MJPEG/H.264 and
takes binary touch packets, while serve-emu streams H.264 (WebCodecs) and takes JSON
gestures — so this package hides that behind one shared contract:

- `DeviceClientProvider` to share one connection, with `useDeviceClient` and
  `useDeviceClientSelector` to read state and controls,
- `deviceSettingsStatus` to report device-options loading and availability
  independently of video and app activity,
- a `DeviceScreen` component that paints whichever stream is active and forwards
  pointer/gesture/keyboard/scroll-wheel input, and
- a `KeyboardCapture` component (with `useCoarsePointer`) that lets touch clients
  type into the device with their phone keyboard via `client.sendKeyEvents`.

The serve-sim side tracks the [`@expo/serve-sim`](packages/serve-sim) web client: host work
(simulator settings, app-bundle details) goes through its typed exec-ws actions rather
than shell commands. The client is written against the server in
[`packages/serve-sim`](packages/serve-sim), in this monorepo.

It lives in its own package (rather than inside the plugin) so the **Expo dashboard
website** can consume the exact same code to mirror devices in the browser. It is published
to npm as [`@expo/hub-client`](https://www.npmjs.com/package/@expo/hub-client); see the
[package README](packages/@expo/hub-client/README.md) for install and usage examples.
