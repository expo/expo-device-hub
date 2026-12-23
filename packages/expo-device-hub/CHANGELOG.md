# expo-device-hub

## 0.30.0

### Minor Changes

- 51145e2: Add Android Emulator `environment`-mode camera launch preparation, gRPC `VirtualSceneService/reloadEnvironment` feed engine, per-instance registry invalidation, and detach/restart scene preservation in `serve-emu` and `@expo/hub-android-utils`, with automatic fallback to `imagefile:` mode on emulators older than 36.6.11.
- 7c3cdef: Add a Microphone section to the inspector of an Android emulator. It plays an audio file into the emulator's microphone when an app records, with Loop, Play or Replay, and Clear. It can also stream the browser's microphone. The host microphone is never used.
- ecea989: Retain one-shot Android emulator microphone clips at end-of-file for replay (`POST /api/microphone/replay`) and live loop toggling (`PATCH /api/microphone/audio?loop=true|false`), and add a bounded 240 ms resampling jitter buffer for live microphone streams.
- 17efef4: Stream live audio into an Android emulator's microphone over `/ws/microphone`, without a video session. Each binary frame holds a sample rate and mono 16-bit PCM. The newest socket, upload, or stop owns the microphone, and a socket that loses it gets a `mic-stopped` message before it closes.
- 8b7b5f7: Add a simulated microphone for the iOS Simulator. A serve-sim session arms it for user apps at session start. An app can then record on a Mac that has no audio input, and it records silence until a source is set. `serve-sim mic enable --file <path> [--loop]` plays an audio file when an app records, and `serve-sim mic play` starts or replays the file immediately. `serve-sim mic switch <silence|file|stream>` changes the source without an app restart. `serve-sim mic status` reports the feed, and `serve-sim mic disable` stops it. The Tools panel of the preview has a Microphone tool that sends an audio file or the viewer's browser microphone to the Simulator. The browser microphone opens only after the viewer selects it in the panel. The microphone of the host is never a source. A page that shows the preview in an iframe must add `microphone` to the iframe's `allow` list for the browser microphone.

  The serve-sim that `expo-device-hub` bundles now includes the simulated microphone and its native files.

### Patch Changes

- 002b77a: Reduce iOS simulator camera helper and injector CPU and memory usage by lazily faulting IOSurface ring slots, rendering the placeholder directly into ring surfaces with dirty-rect updates, decoding pushed browser frames directly via CoreImage without CoreGraphics's RIP cache, and using an 8-bit BGRA working format in the injector.
- ee0de04: Give the token gate's access cookie a one-day `Max-Age`, so a framed preview keeps it when iOS evicts Safari in the background and restores the tab, instead of showing the token prompt.
- ba09f3e: Keep every part of an audio file that plays into the simulated iOS microphone when the Mac is busy. A delay could skip parts of the file.

## 0.29.0

### Minor Changes

- a068460: Play an audio file into an Android emulator's microphone, so an app that records hears it. Use `POST /api/microphone/audio`. The audio flows while an app records.

### Patch Changes

- d84ec69: Stream video from an Android in Mac compositor using the host H.264 encoder.
  Keep accessibility taps aligned with the selected Android element after rotation.
- d84ec69: Save Android session recordings for the device bound to the AIM compositor even when discovery lists it as physical.

## 0.28.0

### Minor Changes

- eca3c19: Android screenshots take an optional `{"automation": true}` JSON body, as iOS screenshots do. An automated capture returns the same image and metadata but does not save a session artifact. `GET /api/screenshot` on serve-emu lists the supported options, so a client can check for automation before its first capture.

### Patch Changes

- 76c4037: Several Hubs can now stream and record the same emulator through the emulator capture agent. The agent (protocol 4) gives each consumer its own encoder and settings, up to four consumers for each emulator (hello reports `maxConsumers`), and still copies each frame once for all of them. No consumer replaces another. When every slot is in use, the agent refuses the new consumer: that Hub streams with gRPC, and its recording takes the stream's packets instead of failing.
- 90062b6: Add an opt-in Linux NVIDIA capture agent with CUDA frame copies and transforms and NVENC encoding, sharing the existing streaming and independent recording protocol. Enable it with `EXPO_EMULATOR_CAPTURE_BACKEND=nvidia npx expo-device-hub --experimental-emulator-capture`.
- 12f6d6d: Show Duo playback recovery in a translucent card so the 3D preview remains visible.
- c19fd74: Expose WebRTC playback state and an immediate resume action so consumers can present recovery before the first frame. Device Hub shows recovery above flat and Duo previews when autoplay is blocked, without sending device input.

  Consumers that render `DeviceScreen` directly must use `usePlaybackRecovery(client)` and present recovery outside hidden or inert media wrappers. `DeviceScreen` does not render playback notices.

