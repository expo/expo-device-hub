# LLP 0032: Device audio output: host process tap on iOS, gRPC streamAudio on Android

**Type:** Decision
**Status:** Draft
**Systems:** ServeSim, ServeEmu, HubClient, HubComponents, CI
**Author:** Eric Dauenhauer (with Claude Code)
**Date:** 2026-12-11
**Revised:** 2026-12-15 (Android capture: `-grpc <port>` is needed with `-grpc-use-token`); 2026-12-15 (Negotiation: stereo from capture to playback; Browser playback: keep unmute across a restart); 2026-12-14 (Browser playback: the playing-sound sign needs a running `AudioContext`; where the UI lives); 2026-12-14 (Android capture: gRPC token at boot); 2026-12-14 (Browser playback: resume after an interruption; permission lost after a rebuild); 2026-12-11 (Negotiation: old serve-emu answers `sendonly` with no audio)
**Related:** LLP 0002, LLP 0007, LLP 0026

> File paths such as `src/…` are relative to the package that the text names. Paths from the repository root start with `packages/`.

## Summary

A viewer hears the sound that a hosted device plays. The sound goes to the browser on the WebRTC connection that already carries the video. The browser always starts muted.

- **iOS Simulator: a Core Audio process tap on the host.** A helper program, `SimAudioTap`, taps the processes of one simulator and sends PCM to serve-sim. serve-sim encodes it as Opus on the WebRTC peer connection.
- **Android emulator: gRPC `EmulatorController.streamAudio`.** serve-emu reads the emulator's own output stream, encodes it as Opus, and sends it on the WebRTC peer connection.
- **Both platforms send the same audio:** app audio, system sounds, web content, and screen reader speech.

This changes [LLP 0002](0002-serve-sim-webrtc-architecture.explainer.md) Decision 1 ("WebRTC carries video only").

## Context

- **Request.** Users have requested ways to receive audio from simulators. Use cases include using VoiceOver, testing chatbots with voice input/output, and interactive media that includes sound.
- **Today, nothing sends device audio.** serve-sim's WebRTC carries video only (LLP 0002). serve-emu runs scrcpy with `audio=false`. Each browser `<video>` element is `muted`.
- **Device Hub keeps `-no-audio`.** Device Hub starts emulators with `-no-audio` [observed: `packages/@expo/hub-android-utils/src/emulator.ts`]. Using `-no-audio` works for both audio in and out because we don't need the host to play music, we need to stream audio from the device to the user's browser, which does not require host audio processes.

### Where iOS Simulator audio plays

Spike on iOS 27.2, 2026-12-08 to 2026-12-10 [observed: spike tone app and `log stream`]:

| Source                                                    | Process that plays it    |
| --------------------------------------------------------- | ------------------------ |
| App `AVAudioPlayer`, `AVSpeechSynthesizer`                | The app                  |
| `AudioServicesPlaySystemSound`, also when an app calls it | `systemsoundserver-simd` |
| Safari, and `WKWebView` inside an app                     | `com.apple.WebKit.GPU`   |
| VoiceOver speech                                          | `vot`                    |

### Android spike results

Spike on a Medium Phone API 37 AVD, emulator 37.2.13, macOS host, 2026-12-09 [observed: spike capture scripts]:

- gRPC `streamAudio` gave 48 kHz stereo 16-bit PCM. It captured app media, system clicks, Chrome Web Audio, and Chrome `<audio>` at full level. It worked with `-no-audio`, and the Mac played nothing.
- Chrome audio needs a working GPU process. Headless (`-no-window`) Chrome failed. With a window and `-gpu host`, it worked.
- node-datachannel 0.33.4 sent Opus RTP with `Audio.addOpusCodec` and a generic `RtpPacketizer` (loopback test).

## Options considered

### iOS

| Option                                                | App audio  | System sounds                    | Web audio  | VoiceOver  | Needs a macOS permission |
| ----------------------------------------------------- | ---------- | -------------------------------- | ---------- | ---------- | ------------------------ |
| **A: host process tap (chosen)**                      | Yes        | Yes                              | Yes        | Yes        | Yes                      |
| B: in-process tap (extend `SimMicInjector` to output) | Yes        | Only with the all-process insert | No         | Not tested | No                       |
| C: virtual output device                              | Not tested | Not tested                       | Not tested | Not tested | Needs root and a driver  |

