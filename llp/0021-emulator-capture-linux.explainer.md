# LLP 0021: Emulator capture on Linux (x86-64)

**Type:** Explainer
**Status:** Draft
**Systems:** EmulatorCapture, ServeEmu, Hub, Release
**Author:** Claude Code (Claude Opus 5.5), directed by Krystof Woldrich
**Date:** 2026-11-04
**Revised:** 2026-11-06 (x264 build 165 from the system instead of OpenH264; rotation; `-gpu lavapipe`; the EAS emulator step; the release job; fixes from a deep review; the frame rate compared with the gRPC stream); 2026-11-14 (the frame of the post before, read on a capture thread; the read with lavapipe, from a timing matrix); all by Claude Code, directed by Krystof Woldrich; 2026-11-14 (capture-worker tail deadlines and retry ownership; shared tail pacing; loader-cache preflight), by Codex (gpt-6.1-sol), directed by Krystof Woldrich; 2026-11-23 (NVIDIA display borrower compatibility, initial EAS GPU measurements and post-review release/final-frame validation), by Codex (gpt-6.1-sol), directed by Krystof Woldrich; 2026-12-02 (generation-safe asynchronous reads, post timestamps, cached preflight, loader paths and build coverage), by Codex (GPT-6.1-Sol), directed by Krystof Woldrich; 2026-12-09 (post-probe hello clock, bounded source failures, selected-artifact repair and source-tar relinking), by Codex (GPT-6.1-Sol), directed by Krystof Woldrich; 2026-12-10 (transactional renderer context initialization, per-attempt configure errors and build/CLI diagnostics), by Codex (GPT-6.1-Sol), directed by Krystof Woldrich
**Related:** LLP 0000, LLP 0031, LLP 0023 (recording)

> File paths in `src/` are relative to `packages/expo-emulator-capture` unless the text names a package.

## Summary

`expo-emulator-capture` also runs on Linux x86-64. The agent is the one that [LLP 0031](0031-emulator-capture-macos.explainer.md) describes for macOS: it hooks gfxstream's display post, serves the GPC1 socket protocol with the same records and commands, keeps one consumer for each role, the stream and the recording ([LLP 0023](0023-android-recording-independent-of-stream.rfc.md#agent-protocol-3)), follows folds, and turns the picture upright for the display rotation. On Linux, the agent reads each frame back into memory and encodes it with the x264 library of the host system, build 165. While the capture is on, the Hub boots emulators with `-gpu lavapipe`.

Krystof Woldrich asked for the Linux work in a branch on top of the macOS work. He decided that the agent uses the x264 that the host has installed, as the macOS agent uses VideoToolbox, that it supports only the x264 build that EAS has, and that it fails with the install command elsewhere. He also decided on `-gpu lavapipe`, confirmed with a frame check [confirmed: Krystof Woldrich, 2026-11-05].

## Source layout

The agent core is portable C++: hook, encoder thread, socket server and protocol [observed: `src/native/agent.cpp`, `src/native/protocol.h`]. Each platform supplies a frame source and an H.264 encoder behind two interfaces [observed: `src/native/frame-source.h`, `src/native/encoder.h`]:

| Part         | macOS (LLP 0031)                                | Linux                                                     |
| ------------ | ----------------------------------------------- | --------------------------------------------------------- |
| Preload      | `DYLD_INSERT_LIBRARIES`                         | `LD_PRELOAD`                                              |
| Frame source | GPU copy into IOSurfaces; CPU readback fallback | CPU readback (`frame-source-linux.cpp`)                   |
| Frame memory | `CVPixelBuffer` (`FramePixels`)                 | Pooled RGBA images (`frame.h`)                            |
| Encoder      | VideoToolbox (`encoder-videotoolbox.mm`)        | x264 build 165 from the system (`encoder-x264.cpp`)       |
| Rotation     | `VTPixelRotationSession`                        | Turns of the I420 planes after scaling (`yuv.h`)          |
| Compiler     | `clang++`, libc++                               | `g++` (or `$CXX`), static libstdc++                       |
| Build        | `bun run build`                                 | `bun run build:linux-x64`, with the x264 build 165 header |

## Loading