## 0.27.0

### Minor Changes

- 04ed6aa: Android recordings using emulator capture now continue through stream changes, rotations, and folds, and retain valid footage after capture interruptions. Use `npx expo-device-hub --platform android --experimental-emulator-capture --android-recording-directory ./recordings` to record at full resolution independently of the stream.
- 229a2bc: Add opt-in emulator capture on Linux x86-64, requiring system x264 build 165 and glibc 2.38+. The capture worker reads frames back on the CPU, one post late; renderer-lock contention is still possible. The README covers launching with the agent without the Hub.
- 01535ae: Add experimental emulator capture for Android emulators on macOS with Apple silicon. Turn it on with `--experimental-emulator-capture`, or with `EXPO_DEVICE_HUB_EXPERIMENTAL_EMULATOR_CAPTURE=1` for `expo start`. The Hub then installs the new `expo-emulator-capture` package, boots emulators with its agent and `-gpu host`, and streams them through the VideoToolbox hardware encoder as a new "Emulator capture" stream source, with scrcpy for input. It becomes the default source for emulators with the agent; other emulators use gRPC. The picture and touches follow rotation, and foldable emulators keep streaming when they fold or unfold. The stream source select shows the new source in every Hub, with the reason when it cannot be used. `@expo/hub-client` adds the `emulator-capture` source and the `unavailableModes` reasons.
- 7e0246d: Android: on an Apple silicon Mac that is not a virtual machine, the Hub uses `-gpu host` for AVDs with no saved GPU settings, so they render on the Mac's GPU instead of a software renderer. Saved GPU settings (including Auto and GPU-disabled settings) are preserved; an unreadable configuration is left to the emulator. Other hosts default to `-gpu auto`, and a `-gpu` in `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` still wins. On such a Mac, the "Live" status of an emulator that renders on the CPU shows in the warning color with a chevron, and opens details on using GPU rendering for better performance. Stream options now shows whether an Android device renders on the CPU or the GPU.

  The renderer probe checks online Android devices directly, with a bounded adb lookup, without waiting for iOS simulator discovery or AVD metadata. It recognizes GLES and initialized Vulkan rendering; ambiguous Vulkan devices remain Unknown. The CPU warning popover stays visible in narrow panels and shifts at viewport edges.

### Patch Changes

