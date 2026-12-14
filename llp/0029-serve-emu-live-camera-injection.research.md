# LLP 0029: Live camera input for the Android Emulator

**Type:** Research
**Status:** Draft
**Systems:** ServeEmu, Hub, AndroidUtils, CI
**Author:** Claude Opus 5.5 and Gemini 4 Neon (spike, cross-checks, and CI probe), directed by Eric Dauenhauer
**Date:** 2026-12-07
**Revised:** 2026-12-14 (clarify benchmark labels, normalized Linux sender CPU ratio, and `main` status of LLP 0020/0026; Gemini 4 Neon, directed by Eric Dauenhauer); 2026-12-11 (`CameraWatcher` DEX helper benchmarks and rejected DEX alternatives, Gemini 4 Neon); 2026-12-08 (Linux CI probe and CPU benchmark results; clearer cost tables; moved into the corpus with LLP 0030, Claude Code)
**Related:** LLP 0008, LLP 0030, [LLP 0020](0020-serve-sim-camera-matches-a-phone.decision.md) (iOS camera decision), [LLP 0026](0026-device-audio-input.decision.md) (device audio input; implementation PRs are unmerged)

> File paths such as `src/…` are relative to `packages/serve-emu/packages/serve-emu`, unless the text gives a path from the repository root.

> **Provenance.** Two model families ran this spike in parallel and then checked each other's results. `[observed]` claims were measured or read from logs, screenshots, or the emulator binary. `[inferred]` claims are not proven. This document stays `Draft` while it has `[inferred]` claims. [LLP 0030](0030-serve-emu-live-camera.decision.md) records the decision that uses these results.

## Question

How can live video frames from a browser webcam reach a camera app on the Android Emulator? We want few encode, decode, and transcode steps, and low CPU and memory use. We also want image, looping video, and host webcam sources, one feed on both the front and back cameras, and cameras that are always present (the rule of LLP 0020 on iOS).

## Short answer

Launch the emulator with `-camera-back environment -camera-front environment` and an `environment.ini` in the AVD directory. To change the picture, call the gRPC method `android.emulation.control.incubating.VirtualSceneService/reloadEnvironment` with new ini text. For a live feed, send one call for each frame. Each call sets `scene.mode = imagefile:<path>.jpg` and names a different file. [observed by both model families]

- The browser's JPEG goes to the emulator unchanged. There is 1 encode in the browser and 1 decode in the emulator, and no transcode. serve-emu writes bytes and sends one gRPC call. It does not decode.
- The same call changes every source at runtime. It needs no emulator relaunch, and the app does not reopen the camera. The sources are `color:#RRGGBB`, `imagefile:` (PNG or JPEG), `videofile:` (for example H.264 or HEVC in MP4; the file loops), and `webcam:<id>` (a host webcam).
- One scene feeds both cameras: Camera ID 10 (back) and Camera ID 11 (front).

The header comment in `src/camera.ts` on `main` said that "the emulator exposes no console or gRPC command that re-points a running camera". That is true for the `imagefile:` launch mode. It is not true for `environment` mode. [observed]

## Environment

