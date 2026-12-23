# @expo/serve-sim

## 0.16.0

### Minor Changes

- 8b7b5f7: Add a simulated microphone for the iOS Simulator. A serve-sim session arms it for user apps at session start. An app can then record on a Mac that has no audio input, and it records silence until a source is set. `serve-sim mic enable --file <path> [--loop]` plays an audio file when an app records, and `serve-sim mic play` starts or replays the file immediately. `serve-sim mic switch <silence|file|stream>` changes the source without an app restart. `serve-sim mic status` reports the feed, and `serve-sim mic disable` stops it. The Tools panel of the preview has a Microphone tool that sends an audio file or the viewer's browser microphone to the Simulator. The browser microphone opens only after the viewer selects it in the panel. The microphone of the host is never a source. A page that shows the preview in an iframe must add `microphone` to the iframe's `allow` list for the browser microphone.

  The serve-sim that `expo-device-hub` bundles now includes the simulated microphone and its native files.

### Patch Changes

- 002b77a: Reduce iOS simulator camera helper and injector CPU and memory usage by lazily faulting IOSurface ring slots, rendering the placeholder directly into ring surfaces with dirty-rect updates, decoding pushed browser frames directly via CoreImage without CoreGraphics's RIP cache, and using an 8-bit BGRA working format in the injector.
- ee0de04: Give the token gate's access cookie a one-day `Max-Age`, so a framed preview keeps it when iOS evicts Safari in the background and restores the tab, instead of showing the token prompt.
- f9ecf0e: Style the Egress guard heading in the Tools panel like the other section headings.
- ba09f3e: Keep every part of an audio file that plays into the simulated iOS microphone when the Mac is busy. A delay could skip parts of the file.
- 837ea90: Show "Reconnecting…" over the last frame while a WebRTC stream recovers on its own, instead of a red error. A failure that will not recover shows the cause and a Reload button.
- df8bf41: Stop a serve-sim session without a separate withdrawal of the clipboard reader before the session release. On a simulator that starts processes slowly, for example after an iOS 27 boot, that withdrawal made the stop slower by three `launchctl` spawns under the device lock. The session release removes the reader together with the capability loader. The `dispose()` of `simMiddleware` accepts `{ releaseClipboard: false }` for a host that releases the whole session itself. When serve-sim removes the capability loader, it now empties the capability config before the `launchctl` cleanup. If that cleanup fails, new apps find no capability to load.
- 27ede75: Wait for Simulator capability cleanup before exiting, exit non-zero if cleanup fails, and reject new preview requests during teardown.

## 0.15.2

### Patch Changes

- 59ea06f: Fix an intermittent resident egress startup failure (`read Simulator boot arguments ... Invalid argument`) when a Simulator is spawning processes.
- c5ef1e3: Center and pad the flat-device blocked-playback recovery overlay so its message stays clear of the screen edges.
- 3f23103: Load the egress guard in pass-through mode when preparing a single fresh Simulator with `--orphan`, so a local-egress job can turn on blocking at adoption. An enrolled warm server adopts its prepared Simulator only. Shut that boot down through the Simulator host controls.
- 0bc9512: Fix missing app logs in iOS Simulator crash reports when system logs fill the buffer or pre-crash messages arrive late.

## 0.15.1

### Patch Changes

- d8e9e30: Show Duo playback recovery in a translucent card so the 3D preview remains visible.
  Start playback on both Duo screens with one click so the card stays dismissed when unfolding.
- 57b206b: Show a Start live view button when Safari blocks autoplay, including in Low Power Mode. Starting playback no longer sends a touch to the Simulator.

## 0.15.0

### Minor Changes