- 33b0900: Release CoreDevice display metadata after each foldable Simulator display refresh.
- 287e27c: Replace an empty cached scrcpy server before starting Android video or control sessions, instead of repeatedly failing to start the server.
- 1efedd6: Cancel streaming responses when a standalone Hub client disconnects before the route returns.
- e019463: Android: wait for a device to finish booting before starting its stream. adb lists an emulator seconds before Android starts its system services, so a session started in that window failed (scrcpy's input `NullPointerException`, or "could not wakeup … Can't find service: power") and the Hub answered every request with "cooling down after a failure" until a retry succeeded.

## 0.26.2

### Patch Changes

- 78a7a5a: Keep Android permission reads and changes in order after lost replies.
- 69d7e13: Include Pixel Fold and Pixel Pro Fold phones, Small Phone, Medium Phone, Pixel Tablet, Small Tablet, and Medium Tablet in supported Android devices and new-device choices.
- 103c740: Taps and swipes on an Android emulator in gRPC screenshot mode now land where they are aimed when the emulator is turned while the app stays upright, such as the home screen, and when an orientation lock turns the screen while the emulator stays upright. With gRPC input, touches on a turned emulator also no longer land a quarter turn away in apps that rotate with it.
- 3032808: Add iOS app permission controls with native service readback.
- 775823e: Remove Node's module-type warning from Simulator control output in Device Hub.
- c115309: Apply Simulator permission changes through native services and read back their state.
- cbaf180: Keep Simulator permission requests ordered across reconnects and reject writes that wait too long to start.
- 7968ab9: Ship the native Simulator permission helper with Device Hub.
- 31bf20c: Read back permission updates in order and keep Retry available after failures.
- d3de1da: Fit the dashboard to the visible page on tablets. In iPad Safari and in Chrome on Android tablets, the end of the sidebar and the device controls no longer go below the bottom edge.

## 0.26.1

### Patch Changes

- 9f38980: Re-releasing because promotion to `latest` failed.

## 0.26.0

### Minor Changes

- 6133f01: Add optional screenshot width limits and JPEG output, while preserving native PNG and legacy base64 PNG responses. Screenshot responses report capture, encoding, and artifact timings.
- e48ed23: The 3D preview now uses Expo's own device models, and it also shows the iPhone 18 Pro, the Pixel 9 Pro, and the Pixel 9 Pro Fold with the live screen. Other devices keep the flat preview.

## 0.25.0

### Minor Changes

- bce1c89: Adding a device now has two steps. The + button of the simulator or emulator list opens a menu of the recent devices, each with its OS version; a click boots the device. The last row of the menu, "Create new simulator" or "Create new emulator", opens a new modal with the name, the OS version, and the model of the device. A boot that fails opens a dialog with the reason from the host.
- e2b8525: The device screen loads like the screen on the Expo website. A selected device shows its shape at once, in its real proportions. Until the stream connects, the black screen shows a glow that moves around its edge, and the first frame fades in above it. A session that fails before its first frame says why on the screen. The dot of the status pill pulses while the status is Loading, Reconnecting, or Live.
- ab70b74: The sidebar now has the look of the website's preview settings: sections with a hairline and a title row that takes a fill under the pointer, select boxes of one width, switches that turn blue when on, and pill buttons. The simulator and emulator lists show the platform's mark before each device name, the OS version at the right, and the selected device on a blue surface. The current app is in a card with its icon, name, and app ID.

  The inspector no longer adds and removes sections and options while a device connects or reconnects. A selected device always has the sections and options of its platform. An option that cannot change now keeps its last value and is locked, and a tooltip gives the reason. An option whose value is not known shows a dash.

- 2a32592: The toolbar under the device now has the look of the website's device controls: one rounded bar of round icon buttons, with a dark tooltip above each button that says what it does. An Android device also has Back, Recents, and Dismiss keyboard in the toolbar, next to Home. Take screenshot and the Clipboard menu show a spinner while their action runs. The buttons have new accessible names, such as "Go to home screen", "Take screenshot", "Reload app", and "Rotate device".

### Patch Changes

- 1cfe87e: Show the Android launcher icon of apps whose adaptive icon bitmaps carry an API level in their resource config, such as `xxxhdpi-v26`. This affects apps with a minSdk below 26, for example Expo Go, which showed the placeholder icon before.
- c1c62d7: Dashboard controls now share one hover, press, and keyboard focus behavior. Buttons, selects, switches, text fields, and device rows show the same blue focus outline for keyboard focus. A hover fill no longer stays on a control after a touch, and a locked control no longer reacts to the pointer. The toolbar tooltips and the hints of disabled controls use the same tooltip.
- c2eefa5: Make the sidebar's unsupported-device warning open explanatory details without selecting the device.

## 0.24.0

### Minor Changes

- 3df743a: Android screen recordings of a foldable emulator now survive folding and unfolding. With gRPC capture, the Hub records a foldable on one fixed canvas that fits both displays and centers the shown display on it. `session.json` then has a `deviceStates` timeline, in the format of serve-sim's iPhone Duo recordings: at each change, the display (`inner` or `outer`), its native size, its place on the canvas (`contentRect`), the hinge angle, and the UI `orientation`. The hinge is read over the emulator's gRPC controller every 100 ms and at once when the emulator reports a posture change, and the recording has a keyframe at least once a second, as serve-sim's recordings. The recording status from `/api` has `followsFold: true` for such a recording, and `POST /api/fold` answers 409 while a recording that cannot follow a fold runs. In hub-client, `DeviceFold` has an optional `unavailable` reason. On Android, it is the recording lock only while the recording does not follow folds, so fold commands and the Hub's Fold settings stay available during a recording that does. Rotation and stream changes stay locked while a recording runs.

## 0.23.2

### Patch Changes

- 1e5f890: Show the foreground app's name on Android. serve-emu now reads the label with
  `aapt2 dump badging` from the APK it already pulls for the icon, and returns it as
  `label` from `GET /api/apps/icon`. Before, it searched `dumpsys package` output,
  which has no label, so the name was always missing. The Android client keeps the
  label and the icon across foreground polls of the same build, reads them again
  after a reinstall with a new version or build, and retries a failed read.
- 9ea899f: Android boots no longer reuse the console port of an emulator that is still booting or offline, and a boot that finds a different AVD on its allocated serial now fails, and stops the emulator it spawned, instead of returning that other emulator.
- ab2ba42: Android: one device that fails its check no longer hides the other devices. An emulator whose `adb emu avd name` fails, such as one connected over the network, now shows by its serial.

## 0.23.1

### Patch Changes

- 021f335: Return screenshot metadata from serve-emu responses. The rotation is read right before and right after each capture and is reported only when both readings agree with each other and the image, with no Hub rotation command between them; width and height come from the PNG.

## 0.23.0

### Minor Changes

- 09b61b1: Show each device in the screen shape of its model in the Hub dashboard, as on expo.dev: the corners of each iPhone, iPad, Pixel 9, and Pixel 10 model, and the display that an iPhone Duo or a Pixel Pro Fold shows, turned with the device. A device without a known shape shows the whole stream rectangle, with no generic corners. The device frame artwork of the iPhone 17 Pro, the Pixel 9, and the Pixel 10 Pro is removed, and the inspector's "Show device frame" option is now "Show device shape": off, the screen is the whole video rectangle. The option is disabled for a device without a known shape, or whose model the server cannot name, and in the iPhone Duo 3D view, where it does not apply. `InspectorSections` takes `screenShapeAvailable`, and hub-components exports `NO_DEVICE_SHAPE_DESCRIPTION` and `DEVICE_SHAPE_2D_ONLY_DESCRIPTION`. The Hub server sends each device's `model` and no longer sends `deviceFrame`. `Device` and `NewDeviceRequest` take an optional `model`, and `PhoneFrame` and `StreamPanel` take `DeviceShape` from `@expo/hub-client/shapes` as an optional injected prop, so a consumer that does not pass it does not bundle the shapes. `showScreenShape` replaces `showDeviceFrame` and `deviceFrameAssets`, and the `deviceFrame*` exports and `NO_DEVICE_FRAME_DESCRIPTION` are removed.

### Patch Changes

- d033e46: Avoid Darwin filesystem metadata lookups when discovering TCP listeners, so unrelated mounts do not delay port reclamation when starting a server.
- 154e80a: Capture default Simulator screenshots, including resized and JPEG requests, without starting video when the device profile and runtime enumeration verify one usable display. Keep native display selection when the evidence is missing, ambiguous, or conflicting. Reuse native capture for existing sessions, including sessions created during display verification.

## 0.22.1

### Patch Changes

- 6e4cd83: Keep the device sidebar and inspector in single-device mode, and hide all device lifecycle controls there: boot, create, Shut down, Start and Remove.

## 0.22.0

### Minor Changes

- fced3d6: Allow foldable Android emulators to set hinge angles from 0 to 180 degrees through `/api/fold`, with device-range validation and confirmed readback. Fold status now includes the hinge range, and ambiguous rounded readings get time to settle before an angle write answers.
- fced3d6: Expose Android emulator folding through `client.fold` and `capabilities.fold`, with angle controls and closed, book, and open presets in the existing dashboard. Controls honor recording locks and remain hidden unless the emulator reports a supported 0 to 180 degree hinge range.

### Patch Changes

- 0d95b3d: Try the Android scrcpy server download up to 3 times on a temporary failure, and let `SERVE_EMU_SCRCPY_BASE_URL` point the download at a mirror that keeps the GitHub release layout. If the mirror fails, the download falls back to GitHub.

## 0.21.0

### Minor Changes

- c27ada7: Show one spinner while a device screen loads, on the device's own surface instead of a black screen, for iOS and Android and for the iPhone Duo's 2D and 3D previews. The status pill says "Loading" until the screen, or the 3D model with its first display frame, appears. A stream that drops after it loaded keeps its last frame and shows "Reconnecting" without a spinner. Stream errors appear as one notice over the screen, also over the 3D preview. A 3D model that does not load in 30 seconds while the tab is visible falls back to the flat screen until you select 3D again or switch the device.
- 480a9cb: In a large window, the iPhone Duo's 3D model is about as large as the 2D preview, which uses the same 480 px short-side cap as other devices. In a smaller window the 3D stage shrinks to the stream area between the device name and the toolbar, and the model keeps a 32 px margin on each side, so there it is 64 px smaller than the 2D preview. Folding, rotating, or switching displays never resizes it, and the 2D preview keeps its size.
- 05edb0b: Add iPhone Duo support to the Hub: fold controls in the inspector, Option+Shift+1–5 pose shortcuts, and a live 3D model of the device that folds with the hinge, or its active display flat in 2D.

### Patch Changes

- de14fb6: Show the whole iPhone Duo cover screen in the 2D WebRTC stream. The picture was stretched and its right edge was cut, which showed as a dark stripe. serve-sim now draws it from the top-left corner of the shared canvas, with black bars right after the picture, and the screen views pin the frame to the top-left.

## 0.20.0

### Minor Changes

- 91a29eb: Add an Orientation select to the dashboard's Device options, which appears once the client has a pose, from a pick or a report, and shows a pick right away. The select and Rotate are unavailable during an Android recording, and on iOS while the simulator cannot take input.
- e262c36: serve-emu's `POST /api/orientation` now also accepts `portrait`, `landscape_left`, `portrait_upside_down` and `landscape_right`, counted from the natural display so tablets are named right, and returns the locked `pose`; `landscape` stays as an alias for `landscape_right`. `GET /api` and `/health` now report the shown pose as `pose`.
- 8589ebf: serve-emu's `--transport webrtc` now makes WebRTC the only video transport, as serve-sim's does. A video WebSocket is refused with `stream_transport_locked` (HTTP 409 on the standalone server, close code 1008 through `createRouter`), the input-only `/ws?video=0` socket still works, and `/api` lists only `webrtc` in `viewerTransports.available`. The default `--transport websocket` still lets each viewer choose WebSocket or WebRTC.

### Patch Changes

- 0c8f2a8: The Hub's Android device frame now follows the pose the emulator reports, including upside down and both landscape sides.
- a6b40fa: Add `recordingLock`, the reason a running Android recording locks rotation and stream changes, and `recordingControlsLocked`; calls to the locked controls are silently ignored meanwhile. `areRecordingControlsLocked` is deprecated in favor of `recordingLock`. Custom `DeviceClient` implementations and mocks must add these required members.
- 20cc264: Fit the Hub viewer above the phone keyboard, add mobile keyboard and full-screen controls, group the inspector toggle with those controls, and give the device more room on small screens.
- 20cc264: Show the device inspector in the left sidebar, below the device lists, and remove the right sidebar. Remove the toolbar Theme button, move the phone Keyboard toggle into the Clipboard group, and pin the phone Full screen button to the top-right corner.
- 92f86cd: Disable Android emulator usage metrics collection explicitly when launching emulators, avoiding the metrics consent warning and future blocking prompt.

## 0.19.1

### Patch Changes

- 32b4ccf: Stop the device list from hanging when CoreSimulatorService stops responding. `simctl` calls now time out after 30 s and report that the command did not respond.
- 0665a67: Fix about three seconds of lag in the iOS Simulator preview on Chromium. The vendored serve-sim stream now declares that frames are never reordered after its encoder falls back to default rate control.

## 0.19.0

### Minor Changes

- 96d74b8: Add single-device mode to lock the Hub to one device and hide the sidebar.

## 0.18.1

### Patch Changes

- 16dcce4: Fix pnpm installation failing on the node-datachannel install script by using prebuilt platform packages that do not need install scripts.
- 660da0e: Retry temporary Android WebRTC offer conflicts when capture or the device session changes during setup.

  Refuse standalone Android WebRTC offers for a selected device that is no longer active, so recovery cannot connect to a different device.

- 174f551: Advertise the effective Android idle repeat interval and recover gRPC screenshot streams that stop delivering frames, while allowing scrcpy and slow custom repeats to stay idle. Indicate pending automatic recovery when a locked iOS codec ladder restarts.

## 0.18.0

### Minor Changes

- c2ae06b: Paste and copy text between the browser and an iOS Simulator using the dashboard Clipboard menu or Command+V/Command+C. Show centered clipboard feedback, offer manual clipboard fields when browser access is blocked, and release the clipboard reader when the CLI stops.

### Patch Changes

- 563b357: Refresh the shared Hardware Keyboard setting when another viewer changes it. Hub connections still start with Hardware Keyboard off so browser-layout typing works.

## 0.17.3

### Patch Changes

- 69f5907: serve-emu now omits scrcpy server options that already hold the server default. With the Hub's default stream settings, the `app_process` command line drops from 344 to 198 bytes. Some Samsung devices, such as the Galaxy M22, abort the scrcpy server when the command line exceeds about 255 bytes, and the Hub listed them but never started their stream. Custom serve-emu settings, such as `--repeat-frame-ms` with a non-default bitrate, can still exceed that length.

## 0.17.2

### Patch Changes

- 3fc89c6: Expose `inputError` on `DeviceScreenClient`, and keep Android video live when only the input socket fails. Render the input-error notice in the Hub phone frame while consumers continue to own their UI.
- 0eccaea: Android screenshots of a foldable emulator are valid PNGs of the screen in use. Before, `screencap` added a warning in front of the image and captured the inner display, which is off while the device is folded.

## 0.17.1

### Patch Changes

- 14850d3: Accept serve-sim's share options for interface compatibility. They have no effect in the Hub.

## 0.17.0

### Minor Changes

- 9d50a4d: Ship the serve-sim pasteboard helper, so Hub simulator previews can use the token-protected pasteboard read and write APIs.
- fc0a29e: Copy selected simulator app text to the browser clipboard from the Hub preview toolbar.
- 69dac3b: Let embedded Hub previews ask the embedding page for clipboard-read permission when a browser clipboard read fails.
- 63f3ac2: Paste browser clipboard text into simulator apps from the Hub preview keyboard or toolbar.
- 89a2f39: Read simulator app clipboard text in Hub previews when simctl cannot access the pasteboard.
- 27d5a91: Add `--cors-origin <origin>` to let a page on another origin use the Hub with `@expo/hub-client`, on iOS and Android. It takes the same values as serve-sim's `--cors-origin`: an origin, or a subdomain wildcard such as `https://*.expo.dev`.

### Patch Changes

- c65c8b8: Keep iOS session recording in the same MP4 across network-capture reboots, resuming with fresh frames and a keyframe after boot completes. Preserve elapsed timestamps and record reboot interruptions in the manifest.
- b819c39: Preserve iOS recording finalization during shutdown and clean up capture when startup is interrupted.
- 27df089: Keep iOS recordings through transient control stalls, and preserve partial recordings when encoder finalization fails.
- c42a827: The Hub now discards an upload that it answers without reading, such as one the token gate refuses or one whose route fails. Before, a large refused POST stayed paused, and the next request on the same keep-alive connection waited forever.
- c42a827: Under `--require-token`, the Hub's 401 for a missing token on a serve-sim or serve-emu route now carries that backend's CORS headers. A page that the backend allows, such as a `--cors-origin` page, can read the refusal instead of getting a network error.
- 8ab2a61: serve-emu now answers every route with its CORS policy and answers every preflight, as serve-sim does. A page on a loopback origin can use the Android backend of a Hub on a loopback address, and an allowed cross-origin page can read the screenshot artifact headers. `allowedOrigins` also takes serve-sim's subdomain wildcard, such as `https://*.expo.dev`.

## 0.16.0

### Minor Changes

- 5317c57: The CLI now records the metadata of each running Hub in `server-<port>.json` in `$TMPDIR/expo-device-hub` (or `EXPO_DEVICE_HUB_STATE_DIR`).

### Patch Changes

- 3e3c70a: Find the Android SDK in predefined search paths when `ANDROID_HOME` is not set.
- cf4c0b2: Advance the iOS Rotate button through requested orientations while screen readback is delayed or an app declines a pose.
- c49d95a: Add a `/healthz` endpoint that answers `200 {"status":"ok"}` without the session token.
- cf4c0b2: Wait for helper admission before sending iOS input when the helper advertises `inputAdmission`. Legacy helpers continue accepting input when the socket opens.
- 8450057: Keep regular iPhone preview rotation when returning to portrait-only apps such as Home.

## 0.15.3

### Patch Changes

- 16a6fed: Read and update Android appearance asynchronously, and keep device controls in sync with appearance changes made on the device.
- c731773: `deviceSettingsStatus` now reports iOS discovery, connection loss, and recovery, so consumers no longer need the video status. Failed refreshes report `'error'` and keep cached settings. The Hub dashboard disables unavailable settings.
- dd19174: Combine browser wheel deltas per display frame after sending the first event immediately, and cancel buffered scrolling when touch input starts, the page becomes hidden, or the preview is cleaned up. Requires a simulator host that buffers excess wheel distance across screen-edge reanchors.

## 0.15.2

### Patch Changes

- 4822dc0: Keep the Node server running when middleware rejects a POST and cancels its unread body. Return the rejection response and drain the remaining upload without closing the response socket.
- b2f5247: Release held Android touches when a preview tab disconnects, without lifting another viewer's touches.
- f78dec6: Internal change: session tokens must not be empty and can now contain only letters, digits, and `-._~`. Other tokens are refused, and the CLI tools throw an error.
- 5f863e0: Run `avdmanager` and `sdkmanager` on Windows, where they ship as `.bat` wrappers.

## 0.15.1

### Patch Changes

- ffa6c99: Stream physical Android devices over scrcpy instead of inheriting the emulator-only `grpc-screenshot` default, and stop broadcasting `video-session` for scrcpy restarts that keep the same size, which sent WebCodecs viewers into a keyframe-reset loop.

## 0.15.0

### Minor Changes

- 4ec7c01: Add `--require-token` to the standalone CLI, the same flag as in serve-sim. The CLI mints a session token and prints links that carry it. The dashboard, the Hub API, the vendored serve-sim and serve-emu routes, and every WebSocket then need the token: a link trades it for an HttpOnly cookie, scripts send `Authorization: Bearer <token>`, and a page load without it shows a token form. `/readyz` stays open. `--frame-ancestor <origin>` lets another site frame the gated Hub. A Hub that listens on the network without the flag now prints a warning.
- 9d3266f: Append emulator flags from `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` when the Hub boots an Android emulator, e.g. `-gpu host` to render on the host GPU instead of the software renderer `-gpu auto` picks without a window.

## 0.14.0

### Minor Changes

- fec1fc2: The vendored serve-emu now accepts only `POST /api/screenshot`; `GET` returns 405.
- ca5ae0e: Show a screenshot toast in the dashboard with a thumbnail, a "Download again" action, and the session artifact outcome, in place of the status line under the controls.
- f68dd10: Save preview screenshots to `EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY` when it is
  set. On iOS, each manual screenshot appears as an event.
- a68a224: Add network capture for iOS simulators. `--network-capture` records HTTP(S) traffic from third-party apps through a local mitmproxy, metadata only by default; `--network-capture-field` opts into headers, query values, and bodies, with credential headers redacted. Capture requires mitmproxy. On a host reachable beyond loopback, serve-sim allows it only with `--require-token`, and expo-device-hub, which has no token gate, refuses it.

### Patch Changes

- 08a589f: An ungated preview now answers only for `localhost` and IP addresses. Other `Host` headers get 403, which stops a DNS rebinding page from reading the session token. Pass `--allow-any-host-when-insecure` (`allowAnyHostWhenInsecure` when embedding) to answer for any name; that is insecure without `--require-token`. Token-gated previews are unchanged.

## 0.13.0

### Minor Changes

- 980ff0a: Sync the vendored serve-sim with `@expo/serve-sim` 0.3.4 (upstream `expo` branch at `c91e75b`).

## 0.12.0

### Minor Changes

- 1b3086e: Expose Android emulator fold capability, posture, hinge angle, and confirmed fold/unfold controls through serve-emu.

## 0.11.0

### Minor Changes

- 8cbaa35: Add an Accessibility inspector section that lists the accessible elements of the current iOS or Android screen and taps one on click.
- 6d11421: Show live CPU, memory, and network charts for the foreground Android app.
- 3d13723: Show the real launcher icon of the foreground app on Android. serve-emu gains
  `GET /api/apps/icon`, which pulls the base APK and resolves the adaptive icon's
  foreground bitmap with `aapt2`.
- 49275f5: Add pinch and pan on Android. Alt-drag or two fingers on the streamed screen now reach the emulator as two pointers.
- 620512c: Add an Android on-screen keyboard control to the shared device options UI.
- 66c48ed: Add a Permissions section that lists the foreground app's permissions and can grant, revoke, or reset them on Android emulators. iOS follows once serve-sim serves them over HTTP.
- 6d17e43: Add a Location inspector section that points an Android emulator or an iOS simulator at one coordinate, by preset or by typed latitude and longitude. iOS can also clear the fix.
- 12616f5: Allow clients to select the active iPhone Duo surface without changing the hinge angle.
- ada9916: Update the vendored serve-sim to `@expo/serve-sim` 0.3.0 (upstream `expo` branch).

### Patch Changes

- de58f2a: Show Android screen recording status in the Hub.

## 0.10.1

### Patch Changes

- 5ee7d90: Forward gRPC frames to FFmpeg as soon as its input is ready.

## 0.10.0

### Minor Changes

- 56e6f33: Add Android reduce-motion and increase-contrast controls to the shared device options UI.
- 06df67a: Add an Android bold-text control to the shared device options UI.
- ed1da9f: Add an Android display-size control to the shared device options UI, with the resulting smallest-width dp shown beneath it.
- 1e08984: Add optional hardware H.264 encoding for Android gRPC streams.
- c4418f3: Use RGB888 delivery by default for Android gRPC streaming.
- 2f4934a: Add RGB888 image delivery over gRPC to Android streaming.
- a18d697: Add Video FPS and Video bitrate controls to Android stream options for WebSocket and WebRTC playback.
- 9d73330: Default to 60 FPS streaming for both iOS and Android.
- e107419: Add camera image passthrough for Android emulators.

### Patch Changes

- 5755ea6: Prevent the connecting overlay from flashing during a quick initial server connection.

## 0.9.0

### Minor Changes

- 36dd944: Add selectable scrcpy and emulator-gRPC input delivery for gRPC Android streams, defaulting gRPC capture to scrcpy input.
- 76d7e34: Redesign the dashboard to the new Expo look.

### Patch Changes

- 2f34c96: Preserve 60 FPS Android gRPC MMAP capture under normal notification and encoder-timer jitter.

## 0.8.0

### Minor Changes

- c56f6d5: Add runtime Android stream resolution and capture-source controls, explicit PNG/MMAP delivery for the emulator gRPC source in the CLI and UI, use the 60 FPS capture default, expose producer-to-client pipeline diagnostics, and accurately count browser-presented frames while preserving the Hub session across stream restarts.
- d6c1ae8: Add WebRTC stream statistics. Move Android network and font-scale compatibility routes to serve-emu.

## 0.7.1

### Patch Changes

- e2ca548: Honor `X-Forwarded-Proto` in the standalone CLI so WebRTC signaling works behind TLS-terminating reverse proxies.

## 0.7.0

### Minor Changes

- 09ec254: Add a `--hide-boot-device` CLI option that hides controls for booting and creating devices.

### Patch Changes

- 5065b02: Show a compact stream-status pill above the device frame and reveal its identifier on click.

## 0.6.0

### Minor Changes

- ce7fec2: Add Android network and font-size controls to the shared device options UI.
- b1e9c36: Add Android WebRTC streaming

### Patch Changes

- bf38c74: Send iOS screenshot requests with POST to match the updated serve-sim endpoint.

## 0.5.0

### Minor Changes

- 9897a47: Add agentic cursor visuals for argent
- 2ef9430: Add device options, activity graphs, device events, stream controls, and collapsible log sections for iOS sessions.
- 14be971: Add `--hide-sidebar` to the standalone CLI.
- be2b818: Add standalone CLI flags for configuring serve-sim streaming, WebRTC ICE, and metrics CORS.
  Expose EAS-compatible readiness and temporary serve-sim-backed metrics endpoints.

## 0.4.0

### Minor Changes

- 1e21217: Add `--platform ios|android` to the standalone CLI.
- d906816: Add keyboard input and simulator keyboard controls.
- 571207b: Add H.264, and WebRTC iOS simulator streaming.
- e106f9b: Add `--transport mjpeg|h264|webrtc` to the standalone CLI.

## 0.3.0

### Minor Changes

- d5c3290: Added UI to create new simulators and emulators based on the available SDKs.
- f7f6486: Add currently opened application metadata.
- b6d3b9f: Added fullscreen compact view to maximize the device view when used in agentic UIs.

### Patch Changes

- 93a310a, 9282d67: Fixed reading of the last boot timestamp of recent simulators and emulators.

## 0.2.1

### Patch Changes

- f32c4e3: Restore the iOS Save screenshot action. serve-sim's `/api/screenshot` route was lost in its fetch-style middleware rewrite, so the dashboard's Save button silently did nothing for simulators.

## 0.2.0

### Minor Changes

- ce37414: Add a standalone CLI (`npx expo-device-hub`) that serves the Hub dashboard.

### Patch Changes

- 5a98e6d: Add resizable sidebars. Drag the vertical seam between either sidebar.
- 85599c2: Add device rotation support. A Rotate action in the stream controls More menu.

## 0.1.1

### Patch Changes

- 28f3787: Performance and design updates.

## 0.1.0

### Minor Changes

- 4c8cdd7: Initial release