macOS 27.2.1, Apple M5 Pro, emulator 37.2.13.0, system image `android-37.0;google_apis_playstore;arm64-v8a`, and `-gpu host` unless the text says otherwise. Other sessions used the same machine (host load 3 to 9), so the CPU numbers are noisy. Four independent runs (2 Claude, 2 Gemini) gave the numbers below. The Linux results are in [Linux CI probe](#linux-ci-probe).

## Candidates

| Candidate                                                | Live?                                                                                                                                             | Verdict                                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A. `environment` + `reloadEnvironment` per frame         | Yes: 15 fps with every frame visible; 30 fps with 98–100 % of frames visible; 0 failed reloads                                                    | **Chosen**                                                                   |
| B. `videofile:` fed live (FIFO, growing fMP4, file swap) | No. fMP4 freezes on its first fragment. Matroska over a FIFO gives about 3.2 s latency and stalls, and the emulator crashes when the FIFO stalls. | Reject for the live feed. Use `videofile:` for the looping video source.     |
| C. `imagefile:` launch mode, file rewritten per frame    | No. The app sees a new image only after it reopens the camera.                                                                                    | Reject                                                                       |
| D. `webcam<N>` + a host virtual camera                   | It needs a signed and notarized macOS camera extension that the user approves, or root and `v4l2loopback` on Linux.                               | Reject for browser frames. The host webcam source works through candidate A. |
| E. `VirtualSceneService/setPoster`                       | The poster changes live, but only on the back camera, and it is a skewed board in a 3D room.                                                      | Reject                                                                       |

[observed: Claude ran A and C; Gemini ran B, D, and E; each family re-ran the other's best result]

## Results for A

### Live feed

The stock Camera app kept its preview open for the whole test.

| Frames                | Visible fps | Latency mean / p95 (ms) | Reload call mean (ms) |
| --------------------- | ----------- | ----------------------- | --------------------- |
| 1280×960 JPEG, 15 fps | 15.0        | 80–96 / 83–103          | 4.4–4.9               |
| 1280×960 JPEG, 30 fps | 29.4–30.1   | 82–96 / 84–101          | 4.3–4.4               |
| 1280×960 PNG, 15 fps  | 15.1        | 77–90 / 82–98           | 10.3–11.2             |
| 640×480 JPEG, 15 fps  | 15.0–15.1   | 74–95 / 76–107          | 2.1–3.6               |

Latency is the time from "frame file written" to "frame visible in a screenshot". It includes the guest camera pipeline and the screenshot path. [observed]

A control run rewrote the file at 15 fps and sent no reload. The preview did not change. [observed]

### Cost

All CPU numbers in this document are **% of one CPU core**, as `top` reports them. 100 % is one full core. The Mac in this section has 18 cores, so 18 % of one core is 1 % of the whole machine.

Two processes do the work of a live feed:

- **Emulator** (`qemu`): it decodes each JPEG and renders the camera frames. The table gives its CPU.
- **Frame sender**: a Phase 0 test script that wrote each frame to a file and sent the reload call. In the product, serve-emu does this work. The table gives its CPU separately.

The total extra cost of a live feed is the sum of the two increases.

| State (macOS, `-gpu host`)                                                                   | Emulator            | Frame sender | Total over a still image |
| -------------------------------------------------------------------------------------------- | ------------------- | ------------ | ------------------------ |
| Idle, camera closed (any mode: `environment`, `imagefile:`, `videofile:`, `webcam0`, `none`) | 7–14 %, by boot age | none         | —                        |
| Camera open, still image                                                                     | 38–47 %             | none         | —                        |
| Camera open, live 1280×960 JPEG, 15 fps                                                      | +4 to +5            | 1.2–1.4 %    | about +5 to +6           |
| Camera open, live 1280×960 JPEG, 30 fps                                                      | +17                 | 2.4 %        | about +19                |
| Camera open, live 1280×960 PNG, 15 fps                                                       | +11                 | not measured | —                        |
| Camera open, looping H.264 1280×960, 15 fps                                                  | +7 to +10           | none         | +7 to +10                |
| Camera open, host webcam                                                                     | 57 % (total)        | none         | about +10 to +19         |

[observed]

- So a live 1280×960 feed at 15 fps costs about 5–6 % of one core, which is less than 0.5 % of this Mac.
- The frame sender used 33–65 MB of memory. That is the whole test script, including the Bun runtime. It is not memory that the feed adds. The emulator's memory did not change between a still image and a live feed. [observed]
- The browser's JPEG encode was not measured.
- With software rendering on macOS, an open camera costs about 390 % CPU, static or live. serve-emu uses `-gpu host` by default. [observed]

### Conversions on the chosen path

1. Browser: one JPEG encode.
2. serve-emu: write the bytes to a file, then send one gRPC call. No decode. [observed]
3. Emulator, for each reload: one JPEG decode (libjpeg). [observed]
4. Emulator, for each camera frame: render the scene, read it back, and convert it to YUV. A static image costs the same. [inferred from symbol names and strings in the emulator binary]
5. The guest camera HAL, then the app.

### Cost of cameras that are always present

The emulator starts the camera source only when a guest app opens the camera. The idle cost of `environment` mode is the same as that of `imagefile:` within noise. [observed]

With a `webcam:` scene and no app on the camera, the host webcam stays closed. It opens when an app opens the camera. It closes again when the app stops or the scene changes. [observed: CoreMediaIO "running somewhere" property, sampled at 10 Hz]

So "cameras always present" has no measurable idle cost on Android.

### Endurance and stability

- 15.5 minutes at 1280×960 JPEG 15 fps: 13,951 reloads, 0 failures, 15.0 fps in every minute, flat latency, no CPU drift, and no growth in RSS or file descriptors. [observed]
- 0 torn frames and 0 error frames in 1,726 screenshots. The feeder sent one call at a time and renamed each file into place. [observed]
- The app kept one camera connection for 2,706 reloads: `dumpsys media.camera` showed the same client before and after, with no disconnect between. [observed]

## Rules the implementation must follow

All rules are `[observed]`.

1. **`environment.ini` must exist at launch** and contain `version = 1`. Without the file, the camera shows the default 3D room, and every reload fails with "Cannot reload, AVD didn't load environment.ini". `version = 2` is refused.
2. **Send one reload at a time.** Overlapping calls return `success: true`, but they can freeze the picture (bursts of 2 or 4 calls froze it in 6 of 6 trials). They can also show the 3D room after a race on `environment.ini`.
3. **Use a new path for every frame.** The emulator skips a config that is equal to the current one. Rotate a small set of slot files.
4. **Write each frame to a temporary file, then rename it** into its slot.
5. **Check that a JPEG is complete before you send the reload.** A missing, empty, or header-truncated file returns `success: false`, and the previous picture stays. A JPEG that is cut after its scan starts returns `success: true` and shows a grey or half-grey frame. A check of the SOI and EOI markers finds this case without a decode.
6. **Make the file extension match the format** (`.jpg`, `.jpeg`, `.png`). JPEG bytes in a `.png` file fail.
7. **Do not show the emulator's stdout to users.** Each reload logs 3 INFO lines, also with no `-debug` flags. At 15 fps this is about 16–30 MB per hour on macOS (it depends on the path length) and about 15 MB per hour on Linux. The Hub spawns the emulator with `stdio: "ignore"` (`packages/@expo/hub-android-utils/src/emulator.ts`). The serve-emu `--avd` launch inherits stdout and stderr (`src/emulator.ts`), so it would print these lines.
8. **gRPC auth works.** serve-emu starts gRPC with `adb emu grpc <port>` and reads `grpc.token` from the discovery file (`ensureEmulatorGrpcEndpoint` in `src/emulator-grpc.ts`). `reloadEnvironment` accepts `authorization: Bearer <token>`. It refuses a missing or wrong token with `grpc-status: 16`.
9. **Use 4:3 frames (1280×960).** A 4:3 frame fills the picture. A 16:9 frame is centre-cropped to 4:3 and loses 12.5 % on each side.
10. **Video files:** H.264, HEVC, MPEG-4, or VP9 in MP4, MOV, MKV, or WebM work. MJPEG, VP8, and AV1 fail. A failed file returns `success: false`, and the previous scene stays. In `environment` mode, a `videofile:` scene keeps its wall-clock position when the app reopens the camera. It does not restart at the first frame.
11. **Host webcam:** use `webcam:<device id>`, with an ID from `emulator -webcam-list` or gRPC `getHostCameras`. A reload to `webcam:` takes about 615 ms while an app has the camera open, and 3–4 ms when no app has it open. The launch flags `-camera-front webcam0 -camera-back webcam0` give the guest only one camera, so use `environment` mode for this source too.
12. **Paths:** `environment` mode accepted `imagefile:` paths up to `PATH_MAX`. The `imagefile:` launch mode lost its guest cameras with paths of 162–184 characters.
13. **Emulator version:** `environment` mode needs emulator 36.6.11 or later. [observed: emulator release notes, read by one agent; the Linux probe confirmed that 36.1.9 fails]

## Detecting an app that uses the camera

- `adb shell dumpsys media.camera` works in every mode. Its `Active Camera Clients` list shows Camera ID 10 or 11 and the package name. The list changes within 1–7 ms of the CameraService log line. One call takes about 20 ms. Polling at 1 Hz costs about 2 % of one core in adb client processes and nothing measurable in qemu. [observed]
- When an app changes from one camera to the other, the old and new clients change in the same second. The poll saw no empty state between them. [observed]
- gRPC `CameraNotification` fires only for 3D scenes (`mesh3d`, `image360`). It does not fire for `imagefile:`, `videofile:`, or `webcam:`. Do not use it. [observed]

### CameraWatcher DEX benchmark

Tested on 2026-12-11 on macOS Apple Silicon, Android Emulator 37.3.10.0 (`-gpu host -camera-back environment -camera-front environment`), on both a non-root Play Store `user`/`release-keys` AVD (`Medium_Phone_API_37.0`, `android-37.0; google_apis_playstore; arm64-v8a`) and a `userdebug`/`dev-keys` AVD (`Mic_Root_API_37`, `android-37.0; google_apis; arm64-v8a`). All results below are `[observed]`.

#### What worked (`CameraWatch` DEX prototype: 11,496 bytes, `javac --release 8` + `d8 --min-api 26`)

- **Startup:** guest initialization took 15–26 ms; host `adb shell` spawn to `ready` NDJSON line took 111.8 ms (Play Store `user`) and 121.7 ms (`userdebug`).
- **Cross-app `AvailabilityCallback` on non-root Play Store `user`:** bootstrapped via `ActivityThread.systemMain().getSystemContext()` as shell UID 2000 with zero root and zero extra permissions; received instant `onCameraUnavailable` / `onCameraAvailable` events for other apps (`com.android.camera2`, UID 10167). Mid-session attach emitted current camera availability before `ready`. Front↔back switching (`"10"` → `"11"`) arrived with 0 ms gap. 16/16 open/close cycles were detected across both AVDs (100%).
- **Open/close detection lag (1 Hz `dumpsys` vs DEX, 8 cycles each):**
  - `dumpsys media.camera` single-call latency (20 calls): 21.3 ms mean / 31.8 ms p95 (Play Store `user`); 19.8 ms mean / 21.8 ms p95 (`userdebug`).
  - Baseline 1 Hz `dumpsys` open lag over DEX: **+527.7 ms mean** (p50 +570.7, p95 +944.1) on Play Store `user`; **+485.6 ms mean** (p50 +602.7, p95 +912.3) on `userdebug`.
  - Baseline 1 Hz `dumpsys` close lag over DEX: **+348.8 ms mean** (p50 +449.6, p95 +662.8) on Play Store `user`; **+360.6 ms mean** on `userdebug`.
- **First live frame dispatch latency** (camera opens → `inUse: true` → `VirtualSceneService/reloadEnvironment` returns, 6 trials, Play Store `user`; ends at RPC return and excludes the ~80–96 ms guest pipeline/display latency measured above):
  - Baseline (1 Hz `dumpsys`): **487.1 ms mean / 557.0 ms p50 / 900.1 ms p95** (RPC 4.3 ms mean).
  - Prototype (`CameraWatch` DEX): **3.1 ms mean / 3.1 ms p50 / 3.3 ms p95** (RPC 3.0 ms mean) — **~157× faster mean / ~273× faster p95**.
- **`SensorManager` (`TYPE_ACCELEROMETER`) + `DisplayManager.DisplayListener`:** worked as shell UID 2000 on non-root Play Store `user`; fired **357–373 ms ahead of `DisplayManager` UI rotation** and detected all 4 quadrants (`0/1/2/3`) even when auto-rotate was locked (`accelerometer_rotation = 0`).
- **`CameraCharacteristics` introspection:** 7–15 ms at startup; returned `id`, `facing`, `sensorOrientation` (`90`), `activeArray` (`1280×960`), `fpsRanges` (`[[2,15],[15,15],[2,30],[30,30]]`), supported sizes, `physicalIds`, and `displayMode` (`1080×2400` / `320×640`).

#### Steady-state CPU and FPS (15 s windows after 3 s warm-up, Play Store `user`, 1280×960 JPEG)

| State                                              | Reloads/s (fails) | `qemu` CPU | Delta vs floor | Host sender | Guest notes                                                |
| -------------------------------------------------- | ----------------- | ---------- | -------------- | ----------- | ---------------------------------------------------------- |
| Idle floor (no poll, 0 fps)                        | 0                 | 5.1%       | —              | 0.18%       | `cameraserver 0% / adbd 0.07% / system_server 0.39%`       |
| Idle + 1 Hz `dumpsys` (`media.camera` + `display`) | 0                 | 7.2%       | +2.1%          | 0.70%       | `cameraserver 0.13% / adbd 0.13% / system_server 0.73%`    |
| Idle + `CameraWatch` DEX (4 Hz accel)              | 0                 | 5.7%       | +0.6% (−71%)   | 0.22%       | `CameraWatch 0.20%`                                        |
| Idle + `CameraWatch` DEX (no sensor)               | 0                 | 5.5%       | +0.4% (−81%)   | 0.21%       | `CameraWatch 0.00%`                                        |
| Idle + ungated 15 fps reloads                      | 14.83 (0)         | 13.1%      | +8.0%          | 3.88%       | RPC 5.3 / 6.3 ms                                           |
| Active camera + still image                        | 0                 | 32.5%      | —              | 0.14%       | —                                                          |
| Active camera + 15 fps + 1 Hz `dumpsys`            | 14.90 (0)         | 38.2%      | —              | —           | RPC 3.8 / 4.8 ms; guest system 1.98%                       |
| Active camera + 15 fps + `CameraWatch` DEX (4 Hz)  | 14.89 (0)         | 36.6%      | −1.6% vs poll  | —           | RPC 4.0 / 4.9 ms; guest system 1.26% (`CameraWatch 0.07%`) |

> Note: the idle `dumpsys` row above polled both `media.camera` and `display` at 1 Hz; the production `dumpsys` fallback polls `media.camera` only.

#### Rejected DEX alternatives

- **Camera2 pipeline priming from `app_process`:** rejected by Android `AppOps` on both Play Store `user` and `userdebug` (both `getSystemContext()` and `createPackageContext("com.android.shell", 0)`): `Cannot startOperation: non-application UID 2000` / `Error starting camera streaming ops: -1` → `ERROR_CAMERA_DEVICE (4)` + forced `cameraserver` process trace dump. Also unnecessary: cold-boot open already yielded a valid placeholder frame (no black/green frame) in 158–277 ms.
- **Frame transport / injection from DEX:** blocked by exclusive Camera2 ownership (`CAMERA_IN_USE (4): Higher-priority client using camera`), Binder/HAL isolation, and host-loopback gRPC. Host `reloadEnvironment` already sustains 14.9 fps at 3.8–4.0 ms mean RPC with +4.1% `qemu` CPU over static preview.

## Framing in apps

- **Landscape:** the full frame shows, with no stretch. The front camera is mirrored. [observed]
- **Portrait:** the stock Camera app and a second test app both show only the left 56.25 % of a 4:3 frame (u 0 to 0.56, full height). The crop is not centred. [observed by both model families]
- **This crop happens on `main` today.** The `imagefile:` launch mode that serve-emu uses on `main` crops in the same way. `-camera-* emulated` (a synthetic camera in the guest) does not crop. [observed]
- The guest reports `SENSOR_ORIENTATION = 90` for both cameras, `activeArraySize = 1280×960`, rotate-and-crop `NONE`, and landscape stream sizes only. So the crop does not come from the app or the guest. It follows the emulator's physical (accelerometer) orientation, not the UI rotation. [observed]
- **Cause:** in portrait, `_convert_frame_fast` (`camera-format-converters.c`) in `qemu-system-aarch64-headless` 37.2.13 computes a 720×960 crop to keep square pixels after the rotation. Then `_convert_to_i420` passes `crop_x = 0` to `libyuv::ConvertToI420`, not the centred value 280. [observed by one agent in a disassembly; not cross-checked] The file is cross-platform C, so Linux probably behaves the same. [inferred]
- A non-4:3 source is first centre-cropped to 4:3, and then the portrait crop applies. So a portrait (3:4) or square source loses more. [observed]
- **Workaround at no extra cost:** in portrait, the browser draws the subject into the left 720×960 region of the 1280×960 canvas before the JPEG encode. The subject then fills the portrait preview, upright and centred. In landscape, the browser draws the full 1280×960 frame. The browser must know the emulator's physical orientation. The server does not transcode. [observed for the portrait layout] [inferred: the switch between the two layouts when the orientation changes]
- The looping video and host webcam sources cannot use this workaround without a transcode, so they keep the emulator's crop.

## Linux CI probe

A probe ran on 2026-12-08 in a draft PR (#715, now closed) on the EAS `linux-medium-nested-virtualization` runner: 8-core Xeon, KVM, `system-images;android-35;google_apis;x86_64`, `-gpu swiftshader_indirect`. The probe ran four times. All results are `[observed]` from the job logs: the first run for emulator 36.1.9, and the fourth run, which passed every check, for the rest.

- `eas/start_android_emulator` installs emulator 36.1.9, which is older than 36.6.11. In `environment` mode it did not boot within 468 s (first run). CI must run `sdkmanager --install emulator` first.
- After the update to 37.3.10, all checks passed:
  - The emulator booted in 28 s. The guest had 2 cameras (10 and 11).
  - A reload without a token returned status 16. A reload with serve-emu's token succeeded.
  - The stock Camera app showed red, blue, and green scenes with no camera reopen. On first start, the app shows a "Remember photo locations?" screen, which a test must dismiss.
  - Live feed: 676 reloads in a run planned for 40 s, 0 failures. (The probe reported 19.6 reloads per second over its measured time, which is more than its 15 fps timer allows, so only the counts are exact.) One RPC took 6.9 ms mean and 8 ms p95. The camera was still open at the end.
  - `videofile:` (H.264 MP4) and a 293-character `imagefile:` path worked. A truncated JPEG returned success and showed a damaged frame, as on macOS.
  - Logs: 3 lines per reload, about 15 MB per hour at 15 fps.
- The probe's CPU samples (one sample of 14–21 s each) were too noisy to use. The benchmark below replaces them.

### Linux CPU benchmark

A second draft PR (#718, now closed) ran a CPU benchmark on 2026-12-08 on the same runner type: 8-core Xeon Platinum 8481C, KVM, `-gpu swiftshader_indirect` (software rendering), emulator 37.3.10, and the stock Camera app. It measured each state for 60 s after a 5 s warm-up. It repeated all states 3 times, in a different order each time. The table gives the median of the 3 samples. All results are `[observed]` from the job log.

The columns:

- **Emulator**: CPU of the `qemu` process, from `/proc/<pid>/stat`.
- **Frame sender**: CPU of the benchmark script, which did the work of serve-emu (Bun, one HTTP/2 gRPC call and one file write per frame).
- **Total**: Emulator increase plus Frame sender, over the still image (camera open) or over idle (camera closed).
- **Whole VM**: all CPU use on the VM, from `/proc/stat`, converted to % of one core (8 cores = 800 %). It includes everything, so it is noisier, but it does not depend on the script's clock.
- **Reloads/s**: the reload rate that the script measured. See the clock note below the table.

| State                          | Reloads/s | Emulator (min–max)    | Frame sender | Total     | Whole VM | RPC mean / p95 (ms) |
| ------------------------------ | --------- | --------------------- | ------------ | --------- | -------- | ------------------- |
| Camera closed, idle            | 0         | 4.6 % (3.7–60.8)      | 0.3 %        | —         | 4 %      | —                   |
| Camera closed, 15 fps 1280×960 | 19.8      | 18.3 % (15.2–18.6)    | 10.1 %       | about +21 | 22 %     | 5.4 / 5.6           |
| Camera open, still image       | 0         | 75.4 % (73.4–75.6)    | 0.3 %        | —         | 66 %     | —                   |
| 5 fps, 640×480                 | 6.8       | 79.1 % (78–79.3)      | 4.7 %        | about +9  | 68 %     | 2.5 / 3.7           |
| 5 fps, 1280×960                | 6.8       | 81.4 % (81.3–83)      | 4.9 %        | about +11 | 89 %     | 7.0 / 7.8           |
| 10 fps, 640×480                | 12.5      | 79.0 % (79–88)        | 8.1 %        | about +12 | 87 %     | 2.4 / 3.6           |
| 10 fps, 1280×960               | 12.5      | 86.0 % (85.5–86.6)    | 8.1 %        | about +19 | 86 %     | 6.8 / 7.6           |
| 15 fps, 640×480                | 19.7      | 82.5 % (81.5–83.7)    | 10.5 %       | about +19 | 78 %     | 2.3 / 3.5           |
| 15 fps, 1280×960               | 19.7      | 92.1 % (91.7–95.2)    | 11.0 %       | about +29 | 99 %     | 6.7 / 7.5           |
| 30 fps, 640×480                | 38.4      | 88.5 % (87.7–91.3)    | 13.5 %       | about +29 | 100 %    | 2.2 / 3.4           |
| 30 fps, 1280×960               | 38.4      | 105.8 % (103.5–113.2) | 14.3 %       | about +44 | 118 %    | 6.5 / 7.3           |

- 0 failed reloads and 0 skipped frames in all 33 samples. Steal time (CPU that the cloud host took from the VM) was 0 %.
- The clocks in this VM did not agree. The script's timers ran fast: by the job log's timestamps, each step of 68 s took about 48 s. The measured reload rates were 1.25–1.36 times the target rates, so "15 fps" was about 20 reloads per second. Also, the emulator's CPU was higher than the whole-VM CPU in some rows, which is not possible if both are correct. So treat each number as accurate to about ±30 %. The order of the rows and the ratios between them were the same in all 3 repetitions. [observed]
- The camera preview frame rate was not measured. The SurfaceFlinger layer lookup did not work on this system image.

What the benchmark shows:

1. An open camera with software rendering is the main cost: about 66–75 % of one core for a still image, against 38–47 % on the Mac with `-gpu host`.
2. A live feed at 1280×960 and about 20 reloads per second adds about 29 % of one core, which is about 3.6 % of the 8-core VM. At 640×480, it adds about 19 %. The emulator's part scales with the frame size. The sender's part scales with the reload rate.
3. The frame sender cost much more than on the Mac: about 10–11 % of one core at about 20 reloads per second, against 1.2–1.4 % at 15 per second on the Mac. The cause was not investigated.
4. Reloads cost CPU also when no app has the camera open: about +21 % of one core at about 20 reloads per second. The emulator decodes each JPEG even with the camera closed. [inferred from the emulator's CPU increase]

## Open questions

1. The portrait crop is an emulator bug. Report it upstream? Until it is fixed, the live browser feed uses the left-region workaround, and the video and host webcam sources keep the crop.
2. `VirtualSceneService` is an incubating API. A future emulator can change it. serve-emu needs a version check and a fallback to the still-image path.
3. Does an `environment` `videofile:` scene decode while no app has the camera open? Idle CPU suggests that it does not. This is not proven.
4. Does the portrait crop also apply at physical rotation 2 (upside-down portrait)? Not tested.
5. Why did the frame sender cost about 5.5–7 times more CPU per reload on the Linux VM than on the Mac (`10–11 % / 19.7` reloads/s vs `1.2–1.4 % / 15` reloads/s)? The serve-emu implementation must measure its own cost on CI.
6. Why did the clocks in the Linux VM disagree (see [Linux CPU benchmark](#linux-cpu-benchmark))? A later CI measurement should take its time from the kernel (`/proc/uptime`), not from Bun's timers.

## Evidence

The spike scripts, logs, fixtures, and test-pattern screenshots stayed outside the repository during Phase 0. Each run wrote a report with its exact commands. A fixture that goes into the repository must replace the test app's package name with `com.example.app`.