- 3a8374f: Add egress controls at startup, adoption and in the Tools panel without rebooting an enrolled Simulator. Blocking applies to new outbound attempts; existing connections remain open.
- c2b4ad0: The simulated camera is a device-wide feed that behaves like a phone's camera. A serve-sim session arms it with the placeholder feed before apps start, so apps that the session starts see a back and a front camera from launch. `serve-sim camera enable` sets the feed for every app, including apps opened outside serve-sim, without restarting apps or changing camera permissions. `serve-sim camera disable` stops the feed: once loaded, the cameras stay present, and running capture sessions are interrupted (`AVCaptureSessionWasInterruptedNotification`, reason `VideoDeviceInUseByAnotherClient`) until the next enable. Without a serve-sim session, disable also removes the camera record, so apps launched later get no camera. Photos from the fake camera now reach the app's `AVCapturePhotoCaptureDelegate`, and a capture with no feed fails with `AVErrorSessionWasInterrupted`. Disabling the last capability with no serve-sim session running removes the capability loader.

  The old form `serve-sim camera <bundle-id>` is deprecated. It ignores the bundle id, writes a notice to stderr, and enables the camera for all apps. With `--webcam` it now fails and enables nothing, so a real webcam is not sent to every app without notice. Run `serve-sim camera enable --webcam` to send the webcam to all apps.

  Camera discovery honors requested device types. Requests that exclude wide-angle cameras receive only native matches and may return no devices.

### Patch Changes

- 33b0900: Release CoreDevice display metadata after each foldable Simulator display refresh.
- a9a33d2: Keep serve-sim’s default state directory private to the current user.
- c1012a9: Apps can record video from the simulated camera. `AVCaptureMovieFileOutput` recordings on the fake camera, such as expo-camera's `recordAsync`, now write the camera's frames to the movie file instead of failing with `AVErrorUnknown` (-11800). Movies have no audio track. Adding a movie output to a fake camera session no longer crashes the app when a preview layer joins the session.

## 0.14.7

### Patch Changes

- 3032808: Clear the permission controls when an app leaves the foreground.
- 775823e: Select the Simulator control CLI entry when building serve-sim.
- cbaf180: Keep Simulator permission requests ordered across reconnects and reject writes that wait too long to start.
- 7968ab9: Ship the native Simulator permission helper.
- 7449a7c: Show current Simulator permission state after reload and read back changes before updating controls.
- c115309: Use native services for Simulator permission changes and notification status reads on a booted Simulator.

## 0.14.6

### Patch Changes

- 9f38980: Re-releasing because promotion to `latest` failed.

## 0.14.5

### Patch Changes

- a90df2c: Capture reboots no longer fail when a just-booted simulator is slow to start processes.

## 0.14.4

### Patch Changes

- 8e6fc4e: Follow each exec-ws binary screenshot with a `{id, screenshotMetadata}` JSON frame, with the same metadata as the HTTP `X-Expo-Screenshot-Metadata` header for that request. `actions.describe` advertises it with `binaryMetadataFrame: true` on the `output` property.
- 8ceda40: Show SpringBoard with its name, default icon, and app installation guidance. Replace raw app metadata errors with “Unable to read app details”.

## 0.14.3

### Patch Changes

- e169141: Show the name of the foreground iOS app on hosts where the simulator runtime is mounted outside serve-sim's allowed paths, for example Safari and Settings in an EAS simulator session. serve-sim now sends `label` with each `/appstate` event. It reads the name from the bundle path that simctl reports, so the client no longer needs `app.infoPlist` for the name. hub-client uses that label, and a bundle read that finds no name no longer clears it.
- 913e47c: Report physical device pose separately from app orientation so clients can follow external turns on supported iOS runtimes. Support physical rotations on iPhone Duo independently of the active panel; temporary screenshot captures do not start pose observation.

## 0.14.2

### Patch Changes

- 0c9742e: Populate screenshot dimensions, screen rotation, and display identity from native capture state. Older native helpers and the simctl fallback keep unknown metadata values.
- 5ece7f9: Add a screenshot metadata response contract with zero/null defaults for unknown values. Existing paths and PNG output remain unchanged.

## 0.14.1

### Patch Changes

- d033e46: Avoid Darwin filesystem metadata lookups when discovering TCP listeners, so unrelated mounts do not delay port reclamation when starting a server.
- 154e80a: Capture default Simulator screenshots, including resized and JPEG requests, without starting video when the device profile and runtime enumeration verify one usable display. Keep native display selection when the evidence is missing, ambiguous, or conflicting. Reuse native capture for existing sessions, including sessions created during display verification.

## 0.14.0

### Minor Changes

- d0f7c95: Add optional screenshot resizing and JPEG output to the HTTP and binary WebSocket APIs. Full-resolution PNG remains the default.

