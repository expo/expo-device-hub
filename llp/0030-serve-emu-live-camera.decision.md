# LLP 0030: Live camera feed for the Android Emulator

**Type:** Decision
**Status:** Draft
**Systems:** ServeEmu, Hub, HubClient, AndroidUtils, CI
**Author:** Claude Opus 5.5, directed by Eric Dauenhauer
**Date:** 2026-12-08
**Revised:** 2026-12-14 (review adjustments: keep 4 Hz accelerometer active while watcher runs, reuse `avd-gpu.ts` AVD lookup, qualify best-effort boot vs `emulatorRestartRequired`, detach and external-restart file preservation with `environment.ini` stored-image recovery, piped stdio SIGPIPE survival observation, resolve Open Question 9 leaving concurrent multi-host writes unsupported, `inUse !== false` and `physicalRotation: null` fallback, post-merge doc cleanup; Gemini 4 Neon, directed by Eric Dauenhauer); 2026-12-11 (event-driven `CameraWatcher` DEX detection, resolved physical rotation, and rejected DEX alternatives; Gemini 4 Neon, directed by Eric Dauenhauer)
**Related:** [LLP 0029](0029-serve-emu-live-camera-injection.research.md) (the research), [LLP 0008](0008-serve-emu-protocol.spec.md#live-camera-socket-wscamera) (the wire contract), [LLP 0020](0020-serve-sim-camera-matches-a-phone.decision.md) (iOS camera decision), [LLP 0026](0026-device-audio-input.decision.md) (device audio input; implementation PRs are unmerged)

> File paths such as `src/…` are relative to `packages/serve-emu/packages/serve-emu`, unless the text gives a path from the repository root.

> **Provenance.** `[confirmed]` marks a decision that Eric Dauenhauer made. `[observed]` claims come from the Phase 0 spike and the Linux CI probe in [LLP 0029](0029-serve-emu-live-camera-injection.research.md), or from the code on `main`. A rule with no tag is a proposal of this document. It becomes a decision when a human reviews this document and makes it `Active`. Until then, the status is `Draft`.

## Context

On `main`, serve-emu feeds the emulator cameras from still PNG files. It launches the emulator with `-camera-back imagefile:<path>` and `-camera-front imagefile:<path>` (`cameraLaunchArgs` in `src/camera.ts`). The emulator reads a file again only when an app reopens the camera, and the camera mode is fixed at launch. [observed: `src/camera.ts`; LLP 0029, candidate C]

The goal is parity with the iOS camera work (ENG-26998): a live browser webcam, an image, a looping video, and a host webcam. The emulator has no gRPC call that pushes video frames into a camera. Phase 0 tested five candidates on macOS and then the best one on the Linux CI runner. [observed: LLP 0029]

## Decisions

### Build from `main`

The Android camera work starts from `main`. It does not depend on the Android microphone implementation PRs (at the time of this decision, both the iOS camera stack and the Android microphone stack were unmerged; `LLP 0020`, `LLP 0026`, and the iOS camera stack have since landed on `main`). [confirmed: Eric Dauenhauer, 2026-12-07] The pull requests copy the microphone stack's socket pattern, but they do not depend on its code.

### Mechanism

[confirmed: Eric Dauenhauer, 2026-12-08]

1. serve-emu and the Hub launch the emulator with `-camera-back environment -camera-front environment`.
2. Before the launch, they write `environment.ini` with `version = 1` into the AVD directory. Its first `scene.mode` is the placeholder (see [Sources](#sources)).
3. To change the picture, serve-emu calls the gRPC method `android.emulation.control.incubating.VirtualSceneService/reloadEnvironment` with the full ini text. The call uses serve-emu's existing gRPC endpoint and token (`ensureEmulatorGrpcEndpoint` in `src/emulator-grpc.ts`).
4. The live browser feed is one reload for each frame. Each reload sets `scene.mode = imagefile:<slot>.jpg`, and the slot changes on each frame.

Why: this is the only tested path that gives live video in an app that keeps its camera open. At 1280×960 and 15 fps, it costs about 5–6 % of one CPU core over a still image on an M5 Pro Mac with `-gpu host` (emulator plus frame sender), with 80–100 ms latency. On the 8-core EAS Linux VM with software rendering, it costs about 29 % of one core at about 20 reloads per second, on top of about 66–75 % for an open camera. [observed: LLP 0029, cost and Linux CPU benchmark] The browser JPEG reaches the emulator unchanged, so there is 1 encode and 1 decode and no transcode. [observed: LLP 0029, results for A]

serve-emu does not change the AVD's `config.ini`. Only the launch flags select `environment` mode, so a boot outside serve-emu and the Hub keeps the AVD's own camera settings. The emulator rewrites `environment.ini` on each reload [observed: LLP 0029 cross-check], so the file stays in the AVD directory after the emulator stops.

### One feed for both cameras

The back camera (ID 10) and the front camera (ID 11) show the same feed. [confirmed: Eric Dauenhauer, 2026-12-07] This matches iOS (LLP 0020), which follows [LLP 0000 constraint 10](0000-expo-device-hub.explainer.md#same-behavior). It is also the only option in `environment` mode, because one scene feeds both cameras. [observed: LLP 0029]

### Cameras are always present; Disable stops only the feed

Android follows the rules of LLP 0020. [confirmed: Eric Dauenhauer, 2026-12-07]

- An emulator that the Hub or `serve-emu --avd --camera` launches always has both cameras, from boot.
- To enable or change a camera source never requires a relaunch of the app. [confirmed: Eric Dauenhauer, 2026-12-08] An emulator that the Hub or `serve-emu --avd --camera` launched with camera enabled and whose pre-boot camera preparation succeeded never reports `emulatorRestartRequired: true`. Note that `bootAndroidHubDevice` (`packages/expo-device-hub/src/server/device-actions.ts`) intentionally falls back to booting without camera flags if placeholder prep fails, and standalone `--avd` can run without `--camera`; on emulator 36.6.11+, those launches yield `mode: null` and `emulatorRestartRequired: true`. Only an emulator that started without `environment` camera wiring needs a restart; see [Emulators booted with the old flags](#emulators-booted-with-the-old-flags).
- Disable stops the feed. The cameras stay. The source changes to the placeholder, so an app that has the camera open shows the placeholder. serve-emu has no way to send the app an equivalent of the iOS session interruption, so the placeholder is the "no feed" state. [inferred: no host-side API for this was found in Phase 0]

Why this costs nothing: the emulator opens a camera source only while an app has the camera open. Idle CPU in `environment` mode equals idle CPU in `imagefile:` mode within noise. A `webcam:` scene opens the host webcam only while an app uses the camera. [observed: LLP 0029, "Cost of cameras that are always present"]

### Host webcam source

The host webcam is a source. [confirmed: Eric Dauenhauer, 2026-12-07] serve-emu selects it with `scene.mode = webcam:<id>` in `environment` mode. The ID comes from `emulator -webcam-list` or gRPC `getHostCameras`.

serve-emu does not use the launch flags `-camera-back webcam0 -camera-front webcam0`. With these flags the guest gets only one camera. [observed: LLP 0029, rule 11]

## Sources

| Source        | `scene.mode`                      | Notes                                                                                                                                                   |
| ------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `placeholder` | `imagefile:<placeholder>.png`     | serve-emu's existing "no image set" test card (`placeholderCameraImage` in `src/camera.ts`).                                                            |
| `image`       | `imagefile:<image-n>.png`         | The stored image from `POST /api/camera/image`. Each upload gets a new file name (see rule 3).                                                          |
| `video`       | `videofile:<video-n>`             | A file that the emulator can play (LLP 0029, rule 10). It loops. No transcode. A new file name per upload.                                              |
| `browser`     | `imagefile:<slot>.jpg`, per frame | Frames from `/ws/camera`.                                                                                                                               |
| `webcam`      | `webcam:<id>`                     | A host webcam, with an ID from the host list (see rule 11). A reload takes about 615 ms while an app has the camera open. [observed: LLP 0029, rule 11] |

The placeholder keeps the existing test card. `feeds[]` in `GET /api/camera` describes the stored still image, not the current source, so `placeholder: true` keeps its meaning on `main`: no custom image is stored (LLP 0008, `GET /api/camera`). `color:#RRGGBB` also works [observed: LLP 0029], and a later change can use it.

## Feed engine rules

serve-emu keeps one feed engine for each emulator serial. The engine follows these rules.

1. **One reload queue, one reload in flight.** Every `reloadEnvironment` call for a serial goes through one queue: live frames, source changes from the socket or HTTP, still-image uploads and deletes, Disable, and the close of the owner's socket. The engine sends a reload only after the previous one returned. Overlapping reloads return `success: true` but can freeze the picture or show the 3D room. [observed: LLP 0029, rule 2] LLP 0008 "Reload queue" gives the order of steps (including detaching a prior non-`browser` source on `start`). Cross-process multi-host writer coordination is tracked in [Open questions](#open-questions).
2. **The latest frame wins.** The engine keeps at most one waiting frame. A new frame replaces the waiting frame. When a reload returns, the engine sends the waiting frame, if there is one. So each hop holds at most one frame. When the source changes away from `browser`, the engine removes the waiting frame and stops applying frames at once, before the source reload. Otherwise a waiting frame could replace the placeholder after a Disable.
3. **A new path for every new picture.** The emulator skips a config that equals the current one. [observed: LLP 0029, rule 3] So the engine rotates at least 3 slot files for live frames (for example `live-0.jpg` to `live-2.jpg`). With one reload in flight, the slot that the engine writes is at least 2 reloads old. Each stored image and video also gets a new file name for each upload. Otherwise a second upload at the same path makes the same ini text, and the emulator keeps the first picture. The engine removes an old file after the reload that replaces it returns.
4. **Write, then rename.** The engine writes each frame to a temporary file and renames it into its slot. [observed: LLP 0029, rule 4: 0 torn frames in 1,726 screenshots]
5. **Check the JPEG before the reload.** A frame must be at least 4 bytes, start with the SOI marker (`FF D8`), and end with the EOI marker (`FF D9`). Bytes after `FF D9` fail the check. The engine refuses other frames and keeps the previous picture. Why: a JPEG that is cut after its scan starts returns `success: true` and shows a damaged frame, on macOS and on Linux. [observed: LLP 0029, rule 5 and Linux CI probe] The check reads 4 bytes. It does not decode.
6. **The extension matches the format.** A live frame is always JPEG in a `.jpg` slot. A still image is PNG in a `.png` file. [observed: LLP 0029, rule 6]
7. **The server never decodes, encodes, scales, or transcodes a live frame.** It writes bytes and sends one gRPC call.
8. **Drain and discard the emulator's stdout and stderr.** Each reload logs 3 INFO lines, about 15–30 MB per hour at 15 fps. [observed: LLP 0029, rule 7] The Hub uses `stdio: "ignore"`. The serve-emu `--avd` launch uses `stdio: ["ignore", "pipe", "pipe"]`, keeping only an 8 KiB bounded tail for boot errors and then draining and discarding output once booted (`src/emulator.ts`). The emulator survives serve-emu process exit cleanly without SIGPIPE termination because Bun inherits `SIGPIPE = SIG_IGN` into spawned children and QEMU ignores `SIGPIPE`. [observed: 2026-12-14 local SIGKILL probe on Android Emulator 37.3.10.0]
9. **Frames are 4:3, 1280×960.** The browser produces them. A 16:9 frame loses 12.5 % on each side. [observed: LLP 0029, rule 9] The engine does not check the dimensions, because that needs a decode.
10. **A failed reload keeps the previous picture.** The emulator keeps the previous scene when a reload returns `success: false`. [observed: LLP 0029] The engine reports the failure to the socket that owns the feed and continues with the next frame. LLP 0008 "Reload queue" gives the rule for a failed source change.
11. **Clients never give paths or ini text.** serve-emu writes `environment.ini` text only from fixed keys (`version = 1` and `scene.mode`). serve-emu makes every `imagefile:` and `videofile:` path under its feed root, from the sanitized serial. The engine refuses to send ini text with a control character in a path. The only client value in the text is a webcam ID. It must be non-empty, have no control characters, and equal an ID in the host webcam list. Why: a newline in a value adds a line to `environment.ini`, for example another `scene.mode` or `background.image.filename`. An empty ID opens the default webcam. [observed: LLP 0029 spike: `webcam:` with no ID showed the host webcam, and `webcam:webcam0` failed]
12. **One gRPC client for each serial.** The engine keeps one HTTP/2 gRPC client (`EmulatorGrpcClient` in `src/emulator-grpc.ts`) for each serial and uses it for every reload. A new connection for each frame adds work at 15 fps.
13. **Disposal and external restart detection.** `disposeCamera(serial)` removes the engine, its queue, its `CameraWatcher` process, its fallback poller, its restart backoff timer, its stored values, and its slot and still-image files. serve-emu calls it when it stops an emulator (or launches a fresh one on that serial). The Hub calls it from `shutdownHubDevice` and `removeHubDevice`, like `disposeMicrophone` on the microphone branch. When serve-emu itself stops without stopping an attached emulator (for example `serve-emu --serial` shutdown or `router.stopAll()`), or detects an external emulator restart on the same port (via gRPC discovery PID/token or watcher exit), it closes the runtime resources (owner `shutdown`, sockets, gRPC client, `CameraWatcher`, fallback poller, timers, queue, and cached state) without deleting feed files on disk, leaving file cleanup to the next successful replacement reload or an explicit `disposeCamera(serial)`. The running AVD's `<avd dir>/environment.ini` is the single source of truth for the persisted stored still image: status, image reads, and engine hydration recover a stored still image only when that AVD's `environment.ini` sets `scene.mode` to an existing `imagefile:` still-image file under serve-emu's feed root for that serial (otherwise the placeholder applies). Why: serials are recycled (`emulator-<port>`), so a new emulator must not get the old engine, `EmulatorGrpcClient`, `mode`, `liveSupported` value, or another AVD's still image, while a running or externally restarted emulator that serve-emu did not stop must not have its active camera file deleted out from under it. LLP 0008 "Disposal" gives the socket behaviour.
14. **No reloads while no app has the camera open.** The engine applies no live frame while `inUse` is `false`. It drops such frames, and keeps only the latest one as the waiting frame. When `inUse` becomes `true` or `null`, it sends that frame. The browser also pauses encoding while `inUse` is `false` and encodes whenever `inUse !== false` (LLP 0008), so this rule protects against a client that does not. When `inUse` is `null` (serve-emu could not read it), the engine applies frames. [confirmed: Eric Dauenhauer, 2026-12-08] Why: on the Linux CI VM, about 20 reloads per second with the camera closed cost about 21 % of one core. [observed: LLP 0029, Linux CPU benchmark]
15. **At most 15 live reloads per second.** The engine starts a live-frame reload at least 1/15 s after the previous live-frame reload started. A frame that arrives earlier becomes the waiting frame (rule 2). Source changes are not limited. [confirmed: Eric Dauenhauer, 2026-12-08] Why: iOS also uses 15 fps. On the Linux VM, about 38 reloads per second at 1280×960 cost about +44 % of one core, against about +29 % at about 20. [observed: LLP 0029, Linux CPU benchmark]
16. **The default frame size stays 1280×960 (rule 9).** Apps that scan codes need the detail. A 640×480 option can come later, as a low-CPU choice: on the Linux VM, it lowered the cost at about 20 reloads per second from about +29 % to about +19 % of one core. [confirmed: Eric Dauenhauer, 2026-12-08; observed: LLP 0029, Linux CPU benchmark]
17. **CI measures the engine's own cost.** A CI job on the EAS Linux VM measures the CPU of the serve-emu process and of the emulator during a live feed, and reports both in the job log. It takes its time from the kernel (`/proc/uptime`), not from Bun's timers. Why: the benchmark's frame sender used about 10–11 % of one core at about 20 reloads per second on the VM, about 5.5–7 times more per reload than on the Mac, and the VM's clocks disagreed. [confirmed: Eric Dauenhauer, 2026-12-08; observed: LLP 0029, Linux CPU benchmark]

## Portrait crop

In portrait, the emulator shows only the left 720×960 region of a 1280×960 frame. This is an emulator bug. The `imagefile:` mode on `main` has the same crop. [observed: LLP 0029, "Framing in apps"]

For the browser source, the browser draws the subject into the left 720×960 region of the canvas when the emulator is in portrait. It draws the full 1280×960 frame when the emulator is in landscape. The server sends the emulator's physical rotation in `camera-status` (LLP 0008). When `physicalRotation` is `null` (for example during `dumpsys media.camera` fallback), the browser derives portrait vs. landscape from the stream's display aspect ratio when available, falling back to portrait if unknown. [confirmed: Eric Dauenhauer, 2026-12-14] The crop follows the physical (accelerometer) rotation, not the Android UI rotation. [observed: LLP 0029] The server does not crop or transcode.

The `image`, `video`, and `webcam` sources keep the emulator's crop, because a fix needs a transcode.

## Emulator version and fallback

`environment` mode needs emulator 36.6.11 or later. [observed: LLP 0029, rule 13; the first Linux probe run: 36.1.9 did not boot in this mode] `VirtualSceneService` is an incubating API, so a future version can change it.

1. Before a launch, serve-emu and the Hub read the emulator version.
2. Version 36.6.11 or later: launch in `environment` mode.
3. An older version, or a version that cannot be read: launch with today's `imagefile:` flags. The still-image path works as on `main`. `GET /api/camera` reports `liveSupported: false`. A request for the `browser`, `video`, or `webcam` source fails with the error code `live-unsupported`.
4. If a reload fails with gRPC status `UNIMPLEMENTED` (12), serve-emu treats the emulator as `liveSupported: false` until it restarts. The owner gets `error` with `live-unsupported`, then `camera-stopped` with `stopped`, and every socket gets a `camera-status` (LLP 0008, "Reload queue").

## Emulators booted with the old flags

serve-emu can attach to an emulator that it did not launch, or that an older serve-emu or Hub launched with `imagefile:` flags. The camera mode of a running emulator cannot change. [observed: LLP 0029, candidate C]

1. serve-emu reads the camera mode from `hardware-qemu.ini` in the AVD data directory, as `readCameraWiring` in `src/camera.ts` does today.
2. Mode `environment`: both facings are `environment`, and the AVD directory has `environment.ini` with `version = 1`. Without that file, every reload fails. [observed: LLP 0029, rule 1] All sources work.
3. Mode `imagefile`: both facings use serve-emu's `imagefile:` feed paths. The still-image path works per facing, as on `main`.
4. Mode `null`: any other value, including mixed facings, or `environment` without a valid `environment.ini`. The camera is not wired, as on `main` (`wiredAtLaunch: false`).
5. In modes `imagefile` and `null`, every socket source change and `PUT /api/camera/source` fails. The code is `emulator-restart-required` when the version supports `environment` mode (`emulatorRestartRequired: true`). Otherwise it is `live-unsupported`.
6. serve-emu never restarts an emulator by itself. An emulator restart ends the app session. The Hub UI tells the user to restart the emulator.

## Detection of an app that uses the camera

serve-emu runs an event-driven on-device `CameraWatcher` DEX helper via `app_process` (`dev.expo.serveemu.CameraWatcher`, pushed to a content-hashed path under `/data/local/tmp/` with `chmod 0444`), with 1 Hz `adb shell dumpsys media.camera` polling kept as an automatic fallback when the DEX is unavailable or exits unexpectedly.

- **How `CameraWatcher` works:** The helper bootstraps via `ActivityThread.systemMain().getSystemContext()` as shell UID 2000 (the same pattern as `scrcpy-server`; zero root and zero extra permissions required on non-root Play Store `user` builds and `userdebug`). [observed: LLP 0029, CameraWatcher DEX benchmark] It emits single-line NDJSON on stdout:
  - A startup `ready` snapshot containing `CameraCharacteristics` metadata (`id`, `facing`, `sensorOrientation`, `activeArray`, `fpsRanges`), `display` (`width`, `height`, `rotation`), initial `inUseIds`, and initial `physicalRotation`.
  - `CameraManager.AvailabilityCallback` (`onCameraUnavailable` / `onCameraAvailable`) events for cross-app camera usage. Initial callbacks arrive before `ready`, handling mid-session attaches with zero initial `dumpsys`. Camera ID `"10"` is back and `"11"` is front.
  - Low-rate `SensorManager` (`TYPE_ACCELEROMETER` at 4 Hz / `250_000 µs`) with quadrant hysteresis (~15° deadband around 45° boundaries) emitting `physicalRotation` (`0 | 1 | 2 | 3`). Kept active whenever `CameraWatcher` is running (while a camera socket is attached) rather than gated off on `inUse: false`: rotating the emulator while idle would otherwise leave `physicalRotation` stale for up to ~250 ms when an app next opens the camera, and keeping the 4 Hz sensor active adds only 0.2 percentage points of idle CPU (`5.7%` vs `5.5%`). [observed: LLP 0029, CameraWatcher DEX benchmark]
  - `DisplayManager.DisplayListener` events for display size and UI rotation changes (such as foldables or resize).
  - Clean teardown: a daemon stdin-watchdog thread exits cleanly on `"STOP\n"` or stdin EOF, and exits on stdout write errors.
- **Why `CameraWatcher` replaces 1 Hz `dumpsys` as primary:**
  - First live frame dispatch latency (camera opens → `inUse: true` → `reloadEnvironment` returns; excluding ~80–96 ms guest display latency) drops from **487.1 ms mean / 900.1 ms p95** (1 Hz `dumpsys`) to **3.1 ms mean / 3.3 ms p95** — ~157× faster mean and ~273× faster p95. [observed: LLP 0029, CameraWatcher DEX benchmark]
  - Idle `qemu` overhead drops from **+2.1%** (1 Hz `dumpsys media.camera` + `display`; production fallback polls `media.camera` only) to **+0.6%** (active 4 Hz accelerometer), and active 15 fps `qemu` CPU drops by **1.6 percentage points** (38.2% → 36.6%). [observed: LLP 0029, CameraWatcher DEX benchmark]
  - `TYPE_ACCELEROMETER` works as shell UID 2000 on non-root Play Store `user` builds even when auto-rotate is locked (`accelerometer_rotation = 0`), firing **357–373 ms ahead of `DisplayManager`** UI rotation. [observed: LLP 0029, CameraWatcher DEX benchmark]
  - gRPC `CameraNotification` fires only for 3D scenes and not for `imagefile:`, `videofile:`, or `webcam:`. [observed: LLP 0029]
- **Host-side debounce for camera switching:** The host controller applies **0 ms** delay on `inUse: false -> true` and a short **~100 ms** debounce on `inUse: true -> false` so apps that close one camera before reopening the other asynchronously during front↔back switching do not momentarily drop `inUse`.
- **Automatic `dumpsys` fallback:** If the compiled DEX artifact is absent, `app_process` fails to emit `ready` within timeout, or the helper exits unexpectedly (with bounded restart backoff), serve-emu falls back to 1 Hz `adb shell dumpsys media.camera` polling (reading `Active Camera Clients`) so camera injection never degrades.
- **Lifecycle and idle cost:** serve-emu runs `CameraWatcher` (or its fallback) while at least one `/ws/camera` socket or active live-camera session watches the emulator. Without a watcher running, `GET /api/camera` performs a one-shot read. The browser stops JPEG encoding while `inUse` is `false` and encodes whenever `inUse !== false` (resuming on `true`, or on `null` if detection fails).

## Launch preparation

These notes are proposals for the launch PR.

- serve-emu and the Hub must find the AVD directory before the boot, to write `environment.ini`. A running emulator reports its directory with the console command `avd path` (`readEmuConsoleValue` in `src/adb.ts`), but that works only after the boot. Before the boot, `packages/@expo/hub-android-utils/src/avd-gpu.ts` already resolves pre-boot AVD directories from `<avd home>/<name>.ini`'s `path=` entry, handling `ANDROID_AVD_HOME`, `ANDROID_EMULATOR_HOME`, `ANDROID_USER_HOME`, `ANDROID_SDK_HOME`, relocated paths, path-traversal guards, and multi-root fallback [observed: `packages/@expo/hub-android-utils/src/avd-gpu.ts`]. Extract and share that helper instead of reimplementing a narrower lookup.
- They write `environment.ini` with a temporary file and a rename, before the boot, so the emulator never reads a partial file.
- The Hub's `EmulatorCameraFeeds` interface gets only the serial today (`packages/expo-device-hub/src/server/device-actions.ts`). It must also get the AVD name or directory.

## CI

The CI emulator must support `environment` mode. `eas/start_android_emulator` installs emulator 36.1.9, which is too old. A camera job must run `sdkmanager --install emulator` before it boots the emulator. After that update (37.3.10 on 2026-12-08), all probe checks passed. [observed: LLP 0029, Linux CI probe]

`CameraWatcher` DEX has been benchmarked on macOS API 37 only so far; PR 2/3 must validate it on the Linux CI API 35 emulator as well.

A camera test with the stock Camera app must dismiss its first-run "Remember photo locations?" screen. [observed: LLP 0029, Linux CI probe]

## Rejected alternatives

| Alternative                                                 | Why it is rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `imagefile:` launch mode, file rewritten for each frame (C) | The app sees a new image only after it reopens the camera. A change of path needs a relaunch. Paths of 162–184 characters remove the guest cameras. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                                       |
| `videofile:` fed live through a FIFO or a growing file (B)  | fMP4 freezes on its first fragment. Matroska over a FIFO has about 3.2 s latency and less than 0.5 fps on real video. The emulator crashes when the FIFO stalls. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                          |
| A host virtual webcam with `webcam<N>` (D)                  | macOS needs a signed, notarized camera extension that the user approves. Linux needs root and the `v4l2loopback` kernel module. This is not acceptable for a developer tool. [observed: LLP 0029]                                                                                                                                                                                                                                                                                              |
| `VirtualSceneService/setPoster` (E)                         | The poster is a skewed board in a 3D room, and only the back camera shows it. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                                                                                                             |
| Launch flags `-camera-* webcam0` for the host webcam        | The guest gets only one camera. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| gRPC `CameraNotification` for detection                     | It fires only for 3D scenes. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Different feeds for front and back                          | One scene feeds both cameras in `environment` mode, and iOS shows one feed. [observed: LLP 0029] [confirmed: Eric Dauenhauer, 2026-12-07]                                                                                                                                                                                                                                                                                                                                                      |
| PNG frames from the browser                                 | A reload takes 10–11 ms against 4–5 ms for JPEG, and costs 11 qemu CPU points against 4–5. [observed: LLP 0029]                                                                                                                                                                                                                                                                                                                                                                                |
| 30 fps                                                      | It costs 17 qemu CPU points over static, against 4–5 at 15 fps. [observed: LLP 0029] iOS also uses 15 fps. [observed: `CAMERA_FPS = 15` in `packages/serve-sim/packages/serve-sim/src/client/utils/browser-camera.ts`]                                                                                                                                                                                                                                                                         |
| Server-side decode, scale, crop, or transcode               | It adds CPU on the host for each frame. The browser can produce the final JPEG in its existing canvas step.                                                                                                                                                                                                                                                                                                                                                                                    |
| Camera2 pipeline priming via `app_process`                  | Rejected by Android `AppOps` on both Play Store `user` and `userdebug` (both `getSystemContext()` and `createPackageContext("com.android.shell", 0)`): `Cannot startOperation: non-application UID 2000` / `Error starting camera streaming ops: -1` → `ERROR_CAMERA_DEVICE (4)` + forced `cameraserver` process trace dump. Also unnecessary: cold-boot open already yields a valid placeholder frame (no black/green frame) in 158–277 ms. [observed: LLP 0029, CameraWatcher DEX benchmark] |
| DEX-based frame transport / injection                       | Blocked by exclusive Camera2 ownership (`CAMERA_IN_USE (4): Higher-priority client using camera`), Binder/HAL isolation, and host-loopback gRPC. Host `reloadEnvironment` already sustains 14.9 fps at 3.8–4.0 ms mean RPC with +4.1% `qemu` CPU over static preview. [observed: LLP 0029, CameraWatcher DEX benchmark]                                                                                                                                                                        |

## Consequences

- An app can keep its camera open while the source changes between the placeholder, an image, a video, the browser, and the host webcam.
- serve-emu needs the emulator's gRPC endpoint for every source change, also for still images in `environment` mode.
- The per-facing still images of `main` stay only for emulators in `imagefile:` mode. In `environment` mode, one image feeds both cameras (see LLP 0008, `GET /api/camera`).
- `environment.ini` stays in the AVD directory after the emulator stops.
- Emulators older than 36.6.11 keep the still-image path only.
- The emulator logs 3 lines for each reload, so every launch path must discard its output.
- The Android microphone implementation stack (LLP 0026; implementation PRs unmerged) also changes the Hub boot code in `packages/@expo/hub-android-utils/src/emulator.ts` [observed: the diff of its top branch against `main` on 2026-12-08]. Whichever stack merges second must merge the launch flags of both.

## Open questions

1. The portrait crop is an emulator bug. Report it upstream?
2. **Resolved:** `physicalRotation` is read by `CameraWatcher` via `SensorManager` (`TYPE_ACCELEROMETER`) as shell UID 2000. It works on non-root Play Store `user` builds even when auto-rotate is locked (`accelerometer_rotation = 0`) and fires ~360 ms ahead of `DisplayManager`. [observed: LLP 0029, CameraWatcher DEX benchmark]
3. Does the portrait crop also apply at physical rotation 2? Not tested. Until a test shows otherwise, rotations 0 and 2 count as portrait.
4. A tablet whose natural orientation is landscape: which physical rotations crop? Not tested.
5. The host webcam source was tested only on macOS. The Linux CI runner has no webcam.
6. `webcam:<id>` with the built-in camera of one Mac showed a black preview. The cause is not known.
7. Does an `environment` `videofile:` scene decode while no app has the camera open? Idle CPU suggests that it does not. This is not proven.
8. Should `POST /api/camera/image` also accept JPEG? The emulator accepts JPEG [observed: LLP 0029], but the endpoint checks PNG only.
9. **Resolved — Cross-process / multi-Hub writer coordination:** Concurrent multi-host camera writes to the same emulator serial are explicitly unsupported; each host serializes reloads in-process via `CameraReloadQueue`. [confirmed: Eric Dauenhauer, 2026-12-14]
