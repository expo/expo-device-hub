# LLP 0026: Device audio input: in-app injection on iOS, injectAudio on Android

**Type:** Decision
**Status:** Draft
**Systems:** ServeSim, ServeEmu, AndroidUtils, CI
**Author:** Eric Dauenhauer (with Claude Code)
**Date:** 2026-11-24
**Revised:** 2026-12-10
**Related:** LLP 0002, LLP 0007, LLP 0011, LLP 0014

> File paths such as `src/…` are relative to the package that the text names. Paths from the repository root start with `packages/`.

## Summary

A customer sends audio into a hosted device, and the app's recorder hears it. Allowed sources are strictly `stream` (the viewer's browser microphone), `file`, or `none`/`silence`. A physical microphone on the host is never a source, even locally.

- **iOS Simulator: in-app injection.** A startup capability dylib (`SimMicInjector`), loaded by the capability loader (LLP 0007), gives the app's audio I/O a fake input stream fed from a per-device shared-memory ring owned by a host helper daemon (`SimMicHelper`). It uses dyld `__interpose`. It needs no change to the VM image, no driver, and no root.
- **Android emulator: gRPC `EmulatorController.injectAudio`.** This is the emulator's own microphone API. serve-emu keeps one real-time stream open for each emulator session.
- **Both platforms:** serve-sim and serve-emu write the source into the device. When no source plays, the app records silence.

We optimize for low attention cost: the simplest mechanism that is proven to work, all inside the packages that we release, and in the same pattern that serve-sim already uses for the camera.

## Context