### Patch Changes

- b66e959: Add an `automation` flag to screenshot captures so background session thumbnails do not count as user activity. Automated captures skip Desktop copies, and binary captures do not create manual screenshot artifacts.

  The POST screenshot endpoint also accepts `automation: true` in its JSON body with the existing bearer token.

## 0.13.3

### Patch Changes

- de14fb6: Show the whole iPhone Duo cover screen in the 2D WebRTC stream. The picture was stretched and its right edge was cut, which showed as a dark stripe. serve-sim now draws it from the top-left corner of the shared canvas, with black bars right after the picture, and the screen views pin the frame to the top-left.
- 05edb0b: Add iPhone Duo support to the Hub: fold controls in the inspector, Option+Shift+1–5 pose shortcuts, and a live 3D model of the device that folds with the hinge, or its active display flat in 2D.
- c3f073c: Fix Simulator app installation from uploads and preview drops.

## 0.13.2

### Patch Changes

- 6f21cf8: Capture active-display screenshots from native Simulator pixels to reduce latency while keeping full resolution and orientation.
- 6dd111c: Return native HTTP screenshots from memory with an explicit response length. Add an opt-in binary response mode for `screenshot.capture` over exec-ws to download a PNG in one request without staging or Desktop copies.

## 0.13.1

### Patch Changes

- 5f000be: Fix the device jumping and scaling back when entering or leaving full screen on mobile. Keep transitions continuous when reversing direction before the animation finishes.

  Keep the device in place, with its frame and screen aligned, while the phone keyboard changes the mobile preview size. Keep the phone keyboard open when leaving full screen.

- a702c83: Fix the Home-button artwork appearing at the left edge of older iPhone and iPad device frames.
- 1ce9814: Fit the mobile preview to the available screen space while keeping the existing floating controls. Hide the device name, live badge, and accessibility overlay button on small screens.

  Hide the bottom action toolbar while the phone keyboard is open so the preview has more room.

  Stack mobile preview controls in one vertical toolbar, including the keyboard toggle.

  Keep the full device visible in presentation mode when the phone keyboard opens.

## 0.13.0

### Minor Changes

- 413a053: Adopt a running serve-sim with a different Simulator while keeping the server and respecting `--single-device`. Adoption reuses the UI device lifecycle and waits for unused devices to shut down and the selected device to become ready.

### Patch Changes

- 0665a67: Fix about three seconds of lag in the HTTP simulator preview on Chromium. When the encoder falls back to default rate control, the stream now declares that frames are never reordered.

## 0.12.0

### Minor Changes

- 12e23ba: Add single-device mode to lock a session to one Simulator and hide the sidebar.

### Patch Changes

- ec8156b: Center the Simulator beside open panels and restore its preferred size when they close.

## 0.11.0

### Minor Changes

- 78c10f6: Let adoption start video recording before app actions, using paired `--recording-output` and `--recording-id` flags. The server owns the recording until an explicit stop or shutdown.
- 499c168: Add `--orphan` to start a warm Simulator server that a job can claim once with `--adopt`, with network capture ready before app launch.

### Patch Changes

- 3a6cf32: Show missing mitmproxy errors once when restarting with network capture. On EAS runners, ask users to restart the session with `--network-capture`; locally, show the Homebrew install command.
- f9cba16: Add an optional `restart` setting to `app.launch`, launch apps and answer the first readiness check faster, and retry `app.launch` once after a simctl timeout, with clearer timeout and rollback errors.
- 1357114: Log startup phase durations and readiness failures to help diagnose slow Simulator sessions.
- 998aa7a: Stop foreground-app log streams before preview shutdown so they cannot restart while recordings finish.

## 0.10.4

### Patch Changes

- 0f718a1: Follow the active simulator display when capturing screenshots, or select a device screen by ID. Preserve validated screenshots after failed or concurrent captures, bound native waits, and support the sole screen on tvOS when native selection is unavailable. Keep native diagnostics in host logs. Preserve default screenshots with older iOS Simulator profiles by verifying the sole integrated framebuffer port before capturing it.
- ace59bf: Follow external Duo rotation in the preview using native physical orientation, without applying UI rotation readback twice, including while a hinge command is pending.
- 706806e: Make tunneled and dashboard screenshot downloads follow the active Duo panel, with an optional explicit display query. Single-display devices can fall back to simctl when native capture is unavailable.

  Add troubleshooting guidance when CoreDevice cannot find a simulator, including how to check for a stale service after an Xcode update.

