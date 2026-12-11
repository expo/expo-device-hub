# Contributing to serve-emu

Thanks for taking the time to improve `serve-emu`. This project sits between
Android devices, scrcpy, Bun, WebSockets, and a browser UI, so small protocol or
latency changes can have large user-visible effects. Please keep changes focused
and include enough verification detail for reviewers to reproduce your results.

## Development Setup

Required for device-free tests (`test`, `coverage`, `typecheck`):

- Bun 1.3.14 (the version pinned by the repository)
- Node.js 18+

Required for `setup`, `build`, and `check` (compiles `dist/camera-watcher.dex` from `CameraWatcher.java`):

- JDK (`javac`) and an Android SDK with a platform `android.jar` and `d8` (`ANDROID_HOME` or `ANDROID_SDK_ROOT`)

Optional prerequisites for manual runtime validation:

- Android platform-tools with `adb` on `PATH`
- A booted Android emulator or attached Android device
- Chrome, Edge, or Safari 16.4+ for WebCodecs support

Run commands from the `expo-device-hub` monorepo root. Install dependencies:

```sh
bun run submodule:init
bun install --frozen-lockfile
```

Fetch the vendored scrcpy server and build the browser UI:

```sh
bun run --filter serve-emu setup
```

Run the local server:

```sh
bun run --filter serve-emu start
```

Then open `http://localhost:3300`.

Useful alternatives:

```sh
bun run --filter serve-emu dev
bun run --filter serve-emu dev:ui
bun run --filter serve-emu start
```

## Project Layout

Paths in this section are relative to this document’s directory (`packages/serve-emu` in the monorepo).

- `packages/serve-emu/src/cli.ts` - CLI entry point
- `packages/serve-emu/src/server.ts` - HTTP, WebSocket, and API server
- `packages/serve-emu/src/scrcpy.ts` - scrcpy server lifecycle and video stream handling
- `packages/serve-emu/src/input.ts` - scrcpy control socket message encoding
- `packages/serve-emu/src/emulator.ts` - Android Emulator discovery and launch helpers
- `packages/serve-emu/src/ui/` - React browser UI
- `packages/serve-emu/scripts/fetch-scrcpy.ts` - pinned scrcpy server downloader

Prefer kebab-case for TypeScript and JavaScript filenames.

## Validation

Before opening a pull request, run the checks that match your change:

```sh
bun run --filter serve-emu test
bun run --filter serve-emu coverage
bun run --filter serve-emu typecheck
bun run --filter serve-emu build
```

`typecheck` checks the server, browser UI, and test/script TypeScript projects.

Run the same aggregate check used by CI before requesting review:

```sh
bun run --filter serve-emu check
```

The aggregate check verifies generated documentation, builds the production UI,
library, and `dist/camera-watcher.dex`, runs package coverage, checks the
server, browser, and test TypeScript projects, and exercises the packed package.
The unit test, coverage, and typecheck suites are entirely device-free: fake
clocks, timers, sockets, processes, and sessions exercise lifecycle and protocol
behavior without ADB, an emulator, or a connected device (while `build` and
`check` compile `dist/camera-watcher.dex` using `javac` and the Android SDK).

The package smoke check verifies the CLI and the `serve-emu`,
`serve-emu/middleware`, `serve-emu/stream-socket`, and
`serve-emu/stream-settings` programmatic entry points. Add new public entry
points to `exports`, document them, and exercise them from the packed tarball.

For runtime changes, optionally supplement CI with a real device or emulator:

```sh
adb devices
bun run --filter serve-emu start
```

Verify the relevant user flow in the browser, such as:

- live video starts and recovers after refresh
- taps, swipes, text input, and hardware buttons work
- multiple browser tabs can share one stream
- `/api/screenshot`, `/api/tap`, `/api/text`, and other changed APIs behave as expected
- app management, logcat, location, route playback, or session replay still work if touched

If there is no automated test for your change, mention the manual verification
you performed in the pull request.

## scrcpy and ADB Notes

Streaming uses the vendored scrcpy server at
`packages/serve-emu/vendor/scrcpy-server-v<VERSION>`.
The pinned version is controlled by `packages/serve-emu/scripts/fetch-scrcpy.ts`.

The scrcpy wire protocol can drift between major versions. If you bump the
scrcpy server version, follow the complete
[scrcpy upgrade checklist](../../llp/0008-serve-emu-protocol.spec.md#scrcpy-upgrade-checklist).
The canonical protocol reference documents the current v3/v4 video framing,
control messages, `SEMU` WebSocket metadata, and byte-level golden examples. Do
not duplicate those layouts in another document; update the reference and its
parser fixtures together.

Do not shell out to `adb shell input` for device interaction. Write to scrcpy's
control socket instead; the latency difference is large enough to affect agent
workflows.

If more than one device is connected, require or pass `-s <serial>`. The default
target should be the only booted device.

## Pull Request Guidelines

Please keep pull requests small and focused. A good PR includes:

- a short description of the user-visible behavior change
- screenshots, recordings, or API examples when UI or runtime behavior changes
- the commands you ran for validation
- any device/emulator model and Android version used for manual testing
- notes about protocol, latency, or compatibility risks

Avoid unrelated formatting, generated file churn, and broad refactors unless they
are needed for the change.

## Commit Guidelines

Use atomic commits. Commit only files you changed, and list each file path
explicitly in the commit command.

For tracked files:

```sh
git commit -m "<scoped message>" -- path/to/file1 path/to/file2
```

For brand-new files, clear staged state first, then stage only the files you
created:

```sh
git restore --staged :/
git add "path/to/file1" "path/to/file2"
git commit -m "<scoped message>" -- path/to/file1 path/to/file2
```

## Release Guidelines

`serve-emu` is a private workspace package that ships inside `expo-device-hub`.
See the monorepo [`RELEASING.md`](../../RELEASING.md) for how to release it.

## Reporting Issues

When reporting a bug, include:

- `serve-emu` version or commit SHA
- Bun and Node.js versions
- host OS
- device or emulator type and Android version
- `adb devices` output with serials redacted if needed
- exact command used to start `serve-emu`
- browser and version
- logs, screenshots, or a short recording if available

For streaming problems, note whether the issue affects first load, refresh,
multiple tabs, keyframe recovery, input latency, or all video output.
