# LLP 0028: Several Hubs on one emulator capture agent

**Type:** Spec
**Status:** Draft
**Systems:** EmulatorCapture, ServeEmu
**Author:** Claude Code (Claude Opus 5.5), directed by Krystof Woldrich
**Date:** 2026-12-02
**Revised:** 2026-12-03 (integration with the recording review fixes), by Codex (GPT-6.1-Sol), directed by Krystof Woldrich; 2026-12-10 (configure-error regression adapted to consumer slots), by Codex (GPT-6.1-Sol), directed by Krystof Woldrich; 2026-12-10 (a close before the first configured record falls back; the stream refusal names the full slots; stale protocol 3 text in related LLPs), by Claude Code (Claude Opus 5.5), from a Claude Fable 5.2 review, directed by Krystof Woldrich
**Related:** LLP 0031, LLP 0021, LLP 0023

> File paths in `src/` are relative to the package that the text names. serve-emu is `packages/serve-emu/packages/serve-emu`, and the agent is `packages/expo-emulator-capture`.

## Summary

Before this change, the agent served one consumer for each role: one stream and one recording ([LLP 0023](0023-android-recording-independent-of-stream.rfc.md#agent-protocol-3)). The first consumer of a role kept it, and the agent refused a second one. So a second Hub on the same emulator streamed with gRPC, and its recording failed [observed: `assignRole` in `src/native/agent.cpp` and `onRecord` in serve-emu `src/capture-recording-source.ts` at `0c23dcbe7`].

Now the agent serves up to four consumers of any role at the same time, as the emulator's gRPC API serves each of its clients. Each consumer has its own encoder, settings and output queue. The agent still copies each frame once for all of them.

## Decisions

Krystof Woldrich chose these answers on 2026-12-02, from options that Claude Code proposed [confirmed: Krystof Woldrich, 2026-12-02]:

1. **One encode for each consumer.** Two consumers with the same settings do not share an encode. So keyframe requests, backpressure and settings changes of one Hub never reach another Hub.
2. **Full independence.** Each Hub has its own stream settings, and can start and stop its own recording. No Hub replaces or stops the stream or the recording of another Hub.
3. **A limit, then a fallback.** Above a fixed number of consumers, the agent refuses the new consumer. That Hub streams with gRPC, and its recording takes the stream's packets. The consumers that the agent already serves go on.
4. **No owner of the device.** Every Hub can rotate or fold the emulator. Each stream consumer reads the rotation itself and sends `R`, as before.

The limit of four is Claude Code's choice: two Hubs that each stream and record. The question named four as an example, and Krystof Woldrich chose that option; the exact number is an [open question](#open-questions).

## Agent slots

- **Slots.** The agent has `kMaxConsumers` (4) consumer slots. Each slot has the state that one role had before: the role, the encoder thread, settings, rotation or canvas, pending frames, pacer and stats counters. A consumer's first `S` takes a free slot, with the role of its `U` command; the slot's encoder thread reads the role with the settings [observed: `ConsumerSlot`, `assignSlot` and `encoderLoop` in `src/native/agent.cpp`; `kMaxConsumers` in `src/native/protocol.h`].
- **Refusal.** When no slot is free, the agent sends the `replaced` record to the new consumer and closes it. Before it refuses, it reads the pending commands of each slot's connection, at most two batches each, so that a consumer that closed behind its last command frees its slot first. A consumer that reconnects at the limit is so not refused because of its own old connection [observed: `assignSlot`, `sendUnavailable`].
- **One copy.** Each post asks the pacer of each active slot whether it takes the frame. The frame is copied once if any slot does, and each of those slots gets a reference. The tail rule, generations and selection timestamps of [LLP 0023](0023-android-recording-independent-of-stream.rfc.md#agent-protocol-3) apply to each slot [observed: `capturePost`, `deliver`, `deliverTail`, `captureTail`].
- **NVIDIA capture failures.** The inherited terminal/transient classification and 30-read retry budget apply to each of the four slots. Error notifications keep the slot's connection generation, and a reused slot starts with a fresh budget [observed: `Agent::readFrame`, `assignSlot` and `tests/agent-capture-errors.test.cpp`].
- **A new consumer starts fresh.** A slot's pacer and tail sequence reset when a consumer takes it, before the slot becomes active [observed: `assignSlot`].
- **Frame pools.** Each slot holds up to three frames. The macOS IOSurface target cache keeps `kMaxConsumers × 3 + 4` targets, and the Linux image pool reuses `kMaxConsumers × 3 + 2` images [observed: `kMaxTargets` in `src/native/frame-source-darwin.mm`, `kMaxPooledImages` in `src/native/frame-source-linux.cpp`]. The NVIDIA CUDA frame pool is unchanged; FFmpeg's CUDA frames context grows past its initial size [inferred: from FFmpeg's `hwcontext_cuda.c`, not tested on an NVIDIA GPU].
- **Output limits** stay per consumer: 8 MB and 32 MB for a stream, 64 MB and 128 MB for a recording. Four consumers can so buffer up to 320 MB in the worst case (two streams and two recordings that stopped reading) [observed: `kMaxQueuedOutputBytes`, `kMaxBufferedOutputBytes`].
- **Protocol 4.** Hello reports `protocol: 4` and `maxConsumers`. The commands and records are the same as in protocol 3, so consumers of protocol 3 work without a change [observed: `helloJson`, `kProtocolVersion`].
- **Names.** Encoder threads are `expo-enc-0` to `expo-enc-3`. Log and stats lines name the role and the slot, for example `stats (recording 2)` [observed: `encoderLoop`, `EncoderStats::record`, `disconnect`].

## serve-emu

- **The stream** is unchanged. A refused stream consumer gets `replaced` after hello, so the session fails with `GpuCaptureReplacedError`. For a protocol 4 agent its message says that every consumer slot is in use; for an older agent it says that another program took over [observed: `GpuCaptureReplacedError` and the hello handling in `src/gpu-session.ts`]. The router keeps the emulator on `grpc-screenshot` until the user selects emulator capture again ([LLP 0031](0031-emulator-capture-macos.explainer.md#integration)). Its log line now names both causes [observed: `noteCaptureTakenOver` in `src/middleware.ts`].
- **The recording source** has an `accepted` promise. It resolves on the agent's first `configured` record for the recording. It rejects with `GpuCaptureBusyError` when `replaced` comes first, with `GpuCaptureEncoderError` for a configured record with `encoderError`, and with `GpuCaptureUnavailableError` when no configured record comes within 10 seconds or the source closes first. The agent closing the connection after hello but before the first configured record counts as a close: the source does not connect again before it is accepted, so the recording takes the stream's packets. Only an accepted recording connects again after a close [observed: `accepted`, `refuse`, `lost` and `onRecord` in `src/capture-recording-source.ts`; the test "an agent that closes the recording before configuring it leaves it to the stream"]. A refused source closes and does not connect again.
- **The router** waits for `accepted` before it marks the recording independent. A rejection closes the source and records the stream's packets, as for any other failed start ([LLP 0023](0023-android-recording-independent-of-stream.rfc.md#decision-2-a-recording-without-the-agent)) [observed: `startIndependentRecording` in `src/middleware.ts`].
- Before this change, an encoder error in the first configured record failed the recording. It now falls back to the stream's packets too, which matches Decision 2 of LLP 0023 for an agent that "cannot encode" [observed: the test "a rejected recording canvas reports the encoder's reason and leaves the recording to the stream" in `tests/capture-recording-source.test.ts`].
- A `replaced` record after the first configured record still fails the recording. A protocol 4 agent does not send it then; an older agent can [observed: `onRecord`].

## Test results

All on a Mac with an M4 Pro, on 2026-12-02, run by Claude Code:

- The agent's native tests pass, with the macOS build. The real agent test fills every slot with streams and recordings, checks that a fifth consumer gets `replaced` and that the four go on, frees a slot through a close behind a command, and checks that a closed consumer frees only its own slot. The tail test runs four active slots at two frame rates [observed: `tests/agent.test.cpp`, `tests/agent-tail.test.cpp`, `bun run test:native`]. The package's 34 JavaScript tests pass.
- serve-emu: 1464 tests pass, and `typecheck` passes. New recording source tests cover a refusal before the first configured record, the accept timeout, and a configured record that arrives at once.
- A real emulator: `Pixel_9` with emulator 37.3.10 and `-gpu host`, the new agent preloaded. `scripts/test-emulator-local.mjs` ran four consumers at the same time: a native stream, a rotated stream capped at 1280, a native recording and a recording capped at 720. Each got its own hardware VideoToolbox encoder (`h264.rtvc`), and each decoded with `ffmpeg` at its own size. A fifth consumer was refused while the four stayed connected, and a new consumer took a freed slot. This emulator release lacks the agent's GPU renderer symbols, so the agent read frames on the CPU; the run used `EXPO_EMULATOR_CAPTURE_TEST_EXPECT_FRAME_PATH=cpu` [observed: the agent log, 2026-12-02].
- Not run: two real Hubs on one emulator, the Linux x264 agent on a Linux host, and the NVIDIA agent. No NVIDIA GPU was available.

## Open questions

- Is four the right limit? NVIDIA's consumer drivers limit concurrent NVENC sessions, and x264 encodes on the CPU, so a Linux host may want a lower number. A limit from the agent's environment is possible.
- Should a refused stream retry the agent when a slot becomes free, instead of staying on gRPC until the user selects emulator capture again?

## Integration with recording review fixes

The 2026-12-03 restack carries each consumer's pending-post reservation and asynchronous keyframe-loss recovery in its own encode slot. Recording startup uses LLP 0023's bounded inode-bound recording alias and closes pending handshakes when stopped. The independent settings, four-slot limit and refusal behavior remain as specified above [observed: `ConsumerSlot`, `captureNow`, `encoderLoop`, `Agent::listen` and `startCaptureRecordingSource`; Codex, 2026-12-03].

The requested capture canvas remains local to the handshake until its first valid recording configuration. Only then does the recorder adopt the fold canvas and advertise fold support. A refused start leaves both unset, so gRPC chooses its own capped fallback layout and scrcpy does not falsely advertise fold support. A refused-foldable regression verifies the fallback can install its own 1234×1280 layout [observed: `onRecord` in `capture-recording-source.ts`, `tests/capture-recording-source.test.ts`; Codex, 2026-12-03].

The portable real-agent configure-error regression runs against consumer slots: identical errors are emitted once, and settings or connection-generation changes receive their own notification [observed: `tests/agent-configure-errors.test.cpp`, Codex, 2026-12-10].