- 3dc6128: Report native hinge observations through the CLI and host actions after external folds. Report failed native reads as errors instead of successful partial state.

  Preserve readback from older helpers and immediate acknowledged Tent controls. Report tabletop activity only from native samples, and keep unobserved Table Mode availability unknown.

## 0.10.3

### Patch Changes

- 144cd70: Avoid repeated capability-loader setup when starting a Simulator preview with the default capabilities.
- 098b3a2: Wait up to 3 s for an app's clipboard on headless workers, so reads work right after an app starts on iOS 27.
- 1c1c630: Detect the foreground app when iOS shows it before its process starts, as on a cold launch on iOS 27.
- 1c1c630: `serve-sim ui` reports an error instead of waiting forever when the simulator does not answer.

## 0.10.2

### Patch Changes

- 059ca8e: Reduce encoding work on inactive Duo displays and improve H.264 throughput for Duo panels on virtualized Macs.

## 0.10.1

### Patch Changes

- 6bd437b: Give the installed clipboard app a Clipboard Helper name and icon.
- 18889a2: Make the first Command+V insert text into the focused Simulator app with Hardware Keyboard off.
- d3b2b77: Use CoreDevice touch and keyboard input on supported ordinary iOS simulators so input still reaches apps when CoreDevice owns the guest HID service.

## 0.10.0

### Minor Changes

- dd2de34: Add `actions.describe` for action discovery and generate screenshot filenames when omitted.
- 9155d7b: Add clipboard read, write, copy, and paste host actions.
- 587be82: Add host actions for simulator settings, touch, typing and device controls, plus `serve-sim software-keyboard`.

### Patch Changes

- a9a8ebe: Preserve browser-layout printable characters in iOS key messages and consume layout differences through the helper's software keyboard, while preserving shortcuts and HID fallback.
- 100c8c8: Report oversized host command output.
- c6b6fe9: Accept simulator names with `-d` in input commands.
- 0a0bafd: Stop stream routes' watchers and timers when the client leaves during setup.
- 4a9ad65: Show `hinge` command errors without stack traces.
- 2d58c0f: Update the live Duo preview from native hinge, physical orientation and tabletop observations, including changes made outside serve-sim.
- d065008: Keep `permissions list` output complete when piped.
- 0160c0a: Record video-timed screen rotation, semantic Duo panels and their encoded content rectangles, and natively observed hinge, physical orientation, and tabletop activity.
- cd4240e: Order software keyboard requests and preserve manual toggles after disconnect.
- a69693e: Add `springboard.restart` and `app.approveUrlScheme` host actions: restart the simulator's SpringBoard, and let links with a custom URL scheme open an app without the "Open in" prompt.

## 0.9.0

### Minor Changes

- 9d50a4d: Add token-protected simulator pasteboard read and write APIs.
- fc0a29e: Copy selected simulator app text to the browser clipboard from the preview toolbar.
- 69dac3b: Let embedded previews ask the embedding page for clipboard-read permission when a browser clipboard read fails.
- 63f3ac2: Paste browser clipboard text into simulator apps from the preview keyboard or toolbar.
- 89a2f39: Read simulator app clipboard text when simctl cannot access the pasteboard.

### Patch Changes

- e346301: Add `--disable-share` to hide the preview's Share button while keeping the other controls available.
- c65c8b8: Keep iOS session recording in the same MP4 across network-capture reboots, resuming with fresh frames and a keyframe after boot completes. Preserve elapsed timestamps and record reboot interruptions in the manifest.
- b819c39: Report in-process recording shutdown deadline failures without interrupting pending MP4 finalization. Retain the process and device state until finalization completes, then clean up and exit with failure status.
- 27df089: Keep recording through transient control and startup stalls. Preserve an uploadable partial recording after completed encoder-flush failure and allow a fresh recording attempt once that encoder has been invalidated.