- **Option B misses web audio.** `com.apple.WebKit.GPU` never loads a `DYLD_INSERT_LIBRARIES` insert, so an in-process tap cannot hear Safari or any `WKWebView` [observed: 2026-12-08, the spike dylib's log in WebKit.GPU was empty].
- **Option C changes the host.** One host `SimAudioProcessorService` serves every simulator [observed: 2026-12-08, process list], so a host device would mix all simulators. LLP 0026 rejected a host driver for the same reasons.
- **Option A keeps simulators apart.** A tap of one simulator's processes heard nothing from a second simulator that played a different tone at the same time [observed: 2026-12-08, two-simulator spike].

### Android

| Option                                 | System sounds | Level                                         | Works with `-no-audio` |
| -------------------------------------- | ------------- | --------------------------------------------- | ---------------------- |
| **gRPC `streamAudio` (chosen)**        | Yes           | Full                                          | Yes                    |
| scrcpy `audio=true`, `playback` source | No            | Full                                          | Not tested             |
| scrcpy `audio=true`, `output` source   | Yes           | 33 dB lower, and it takes the audio from gRPC | Not tested             |

## Decision

### iOS capture with a host process tap

1. **One tap for each simulator.** `SimAudioTap` builds a `CATapDescription` with a stereo mixdown of the HAL process objects whose PID descends from the simulator's `launchd_sim`. It reads the tap through a private aggregate device.
2. **Follow process changes.** Processes start and stop during a session. The helper updates the tap's process list when `kAudioHardwarePropertyProcessObjectList` changes, and also checks every 250 ms. The spike used only the 250 ms check, and the start of a short sound can fall in the gap [inferred].
3. **Never tap other simulators or the host.** A process that does not descend from this simulator's `launchd_sim` is never in the list. A test plays two tones in two simulators and checks that each tap hears only its own.
4. **PCM to serve-sim.** The helper sends 48 kHz, 2-channel, 32-bit float PCM in 10 ms frames. The IPC is the helper's choice, but it must drop old frames when serve-sim reads slowly, and it must never block the tap's IOProc.
5. **A tone source for tests.** `SimAudioTap --source tone --frequency <Hz>` sends a sine wave with the same format and timing, without a tap and without the macOS permission.

### iOS capture permission

1. **The tap needs "System Audio Recording Only"** (`kTCCServiceAudioCapture`). The first IOProc call blocks until the user answers the prompt [observed: 2026-12-08].
2. **The helper owns the permission.** At start, the helper starts itself again with `responsibility_spawnattrs_setdisclaim`, the same as `turtle-tcc-fda` (`infra/vm-images/tcc-fda` in turtle-v2). macOS then asks about the helper, not about the terminal or Node.
3. **A launcher for EAS.** serve-sim takes an optional launcher path (option name chosen by the serve-sim layer). When it is set, serve-sim starts the helper through that launcher. The plan for EAS is a launcher approved by hand in the base image. The image work is outside this repository.
4. **Never hang.** If the IOProc does not start in 5 s, the helper stops and reports `permission-required`. serve-sim reports audio as unavailable for that device, and video continues.
5. **A rebuild can lose the grant.** In the spike, a second run and a rebuilt spike binary at the same path needed no new prompt. In the I1 layer, two rebuilds of `serve-sim-audio-tap` at the same path each lost the grant: the helper reported `permission-required` until the entry was turned off and on in System Settings. So an approved launcher in a base image must not change after approval. A restart, and which TCC database stores the grant, were not tested.

### iOS audio track

1. **In `WebRTCPublisher`.** serve-sim adds one audio track to each peer connection whose offer has an audio m-line. The same source feeds every peer of a simulator.
2. **Never use host audio devices.** The audio device module of the `LKRTCPeerConnectionFactory` must not open the Mac's microphone or speakers, and must not cause a macOS microphone prompt. A test must prove this.

### Android capture with gRPC streamAudio

1. **One stream for each emulator, with a token.** serve-emu reads `streamAudio` only through a gRPC endpoint that has a token. It never opens a tokenless endpoint (`adb emu grpc <port>` or the `-grpc` port) for audio.
2. **Start emulators with a gRPC token.** Device Hub starts emulators with `-grpc <port> -grpc-use-token`, so gRPC has a token at boot and the discovery file names it. `-grpc-use-token` alone started no gRPC on macOS [observed: 2026-12-15, PR #769]. The port is the console port + 3000 when `127.0.0.1` can listen on it, and otherwise a free port. When `127.0.0.1` on the port is taken, the emulator still writes the port and a token but listens only on `[::1]`, and serve-emu connects to `127.0.0.1` [observed: 2026-12-15, PR #769]. This also removes the need for the tokenless `adb emu grpc` fallback that recording, fold, and the microphone use today.
   - **Why:** On the EAS Linux image, emulator 37.3.10 started with Device Hub's flags had no gRPC endpoint at boot, so there was no token [observed: 2026-12-14, CI log of the "Android audio output" job]. On macOS, emulator 37 starts gRPC with a token at boot [observed: 2026-12-09, spike]. With the fallback, audio would open a tokenless control port in almost every Linux session.
3. **Keep `-no-audio`.** Do not change the emulator audio flags for audio output.
4. **Check the EAS Linux image.** The spike ran on macOS only. The serve-emu layer must show `streamAudio` working on the EAS Linux image with `-no-audio` and `-grpc <port> -grpc-use-token`. This passed in CI on the EAS Linux image, including a different tone on each channel [observed: 2026-12-15, PR #754, PR #758, PR #769].

### Android audio track

1. **In `src/webrtc-publisher.ts`.** serve-emu adds a send-only Opus track (`Audio.addOpusCodec`) to each peer connection whose offer has an audio m-line. It encodes the PCM to Opus on the host. The encoder must work on macOS hosts and on the EAS Linux image.

### Negotiation

1. **The browser always offers audio.** It adds `addTransceiver("audio", { direction: "recvonly" })` after the video transceiver, so the video m-line stays first.
2. **The server decides.** A server that sends audio for the device answers the audio m-line `sendonly`, with an `a=ssrc:` line for the audio track. A new server that does not send audio (audio turned off, permission missing) answers the audio m-line `inactive` or rejected (port 0). Video must work in every case.
3. **Old serve-emu answers `sendonly` with no audio.** serve-emu before this change answers the audio m-line `sendonly` on a non-zero port, with no `a=ssrc:` line, and sends no audio RTP. Chrome then fires `ontrack` with an audio track that stays muted. node-datachannel reciprocates every `recvonly` m-line on `setRemoteDescription`, and `track.close()` does not change the answer [observed: 2026-12-11, `src/webrtc-publisher.ts` on `main` with headless Chrome]. So a new serve-emu must set the audio m-line to `inactive` or port 0 itself when it does not send audio.
4. **Old servers.** The browser layers must show that serve-sim and serve-emu from `main` before this change still send video when the offer has an audio m-line, and that the audio control stays hidden.
5. **Audio state.** The browser shows the audio control only when all of these are true:
   - The answer's audio m-line has a non-zero port, direction `sendonly` or `sendrecv`, and an `a=ssrc:` line.
   - An audio track arrived.
   - The track has received RTP (its first `unmute` event).

   The control hides again when the peer restarts or closes. The last check also hides the control when a server accepts audio but then cannot capture, for example when the iOS permission is missing.

6. **Send audio packets without gaps.** While capture runs, a server sends Opus packets continuously, also during silence. It does not use Opus DTX. The browser needs packets for check 5 and for the "device is playing sound" sign.
7. **Stereo from capture to playback.** Audio keeps 2 channels at every step. No layer mixes the channels to mono [confirmed: Eric Dauenhauer, 2026-12-15].
   - **Capture.** The iOS helper and Android `streamAudio` give 2 channels.
   - **Encode.** Each server encodes 2-channel Opus, and its answer's Opus `a=fmtp` line has `stereo=1` and `sprop-stereo=1`.
   - **Offer.** The browser's offer asks for stereo: its Opus `a=fmtp` line has `stereo=1`. libwebrtc encodes Opus in mono unless the remote description asks for stereo, and Chrome does not ask by default. In serve-sim, an offer with `stereo=1` gave stereo Opus packets, and an offer without it gave mono packets [observed: 2026-12-15, PR #771]. libwebrtc's own answer does not add `stereo=1`, even when the offer has it, so each server adds it [observed: PR #771].
   - **Both copies of the offer.** Chrome takes its decoder channel count from its own local description. So the browser sets `stereo=1` in the offer that it passes to `setLocalDescription`, not only in the copy that it sends to the server. With `stereo=1` only in the sent copy, Chrome played mono [observed: 2026-12-15, PR #772 e2e, Chrome for Testing 154].
   - **iOS audio device.** In libwebrtc m144, the audio device module needs no stereo flag: a channel count of 2 is enough. But when the device hands samples to libwebrtc directly, libwebrtc reads only half of a stereo buffer. So serve-sim's device delivers audio through libwebrtc's render callback, which sizes the buffer for both channels [observed: 2026-12-15, PR #771, and the libwebrtc source].
   - **Playback.** The browser plays both channels and does not mix them to mono. The volume control and the "playing sound" sign do not change the channel count.
   - **Why.** Left and right stay correct, and sound that is out of phase between the channels does not cancel. Stereo Opus at about 64 kbps is small next to the video bitrate [inferred].
   - **Test.** Each layer's end-to-end test sends a different tone on each channel and checks that each tone arrives on its own channel.

### Browser playback

1. **Always start muted.** A new preview never plays device sound before the viewer acts. This holds even when the device is playing sound.
2. **Obvious controls.** While audio is available, a mute button and a volume slider are visible on the device view. While muted and the device plays sound, the view shows that the device is playing sound.
   - **The sign needs a running `AudioContext`.** The browser measures the sound level with Web Audio [observed: PR #765 `useDeviceAudio`]. A browser can keep the `AudioContext` suspended until the first click, and then the sign does not show before that click [inferred].
3. **Unmute only from a viewer action.** The click on the mute button starts playback in that gesture, so browser autoplay rules allow it.
   - **After an interruption, resume.** When playback stops while the viewer has it unmuted (for example, iOS Safari interrupts the audio, or the browser suspends or closes the `AudioContext`), the browser tries to resume playback without a click. If the browser refuses, the control shows muted, and the viewer must click to hear sound again.
   - **Keep unmute across a restart that the viewer did not ask for.** Examples are an ICE retry, a codec restart, and a Duo 2D or 3D switch. Each gives a new audio track. When the viewer had audio unmuted, the new track plays unmuted, and the browser uses the resume rule above. If the browser refuses, the control shows muted. A new preview (a page load or a different device) still starts muted.
4. **Remember volume, not mute.** The browser remembers the volume level for each browser. Mute always starts on.
5. **No audio control without WebRTC.** MJPEG and H.264 previews carry no audio, so the control is hidden.
6. **Where the UI lives.** `@expo/hub-client` has the control (`AudioControls`) and the playback hook (`useDeviceAudio`), for iOS and Android. In the Device Hub dashboard, the device frame in `@expo/hub-components` owns the audio and shows the control below the frame, so audio continues across a 2D and 3D switch [observed: PR #765 `PhoneFrame.tsx`]. The serve-sim standalone preview has its own control. The serve-emu standalone preview gets no audio UI.

### Capture lifetime

1. **Capture only while someone listens.** A server starts capture for a device when the first peer that accepted audio connects. It stops capture after the last such peer closes.
2. **Muted viewers still count.** A muted viewer keeps capture running, so the "device is playing sound" sign works.

## Testing

Each layer adds unit tests and at least one end-to-end test:

- **iOS tap helper.** A real simulator plays a tone, and the helper captures that frequency. A second simulator's tone is not captured. These tests need the macOS permission, so they run locally and are skipped on CI with a stated reason until an approved launcher is in the CI image.
- **iOS and Android audio tracks.** A real server and a test WebRTC peer that receives the Opus RTP, decodes it, and checks the tone frequency, and that video still arrives. serve-emu uses a node-datachannel peer and decodes with ffmpeg [observed: PR #758]. serve-sim uses a werift peer, decodes with AudioToolbox, and feeds a fake helper that speaks the helper contract, so it runs on CI without the macOS permission [observed: PR #756, PR #757].
- **Browser controls.** Component tests cover muted start, the volume slider, unmute from a click, the hidden control without WebRTC, and the negotiation with servers that do not send audio. Each PR documents a manual test in Chrome, Safari, and Firefox.

## Planned follow-up

- Audio in recordings and session artifacts (https://linear.app/expo/issue/ENG-30557). This will build off the same capabilities added in this LLP, but it requires some additional changes which would bloat the scope of this change. Immediate need for customers is to hear audio during live simulator use, so we are prioritizing customer-impacting behaviors first.

## Out of scope

- Audio in the serve-emu standalone preview.
- Audio for MJPEG and H.264 previews.

## Open questions

- Can an approved launcher in the EAS macOS base image hold "System Audio Recording Only" through image cloning, and does the grant follow the path or the code signature?
- Does the 250 ms check plus the change listener catch the start of every short sound?
- What is the end-to-end audio delay on each platform, and does it stay in sync with the video?