- **Recording fails today on EAS iOS.** The EAS macOS VM has no audio input device. Its only device is "Apple Virtual Sound Device", with 2 output channels and no default input. Without a fix, every recording API fails. `expo-audio` throws "Failed to prepare recorder", because `prepareToRecord` returns `NO` for its AAC preset.
- **The `AVAudioSession` layer already reports a microphone.** With no input device, the Simulator's session still reports `inputAvailable=1` and `MicrophoneBuiltIn`. The failure is lower, in the HAL I/O layer.
- **Android emulators start with `-no-audio` / `-noaudio`, and we keep it.** build-tools starts the emulator with `-noaudio` ([`eas-cli AndroidEmulatorUtils.ts`](https://github.com/expo/eas-cli/blob/d16d5695d7dce7d2a8b8345d11d6e05775a4e88f/packages/build-tools/src/utils/AndroidEmulatorUtils.ts#L385)), and Device Hub starts it with `-no-audio` ([`@expo/hub-android-utils emulator.ts`](https://github.com/expo/expo-device-hub/blob/69d7e135a3957d8e337b530cf8c09a7ecd12eeb9/packages/%40expo/hub-android-utils/src/emulator.ts#L31)). An earlier spike concluded this flag dropped `injectAudio` (likely because `-no-audio` silences host speaker playback when listening locally), but re-testing with pulled `.m4a` FFT analysis and QEMU disassembly showed that `-no-audio` only selects QEMU's timer-based silent host driver (`_no_audio_driver`) while keeping `-soundhw virtio-snd-pci` (`hw.audioInput = true`), and `_audio_forwarder_enable` still hot-swaps to `fwd` when `injectAudio` connects `[observed: 2026-12-10, emulator 37.2.13 and 37.3.10 cold boots on macOS]`.

## Options considered for iOS

Two spikes used the same shared-memory ring and host feeder. Only the delivery to the app was different.

### Option A: in-app injection (chosen)

In the Simulator, the app process runs its own copy of the media server. That server does all device I/O through one HAL client IOProc on one aggregate device. A dylib in the app hooks 11 HAL client functions (`AudioObjectGetPropertyData` and others, `AudioDeviceCreateIOProcID`). It adds an input stream to the output-only devices, and it gives the IOProc an input buffer with audio from the ring.

Results of the spike:

- On both EAS images (iOS 26.5 and iOS 27.0), with no input device: `AVAudioRecorder` (PCM and the AAC preset of `expo-audio`), `AVAudioEngine`, RemoteIO, VoiceProcessingIO, and AudioQueue record a 1000 Hz tone at the correct frequency and level (−9 dB). Without the dylib, all of them fail.
- With no feeder, the app records exact silence (−200 dB), with no error.
- The faked HAL properties are the same on iOS 26.5, 27.0, and 27.2.
- Device-wide `__interpose` insert passed on both EAS images (iOS 26.5 and iOS 27.0) and locally on iOS 27.2 with no crash from the dylib, and the fixture recorded the tone `[observed: 2026-11-24]`. Local lifecycle tests (background/foreground, route changes, concurrent recording) ran on iOS 27.2 with no crashes and identified two spike bugs addressed in the production rules below (shared read cursor across concurrent apps and cross-device `fake` aggregate rebuild) `[observed: 2026-11-24]`.
- `AVCaptureSession` audio is not known. The test app gets no audio from it even with a real microphone and no dylib, so this result does not test Option A (see Open questions).
- About 770 lines of C with `__interpose`. The dylib links libSystem only.

### Option B: our own virtual input device (rejected)

An input-only AudioServerPlugIn (about 200 lines on libASPL) runs in `coreaudiod`. The Simulator records from the Mac's default input, which is this device.

Results of the spike on a Mac and in a clean macOS 26.6.2 Tart VM: `AVAudioRecorder` and `AVAudioEngine` record the file audio. The Simulator follows a change of the default input during a recording. It survived restarts, a cold boot, and a 20-minute soak. It was not tested on an EAS image.

BlackHole was the first candidate for this approach. We rejected it because of its license (GPL-3.0, with a separate license for other projects). Our own driver did the same work, but was rejected because it requires a VM image update, code signing, root install, host-wide default-input changes on developer Macs, and cross-version coordination between the driver baked into VM images and npm releases of serve-sim.

### Comparison

| Criterion          | Option A                                                                                                 | Option B                                                                                                                                                                                  | Better |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Attention cost     | All work in serve-sim, shipped through npm. No other team. A check on each new Simulator runtime.        | One-time work to update the VM image: driver install, signing, root. Driver version is fixed per image, serve-sim is not, so serve-sim must support every driver version in a live image. | A      |
| Implementation     | More code, and the hooks run in every process that loads the dylib.                                      | Less code, public API.                                                                                                                                                                    | B      |
| Maintenance        | One artifact: dylib and helper ship together.                                                            | Two artifacts with separate release paths.                                                                                                                                                | A      |
| Stability          | Depends on private Simulator internals.                                                                  | Public API, stable once installed.                                                                                                                                                        | B      |
| Fit with serve-sim | Same pattern as the camera: capability loader, capability dylib, shared memory named in an env variable. | A new kind of artifact (a system driver in the VM image).                                                                                                                                 | A      |
| Developer's Mac    | Works with no install, and does not change the Mac's default input.                                      | Needs a root install, and changes the Mac-wide default input.                                                                                                                             | A      |

## Decision

**iOS: Option A, in-app injection.** Option B (a virtual input driver in the VM image) was rejected.

Reasons:

1. **Attention cost.** Option A needs no VM image change, no signing, no root, and no other team. The owner and lead time of a VM image change are not known.
2. **Fit.** Option A is the pattern that serve-sim already uses for the camera (LLP 0007).
3. **The risk is one that serve-sim already carries and tests for.** serve-sim already depends on private Simulator internals, and its CI runs on the same two images and runtimes where Option A passed (LLP 0014). A mic e2e test there turns "fails silently on a new runtime" into "a CI failure before release".
4. **Isolated delivery boundary.** The host side (sources, helper, ring, browser transport) is decoupled from the in-app delivery mechanism.

**Android: `injectAudio`** over serve-emu's gRPC connection to the emulator. It works locally and on the EAS Linux image `ubuntu-26.04-jdk-17-ndk-r27b-sdk-58` without PulseAudio. No other option was needed.

## Rules

### iOS

1. **Startup capability, armed by default at session start (`scope: "userApps"`).** The hooks must be in place before the app starts audio. So `micCapability` uses `loadPhase: "startup"` (LLP 0007 [Startup capabilities](0007-serve-sim-capability-loader.explainer.md#startup-capabilities)), `scope: "userApps"` (MobileSafari and system apps are out of scope `[confirmed: Eric Dauenhauer, 2026-12-02]`), `defaultEnabled: true`, and `defaultNeverBuilds: true` (matching the camera session-start arming pattern in LLP 0020). serve-sim arms it device-wide at the start of every session so customers never need an app restart to use the mic. Disabling stops the feed/helper (`stopCapabilityFeed`) while keeping the startup capability armed during a session. An app that started before the capability was armed does not hear injected audio until it restarts.
2. **`__interpose`, with pass-through when off.** dyld applies `__interpose` in every process that loads the dylib, also where the loader never initializes the capability. The hooks must call the real functions, and log nothing, in those processes (and guard against double-loading). A build that does not do this will crash. We use `__interpose`, not patching of the shared cache's GOT slots: both gave the same results on both EAS images, and `__interpose` needs no stub decoding.
3. **Strict source list; no source = silence.** Allowed sources are strictly `stream` (browser mic), `file`, or `none`/`silence` — never host-mic passthrough, even locally `[confirmed: Eric Dauenhauer, 2026-12-02]`. With no active source (or when the helper is stopped/idle), the dylib gives exact silence (−200 dB). The app must never fail to record because of a missing source.
4. **Fake or replace, from the selected device (including cross-device `fake`).** If the input device that the Simulator selected has no input stream (EAS), the dylib fakes one. If it has one (a developer's Mac with a microphone), the dylib replaces its data. The spike decided this from "any input device on the host", which is wrong when the Simulator selected an output-only device. Production code decides from the selected device and handles `fake` cleanly when the Simulator's selected input and output devices differ, avoiding an aggregate-device rebuild loop `[observed: 2026-11-24, local iOS 27.2 lifecycle tests]`.
5. **Helper-owned, multi-reader shared-memory ring (drop stale data).** A per-device host helper (`SimMicHelper`) owns the shared-memory ring (`SIMMIC_SHM_NAME`, hashed per UDID like `SIMCAM_SHM_NAME`) and paces writes by wall clock. Each app process tracks its own read cursor from `writeFrame` so concurrent recording apps do not corrupt or steal frames from each other `[observed: 2026-11-24, local iOS 27.2 lifecycle tests]`. When an app turns its input stream on, the dylib drops old ring data (without this, up to 100 ms of old audio played at the start of a recording).
6. **Do not touch the host.** No default-input change, no driver, no root. On a developer's Mac, audio is replaced only inside eligible apps in the session.
7. **Visible failure.** The dylib reports if its hooks installed and if the media server read its fake properties, so that serve-sim can log or show an error on a runtime where the hooks do not work.

### Android

1. **Keep `-no-audio` / `-noaudio` (do not remove it).** Device Hub keeps `-no-audio` and EAS build-tools keeps `-noaudio`, while AVDs keep `hw.audioInput = yes` (setting `hw.audioInput = no` passes `-soundhw virtio-snd-pci:input=off`, which genuinely disables capture).
   - **Why we keep it:** Removing `-no-audio` lets `qemu-system-aarch64` register with macOS CoreAudio and activate the host microphone (`runIn=1`) whenever an app records before `injectAudio` attaches — switching Bluetooth headphones into low-quality HFP call mode — and plays app audio out of the host speakers (which would also cause double audio locally once WebRTC playback streaming ships). With `-no-audio`, QEMU never initializes CoreAudio (`registered=0`) while `injectAudio` still delivers unity-gain audio across multiple consecutive recordings, source switches, silence, and recovery `[observed: 2026-12-10, serve-emu MicInjector 4-recording cold-boot e2e on Mic_Root_API_37 with emulator 37.3.10, plus cold-boot CoinFlip recordings on 37.2.13 and 37.3.10]`. Because QEMU still attaches `virtio-snd-pci` and runs `_AUD_add_capture` / `_no_run_out` under `-no-audio`, keeping it is also compatible with future playback capture (`EmulatorController.streamAudio` or `scrcpy`). Confirm `-noaudio` on the EAS Linux emulator image during Linux parity verification.
2. **Prime the stream on first microphone use with an on-device `app_process` helper; fall back to a 1 s recording wait if priming fails.** serve-emu builds a minimal DEX helper (`dist/mic-primer.dex`, compiled from `android/mic-primer/src/dev/expo/serveemu/MicPrimer.java` using public `AudioRecord` APIs as part of `serve-emu`'s package build) and runs it under `app_process` on the first microphone request (`play()` / live stream — never on video-only startup, so emulators launched without `-no-audio` never activate a host microphone without a microphone request). The helper opens `AudioRecord` (`AUDIO_SOURCE_MIC`, 44.1 kHz mono PCM), enforces its guest deadline with a daemon watchdog thread, waits until `AudioRecord.read()` returns real frames (`READY`), and holds a bounded readiness lease while serve-emu opens `injectAudio`, writes 1 silence packet (`20 ms`) to attach QEMU's `audio_forwarder`, and confirms the stream stays healthy across a `60 ms` drain before stopping the helper. If the helper fails, exits prematurely after `READY`, or exceeds its lease window, serve-emu aborts setup, logs once, and falls back to waiting 1 s of continuous `dumpsys media.audio_policy` recording (`OPEN_AFTER_RECORDING_MS`).
   - **Why:** A stream that opens while the guest has no prepared virtio-snd capture stream crashes the emulator (`audio_forwarder_enable`, SIGSEGV at 0x58). `audio_forwarder_enable` reads the guest's input voice with no NULL check, and the voice is NULL until the guest prepares its capture stream `[observed: 2026-12-09, qemu-system-aarch64-headless 37.2.13 disassembly]`. Waiting 1 s after `dumpsys` reports an app recording mitigated the crash (1 of 59 cold-boot opens crashed vs 5 of 22 with no wait `[observed: 2026-12-09, emulator 37.2.13 on macOS]`), but left the first ~1.2–1.5 s of the first recording silent and still raced with an app tearing down a failed recording. Because our helper controls its own `AudioRecord` lifetime and prints `READY` only after reading live frames, the capture voice is guaranteed alive while `injectAudio` opens and attaches — cutting first-recording leading silence from ~1.2–1.5 s down to ~0.14–0.20 s (matching later recordings) with 0 crashes across cold boots on both `google_apis` (`userdebug`) and `google_apis_playstore` (`user`, non-root) API 37 images under `-no-audio` `[observed: 2026-12-10, emulator 37.3.10 on macOS]`. Linux / EAS parity remains to be verified.
3. **One stream per emulator session, never closed while nothing records.** After a stream ends with no recording, every later stream records silence or hangs until the emulator restarts. So serve-emu keeps one stream open, and sends silence while an app records and there is no source.
4. **Write only while an app records, and drain stop carryover on resume.** While the stream is open and nothing records, serve-emu sends no packets. It polls the recording state and starts to write again when an app records, with no new wait. QEMU's `QemuAudioInputStream` stores injected packets in a power-of-2 `RingStreambuf` (~64 KiB ≈ 743 ms at 44.1 kHz mono 16-bit PCM); on overflow, `RingStreambuf::xsputn` advances `mTail = (mHead + 1) & (capacity - 1)`, shifting the read offset to an odd byte and permanently corrupting every later 16-bit sample into full-scale (−3 dBFS) broadband noise until reboot `[observed: 2026-12-10, qemu-system-aarch64-headless 37.3.10 disassembly and 4-recording cold-boot repro]`. Because `dumpsys` polling can write up to one poll interval + pacing lead after a recording stops—and cannot prove how early the next recording started before a positive poll—`MicInjector` keeps the full stop carryover charge and lets the next recording drain it before pacing new packets (never crediting unverified idle-poll time), preventing monotonic buffer buildup across repeated recordings `[observed: 2026-12-10, 6-recording cold-boot e2e on API 37 with 0 overflows]`.
5. **`MODE_REAL_TIME`, paced by serve-emu**, at most about 100 ms ahead. In the default mode, the stream blocks when the app stops recording, and the client hangs.
6. **Format:** mono, 16-bit PCM, 44.1 kHz. The guest records at 44100 Hz.
7. **Halve mono PCM samples (−6 dB) before injection.** QEMU's mono float mixeng duplicates each sample into both `st.l` and `st.r` (`_conv_natural_int16_t_to_mono`), and `_clip_natural_int16_t_from_mono` sums `st.l + st.r` without dividing by 2 before clamping to `±0.5`, doubling amplitude (+6.02 dB) and hard-clipping everything above −6 dBFS `[observed: 2026-11-30, qemu-system-aarch64 37.2.13 disassembly and AudioRecord capture on Medium_Phone_API_37.0]`. Halving samples in `MicInjector` restores 1× unity gain with zero clipping on mono capture (and remains clean at −6 dB if a future emulator fixes mixeng or a stereo capture opens).
8. **Multi-core AVDs for smooth capture.** On a 1-core AVD (`hw.cpu.ncore=1`), real-time `composer3` and `surfaceflinger` plus `scrcpy` video encoding starve normal-priority `android.hardware.audio@7.1-impl.ranchu` (`TinyalsaSource::producerThread`), producing repeated `timeout waiting for tinyalsa` warnings and 32–224 ms zero-filled dropouts whenever the UI animates `[observed: 2026-11-30, Medium_Phone_API_37.0 with hw.cpu.ncore=1: 28 timeouts in 6 s during swipes vs 0 when idle]`. Multi-core AVDs (e.g. `hw.cpu.ncore=4`) avoid this starvation.

These Android rules come from a small number of local runs and one Linux run. They must be repeated on the Linux image before serve-emu ships the feature.

## Consequences

- **CI gate (required before release).** A mic e2e test runs on every supported Simulator runtime (today iOS 26.5 and iOS 27.0, LLP 0014). It records a known tone and checks the frequency and level. A failure blocks the release. Adding a runtime to LLP 0014 adds it to this test.
- **Before Option A ships:** spike validation on EAS (device-wide insert on iOS 26.5 and 27.0) and local lifecycle testing (background/foreground, route changes, concurrent recording on iOS 27.2) completed on 2026-11-24. Before shipping, verify the production dylib loaded device-wide through serve-sim's capability manager on both EAS images with the multi-reader ring and cross-device `fake` fixes in place (and confirm a compatible device type if LLP 0014 adds iOS 27.1).
- **iOS 18 support (follow-up for user-selectable iOS versions):** not a blocker for initial iOS 26.5/27.0 mic rollout, but planned as users gain the ability to choose their iOS version. Build `SimMicInjector` (and the mic fixture) with an iOS 18 minimum simulator deployment target when feasible, verify that iOS 18 Simulator uses the same in-process CoreAudio HAL path and 11 interposed functions (see Open questions), and cover iOS 18 in the mic e2e CI gate once LLP 0014 adds an iOS 18 runtime.
- **Each new Xcode or Simulator runtime** can need a fix to the dylib. This is the recurring cost that we accept.
- **Browser microphone transport:** On iOS, browser microphone audio extends `exec-ws` with binary opcodes (matching the camera browser-streaming pattern), relaying 16-bit mono PCM chunks to `SimMicHelper` through a bounded jitter buffer that plays silence on underrun. Keeping uplink mic audio on `exec-ws` works across all preview transports (MJPEG, AVCC, and WebRTC) without coupling mic input to WebRTC availability; capture keeps `echoCancellation: true` on `getUserMedia` to stay compatible with future WebRTC playback. Android browser microphone transport remains open. On both platforms, the preview iframe needs `microphone` in its `allow` list.
- **Separate follow-up (out of scope for this decision): device audio output to the browser ("hear the app").** Neither serve-sim nor serve-emu sends device audio today: serve-sim's WebRTC carries video only (LLP 0002), and serve-emu runs scrcpy with `audio=false`. Streaming device playback back to the browser over the existing WebRTC connection is a planned follow-up with its own decision doc — it involves separate capture mechanisms per platform (iOS CoreAudio process tap vs. in-app output tap vs. virtual sink; Android `scrcpy` `audio=true` vs. gRPC `streamAudio`), revising LLP 0002 Decision 1 to add a WebRTC audio track, browser autoplay/unmute UX, and non-WebRTC viewer behavior.

## Open questions

- Does iOS 18 Simulator use the same in-process CoreAudio HAL path and 11 interposed functions as iOS 26.5, 27.0, and 27.2? Not yet tested; verify before enabling mic injection on user-selectable iOS 18 sessions.
- What happens when serve-emu restarts while its stream is open? This needs a test and a recovery plan.
- Does `AVCaptureSession` audio work with Option A? Not known. The spike's test app gets no audio from `AVCaptureSession` even with a real microphone and no dylib, so its result tells us nothing. Fix the test app first, then test again.