## 0.8.0

### Minor Changes

- aafcc8c: Add authenticated app stop and deep-link actions alongside installed-app launch.
- 8019f7f: Add authenticated app data-container lookup, file listing, reading and single-file removal.
- 7633754: Copy staged uploads into app data storage with bounded reads and atomic per-file writes. Each server now stages uploads in its own folder.
- aafcc8c: Add an authenticated app launch action so a running serve-sim session can launch an app installed by its controller.

## 0.7.0

### Minor Changes

- 782fe97: Forward captured traffic through an explicit HTTP proxy with `--network-capture-proxy`,
  including EAS local egress. Basic proxy credentials are supported
  and kept out of capture metadata and the mitmproxy command line. Unconfigured capture goes direct.
- 313ab2e: Accept a colon-separated `SERVE_SIM_ADDITIONAL_DYLIBS` environment variable for simulator boot and app launches alongside the capability loader.
- 3d22378: Choose what network capture keeps from the tools panel. A gear menu next to the capture toggle selects headers, query values, request bodies, and response bodies. A change applies to a running capture without a proxy restart, and the `capture.enable`, `capture.reboot`, and new `capture.fields` host actions accept the same field list.
- dd64572: `serve-sim hinge` with no position prints the foldable simulator's hinge angle, pose, physical orientation, and Table Mode as JSON. After a server restart, serve-sim reads the native hinge angle and restores the last pose, orientation, and Table Mode when the saved angle matches.
- d7349a7: Add --install-app-path to install a local .app after boot and before any requested startup launch. Installation and --launch-app-identifier are independent, so callers can install without launching or install one app and launch another. Validate the app before touching a device, and report installation and validation failures as JSON under --quiet.

### Patch Changes

- f76c5ca: Wait for simulator input admission before sending short CLI input commands, so a full input pool cannot be reported as a successful tap.
- 8450057: Keep regular iPhone preview rotation when returning to portrait-only apps such as Home.
- cf984cc: Avoid repeating simulator initialization before preview startup.
- b7fb493: Stop reading and re-wiring a simulator's framebuffer while the simulator is not booted. A capture left open after a shutdown called into the dead simulator once a second, which leaked memory and, over days, CPU.
- e4e11f5: Require successful Simulator boot completion before launching an installed app or reporting readiness. In the foreground CLI, report boot, launch and deep-link startup failures as JSON under --quiet.
- e49a254: Keep toast dismissal timers running after touch taps on screenshot and other preview notifications, while preserving mouse hover pauses.

## 0.6.3

### Patch Changes

- dd19174: Combine browser wheel deltas per display frame after sending the first event immediately, and cancel buffered scrolling when touch input starts, the page becomes hidden, or the preview is cleaned up. Requires a simulator host that buffers excess wheel distance across screen-edge reanchors.

## 0.6.2

### Patch Changes

- 19801ba: Recover simulator capture after framebuffer loss or silent surface swaps, with recovery logs and stats.
- 0a1c7a9: Deliver input rejection codes and reasons reliably before closing the underlying connection, while bounding cleanup for unresponsive clients.
- 20931f1: Optimize session recording MP4s for network playback so players can load the recording index before downloading the media. Keep the encoder-flush timeout from cancelling MP4 finalization, and report its duration in the recording log. Recording bitrate and resolution are unchanged.
- dcc46a5: Session recordings now request keyframes every 60 submitted frames or one second of recording time, instead of 120 frames, reducing decoding work when seeking. Source pauses can leave longer gaps; the first resumed frame is a keyframe. A still screen records about 8 MB a minute instead of 4.6; with motion, recordings grow by about 10%.
- c8a9613: Reduce input delays after wheel scrolling by pacing accumulated scroll movement without waiting for the gesture idle timeout on each input message.

## 0.6.1

### Patch Changes

- f78dec6: Internal change: session tokens must not be empty and can now contain only letters, digits, and `-._~`. Other tokens are refused, and the CLI tools throw an error.

## 0.6.0

### Minor Changes