- The CLI `launch` command and the Hub set `LD_PRELOAD` to the agent, ahead of any library that the caller already preloads [observed: `preloadVariable` in `src/paths.mjs`, Hub `src/server/emulator-capture.ts`]. As on macOS, the agent runs only in a process whose name starts with `qemu-system`, and it removes itself from `LD_PRELOAD` there, so that QEMU's children do not load it. `LD_PRELOAD` entries can be separated by colons or spaces [observed: `removeFromPreload` in `src/native/agent.cpp`].
- The build exports one symbol, `expo_emulator_capture_version`. A version script and `--exclude-libs,ALL` keep Gum, GLib and the static C++ library private: a preloaded library's exports take precedence over the emulator's own symbols. The library needs only `libm`, `libc` and the dynamic loader, and it references no x264 symbol [observed: `scripts/build.mjs`; `nm -D` and `readelf -d` on an EAS build, 2026-11-05].
- `eas/start_android_emulator` passes its step's environment to every program that it starts: `sdkmanager`, `avdmanager`, `adb` and the emulator [observed: eas-cli `startAndroidEmulator.ts`, `AndroidEmulatorUtils.startAsync`]. With the agent in that environment, the agent was mapped in `adb` and in QEMU, only QEMU served the socket, and the step succeeded [observed: EAS run, 2026-11-05]. The README's [manual launch guide](../packages/expo-emulator-capture/README.md#start-an-emulator-without-the-hub) covers direct launches, not EAS-step configuration.

## Frame path

The Linux frame source reads a posted color buffer with `FrameBuffer::readColorBufferDeprecated` into a pooled RGBA image; the encoder converts, scales and turns it [observed: `src/native/frame-source-linux.cpp`]. This works with every gfxstream renderer.

The read does not run inside the post [observed: `effectiveReadMode`, `capturePost`, `captureLoop` in `src/native/agent.cpp` and `LagTail` in `src/native/lag-tail.h`]:

- A post stores its color buffer handle and hands the frame of the post before to a capture thread, which reads it. The capture thread waits for the renderer and the copy. The post does not perform that read, although it can still contend for the renderer's shared lock (see Known limitations).
- One read serves the stream and the recording ([LLP 0023](0023-android-recording-independent-of-stream.rfc.md#agent-protocol-3)). The post asks each role's pacer whether it takes the frame, and the capture thread gives the frame to the roles that did. The capture thread holds one request: a post replaces a request that the thread has not taken yet, for the roles of both. Each role keeps its limit of two pending frames.
- A frame that stays the last one for 50 ms has no post after it, so the capture thread makes it eligible at that deadline (the tail rule). It shares the ordinary post's per-role FPS budgets under a dedicated pacer mutex; if that budget is spent, the latest tail remains pending until the next sample is due. Sparse posts therefore cannot turn a 1 FPS request into 10 FPS, and the final skipped frame still arrives without another post. Every lag post wakes that worker, including a first post with no preceding frame and a post skipped by the pacer. Deadline state and condition-variable waits share one mutex, so a tail does not wait for the encoder's one-second idle timeout. Claiming a due tail happens under that mutex before readback; a new post during readback keeps its own deadline. A failed read retries only while its sequence is still current, and the final frame supersedes an older queued frame if the encoder queue is full [observed: `LagTail`, `capturePost`, `captureLoop`; regression tests in `tests/lag-tail.test.cpp`].
- At 60 FPS the preceding-frame read adds about one post (17 ms), and a last frame becomes eligible after 50 ms. At lower requested frame rates the tail can also wait for the next pacing budget; renderer contention and read time add their own delay [observed: `captureLoop`, `LagTail::pace`].

A post reserves its pending pixels before gfxstream publishes its last-posted handle. An on-demand keyframe read defers while that post is queued or being read, so it cannot stamp the previous image after the final post and make the encoder reject the final image as stale. Busy posts also retain their tail deadline. The reservation clears only when the matching pixels enter the encoder queue, and resets with the consumer. In Post mode, a lock-held post invalidates queued old pixels and schedules a safe on-demand keyframe after the renderer releases its lock [observed: `capturePost`, `captureLoop`, `captureNow`; `tests/agent.test.cpp`, Codex, 2026-12-03].

Until 2026-11-14, the read of this post's frame ran inside the post, as on macOS, so the guest waited for the renderer to finish the frame and for the copy. With `-gpu lavapipe`, that read took 5.9 to 6.9 ms [observed: agent `stats` lines, EAS runs, 2026-11-05 and 2026-11-06]. With the SwiftShader translator, a 1×1 read of the frame of the post before took 0.27–0.28 ms, against about 15 ms of wait for the frame of this post [observed: EAS VM, 2026-11-04]. On 2026-11-13, with an experiment build on EAS Linux VMs (22 vCPUs), through the Hub with a WebRTC viewer and the Hub recording at 1080×2424, on a page that changes color every frame, SwiftShader went from 50.2–51.7 to 60.0 FPS, and lavapipe from 54.5–55.0 to 56.0–56.9 FPS [observed: EAS runs, 2026-11-13].

Krystof Woldrich decided that only the Linux read changes [confirmed: Krystof Woldrich, 2026-11-14]. On the Mac mini M2 with SwANGLE, the 1×1 read of the frame of the post before still waited 22.5–24 ms, and the emulator posted 28.5 instead of 28.0 frames per second [observed: Mac mini M2, 2026-11-13]. So on macOS, the CPU read and the GPU copy stay in the post ([LLP 0031](0031-emulator-capture-macos.explainer.md#frame-paths)).

For diagnosis and measurements, the agent reads two options at each `S`. A file next to the socket wins over the emulator's environment [observed: `sessionOption` and `chooseCaptureModes` in `src/native/agent.cpp`]:

| Option | File             | Variable                      | Values                                                                                                             |
| ------ | ---------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Read   | `<socket>.read`  | `EXPO_EMULATOR_CAPTURE_READ`  | `post` (this post's frame, in the post), `lag` (the frame before, in the post), `lag-async` (the default on Linux) |
| Probe  | `<socket>.probe` | `EXPO_EMULATOR_CAPTURE_PROBE` | `1`: a 1×1 read before each read, which times the renderer's wait                                                  |

A file stays after the session, so remove it after a measurement.

While a consumer streams, the agent logs a `stats (capture)` line and a line for each role every 10 seconds [observed: `CaptureStats` and `EncoderStats` in `src/native/agent.cpp`]:

- `stats (capture)`: the read mode; reads per second, with tail reads and replaced requests; the capture time, with the probe's wait and the full read; the capture thread's CPU; and the render thread's ID.
- `stats (stream)` and `stats (recording)`: encoded frames per second; posts per second; the render thread's time per post in the agent and in the whole post, which includes the FrameBuffer lock and the emulator's own post work; the capture, convert and encode times; the encoder thread's CPU; frames offered to the role, and frames dropped by its pacer, by its full queue, as superseded by a newer pending frame, as older than the last encoded frame, and by its output queue; the encoded bit rate; and the time from the frame's post to the end of its encode.

The agent names its threads `expo-cap-socket`, `expo-cap-read`, `expo-enc-stream` and `expo-enc-record`. On Linux, x264's threads take the name of the encoder thread that starts them, so `/proc/<pid>/task/*/comm` shows each role's encode CPU [observed: `nameThread` in `src/native/agent.cpp`; on EAS on 2026-11-14, the `expo-enc-stream` threads used 0.70 cores at 1280 while the encoder thread alone used 52% of one core].

The macOS GPU path is not ported, for two reasons:

- The EAS Linux VM has no GPU: `/dev/dri` does not exist [observed: probe on the EAS VM, 2026-11-04].
- The GPU path needs the GLES translator's EGL functions, which are local symbols. The Linux `libgfxstream_backend.so` has no `.symtab`, only a `.gnu_debuglink`, so they cannot be resolved [observed: `readelf -S` and `nm` on emulator 37.1.11].

All the entry points that the CPU path needs are exported in the dynamic symbol table, with the same names as on macOS except one [observed: `nm -D` on emulator 37.1.11]. The exception is `readColorBufferDeprecated`, whose last parameter is a `uint64_t`: it mangles as `unsigned long long` (`y`) on macOS and `unsigned long` (`m`) on Linux. The agent picks the name from the type [observed: `kReadColorBufferDeprecated` in `src/native/gfxstream.cpp`].

## C++ runtime

The renderer is built against the emulator's own libc++: its exports use the `std::__1` namespace, and it needs `libc++.so` from the emulator's `lib64` [observed: `readelf -d` and `nm -D` on emulator 37.1.11]. `FrameBuffer::findColorBuffer` returns a libc++ `std::shared_ptr<ColorBuffer>`, the only ownership object that crosses for the default CPU path. The NVIDIA path also receives a libc++ `std::unique_ptr<BorrowedImageInfo>` from the display borrower [observed: `src/native/gfxstream.h`, `src/native/nvidia.cpp`].

The Linux agent builds with `g++` and a static libstdc++, so its `std::shared_ptr` does not match. When `_LIBCPP_VERSION` is not defined, `ColorBufferRef` stands in for the libc++ type [observed: `src/native/gfxstream.h`]:

- It has the same layout: the element pointer, then the control block pointer.
- Its destructor is user-provided, so the Itanium C++ ABI returns it through a hidden pointer, as it returns libc++'s `std::shared_ptr`.
- Its destructor calls `std::__1::__shared_weak_count::__release_shared()` from the renderer's libc++, which the emulator's `libc++.so` exports. If the symbol is missing, capture is disabled [observed: `resolveReleaseShared` in `src/native/gfxstream.cpp`].

The borrowed GPU image uses the pinned renderer's one-pointer `unique_ptr` return layout and nontrivial hidden return pointer. The agent reads only its adapted leading fields; deleting through its virtual destructor dispatches to the renderer's destructor, which owns its additional members. The dynamic type-name check also reads renderer RTTI. These are private ABI assumptions verified by the initial emulator 37.1.11 / L4 run, not a guarantee for arbitrary emulator or C++ library versions [observed: `BorrowedImageInfo` declarations, `NvidiaSource::capture`, EAS staging run 5 below].

The default x264 agent needs `g++`; the optional NVIDIA build also needs clang for FFmpeg, make and pkg-config [observed: `scripts/build.mjs`, `scripts/build-nvidia-ffmpeg.mjs`].

## Encoder

- **One x264 build.** x264 puts its build number into its library name and into a function name (`libx264.so.165`, `x264_encoder_open_165`), and its interface changes between builds [observed: `x264.h`, build 165]. The agent compiles against the build 165 header and loads `libx264.so.165` with `dlopen` [observed: `src/native/encoder-x264.cpp`]. The Linux build fails with the install command when the header is missing or has another build [observed: `scripts/build.mjs`; EAS run, 2026-11-05]. Ubuntu 26.04 ships build 165 (`libx264-165`); Ubuntu 22.04 and 24.04 ship builds 163 and 164, which do not work. The EAS image `ubuntu-26.04-jdk-17-ndk-r27b-sdk-58` has `libx264-165` 2:0.165.3222+gitb35605ac-3build1 installed, but not the header (`libx264-dev`) [observed: `dpkg -l` on EAS, 2026-11-05].
- **A missing library.** The agent tries to load x264 when a consumer connects and at each session start, and keeps it loaded once it loads. When it does not load, hello carries `encoderError` with the install command, and a failed load is tried again later, so a library that the user installs while the emulator runs works from the next session [observed: `loadX264`, `h264EncoderProblem`; `helloJson` in `src/native/agent.cpp`; EAS run, 2026-11-06]. serve-emu fails such a session with `GpuCaptureEncoderError`: a default capture uses `grpc-screenshot`, and an explicit request fails with the agent's message [observed: serve-emu `src/gpu-session.ts`, `src/middleware.ts`]. Before it boots an emulator, the Hub looks for `libx264.so.165` in absolute `LD_LIBRARY_PATH` entries, the usual library directories and the x86-64 entries of `ldconfig -p`. If that cache cannot be read or a relative search path makes the result inconclusive, it lets the agent decide with `dlopen`; a path-only miss does not disable a loader-visible library. When the preflight finds it missing, the Hub boots without the agent and the stream source select shows the install command [observed: `emulatorCaptureEncoderProblem` in Hub `src/server/emulator-capture.ts`; EAS run, 2026-11-06].
- **Settings.** Preset `ultrafast` with tune `zerolatency` (no lookahead and no B-frames, so each call returns its frame), the baseline profile (the streams decode as Constrained Baseline), average bit rate with a VBV limit at the target rate and a one-second buffer, a keyframe on request and at least every 10 seconds by timestamp, every second for the recording (x264's own interval counts frames, and a static screen posts few), SPS and PPS before every keyframe, and BT.709 limited range in the VUI. Threads: a quarter of the CPU cores, at most four, as sliced threads. x264's warnings and errors go to the agent log [observed: `configure` and `encode` in `src/native/encoder-x264.cpp`].
- **Why x264 ultrafast.** In a benchmark on an EAS Linux VM with 240 frames at 1080×2424, x264 ultrafast used 10.0 ms of CPU per frame with four threads, and Cisco OpenH264 2.6.0 used 11.1 ms. On a UI clip at a target of 8 Mbit/s, x264 reached 41.0 dB PSNR at 7.9 Mbit/s, and OpenH264 40.0 dB at 6.1 Mbit/s [observed: encoder benchmark, 2026-11-05]. The earlier Linux branch used Cisco's OpenH264 binary, whose license terms were an open question.
- **License.** x264 is GPL-2.0-or-later. The package does not contain x264 [observed: `package.json` `files`].

## Rotation

At Android's display rotation N, the panel-sized color buffer holds the picture N quarter turns clockwise ([LLP 0031](0031-emulator-capture-macos.explainer.md#rotation)). The x264 encoder scales the RGBA frame into I420 planes in the panel's orientation, then turns the planes N quarter turns counter-clockwise into the upright stream size, in 32×32 tiles [observed: `encode` in `src/native/encoder-x264.cpp`, `rotateI420` in `src/native/yuv.h`]. Turning after scaling moves 1.5 bytes for each stream pixel, not 4 bytes for each native pixel.

- A unit test turns a picture clockwise for each rotation, as the panel holds it, and checks that the turn brings it back upright, also for sizes that are not a multiple of the tile and with padded rows [observed: `tests/yuv.test.cpp`].
- On EAS, for each display rotation set with `adb shell settings put system user_rotation`, the last decoded frame of a capture with that rotation matched `screencap`: a mean difference of 0.9 to 1.2 (of 255) on a 96×43 grayscale thumbnail, and 8.7 to 13.3 for the same frame turned half a turn [observed: EAS runs, 2026-11-05 and 2026-11-06].
- Through the Hub, `POST /api/orientation` with Settings in front turned the display to rotations 1, 2, 3 and 0, and the session's rotation followed each one [observed: EAS run, 2026-11-06]. A phone's launcher stays in portrait, so the display does not turn while the home screen is in front.
- At each of the four rotations, a tap through the Hub's `POST /api/tap` at the Settings search bar, in unit coordinates of the upright display, opened the search [observed: EAS run, 2026-11-06].

## Renderer

While the capture is on, the Hub boots Linux emulators with `-gpu lavapipe`, with or without the agent [observed: `emulatorCaptureArgs` in Hub `src/server/emulator-capture.ts`]. In a renderer sweep on the EAS VM with the readback on the render thread [observed: EAS run, 2026-11-05]:

| `-gpu`        | GLES                              | Vulkan      | Stream FPS | Readback per frame | Emulator CPU |
| ------------- | --------------------------------- | ----------- | ---------- | ------------------ | ------------ |
| `lavapipe`    | ANGLE on lavapipe (Mesa llvmpipe) | lavapipe    | 60.0       | 6.9 ms             | 8.6 cores    |
| `swiftshader` | SwiftShader translator            | SwiftShader | 50.0       | 15.1 ms            | 13.5 cores   |
| `auto`        | SwiftShader translator            | lavapipe    | 30.2       | 13.3 ms            | 10.9 cores   |

With `-gpu auto`, the emulator log says `gles_mode_selected:swangle`, but its adapter line names the SwiftShader translator for GLES [observed: emulator log, EAS run, 2026-11-05].

The frame check records a page that paints each animation frame in the next of eight colors, then reads the color of every decoded frame: a frame with two colors is torn, a step of two colors is one skipped frame, and a step of zero is a repeated frame. With `-gpu lavapipe`, on an emulator that `eas/start_android_emulator` started (Pixel 6 profile, 1080×2400), no frame was torn [observed: EAS runs, 2026-11-05 and 2026-11-06]:

| Run        | Stream    | Frames | Stream FPS | Torn | One color step | Skipped (2) | Repeated (0) |
| ---------- | --------- | ------ | ---------- | ---- | -------------- | ----------- | ------------ |
| 2026-11-05 | 1080×2400 | 533    | 53.4       | 0    | 429            | 28          | 75           |
| 2026-11-05 | 576×1280  | 555    | 55.5       | 0    | 472            | 19          | 63           |
| 2026-11-06 | 1080×2400 | 539    | 54.0       | 0    | 424            | 19          | 95           |
| 2026-11-06 | 576×1280  | 544    | 54.4       | 0    | 445            | 21          | 77           |
| 2026-11-06 | 1080×2400 | 540    | 54.1       | 0    | 446            | 22          | 71           |
| 2026-11-06 | 576×1280  | 550    | 55.1       | 0    | 465            | 22          | 62           |

### The read with lavapipe

On 2026-11-14, a timing matrix measured each part of the frame path with `-gpu lavapipe`, on the page that paints each frame in the next of eight colors, with Chrome's own frame counter read through DevTools. The EAS VM (`linux-large-nested-virtualization`) had 22 vCPUs: an Intel Xeon Platinum 8481C with 11 cores and 2 threads per core, under KVM. The agent came from a later PR of the stack, with the stream and recording roles and per-part timings; [LLP 0023](0023-android-recording-independent-of-stream.rfc.md#test-plan-and-results) has the full tables [observed: EAS runs, 2026-11-14]:

- With the Pixel 10 profile (1080×2424), a read took 8.6 to 9.5 ms. A 1×1 read before it took 5.5 to 6.2 ms, so most of the read is a wait for the renderer, also for the frame of the post before. With the Medium Phone that EAS sessions use (720×1600 at 300 ppi), a read took 3.2 to 3.4 ms, of which 2.3 to 2.4 ms was the wait.
- On the Pixel 10, Chrome drew 59.7 frames per second without a consumer. With every frame read and a stream of 16 pixels, which needs almost no encode, it drew 55.3; with the same read in the post, 55.1; with 30 reads per second, 59.7. So the read costs the guest frames wherever it runs. A likely reason is that each read makes lavapipe finish its queued work [inferred].
- With a 1280 stream, the read on the capture thread kept the read off the render thread: 0.00 ms in the agent per post, against 8.4 ms with the read in the post. Chrome drew 52.9 and 53.0 frames per second, and the emulator posted 58.8 and 58.0. A frame took 37 ms from its post to the end of its encode, against 19 ms with the read in the post: the frame waits for the next post.
- With the Medium Phone, Chrome drew 60.0 frames per second in every variant, with and without capture.

## Frame rate compared with the gRPC stream

Without the capture, the Hub streams an emulator from the emulator's gRPC screenshot stream, and it boots emulators with `-no-window -gpu auto` [observed: `buildEmulatorArgs` in `packages/@expo/hub-android-utils/src/emulator.ts`]. One EAS run compared that stream with the capture on one VM. Every recording used the same app-action script (Settings, Display settings, Chrome with an animated page, recents, home and the notification shade) and the Pixel 10 profile [observed: EAS run, 2026-11-06]. The Mac rows come from the same script on the Mac mini M2 [observed: research runs, 2026-11-05].

![Bar chart of changed frames per second for the Hub's gRPC stream and the emulator capture, at the Hub's default size and at full size, on an EAS Linux VM and on a Mac mini M2](assets/0021/frame-rates.png)

| Host         | Source           | `-gpu`     | 570×1280     | 1080×2424 |
| ------------ | ---------------- | ---------- | ------------ | --------- |
| EAS Linux VM | gRPC stream      | `auto`     | 56.7         | 41.0      |
| EAS Linux VM | gRPC stream      | `lavapipe` | 59.7         | 49.7      |
| EAS Linux VM | Emulator capture | `lavapipe` | 60.0         | 59.7      |
| Mac mini M2  | gRPC stream      | `auto`     | 30.0         | 25.3      |
| Mac mini M2  | gRPC stream      | `host`     | 60.3         | 60.3      |
| Mac mini M2  | Emulator capture | `host`     | not measured | 60.0      |

- Each value is the mean of the three busiest seconds, in changed frames per second. A frame that equals the frame before does not count (ffmpeg `mpdecimate` on copies scaled to 570 pixels wide). The gRPC recordings come from the Hub's serve-emu with the Hub's default `rgb888` image mode. The capture recordings come from the agent's socket, with the time of each frame.
- On the EAS VM, at full size, the gRPC stream reached 41.0 with `-gpu auto` and 49.7 with `-gpu lavapipe`, and the capture reached 59.7. At the Hub's default size, all three Linux setups reached 56.7 to 60.0.
- With `-gpu auto`, the EAS VM used the SwiftShader translator for GLES, and the Mac used SwANGLE ([LLP 0031](0031-emulator-capture-macos.explainer.md#frame-paths)). Both are software renderers [observed: emulator logs of these recordings, 2026-11-05 and 2026-11-06].
- Each setup ran once. The Linux and the Mac rows used different emulator versions and system images: 37.1.11 with API 36 on Linux, 37.2.7 with Android 37.0 on the Mac.

## Integration

- **Hub.** `--experimental-emulator-capture` also works on `linux-x64`. On Linux, the Hub preloads the agent with `LD_PRELOAD`, adds `-gpu lavapipe`, installs the package's Linux agent (`dist/linux-x64/libexpo_emulator_capture.so`), and checks for x264 before each boot [observed: Hub `src/server/emulator-capture.ts`, `src/server/emulator-capture-install.ts`]. The socket directory is `<tmpdir>/expo-emulator-capture`, as on macOS; on EAS, `TMPDIR` is not set, so it is `/tmp/expo-emulator-capture` [observed: EAS run, 2026-11-05].
- **serve-emu.** The Linux agent needs no other change: the protocol, the rotation reads and the touch mapping are the same as on macOS. An emulator that an EAS step started with the agent became the Hub's default capture source [observed: EAS run, 2026-11-05].

## Release

- The generic `build` task builds only the macOS agent and warns on other hosts, so Linux CI, which builds every package, needs no x264 header. The Linux agent has its own task, `build:linux-x64`, which fails on any other host [observed: `scripts/platform.mjs`, `package.json`].
- The two agents need separate Turborepo cache entries, because the cache key does not include the host. `turbo.json` declares `expo-emulator-capture#build:linux-x64` with `dist/linux-x64/**` as its output [observed: `turbo.json`].
- The release cache workflow has a second job on an Ubuntu 26.04 image. It installs `libx264-dev`, clang, make and pkg-config, applies the same version steps as the macOS job, and runs only the Linux task with `--force`. The release job restores the macOS agent, both Linux agents and the matching FFmpeg source archive, then checks all required artifacts before the version commit [observed: `.eas/workflows/build-release-cache.yml`, `.github/workflows/release.yml`, `scripts/check-dist.mjs`]. The PR reports a canary release run on 2026-11-06; that evidence predates the current tail changes [observed: the Evidence section of https://github.com/expo/expo-device-hub/pull/571].

## NVIDIA capture

[confirmed: Krystof Woldrich, 2026-11-23] Add NVIDIA support on top of the current capture stack, using the research and tests from [PR #107](https://github.com/expo/expo-device-hub/pull/107). GPU staging tests will follow with Krystof; the development host is a Mac without an NVIDIA GPU.

[observed: `src/native/nvidia.cpp`, `scripts/build.mjs`] A separate Linux x86-64 artifact, `libexpo_emulator_capture_nvidia.so`, implements the existing `FrameSource` and `H264Encoder` interfaces. The default agent remains the system-x264 implementation described above. The NVIDIA artifact uses the same preloaded agent, post hook, GPC1 protocol 3, per-role pacing, bounded queues, timestamps, resize handling and recording control. It does not inject into an already running process.

[observed: `src/native/nvidia.cpp`, `src/native/gfxstream.cpp`] The post hook borrows the posted color buffer through exported `FrameBuffer::borrowColorBufferForDisplay` and copies its native GL RGBA8 texture into an owned FFmpeg CUDA frame using `cuGraphicsGLRegisterImage`, mapping and `cuMemcpy2D_v2` (array to device memory). A shared EGL context and the renderer lock protect borrowing and copying. Display, context and surface are validated in local variables before the source retains them, so a partially failed initialization can retry rather than reusing invalid state. The exported `s_egl` dispatch slots used by #107 support stripped Linux binaries. No private ColorBuffer field offsets are guessed. Missing GL/EGL exports or the display borrower fail startup. Vulkan composition and software GL/CUDA interoperability are unsupported. CUDA device 0 must correspond to the renderer's NVIDIA GPU.

[observed: emulator 37.1.11 build 15917651 ELF exports, staging run `01a2099d-b95b-7a1a-a789-33dad1f198e8`, 2026-11-23] Linux exports the display borrower but not `ColorBuffer::getColorBufferGl`; requiring the latter disabled capture even though NVIDIA L4 host rendering initialized. The startup regression models that missing accessor and verifies the borrower is sufficient. The borrowed descriptor is retained through copying, as is the color buffer. CUDA mapping orders preceding graphics work before the copy, and unmapping plus stream completion finishes it before releasing the renderer lock; this uses the [CUDA graphics interoperability synchronization contract](https://docs.nvidia.com/cuda/cuda-driver-api/group__CUDA__GRAPHICS.html). The borrowed descriptor's `onCommandsIssued` callback is not invoked: the CUDA read is already complete when graphics resumes. This startup fix does not itself establish end-to-end capture performance.

[observed: `src/native/gfxstream.h`, `Agent::helloJson`, startup regression] The protocol hello's `gpuAvailable` uses the entry points for the compiled backend. NVIDIA tests its display borrower and shared context; macOS still tests its ColorBufferGl accessor and synchronization functions. A missing macOS-only accessor must not advertise NVIDIA capture as unavailable after it has initialized successfully.

[observed: `src/native/nvidia.cpp`] CUDA mapping, copying, unmapping and completion precede publishing a snapshot. The renderer color buffer is retained through that operation. Registrations are released each capture, instead of cached by recyclable GL names; fold/resizes cannot reuse a stale registration. Snapshot pools change with native dimensions, while references keep old pools/frames alive until readers finish. One immutable snapshot is shared by the stream and recording. Capture runs in the post, as on macOS, rather than the software path's preceding-frame worker. There is no raw-pixel host readback or software fallback inside the NVIDIA agent. Registration/copy costs have not been isolated; initial end-to-end measurements are recorded below.

[observed: `Agent::capturePost`, `captureTail`, `tests/agent-tail.test.cpp`] Immediate NVIDIA posts arm the same bounded 50 ms idle tail as lag reads. A role records the post sequence only after its frame enters the queue, so an accepted role does not get a duplicate but a paced-out or failed role retains the final update. Post and tail GPU copies share the pacer lock through delivery to preserve ordering. Deferred roles keep their own FPS deadlines; a full queue loses its oldest pending frame to the final image. The CPU-only regression exercises the real agent with a fake frame source. The later EAS correctness run below verifies final-image retention on hardware after the fix; it does not isolate the idle-tail latency.

### NVIDIA transform

[observed: `src/native/nvidia-transform.cu`, `nvidia-transform.h`, `nvidia.cpp`] Each encoder has its own CUDA output pool and FFmpeg `h264_nvenc` session. A fused bilinear kernel scales and undoes Android's clockwise panel rotation. Recording uses the existing `placeOnCanvas` rectangle; every output pixel outside it becomes black, so switching between inner and outer panels leaves no stale image. The kernel completes before the encoder consumes its output. NVENC receives device RGB frames, converts to YUV420, and emits H.264 baseline with no B-frames, ultra-low-latency tuning, CBR, timestamp-driven IDR requests and repeated SPS/PPS. Recording keyframe intervals and panel orientation still come from the existing agent's recording-role configuration. NVENC output goes through the existing compressed-packet sink. No raw frame crosses the socket. Initial dual-session operation was verified in the EAS run below; GPU orientation, detailed color fidelity, fold geometry and longer lifecycle behavior remain unverified.

### NVIDIA integration

[observed: Hub `emulator-capture.ts`, capture `src/paths.mjs`] `EXPO_EMULATOR_CAPTURE_BACKEND=nvidia` selects the NVIDIA artifact on Linux. The Hub skips the x264 preflight in this mode and starts emulators with `-gpu host -feature -Vulkan`. Its package installer still pins the capture package version; the selected NVIDIA artifact must exist in that same package. A local library override must name a locally built NVIDIA artifact. Driver/device errors are reported by the agent through the existing startup/encoder error paths. A failed NVIDIA settings attempt sends a configured record containing `encoderError` instead of a successful acknowledgement. Repeated identical configure failures send and log the error only once per connection or settings attempt; a new generation or settings change resets that suppression [observed: `Agent::encoderLoop`, `tests/agent-configure-errors.test.cpp`]. The CLI, stream and recording consumers stop with that reason before waiting for a keyframe. Output width must be even and at least 146 pixels (the Turing minimum is 145); too-small caps or canvases receive an actionable error instead of repeated silent encoder setup failures. The standalone capture launcher selects the same artifact but requires these renderer flags explicitly. Unset keeps previous behavior; unknown backends fail configuration. On an unsupported host, the Hub warns and disables NVIDIA capture so a shared environment file does not stop the Hub; the standalone launcher still rejects an unsupported platform or invalid backend with a concise CLI error. Host support is checked before backend advice, and warnings use the caller's environment, so an unsupported host is not told that unsetting NVIDIA will enable capture. Known Linux override artifact names must match the selected backend; custom names remain the caller's responsibility.

[observed: `Agent::readFrame`, `src/native/frame-source.h`, `NvidiaSource::capture`, serve-emu `gpu-packet.ts`, `gpu-session.ts`, `capture-recording-source.ts`, their consumer regressions and `tests/agent-capture-errors.test.cpp`] A known incompatible descriptor (non-GL, invalid dimensions or non-RGBA8 texture) ends capture for its current consumers immediately. Other CUDA/device/registration failures stop each requesting role after 30 consecutive failed reads; only a successful read requested by that role resets its count. A paced-out consumer and another encoder's on-demand reads do not spend or reset its budget. Post, tail and worker reads retain their actual request masks independently from the delivery generations. Missing renderer/color buffers are transient and consume no failure budget. Post, tail and on-demand reads share this policy, pinning notifications to the generations that requested the copy. A `configured` record tags a frame-source failure with `errorSource: "capture"` and preserves its reason in `encoderError` and carries valid dimensions/rate: the recording canvas when known, the stream's announced native size, or a safe 2-pixel fallback. The recording consumer reads that reason before success-only canvas validation. A recording that has accepted a decodable frame finalizes its valid footage with `stopReason: "capture-interrupted"` and the original `interruptionReason`; empty/startup failures and untagged configuration/media errors retain their failure paths. Other consumers close or fall back through their error paths, retaining the actual error. A later connection retries. The default macOS and Linux x264 paths retain their existing handling; the typed error only adds NVIDIA classification.

[observed: Hub `emulator-capture-install.ts`, `emulator-capture.ts` and installer regressions] The installer receives the selected backend and validates that artifact both in the cache and staging directory. A missing NVIDIA sibling therefore causes a locked, atomic reinstall rather than reusing a cache containing only the software library. A staged package without the selected artifact is rejected while preserving the previous install.

### NVIDIA build and verification scope

[observed: `scripts/setup-nvidia.mjs`, `build-nvidia-ffmpeg.mjs`, `compile-nvidia.mjs`] Build-only dependencies follow #107: FFmpeg 8.0.1 (`894da5ca`), nv-codec-headers 13.0.19.0 (`e844e5b2`), and NVIDIA NVRTC 12.8.93 (SHA-256 verified). Setup removes the previous NVRTC extraction before unpacking the verified archive, preventing stale libraries from surviving a pin change. Kernel source inclusion uses a replacement callback so header text is inserted literally, including dollar signs. FFmpeg is built with only CUDA input, libavcodec/libavutil and h264_nvenc, without GPL/nonfree features, programs or x264. NVRTC embeds the transform as PTX for compute 7.5; runtime needs the NVIDIA driver with CUDA and NVENC libraries, not NVRTC or a CUDA toolkit. The CPU agent does not link FFmpeg. The NVIDIA prebuilt targets glibc 2.38 or newer; the linker output is checked to reject a higher glibc requirement on a newer release image. Both Linux artifacts are built by `build:linux-x64`, cached together for releases and required before publication, together with the pinned FFmpeg source archive. The standalone `build:linux-nvidia` task requires no x264 headers or GPU device. Official release builds run `scripts/package-ffmpeg-source.mjs` separately from the FFmpeg configure/build recipe, so recipients can rebuild modified extracted sources without a Git database. `THIRD_PARTY_LICENSES.md` documents the Gum/codec-header preparation, extraction, PTX generation and relink; the recipe regression executes the distributed script against a source-tar fixture. Source packaging uses the checked `git archive --format=tar` command for the pinned FFmpeg commit, then Node compresses it as gzip; this works with Git versions that otherwise shell out for gzip. Node decompresses the archive, and Git reads its embedded PAX commit ID from the first header; build and publication checks reject a different commit or missing configure, LGPL notice or NVENC source. Only a validated archive is installed atomically, and a failed rebuild removes the previous archive [observed: `scripts/ffmpeg-source.mjs`, `scripts/check-dist.mjs`].

[observed: [CUDA 12.8 Update 1 release notes](https://docs.nvidia.com/cuda/archive/12.8.1/cuda-toolkit-release-notes/index.html), `scripts/nvidia-compat.mjs`, `h264EncoderProblem`] NVRTC 12.8.93 emits PTX compatible with R570; the build rejects an ISA newer than PTX 8.7, including an incompatible local compiler override. Choosing `compute_75` alone does not constrain the PTX ISA. The hello preflight opens a real 256×256 NVENC session (the established hardware-probe size in LLP 0009, above the Turing minimum width) and loads the transform before advertising encoder availability. The [CUDA 12.8 Update 1 release notes](https://docs.nvidia.com/cuda/archive/12.8.1/cuda-toolkit-release-notes/index.html) specify Linux driver 570.124.06 or later for the pinned toolkit. Only success is cached; failed probes are retried on a later connection. Hello samples `clockUs` after that potentially blocking probe and before serialization, preserving the recording/pose clock mapping; a delayed-probe regression verifies the ordering [observed: `Agent::helloJson`, `tests/agent-tail.test.cpp`]. Initial hardware measurements below used R580 and the earlier compiler; the minimum driver has not been tested on hardware.

[observed: `.github/workflows/emulator-capture-nvidia.yml`, `tests/nvidia-transform.test.cpp`, `tests/gfxstream-startup.test.cpp`] CI builds the NVIDIA artifact on a CPU-only Linux runner and runs portable native checks. Host-only coordinate tests cover all quarter turns and native Fold placement; fake-renderer tests cover lazy dispatch, stripped EGL table resolution and missing exports. These do not execute CUDA or NVENC. The source-archive portability regression emulates Git without a built-in gzip writer, even on a newer host, and failure injection verifies that a partially written archive is not published [observed: `tests/ffmpeg-source.test.mjs`]. #107's historical GPU results are motivation only, not verification of this implementation. Staging must cover unique frames, streaming plus native recording, keyframes, metadata, all rotations, fold transitions, settings changes, disconnect/reconnect and idle frames before hardware support is considered verified.

### NVIDIA EAS measurements

[observed: [EAS staging run 5](https://staging.expo.dev/accounts/expo/projects/krystof-test-project/workflows/01a209c4-6340-7713-a20c-3bfbe28aa69b), 2026-11-23; Codex ran the tests under Krystof's direction] The workflow completed successfully on an NVIDIA L4 with 8 vCPUs, driver 580.178.04 loaded without reboot, emulator 37.1.11 build 15917651 and API 35. The native source was `1d2b81e88623799546ad53be5145e2417a6cbdea`. A fixed-120 hardware-Canvas animation submitted 119.56–120.00 frames per second across four sample windows; complementary frame-ID barcodes verified distinct captured frames. Each configuration ran once for about 20 seconds, after warmup, at 120 FPS and 24 Mbps:

| Configuration                    | Stream unique FPS | Native recording unique FPS |
| -------------------------------- | ----------------: | --------------------------: |
| Native stream only               |            117.52 |                           — |
| 1280 stream only                 |            119.82 |                           — |
| 1280 stream + native recording   |            119.44 |                      119.57 |
| Native stream + native recording |            119.67 |                      119.46 |

Native was 1080×2424; max-size 1280 was 570×1280. All six steady outputs had zero invalid or backwards IDs and zero capture errors. Native stream-only contained 19 duplicates; the other steady outputs contained none. These sequential single samples do not establish repeatable recording overhead or maximum hardware capacity [observed: the run's raw H.264/CSV, app counters and barcode analyses].

Genuine H.264 WebRTC over a nominated successful direct UDP pair reached 83.45 decoded / 44.20 compositor-presented FPS without recording and 99.10 / 45.35 FPS with native recording, with no additional packet loss in either 20-second window. The client was headed Chrome 156 on the linked MacBook, with an observed animation cadence near 60 Hz. The recording window was visible/unfocused and the other visible/focused, so these browser samples do not isolate recording overhead. The unshown integrated preview was throttled near 1 Hz and excluded from foreground results [observed: the run's browser ICE/RTP/presentation snapshots].

The actual native Hub MP4, not a raw-capture remux, fully decoded at 1080×2424: 35,642 frames over 334.32849 seconds, 34,847 distinct IDs, 795 duplicates and zero invalid/backwards IDs. Its whole-session averages were 106.61 decoded / 104.23 unique FPS, including startup and reconnection periods. The completed session JSON matched its dimensions, duration and frame count. These whole-session values are not directly comparable to the short steady samples [observed: the run's original MP4, `ffprobe`, barcode analysis and session JSON].

All quarter turns, inner/outer Fold transitions and their metadata, detailed color fidelity, explicit keyframe-request recovery, settings changes and repeated-session resource lifetime still need GPU validation. Final-image preservation is covered by the later correctness run below. No same-L4 gRPC/software-renderer or 4K baseline was measured [observed: the run's test inventory].

### NVIDIA EAS release correctness

[observed: [EAS correctness run](https://staging.expo.dev/accounts/expo/projects/krystof-test-project/workflows/01a20a66-f402-73c9-8c9b-de939c45d257), 2026-11-23; Codex ran the tests under Krystof's direction] Source `2b465744cd6205b7658050fd8d05f292d06408b4` completed the full Linux release task on the Ubuntu 26.04 SDK 58 image, with ten portable native checks and 34 capture JS tests passing. Both actual ELF artifacts require at most GLIBC 2.38 and depend only on libc, libm and the loader; their only export is `expo_emulator_capture_version`. The generated PTX is 8.7, and the full FFmpeg source archive contains the pinned commit. The EAS-built NVIDIA artifact used for the GPU tests has SHA-256 `93242784682e6bff57e51ac0c850d1b46decc4a21cd02509167bc24ea8ac0d0e` [observed: retained binaries, ELF metadata, source archive, build log and `workload.json`; Codex independently checked the delivered hashes and both ELF files].

[observed: the run's driver, emulator and role metadata] The machine was an NVIDIA L4 (Ada), driver 580.178.04 server-open loaded without reboot, emulator 37.1.11 build 15917651 and API 35. No suitable genuine R570 package was available. The real hello reported `gpuAvailable: true` without `encoderError`, exercising the NVENC session/module preflight. Both roles configured GPU frames and hardware `h264_nvenc`, then produced independently decoded video. A short healthy dual-role trial requested 60 stream / 30 recording FPS; the later frozen-frame trials tested correctness, not maximum throughput.

[observed: authoritative app metrics, raw H.264/CSV, role JSON and offline barcode analyses] Three fresh-process fixed-120 producers stopped after known submitted-frame counts. Both roles' last decoded IDs matched the frozen producer in every case:

| Frozen drawn ID | Requested stream / recording FPS | Last decoded stream / recording ID | Capture remaining after frozen state observed |
| --------------- | -------------------------------- | ---------------------------------- | --------------------------------------------- |
| 599             | 60 / 30                          | 599 / 599                          | 5.671 s                                       |
| 600             | 30 / 30                          | 600 / 600                          | 5.452 s                                       |
| 601             | 60 / 30                          | 601 / 601                          | 7.351 s                                       |

All eight core role videos, including the healthy pair, had zero invalid or backwards frame IDs. Consumers sent no periodic keyframe commands. Offline decoding ran after capture, and Codex independently software-decoded the delivered videos on the development Mac, matching frame counts and IDs. Completed core sessions reported zero capture errors. These cases establish final-image preservation for the tested L4/R580 setup; they do not measure tail latency or establish Turing, R570, Fold/rotation or prolonged-session coverage [observed: the retained consumer, disconnect statistics and analysis records].

[observed: the run's retained instrumentation logs and timestamped controller snapshots] A later optional tiny-width/error-recovery check never reached a consumer or encoder settings: the benchmark instrumentation missed its fresh-metrics readiness window. One timed-out process later emitted advancing metrics and finished normally; the final bounded start also missed the external readiness deadline. These observations do not establish a permanent emulator or capture-agent failure. The tiny-width rejection/recovery and an additional current-head Hub MP4 were not tested in this run. The completed core videos and build/ABI checks above retain their own results.

## Known limitations

- In the default x264 path, each frame reaches the consumer one post later, and the last frame before a still screen 50 ms later ([Frame path](#frame-path)).
- The default x264 read still copies every frame on the CPU, and the renderer's read takes the FrameBuffer lock, which the post also takes. So a post that comes during a read can wait for it [inferred: from the shared lock on macOS ([LLP 0031](0031-emulator-capture-macos.explainer.md#locking))]. On the Pixel 10 with lavapipe, the whole post took 1.0 to 1.2 ms with the read on the capture thread, and 0.1 ms on the Medium Phone, whose read is shorter [observed: EAS runs, 2026-11-14].
- With lavapipe at 1080×2424, reading every frame costs the guest about 4 of its 60 frames per second ([The read with lavapipe](#the-read-with-lavapipe)).
- The default system-x264 path was tested on EAS Linux VMs (Ubuntu 26.04, Intel, 22 vCPUs, no GPU) with emulator 37.1.11. The separate opt-in NVIDIA path has initial L4 staging evidence above, with its remaining validation limits.
- The default agent supports only x264 build 165. Hosts with another build fail with the install command.
- The default agent has no hardware encoder; the opt-in NVIDIA agent is described above. VAAPI is not implemented.
- One socket path serves one emulator. `eas/start_android_emulator` with `count` above 1 starts every emulator with the same environment, so only one of them can serve the socket [inferred: from `listen` in `src/native/agent.cpp`, which refuses a socket that another agent serves; not tested].
- Where `TMPDIR` is not set, all users of a host share `/tmp/expo-emulator-capture`. The agent and the Hub refuse a socket directory that another user owns or can write ([LLP 0031](0031-emulator-capture-macos.explainer.md#loading)), so the first user's directory blocks the others; each user then needs a private `TMPDIR` [observed: `listen` in `src/native/agent.cpp`; README].

## Open questions for the maintainer

- Should the agent name its socket by the console port, so that one EAS step can start several emulators with the agent?

## Follow-up review corrections

Every completed read carries its connection generation, checked again before enqueueing, and the post's selection timestamp. A read that finishes after a connection reset cannot displace the new session's first frame. Queued and final lag reads retain their post timestamp rather than receiving a timestamp at completion [observed: Agent::capturePost, captureLoop].

The Hub caches its encoder preflight for request handlers and refreshes it at startup and each boot. Linux library search paths accept colons and semicolons; an empty variable does not disable preflight. Preload library paths containing whitespace or colons are rejected before launch. Prebuilt Linux agents require glibc 2.38 or newer; source builds may have a different floor [observed: emulator-capture.ts, cli.mjs; reviewer artifact inspection of the prebuilt ELF].

On-demand selection defers to the latest pending post, so pixels read before that post is published cannot displace its timestamp. A lock-held post invalidates queued and in-flight older work in every read mode before requesting a fresh static keyframe [observed: capturePost, captureLoop and captureNow].

The on-demand path reserves timestamp/generation under the encoder mutex, releases it before taking the renderer lock, then revalidates the post and consumer state. A real-mutex regression forces a lock-held renderer post to overlap that read; it deadlocked before the fix and completes afterward. The static reconnect fixture starts both production workers, including the capture worker that lag-async requires on Linux [observed: `captureNow`, `tests/agent.test.cpp`, `tests/agent-static-reconnect.test.cpp`; Codex, 2026-12-03].

The PR build on the release Linux image installs the NVIDIA build tools as well as x264 headers, and portable tail regressions run in both the default and NVIDIA compile modes. These checks do not execute CUDA or NVENC [observed: .eas/workflows/emulator-capture.yml and scripts/test-native.mjs].

Portable native executables, including the NVIDIA compile variant, run under a 30-second hard deadline. The ordered-tail metadata fixture no longer races the capture hook for its try-lock; it exercises accepted/rejected tail sequences deterministically. These remain CPU checks, not CUDA/NVENC runtime coverage [observed: `scripts/test-native.mjs`, `tests/agent.test.cpp`].
