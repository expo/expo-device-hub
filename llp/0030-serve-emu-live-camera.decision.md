# LLP 0030: Live camera feed for the Android Emulator

**Type:** Decision
**Status:** Draft
**Systems:** ServeEmu, Hub, HubClient, AndroidUtils, CI
**Author:** Claude Opus 5.5, directed by Eric Dauenhauer
**Date:** 2026-12-08
**Related:** [LLP 0029](0029-serve-emu-live-camera-injection.research.md) (the research), [LLP 0008](0008-serve-emu-protocol.spec.md#live-camera-socket-wscamera) (the wire contract); LLP 0020 (iOS camera decision) and LLP 0026 (device audio input) are on unmerged branches

> File paths such as `src/…` are relative to `packages/serve-emu/packages/serve-emu`, unless the text gives a path from the repository root.

> **Provenance.** `[confirmed]` marks a decision that Eric Dauenhauer made. `[observed]` claims come from the Phase 0 spike and the Linux CI probe in [LLP 0029](0029-serve-emu-live-camera-injection.research.md), or from the code on `main`. A rule with no tag is a proposal of this document. It becomes a decision when a human reviews this document and makes it `Active`. Until then, the status is `Draft`.

## Context

On `main`, serve-emu feeds the emulator cameras from still PNG files. It launches the emulator with `-camera-back imagefile:<path>` and `-camera-front imagefile:<path>` (`cameraLaunchArgs` in `src/camera.ts`). The emulator reads a file again only when an app reopens the camera, and the camera mode is fixed at launch. [observed: `src/camera.ts`; LLP 0029, candidate C]

The goal is parity with the iOS camera work (ENG-26998): a live browser webcam, an image, a looping video, and a host webcam. The emulator has no gRPC call that pushes video frames into a camera. Phase 0 tested five candidates on macOS and then the best one on the Linux CI runner. [observed: LLP 0029]

## Decisions

### Build from `main`

The Android camera work starts from `main`. It does not build on the unmerged iOS camera stack or the unmerged Android microphone stack. [confirmed: Eric Dauenhauer, 2026-12-07] The pull requests copy the microphone stack's socket pattern, but they do not depend on its code.

### Mechanism

[confirmed: Eric Dauenhauer, 2026-12-08]

1. serve-emu and the Hub launch the emulator with `-camera-back environment -camera-front environment`.
2. Before the launch, they write `environment.ini` with `version = 1` into the AVD directory. Its first `scene.mode` is the placeholder (see [Sources](#sources)).
3. To change the picture, serve-emu calls the gRPC method `android.emulation.control.incubating.VirtualSceneService/reloadEnvironment` with the full ini text. The call uses serve-emu's existing gRPC endpoint and token (`ensureEmulatorGrpcEndpoint` in `src/emulator-grpc.ts`).
4. The live browser feed is one reload for each frame. Each reload sets `scene.mode = imagefile:<slot>.jpg`, and the slot changes on each frame.

Why: this is the only tested path that gives live video in an app that keeps its camera open. It costs 4–5 qemu CPU points over a static image at 1280×960 and 15 fps, with 80–100 ms latency. The browser JPEG reaches the emulator unchanged, so there is 1 encode and 1 decode and no transcode. [observed: LLP 0029, results for A]

serve-emu does not change the AVD's `config.ini`. Only the launch flags select `environment` mode, so a boot outside serve-emu and the Hub keeps the AVD's own camera settings. The emulator rewrites `environment.ini` on each reload [observed: LLP 0029 cross-check], so the file stays in the AVD directory after the emulator stops.

### One feed for both cameras

The back camera (ID 10) and the front camera (ID 11) show the same feed. [confirmed: Eric Dauenhauer, 2026-12-07] This matches iOS (LLP 0020), which follows [LLP 0000 constraint 10](0000-expo-device-hub.explainer.md#same-behavior). It is also the only option in `environment` mode, because one scene feeds both cameras. [observed: LLP 0029]

### Cameras are always present; Disable stops only the feed

Android follows the rules of LLP 0020. [confirmed: Eric Dauenhauer, 2026-12-07]

- An emulator that the Hub or `serve-emu --avd --camera` launches always has both cameras, from boot.
- Disable stops the feed. The cameras stay. The source changes to the placeholder, so an app that has the camera open shows the placeholder. serve-emu has no way to send the app an equivalent of the iOS session interruption, so the placeholder is the "no feed" state. [inferred: no host-side API for this was found in Phase 0]

Why this costs nothing: the emulator opens a camera source only while an app has the camera open. Idle CPU in `environment` mode equals idle CPU in `imagefile:` mode within noise. A `webcam:` scene opens the host webcam only while an app uses the camera. [observed: LLP 0029, "Cost of cameras that are always present"]

### Host webcam source

The host webcam is a source. [confirmed: Eric Dauenhauer, 2026-12-07] serve-emu selects it with `scene.mode = webcam:<id>` in `environment` mode. The ID comes from `emulator -webcam-list` or gRPC `getHostCameras`.

serve-emu does not use the launch flags `-camera-back webcam0 -camera-front webcam0`. With these flags the guest gets only one camera. [observed: LLP 0029, rule 11]

## Sources

| Source        | `scene.mode`                      | Notes                                                                                                      |
| ------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `placeholder` | `imagefile:<placeholder>.png`     | serve-emu's existing "no image set" test card (`placeholderCameraImage` in `src/camera.ts`).               |
| `image`       | `imagefile:<image>.png`           | The image from `POST /api/camera/image`.                                                                   |
| `video`       | `videofile:<video>`               | A file that the emulator can play (LLP 0029, rule 10). It loops. No transcode at runtime.                  |
| `browser`     | `imagefile:<slot>.jpg`, per frame | Frames from `/ws/camera`.                                                                                  |
| `webcam`      | `webcam:<id>`                     | A host webcam. A reload takes about 615 ms while an app has the camera open. [observed: LLP 0029, rule 11] |

The placeholder keeps the existing test card, so `placeholder: true` in `GET /api/camera` keeps its meaning. `color:#RRGGBB` also works [observed: LLP 0029], and a later change can use it.

## Feed engine rules

serve-emu keeps one feed engine for each emulator serial. The engine follows these rules.

1. **One reload in flight.** The engine sends a reload only after the previous one returned. Overlapping reloads return `success: true` but can freeze the picture or show the 3D room. [observed: LLP 0029, rule 2]
2. **The latest frame wins.** The engine keeps at most one waiting frame. A new frame replaces the waiting frame. When a reload returns, the engine sends the waiting frame, if there is one. So each hop holds at most one frame.
3. **A new path for every frame.** The engine rotates at least 3 slot files for each serial (for example `live-0.jpg` to `live-2.jpg`). The emulator skips a config that equals the current one. [observed: LLP 0029, rule 3] With one reload in flight, the slot that the engine writes is at least 2 reloads old.
4. **Write, then rename.** The engine writes each frame to a temporary file and renames it into its slot. [observed: LLP 0029, rule 4: 0 torn frames in 1,726 screenshots]
5. **Check the JPEG before the reload.** A frame must start with the SOI marker (`FF D8`) and end with the EOI marker (`FF D9`). The engine refuses other frames and keeps the previous picture. Why: a JPEG that is cut after its scan starts returns `success: true` and shows a damaged frame, on macOS and on Linux. [observed: LLP 0029, rule 5 and Linux CI probe] The check reads 4 bytes. It does not decode.
6. **The extension matches the format.** A live frame is always JPEG in a `.jpg` slot. A still image is PNG in a `.png` file. [observed: LLP 0029, rule 6]
7. **The server never decodes, encodes, scales, or transcodes a live frame.** It writes bytes and sends one gRPC call.
8. **Drain and discard the emulator's stdout and stderr.** Each reload logs 3 INFO lines, about 15–30 MB per hour at 15 fps. [observed: LLP 0029, rule 7] The Hub already uses `stdio: "ignore"`. The serve-emu `--avd` launch inherits them today (`src/emulator.ts`), so it must change to discard them, or to keep only a bounded tail for boot errors.
9. **Frames are 4:3, 1280×960.** The browser produces them. A 16:9 frame loses 12.5 % on each side. [observed: LLP 0029, rule 9] The engine does not check the dimensions, because that needs a decode.
10. **A failed reload keeps the previous picture.** The emulator keeps the previous scene when a reload returns `success: false`. [observed: LLP 0029] The engine reports the failure to the socket that owns the feed and continues with the next frame.

## Portrait crop

In portrait, the emulator shows only the left 720×960 region of a 1280×960 frame. This is an emulator bug. The `imagefile:` mode on `main` has the same crop. [observed: LLP 0029, "Framing in apps"]

For the browser source, the browser draws the subject into the left 720×960 region of the canvas when the emulator is in portrait. It draws the full 1280×960 frame when the emulator is in landscape. The server sends the emulator's physical rotation in `camera-status` (LLP 0008). The crop follows the physical (accelerometer) rotation, not the Android UI rotation. [observed: LLP 0029] The server does not crop or transcode.

The `image`, `video`, and `webcam` sources keep the emulator's crop, because a fix needs a transcode.

## Emulator version and fallback

`environment` mode needs emulator 36.6.11 or later. [observed: LLP 0029, rule 13; the Linux probe: 36.1.9 did not boot in this mode] `VirtualSceneService` is an incubating API, so a future version can change it.

1. Before a launch, serve-emu and the Hub read the emulator version.
2. Version 36.6.11 or later: launch in `environment` mode.
3. An older version, or a version that cannot be read: launch with today's `imagefile:` flags. The still-image path works as on `main`. `GET /api/camera` reports `liveSupported: false`. A request for the `browser`, `video`, or `webcam` source fails with the error code `live-unsupported`.
4. If a reload fails with gRPC status `UNIMPLEMENTED` (12), serve-emu treats the emulator as `liveSupported: false` until it restarts.

## Emulators booted with the old flags

serve-emu can attach to an emulator that it did not launch, or that an older serve-emu or Hub launched with `imagefile:` flags. The camera mode of a running emulator cannot change. [observed: LLP 0029, candidate C]

1. serve-emu reads the camera mode from `hardware-qemu.ini` in the AVD data directory, as `readCameraWiring` in `src/camera.ts` does today.
2. Mode `environment`: all sources work.
3. Mode `imagefile:` with serve-emu's feed paths: the still-image path works per facing, as on `main`. If the emulator version supports `environment` mode, `GET /api/camera` reports `relaunchRequired: true`. A request for the `browser`, `video`, or `webcam` source fails with the error code `relaunch-required`.
4. Any other mode: the camera is not wired, as on `main` (`wiredAtLaunch: false`).
5. serve-emu never relaunches an emulator by itself. A relaunch ends the app session. The Hub UI tells the user to restart the emulator.

## Detection of an app that uses the camera

serve-emu polls `adb shell dumpsys media.camera` and reads the `Active Camera Clients` list. Camera ID 10 is the back camera, and Camera ID 11 is the front camera.

- Why polling: gRPC `CameraNotification` fires only for 3D scenes. It does not fire for `imagefile:`, `videofile:`, or `webcam:`. [observed: LLP 0029]
- Why it is cheap: one call takes about 20 ms. A 1 Hz poll costs about 2 % of one core in adb client processes and nothing measurable in qemu. [observed: LLP 0029]
- serve-emu polls only while at least one `/ws/camera` socket is open. Without a socket, `GET /api/camera` reads the list once for each request.
- The browser stops the JPEG encode while `inUse` is `false`, and starts it again when `inUse` becomes `true`. So the idle cost is zero, and the first frames after an app opens the camera arrive up to one poll interval late. The app shows the last frame until then.

## CI

The CI emulator must support `environment` mode. `eas/start_android_emulator` installs emulator 36.1.9, which is too old. A camera job must run `sdkmanager --install emulator` before it boots the emulator. After that update (37.3.10 on 2026-12-08), all probe checks passed. [observed: LLP 0029, Linux CI probe]

A camera test with the stock Camera app must dismiss its first-run "Remember photo locations?" screen. [observed: LLP 0029, Linux CI probe]

## Rejected alternatives

| Alternative                                                 | Why it is rejected                                                                                                                                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `imagefile:` launch mode, file rewritten for each frame (C) | The app sees a new image only after it reopens the camera. A change of path needs a relaunch. Paths of 162–184 characters remove the guest cameras. [observed: LLP 0029]                          |
| `videofile:` fed live through a FIFO or a growing file (B)  | fMP4 freezes on its first fragment. Matroska over a FIFO has about 3.2 s latency and less than 0.5 fps on real video. The emulator crashes when the FIFO stalls. [observed: LLP 0029]             |
| A host virtual webcam with `webcam<N>` (D)                  | macOS needs a signed, notarized camera extension that the user approves. Linux needs root and the `v4l2loopback` kernel module. This is not acceptable for a developer tool. [observed: LLP 0029] |
| `VirtualSceneService/setPoster` (E)                         | The poster is a skewed board in a 3D room, and only the back camera shows it. [observed: LLP 0029]                                                                                                |
| Launch flags `-camera-* webcam0` for the host webcam        | The guest gets only one camera. [observed: LLP 0029]                                                                                                                                              |
| gRPC `CameraNotification` for detection                     | It fires only for 3D scenes. [observed: LLP 0029]                                                                                                                                                 |
| Different feeds for front and back                          | One scene feeds both cameras in `environment` mode, and iOS shows one feed. [observed: LLP 0029] [confirmed: Eric Dauenhauer, 2026-12-07]                                                         |
| PNG frames from the browser                                 | A reload takes 10–11 ms against 4–5 ms for JPEG, and costs 11 qemu CPU points against 4–5. [observed: LLP 0029]                                                                                   |
| 30 fps                                                      | It costs 17 qemu CPU points over static, against 4–5 at 15 fps. iOS also uses 15 fps. [observed: LLP 0029]                                                                                        |
| Server-side decode, scale, crop, or transcode               | It adds CPU on the host for each frame. The browser can produce the final JPEG in its existing canvas step.                                                                                       |

## Consequences

- An app can keep its camera open while the source changes between the placeholder, an image, a video, the browser, and the host webcam.
- serve-emu needs the emulator's gRPC endpoint for every source change, also for still images in `environment` mode.
- The per-facing still images of `main` stay only for emulators in `imagefile:` mode. In `environment` mode, one image feeds both cameras (see LLP 0008, `GET /api/camera`).
- `environment.ini` stays in the AVD directory after the emulator stops.
- Emulators older than 36.6.11 keep the still-image path only.
- The emulator logs 3 lines for each reload, so every launch path must discard its output.
- The Android microphone stack (LLP 0026, unmerged) also changes the Hub boot code in `packages/@expo/hub-android-utils/src/emulator.ts` [observed: the diff of its top branch against `main` on 2026-12-08]. Whichever stack merges second must merge the launch flags of both.

## Open questions

1. The portrait crop is an emulator bug. Report it upstream?
2. How does serve-emu read the physical rotation for `camera-status`? Candidates: the rotation in gRPC images (`ImageFormat.rotation`, LLP 0008 "Touch coordinates in gRPC mode") or the accelerometer value. PR 3 decides.
3. Does the portrait crop also apply at physical rotation 2? Not tested. Until a test shows otherwise, rotations 0 and 2 count as portrait.
4. The host webcam source was tested only on macOS. The Linux CI runner has no webcam.
5. `webcam:<id>` with the built-in camera of one Mac showed a black preview. The cause is not known.
6. Does an `environment` `videofile:` scene decode while no app has the camera open? Idle CPU suggests that it does not. This is not proven.
7. Should `POST /api/camera/image` also accept JPEG? The emulator accepts JPEG [observed: LLP 0029], but the endpoint checks PNG only.