- e066832: Add `GET {base}/api/apps/icon?bundleId=<id>`, which returns an installed app's icon as `{ok, bundleId, icon: {mimeType, data} | null}`, the same shape as serve-emu's route, with `bundleId` in place of `packageName`. `/api` advertises it as `appIconEndpoint`. A remote client behind a tunnel can read the icon with one request, and does not need the exec-ws socket.

## 0.5.0

### Minor Changes

- 4e80b34: `POST /api/screenshot` reports the session artifact save in the
  `X-Expo-Screenshot-Artifact` and `X-Expo-Screenshot-Artifact-Error` headers,
  and the tunneled preview's screenshot toast says whether the capture was saved
  to the session artifacts.
- f68dd10: Save each `/api/screenshot` capture to `EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY`
  when it is set, and record each manual screenshot in the event log.
- 08a589f: An ungated preview now answers only for `localhost` and IP addresses. Other `Host` headers get 403, which stops a DNS rebinding page from reading the session token. Pass `--allow-any-host-when-insecure` (`allowAnyHostWhenInsecure` when embedding) to answer for any name; that is insecure without `--require-token`. Token-gated previews are unchanged.
- fca3213: Export network capture as HAR. The tools panel downloads the session HAR, `{base}/network-capture.har` and `{base}/network-capture.ndjson` serve it, and `serve-sim capture har -o <path>` keeps a separate recording that starts with the session's earlier requests and continues through capture restarts. A recording that already holds requests is replaced only with `--force`.
- 8b80983: Add a network capture panel to the preview tools: live requests grouped by host, with status, timing, and size, and each request's headers and bodies when capture keeps them. The panel turns capture on or off, clears the list, and shows why a request has no body.
- 58266fb: Record native video with a hardware H.264 session, and resize viewer frames on their own queue instead of the frame pump.
- 30ed543: Reuse one native-resolution simulator capture for recording and WebRTC viewers, avoiding a second framebuffer read while keeping viewer scaling separate.
- a68a224: Add network capture for iOS simulators. `--network-capture` records HTTP(S) traffic from third-party apps through a local mitmproxy, metadata only by default; `--network-capture-field` opts into headers, query values, and bodies, with credential headers redacted. Capture requires mitmproxy. On a host reachable beyond loopback, serve-sim allows it only with `--require-token`, and expo-device-hub, which has no token gate, refuses it.
- fd8d7da: Add `serve-sim record-video` and finalize active recordings during shutdown.
- 7ceafdb: Share one H.264 encode across WebRTC viewers, with one shared resolution for all viewers and recovery for a peer that libwebrtc reinitializes.

### Patch Changes

- b6a50db: Cover network capture with an end-to-end test that sends real app requests through the capture proxy, including startup requests, headers, query values, and a 3 MB upload.
- 1e72199: Restore iPhone Duo touch input after the simulator reboots in the same serve-sim process. The reset applies only to the rebooted device, so other devices on the server keep their input.
- fa99cc3: Stabilize crash ingestion and keyboard focus end-to-end tests by grouping a seeded recurrence of one OS-written crash and waiting for the preview input socket to open.
- 1ff3fd9: Hold the shared WebRTC H.264 encoder to its target bitrate over short windows, and send a keyframe to a viewer whose sender paused briefly once the one-second refusal limit ends. `/webrtc/stats` reports the pump's timer lateness, libwebrtc submit time, and `sharedCanvas.lowLatencyFallbacks`, the times the shared encoder fell back from low-latency to default rate control. The video frame rate menu offers 120 fps (the MJPEG menu stays at 60).
- b8ed56a: Skip WebRTC frames whose content did not change, and send each fresh frame when it arrives, up to 1.5 times the configured frame rate. The latest frame still repeats at the configured rate while the screen does not change.
- 9800ffa: Release stale simulator input sockets after missed pongs and retry temporary input refusals in the preview.
- 955a928: Keep the preview server's own port in a device's state when a device is started through a tunnel, whose Host header carries no port. The state no longer points at port 0, so metrics and recording reach a second device.
- c907e7f: Document the native video pipeline: shared encode, hardware recording, and the viewer resize queue.

## 0.4.0

### Minor Changes

- 38af3d4: Publish `@expo/serve-sim` from the `expo-device-hub` monorepo. Versions start at 0.4.0, above the 0.3.4 release from `expo/serve-sim`.
