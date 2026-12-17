import { setTimeout as sleep } from "node:timers/promises";
import {
  type AudioFormatRequest,
  type AudioInjectionStream,
  EmulatorGrpcClient,
  ensureEmulatorGrpcEndpoint,
  findEmulatorBootIdentity,
} from "./emulator-grpc.ts";
import { MIC_BYTES_PER_SECOND, MIC_FORMAT, type MicPcm } from "./mic-audio.ts";
import { MicPrimerError, primeEmulatorMic } from "./mic-primer.ts";
import { MicJitterBuffer } from "./mic-jitter-buffer.ts";
import { isMicRecording, readMicRecordingClients } from "./mic-recording.ts";
import { isEmulatorSerial } from "./device-capabilities.ts";
import type { MicrophoneStatus, MicrophoneStreamState } from "./shared/api-contracts.ts";

/**
 * Microphone injection into one Android emulator.
 *
 * The emulator's `injectAudio` call is fragile, so the injector follows the stream rules of
 * LLP 0026 (Android rules 2 to 5):
 *
 * - By default, on the first microphone use ({@link MicInjector.play}) it primes the stream with
 *   our on-device `app_process` helper ({@link primeEmulatorMic}), which briefly records from the
 *   microphone and signals once the guest capture path is active, allowing `injectAudio` to open
 *   and attach with {@link PRIME_SILENCE_PACKETS} silence packet(s) before any user app records.
 *   If priming fails or is disabled, it falls back to opening the call only after an app has
 *   recorded for {@link OPEN_AFTER_RECORDING_MS}.
 * - It keeps one call open for the life of the emulator, and sends silence when there is no
 *   source. A call that ends while nothing records breaks later calls until the emulator
 *   restarts. So the injector never ends the call on its own, except in {@link dispose}.
 * - It writes only while an app records. Packets that nothing reads corrupt the next recording.
 * - It uses `MODE_REAL_TIME` and paces the audio itself, at most {@link MAX_AHEAD_MS} ahead.
 *
 * The injector does nothing until the first {@link MicInjector.play}, so opening video preview on
 * an emulator whose microphone is never used never opens a call or activates a host microphone.
 */

/**
 * How often the injector reads the recording state while it waits to open the call. The start
 * of the first recording, until the next poll sees it, is silent.
 */
export const RECORDING_POLL_MS = 250;
/**
 * How long a positive recording read stays valid while polling fails or stalls. Beyond this
 * window, writes pause so audio cannot accumulate into an idle emulator and degrade the next
 * recording (LLP 0026, Android rule 4).
 */
export const RECORDING_STALE_MS = 750;
/**
 * How long reads must show a recording, without a gap, before the call opens. The start of the
 * first recording after the call is needed is silent for about this long.
 */
// LLP 0026 (Android) — after a cold boot, a call opened at the first Active read crashed the emulator.
export const OPEN_AFTER_RECORDING_MS = 1_000;
/** Audio in one packet. */
export const PACKET_MS = 20;
/** LLP 0026 (Android) — realtime packets that run further ahead overwrite each other. */
export const MAX_AHEAD_MS = 100;
/** Silence packets sent while the on-device primer records so QEMU attaches `audio_forwarder`. */
export const PRIME_SILENCE_PACKETS = 1;
/** How long the primer keeps reading after the silence packet so QEMU's ring buffer drains. */
export const PRIME_DRAIN_MS = 60;
/** Maximum consecutive post-READY gRPC errors during priming before falling back to recording wait. */
export const MAX_PRIME_GRPC_RETRIES = 3;
/** Fixed user-facing error when another Hub already holds the emulator's sole `injectAudio` call. */
export const MIC_BUSY_ERROR =
  "Only one Hub can send microphone audio to this emulator. Another Hub is already connected.";
/** Cap on estimated unread audio left in QEMU's ring buffer when a recording stops. */
const MAX_CARRYOVER_MS = RECORDING_STALE_MS;

function isMicBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bgrpc-status\s+9\b/.test(message);
}

const PACKET_BYTES = (MIC_BYTES_PER_SECOND * PACKET_MS) / 1_000;
const SILENCE = Buffer.alloc(PACKET_BYTES);
const END_TIMEOUT_MS = 1_000;
/** Module-private flag recording that an injector experienced a stream/setup failure. */
const HAD_DISCONNECT = Symbol("MicInjector.hadDisconnect");

/**
 * Halve each mono 16-bit sample (−6 dB) before sending it to QEMU's `injectAudio`.
 * LLP 0026 (Android) — QEMU's mono mixeng sums duplicated L+R without dividing by 2.
 */
export function attenuateMonoPcmForEmulator(pcm: MicPcm): MicPcm {
  const length = pcm.length - (pcm.length % 2);
  const scaled = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length; offset += 2) {
    scaled.writeInt16LE(Math.trunc(pcm.readInt16LE(offset) / 2), offset);
  }
  return scaled;
}

export type MicInjectorStatus = MicrophoneStatus;

/**
 * Why a live stream ended, for its owner:
 *
 * - `replaced`: a new live stream or an audio file took the microphone.
 * - `stopped`: {@link MicInjector.stop} sent silence.
 * - `disposed`: the injector stopped, because its emulator or serve-emu stopped.
 * - `busy`: another process already holds the emulator's sole `injectAudio` call (`grpc-status 9`).
 *
 * {@link MicInjector.endStream} does not tell the owner, because the owner called it.
 */
export type MicStreamEndReason = "replaced" | "stopped" | "disposed" | "busy";

/** {@link MicInjector.replay} and {@link MicInjector.setLoop} need a loaded audio file. */
export class NoAudioClipError extends Error {
  constructor() {
    super("no audio clip loaded");
    this.name = "NoAudioClipError";
  }
}

export type MicInjectorDependencies = {
  /** True while an app records from the microphone. */
  isRecording?(signal: AbortSignal): Promise<boolean>;
  /** Prepares the emulator connection before waiting for a stable recording. */
  prepareStream?(signal: AbortSignal): Promise<void>;
  /** Opens an `injectAudio` call. */
  openStream?(format: AudioFormatRequest, signal: AbortSignal): Promise<AudioInjectionStream>;
  /**
   * Primes the emulator's virtual microphone by briefly recording with our on-device helper
   * while `onReady` opens `injectAudio` and writes {@link PRIME_SILENCE_PACKETS} silence packets.
   * `onReady` receives a lease `AbortSignal` that aborts if the helper exits or expires before
   * attachment finishes. Defaults to {@link primeEmulatorMic} when using default gRPC streams;
   * pass `null` (or omit when providing a custom `openStream`) to wait for an app recording
   * instead.
   */
  primeStream?:
    | ((onReady: (leaseSignal: AbortSignal) => Promise<void>, signal: AbortSignal) => Promise<void>)
    | null;
  /** Called when a call fails, so the next open can find the emulator again. */
  resetStream?(): void;
  /**
   * Returns false if the emulator behind `serial` stopped or restarted on a new boot.
   * When `requireKnownBoot` is true (after a disconnect/failure), returns false if boot
   * continuity cannot be established.
   */
  verifyBoot?(signal: AbortSignal, options?: { requireKnownBoot?: boolean }): Promise<boolean>;
  now?(): number;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  log?(message: string): void;
  /** Overrides {@link OPEN_AFTER_RECORDING_MS}. */
  openAfterRecordingMs?: number;
  /** Overrides {@link RECORDING_STALE_MS}. */
  recordingStaleMs?: number;
};

type ClipSource = {
  kind: "audio";
  pcm: MicPcm;
  label: string;
  loop: boolean;
  /** Byte offset of the next packet. At `pcm.length`, a one-shot clip has finished. */
  offset: number;
};

type StreamSource = {
  kind: "stream";
  /** The stream generation. Pushes for any other id are stale. */
  id: number;
  label: string;
  buffer: MicJitterBuffer;
  /** Called once, when another source replaces this stream or the injector stops. */
  onEnd?: (reason: MicStreamEndReason) => void;
};

type Source = ClipSource | StreamSource;

export class MicInjector {
  readonly serial: string;
  readonly #isRecording: (signal: AbortSignal) => Promise<boolean>;
  readonly #prepareStream: (signal: AbortSignal) => Promise<void>;
  readonly #openStream: (
    format: AudioFormatRequest,
    signal: AbortSignal,
  ) => Promise<AudioInjectionStream>;
  readonly #primeStream:
    | ((onReady: (leaseSignal: AbortSignal) => Promise<void>, signal: AbortSignal) => Promise<void>)
    | null;
  readonly #resetStream: () => void;
  readonly #verifyBoot:
    | ((signal: AbortSignal, options?: { requireKnownBoot?: boolean }) => Promise<boolean>)
    | null;
  readonly #now: () => number;
  readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #log: (message: string) => void;
  readonly #openAfterRecordingMs: number;
  readonly #recordingStaleMs: number;
  /** Stops the loop. */
  readonly #abort = new AbortController();
  /** Cancels the call. Separate, so that dispose can end the call cleanly after the loop. */
  readonly #streamAbort = new AbortController();
  #source: Source | null = null;
  #nextStreamId = 0;
  /** The last known recording state. Live audio is kept only while it is true and fresh. */
  #recording = false;
  #lastConfirmedRecordingAt = Number.NEGATIVE_INFINITY;
  /** True while pacing waits out stop carryover before the first write of a resumed recording. */
  #drainingCarryover = false;
  /** True while `#loop()` is awaiting `#verifyBoot`, so re-entrant `dispose()` does not self-deadlock. */
  #verifyingBoot = false;
  [HAD_DISCONNECT] = false;
  #state: MicrophoneStreamState = "idle";
  #lastError: string | null = null;
  #stream: AudioInjectionStream | null = null;
  #primingDisabled = false;
  #run: Promise<void> | null = null;

  constructor(serial: string, dependencies: MicInjectorDependencies = {}) {
    this.serial = serial;
    this.#isRecording =
      dependencies.isRecording ??
      (async (signal) => isMicRecording(await readMicRecordingClients(serial, { signal })));
    const grpc = dependencies.openStream ? null : defaultGrpcStreams(serial);
    this.#prepareStream = dependencies.prepareStream ?? grpc?.prepare ?? (async () => {});
    this.#openStream = dependencies.openStream ?? grpc!.open;
    this.#primeStream =
      dependencies.primeStream === undefined
        ? dependencies.openStream
          ? null
          : (onReady, signal) => primeEmulatorMic(serial, onReady, { signal })
        : dependencies.primeStream;
    this.#resetStream = dependencies.resetStream ?? grpc?.reset ?? (() => {});
    this.#verifyBoot = dependencies.verifyBoot ?? null;
    this.#now = dependencies.now ?? (() => performance.now());
    this.#wait = dependencies.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
    this.#log = dependencies.log ?? ((message) => console.warn(`serve-emu mic: ${message}`));
    this.#openAfterRecordingMs = dependencies.openAfterRecordingMs ?? OPEN_AFTER_RECORDING_MS;
    this.#recordingStaleMs = dependencies.recordingStaleMs ?? RECORDING_STALE_MS;
  }

  /**
   * Plays mono 16-bit PCM at {@link MIC_FORMAT}'s rate, from the start. It replaces the current
   * source. Without `loop`, the microphone sends silence at the end, and the clip stays loaded
   * so that {@link replay} can play it again. The audio advances only while the call is open,
   * so audio played before an app records starts when the call opens.
   */
  play(pcm: MicPcm, options: { label: string; loop?: boolean }): MicInjectorStatus {
    this.#assertOpen();
    // Whole 16-bit frames only, so a packet never starts in the middle of a sample and a 1-byte
    // buffer cannot leave an empty looping source.
    if (pcm.length < 2) throw new Error("audio has no samples");
    const scaled = attenuateMonoPcmForEmulator(pcm);
    this.#replaceSource(
      {
        kind: "audio",
        pcm: scaled,
        label: options.label,
        loop: options.loop ?? false,
        offset: 0,
      },
      "replaced",
    );
    this.#start();
    return this.status();
  }

  /** Plays the loaded clip again from its start. `loop` changes the loop flag when it is set. */
  replay(options: { loop?: boolean } = {}): MicInjectorStatus {
    const clip = this.#clip();
    clip.offset = 0;
    if (options.loop !== undefined) clip.loop = options.loop;
    this.#start();
    return this.status();
  }

  /**
   * Changes the loop flag of the loaded clip and keeps its position. A finished non-looping clip
   * that starts looping plays again from the beginning; repeated `setLoop(true)` is idempotent.
   */
  setLoop(loop: boolean): MicInjectorStatus {
    const clip = this.#clip();
    const wasLooping = clip.loop;
    clip.loop = loop;
    if (loop && !wasLooping && clip.offset >= clip.pcm.length) clip.offset = 0;
    return this.status();
  }

  /**
   * Starts a live stream that replaces the current source. Push its audio with
   * {@link pushStreamPcm} and the returned `streamId`. A later source makes the id stale.
   *
   * `onEnd` runs once, synchronously, when a later source, {@link stop}, or {@link dispose} ends
   * this stream, so its owner (for example a WebSocket) can tell its client at once. It runs after
   * the new source is in place. An error it throws is logged and ignored.
   */
  startStream(
    options: {
      sampleRate?: number;
      label?: string;
      onEnd?: (reason: MicStreamEndReason) => void;
    } = {},
  ): {
    streamId: number;
    status: MicInjectorStatus;
  } {
    this.#assertOpen();
    const buffer = new MicJitterBuffer({ sampleRate: options.sampleRate });
    const streamId = ++this.#nextStreamId;
    this.#replaceSource(
      {
        kind: "stream",
        id: streamId,
        label: options.label ?? "live",
        buffer,
        ...(options.onEnd ? { onEnd: options.onEnd } : {}),
      },
      "replaced",
    );
    this.#start();
    return { streamId, status: this.status() };
  }

  #isRecordingFresh(): boolean {
    return (
      this.#recording && this.#now() - this.#lastConfirmedRecordingAt <= this.#recordingStaleMs
    );
  }

  /**
   * Queues mono 16-bit PCM for the live stream `streamId`. Returns false when that stream is
   * not the current source. While no app records, the audio is dropped, so that stale audio
   * cannot build up and play in a burst when a recording starts.
   */
  pushStreamPcm(streamId: number, pcm: Uint8Array, sampleRate: number): boolean {
    if (this.#abort.signal.aborted) return false;
    const source = this.#source;
    if (source?.kind !== "stream" || source.id !== streamId) return false;
    source.buffer.setSampleRate(sampleRate);
    if (!this.#isRecordingFresh() || this.#drainingCarryover) {
      // LLP 0026 (Android rule 4) — audio that nothing records must not queue.
      source.buffer.clear();
      return true;
    }
    source.buffer.push(pcm, sampleRate);
    return true;
  }

  /**
   * Ends the live stream `streamId` and sends silence. The call stays open (LLP 0026, Android
   * rule 3). A stale id changes nothing.
   */
  endStream(streamId: number): MicInjectorStatus {
    const source = this.#source;
    if (source?.kind === "stream" && source.id === streamId) this.#source = null;
    return this.status();
  }

  /** Sends silence. An open call stays open (LLP 0026, Android rule 3). */
  stop(): MicInjectorStatus {
    this.#replaceSource(null, "stopped");
    if (this.#state === "idle") this.#lastError = null;
    return this.status();
  }

  /** Sets the source, then tells the owner of a live stream that it ended. */
  #replaceSource(next: Source | null, reason: MicStreamEndReason): void {
    const previous = this.#source;
    this.#source = next;
    if (previous?.kind !== "stream" || !previous.onEnd) return;
    try {
      previous.onEnd(reason);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`${this.serial}: live stream owner failed: ${message}`);
    }
  }

  status(): MicInjectorStatus {
    return {
      serial: this.serial,
      supported: true,
      stream: this.#state,
      source: this.#sourceStatus(),
      lastError: this.#lastError,
    };
  }

  #sourceStatus(): MicrophoneStatus["source"] {
    const source = this.#source;
    if (!source) return { kind: "silence" };
    if (source.kind === "stream") {
      return {
        kind: "stream",
        label: source.label,
        sampleRate: source.buffer.sampleRate,
        bufferedMs: Math.round(source.buffer.bufferedMs),
        droppedMs: Math.round(source.buffer.droppedMs),
      };
    }
    const offset = source.loop && source.offset >= source.pcm.length ? 0 : source.offset;
    return {
      kind: "audio",
      label: source.label,
      loop: source.loop,
      positionMs: Math.round((offset / MIC_BYTES_PER_SECOND) * 1_000),
      durationMs: Math.round((source.pcm.length / MIC_BYTES_PER_SECOND) * 1_000),
      finished: !source.loop && source.offset >= source.pcm.length,
    };
  }

  #assertOpen(): void {
    if (this.#abort.signal.aborted) throw new Error("microphone injector is disposed");
  }

  /** The loaded audio file, or a {@link NoAudioClipError}. */
  #clip(): ClipSource {
    this.#assertOpen();
    const source = this.#source;
    if (source?.kind !== "audio") throw new NoAudioClipError();
    return source;
  }

  /**
   * Stops the injector and ends its call. Call it only when the emulator or serve-emu stops:
   * if the emulator keeps running and nothing records, later calls can record silence until
   * the emulator restarts.
   */
  async dispose(): Promise<void> {
    if (this.#abort.signal.aborted) return;
    this.#abort.abort(new Error("microphone injector disposed"));
    // Tell a live stream's owner at once, not after the call has ended.
    this.#replaceSource(null, "disposed");
    if (this.#run && !this.#verifyingBoot) {
      const active = this.#run.catch(() => {});
      if (!(await this.#settlesWithin(active, END_TIMEOUT_MS))) {
        // A write that waits for an HTTP/2 drain wakes only when the call settles. An emulator
        // that runs but stops reading would otherwise hold dispose, and server shutdown, forever.
        this.#streamAbort.abort(new Error("microphone injector disposed"));
        await active;
      }
    }
    const stream = this.#stream;
    this.#stream = null;
    if (stream && !this.#streamAbort.signal.aborted) {
      // End the call cleanly when possible, then cancel it.
      const ended = stream.end().catch(() => {});
      await Promise.race([ended, sleep(END_TIMEOUT_MS)]);
    }
    this.#streamAbort.abort(new Error("microphone injector disposed"));
    this.#resetStream();
    this.#recording = false;
    this.#lastConfirmedRecordingAt = Number.NEGATIVE_INFINITY;
    this.#drainingCarryover = false;
    this.#state = "idle";
  }

  /** True when `promise` settles within `ms`. */
  async #settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
    const timer = new AbortController();
    const timedOut = this.#wait(ms, timer.signal).then(
      () => false,
      () => false,
    );
    try {
      return await Promise.race([promise.then(() => true), timedOut]);
    } finally {
      timer.abort();
    }
  }

  #start(): void {
    if (this.#run) return;
    if (this.#lastError === MIC_BUSY_ERROR) this.#lastError = null;
    this.#state = "waiting";
    const run = this.#loop().finally(() => {
      if (this.#run === run) this.#run = null;
    });
    this.#run = run;
  }

  /**
   * Uses the on-device primer helper to open `injectAudio` while a live capture stream is active
   * and writes {@link PRIME_SILENCE_PACKETS} silence packet(s) so QEMU attaches its audio
   * forwarder. Treats the helper's `READY` state as a lease (`leaseSignal`): if the helper exits
   * or expires before attachment and drain complete, aborts setup and cleans up any opened stream.
   */
  async #primeAndOpen(
    signal: AbortSignal,
    onHelperReady?: () => void,
  ): Promise<AudioInjectionStream> {
    if (!this.#primeStream) throw new Error("mic priming is disabled");
    this.#state = "starting";
    let opened: AudioInjectionStream | null = null;
    const raceLease = <T>(promise: Promise<T>, leaseSignal: AbortSignal): Promise<T> => {
      if (leaseSignal.aborted) {
        promise.catch(() => {});
        return Promise.reject(leaseSignal.reason);
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(leaseSignal.reason);
        leaseSignal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => {
            leaseSignal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            leaseSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    };
    await this.#primeStream(async (leaseSignal) => {
      onHelperReady?.();
      if (leaseSignal.aborted) throw leaseSignal.reason;
      let stream: AudioInjectionStream | null = null;
      let streamClosedError: Error | null = null;
      const openPromise = this.#openStream(MIC_FORMAT, this.#streamAbort.signal);
      // If the lease aborts while openStream is pending, close any late-resolving stream.
      openPromise.then(
        (lateStream) => {
          if (leaseSignal.aborted && this.#stream !== lateStream) {
            lateStream.end().catch(() => {});
          }
        },
        () => {},
      );
      try {
        stream = await raceLease(openPromise, leaseSignal);
        if (leaseSignal.aborted) throw leaseSignal.reason;
        opened = stream;
        this.#stream = stream;
        // Fail immediately if the emulator rejects or closes injectAudio during attachment.
        const streamEnded = stream.done.then(
          () => {
            streamClosedError = new Error("injectAudio: stream ended during mic priming");
            throw streamClosedError;
          },
          (error: unknown) => {
            streamClosedError = error instanceof Error ? error : new Error(String(error));
            throw streamClosedError;
          },
        );
        streamEnded.catch(() => {});

        for (let i = 0; i < PRIME_SILENCE_PACKETS; i++) {
          if (leaseSignal.aborted) throw leaseSignal.reason;
          if (streamClosedError) throw streamClosedError;
          await raceLease(Promise.race([stream.write(SILENCE), streamEnded]), leaseSignal);
          if (i + 1 < PRIME_SILENCE_PACKETS) {
            await Promise.race([this.#wait(PACKET_MS, leaseSignal), streamEnded]);
          }
        }
        // Hold the helper open while QEMU receives and drains the silence packet(s) so
        // RingStreambuf starts the first real recording empty and attachment is confirmed.
        if (PRIME_DRAIN_MS > 0) {
          await Promise.race([this.#wait(PRIME_DRAIN_MS, leaseSignal), streamEnded]);
        }
        if (streamClosedError) throw streamClosedError;
        if (leaseSignal.aborted) throw leaseSignal.reason;
      } catch (error) {
        if (stream) {
          if (this.#stream === stream) this.#stream = null;
          stream.end().catch(() => {});
        }
        opened = null;
        if (!(error instanceof MicPrimerError)) {
          // Flush one microtask so an already-rejected `stream.done` populates `streamClosedError`
          // instead of being masked by a generic `stream.write` "call has ended" error.
          if (!streamClosedError) await Promise.resolve();
          if (streamClosedError) throw streamClosedError;
        }
        throw error;
      }
    }, signal);
    if (!opened) throw new Error("mic priming finished without opening injectAudio");
    return opened;
  }

  /**
   * Verifies the emulator boot while guarding `#verifyingBoot` so a re-entrant `dispose()` from
   * `MicInjectors.verifyBoot` does not deadlock awaiting `#run`.
   */
  async #checkBoot(
    signal: AbortSignal,
    options?: { requireKnownBoot?: boolean },
  ): Promise<boolean> {
    if (signal.aborted) return false;
    if (!this.#verifyBoot) return true;
    let sameBoot = true;
    this.#verifyingBoot = true;
    try {
      sameBoot = await this.#verifyBoot(signal, options);
    } catch {
      sameBoot = !options?.requireKnownBoot;
    } finally {
      this.#verifyingBoot = false;
    }
    if (!sameBoot) {
      if (!signal.aborted) {
        this.#abort.abort(new Error("emulator boot changed"));
        this.#streamAbort.abort(new Error("emulator boot changed"));
        this.#replaceSource(null, "disposed");
        this.#resetStream();
        this.#recording = false;
        this.#lastConfirmedRecordingAt = Number.NEGATIVE_INFINITY;
        this.#drainingCarryover = false;
        this.#state = "idle";
      }
      return false;
    }
    return !signal.aborted;
  }

  async #loop(): Promise<void> {
    const signal = this.#abort.signal;
    let primeGrpcFailures = 0;
    while (!signal.aborted) {
      let retryDelayMs = RECORDING_POLL_MS;
      let primedThisIteration = false;
      let wroteInSend = false;
      try {
        this.#state = "waiting";
        await this.#prepareStream(signal);
        if (!(await this.#checkBoot(signal, { requireKnownBoot: this[HAD_DISCONNECT] }))) return;
        if (this.#primeStream && !this.#primingDisabled) {
          let primed: AudioInjectionStream | null = null;
          let helperReady = false;
          try {
            primed = await this.#primeAndOpen(signal, () => {
              helperReady = true;
            });
          } catch (primeError) {
            if (signal.aborted) return;
            // Helper or lease errors (including premature helper exit after READY) fall back to
            // waiting for an app recording; gRPC open/write errors go through busy detection or
            // bounded backoff + boot verification.
            if (helperReady && !(primeError instanceof MicPrimerError)) {
              if (isMicBusyError(primeError)) throw primeError;
              primeGrpcFailures++;
              if (primeGrpcFailures < MAX_PRIME_GRPC_RETRIES) {
                retryDelayMs = RECORDING_POLL_MS * 4 ** (primeGrpcFailures - 1);
                throw primeError;
              }
              const message = primeError instanceof Error ? primeError.message : String(primeError);
              this.#log(
                `${this.serial}: mic priming failed after ${primeGrpcFailures} attempts (${message}); falling back to recording wait`,
              );
              this[HAD_DISCONNECT] = true;
              this.#lastError = message;
              this.#primingDisabled = true;
              this.#state = "waiting";
              this.#stream = null;
              this.#resetStream();
              if (!(await this.#checkBoot(signal, { requireKnownBoot: true }))) return;
              continue;
            } else {
              const message = primeError instanceof Error ? primeError.message : String(primeError);
              this.#log(
                `${this.serial}: mic priming failed (${message}); falling back to recording wait`,
              );
              this.#primingDisabled = true;
              this.#state = "waiting";
            }
          }
          if (primed) {
            primedThisIteration = true;
            await this.#sendAudio(signal, primed, () => {
              wroteInSend = true;
              primeGrpcFailures = 0;
            });
            continue;
          }
        }
        await this.#waitForRecording(signal);
        if (!(await this.#checkBoot(signal, { requireKnownBoot: this[HAD_DISCONNECT] }))) return;
        await this.#sendAudio(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (isMicBusyError(error)) {
          if (this.#lastError !== MIC_BUSY_ERROR) {
            this.#log(`${this.serial}: ${MIC_BUSY_ERROR}`);
          }
          this.#lastError = MIC_BUSY_ERROR;
          this.#replaceSource(null, "busy");
          this.#state = "idle";
          this.#recording = false;
          this.#lastConfirmedRecordingAt = Number.NEGATIVE_INFINITY;
          this.#drainingCarryover = false;
          this.#stream = null;
          this.#resetStream();
          this.#run = null;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (primedThisIteration && !wroteInSend) {
          primeGrpcFailures++;
          if (primeGrpcFailures >= MAX_PRIME_GRPC_RETRIES) {
            this.#log(
              `${this.serial}: mic priming failed after ${primeGrpcFailures} attempts (${message}); falling back to recording wait`,
            );
            this.#primingDisabled = true;
          } else {
            retryDelayMs = RECORDING_POLL_MS * 4 ** (primeGrpcFailures - 1);
          }
        }
        // A broken emulator fails every attempt. Log each new error once.
        if (message !== this.#lastError) this.#log(`${this.serial}: ${message}`);
        this[HAD_DISCONNECT] = true;
        this.#lastError = message;
        this.#state = "waiting";
        this.#recording = false;
        this.#lastConfirmedRecordingAt = Number.NEGATIVE_INFINITY;
        this.#drainingCarryover = false;
        if (this.#source?.kind === "stream") this.#source.buffer.clear();
        this.#stream = null;
        this.#resetStream();
        if (!(await this.#checkBoot(signal, { requireKnownBoot: true }))) return;
        // Wait a little before the next attempt, so a broken emulator does not spin.
        await this.#wait(retryDelayMs, signal).catch(() => {});
      }
    }
  }

  /** Resolves when reads have shown a recording, without a gap, for the open delay. */
  // LLP 0026 (Android) — a call opened while the guest had no capture stream crashed the emulator.
  async #waitForRecording(signal: AbortSignal): Promise<void> {
    // When the first positive read of the current run arrived, and when the previous one arrived.
    let recordingSince: number | null = null;
    let lastConfirmedAt: number | null = null;
    while (true) {
      if (await this.#isRecording(signal)) {
        const confirmedAt = this.#now();
        if (
          recordingSince === null ||
          (lastConfirmedAt !== null && confirmedAt - lastConfirmedAt > this.#recordingStaleMs)
        ) {
          recordingSince = confirmedAt;
        }
        lastConfirmedAt = confirmedAt;
        if (confirmedAt - recordingSince >= this.#openAfterRecordingMs) {
          this.#state = "starting";
          return;
        }
      } else {
        recordingSince = null;
        lastConfirmedAt = null;
      }
      this.#recording = false;
      this.#state = "waiting";
      await this.#wait(RECORDING_POLL_MS, signal);
    }
  }

  /** Opens the call (or reuses a primed one) and sends paced packets until it fails or stops. */
  async #sendAudio(
    signal: AbortSignal,
    primedStream?: AudioInjectionStream,
    onWrite?: () => void,
  ): Promise<void> {
    let stream: AudioInjectionStream;
    let active: boolean;
    let confirmedAt: number;
    if (primedStream) {
      stream = primedStream;
      this.#stream = stream;
      if (signal.aborted) return;
      try {
        active = await this.#isRecording(signal);
        if (signal.aborted) return;
      } catch {
        active = false;
      }
      confirmedAt = this.#now();
    } else {
      const openStartedAt = this.#now();
      stream = await this.#openStream(MIC_FORMAT, this.#streamAbort.signal);
      this.#stream = stream;
      if (signal.aborted) return;
      const openedAt = this.#now();
      active = true;
      confirmedAt = openedAt;
      if (openedAt - openStartedAt > 0) {
        try {
          active = await this.#isRecording(signal);
          if (signal.aborted) return;
          if (active) confirmedAt = this.#now();
        } catch {
          active = false;
        }
      }
    }
    this.#recording = active;
    this.#lastConfirmedRecordingAt = active ? confirmedAt : Number.NEGATIVE_INFINITY;
    if (!active && this.#source?.kind === "stream") this.#source.buffer.clear();
    this.#state = active ? "streaming" : "paused";
    this.#lastError = null;
    let sawInactive = !active;
    let failure: unknown = null;
    const isRecordingFresh = () => this.#isRecordingFresh();
    let wakePaused: (() => void) | null = null;
    const wake = () => {
      const resolve = wakePaused;
      wakePaused = null;
      resolve?.();
    };
    const waitForResume = (waitSignal: AbortSignal): Promise<void> => {
      if (isRecordingFresh() || failure) return Promise.resolve();
      if (waitSignal.aborted) return Promise.reject(waitSignal.reason);
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          if (wakePaused === onWake) wakePaused = null;
          reject(waitSignal.reason);
        };
        const onWake = () => {
          waitSignal.removeEventListener("abort", onAbort);
          resolve();
        };
        wakePaused = onWake;
        waitSignal.addEventListener("abort", onAbort, { once: true });
      });
    };
    stream.done.then(
      () => {
        failure ??= new Error("injectAudio: stream ended unexpectedly");
        wake();
      },
      (error: unknown) => {
        failure = error;
        wake();
      },
    );
    const watchAbort = new AbortController();
    const watchSignal = AbortSignal.any([signal, watchAbort.signal]);
    const watch = (async () => {
      while (!watchSignal.aborted && !failure) {
        await this.#wait(RECORDING_POLL_MS, watchSignal);
        try {
          const pollActive = await this.#isRecording(watchSignal);
          if (pollActive) {
            this.#recording = true;
            this.#lastConfirmedRecordingAt = this.#now();
            wake();
          } else {
            this.#recording = false;
            sawInactive = true;
            if (this.#source?.kind === "stream") this.#source.buffer.clear();
          }
        } catch {
          // Keep the last positive read only until RECORDING_STALE_MS expires.
        }
      }
    })().catch(() => {});
    try {
      await this.#pace(
        stream,
        signal,
        isRecordingFresh,
        waitForResume,
        () => failure,
        () => this.#recording,
        () => this.#lastConfirmedRecordingAt,
        () => sawInactive,
        () => {
          sawInactive = false;
        },
        onWrite,
      );
    } catch (error) {
      // Flush one microtask so an already-rejected `stream.done` populates `failure`
      // instead of being masked by a generic `stream.write` "call has ended" error.
      if (!failure) await Promise.resolve();
      if (failure) throw failure;
      throw error;
    } finally {
      watchAbort.abort();
      wake();
      await watch;
    }
  }

  async #pace(
    stream: AudioInjectionStream,
    signal: AbortSignal,
    isRecording: () => boolean,
    waitForResume: (signal: AbortSignal) => Promise<void>,
    failure: () => unknown,
    isRecordingFlag: () => boolean,
    lastConfirmedRecordingAt: () => number,
    sawInactive: () => boolean,
    clearSawInactive: () => void,
    onWrite?: () => void,
  ): Promise<void> {
    let startedAt = this.#now();
    let sentMs = 0;
    let paused = false;
    let hasWritten = false;
    let carryoverMs = 0;
    let staleCarryoverMs = 0;
    while (!signal.aborted) {
      if (failure()) throw failure();
      if (!isRecording()) {
        // LLP 0026 (Android) — realtime packets that nothing reads accumulate in QEMU's
        // RingStreambuf (~743 ms at 44.1 kHz); an overflow shifts its read pointer by 1 byte
        // (odd offset), corrupting all later 16-bit samples into broadband noise. When a
        // recording stops, keep the full unread estimate so the next recording drains it before
        // new writes begin; polling cannot prove how early a new recording started, so we never
        // credit unverified idle-poll time as drained audio.
        this.#drainingCarryover = false;
        if (!paused) {
          // Live audio queued just before the stop would play stale at the next recording.
          const source = this.#source;
          if (source?.kind === "stream") source.buffer.clear();
          if (hasWritten) {
            const now = this.#now();
            const leadMs = Math.max(0, sentMs - (now - startedAt));
            const unconfirmedMs = Math.max(0, now - lastConfirmedRecordingAt());
            const estimateMs = Math.min(MAX_CARRYOVER_MS, leadMs + unconfirmedMs);
            if (!isRecordingFlag()) {
              carryoverMs = estimateMs;
              staleCarryoverMs = 0;
            } else {
              // Paused because polls went stale; only charge if a subsequent poll confirms the
              // recording actually stopped before resuming.
              carryoverMs = 0;
              staleCarryoverMs = estimateMs;
            }
          } else {
            carryoverMs = 0;
            staleCarryoverMs = 0;
          }
          paused = true;
        }
        this.#state = "paused";
        await waitForResume(signal);
        continue;
      }
      if (paused) {
        paused = false;
        this.#state = "streaming";
        startedAt = this.#now();
        sentMs = sawInactive() ? Math.max(carryoverMs, staleCarryoverMs) : carryoverMs;
        carryoverMs = 0;
        staleCarryoverMs = 0;
        clearSawInactive();
        // While waiting out stop carryover before the first write of the resumed recording, drop
        // incoming live PCM so it does not fill the 240 ms jitter buffer and lock in extra delay.
        this.#drainingCarryover = sentMs + PACKET_MS > MAX_AHEAD_MS;
      }
      if (sentMs - (this.#now() - startedAt) < -MAX_AHEAD_MS) {
        // The event loop stalled. A burst to catch up would overwrite itself in realtime
        // mode, so restart the clock and accept the delay.
        startedAt = this.#now() - sentMs;
      }
      // Count the next packet before it is written, so the lead never passes MAX_AHEAD_MS.
      const aheadMs = sentMs + PACKET_MS - (this.#now() - startedAt);
      if (aheadMs > MAX_AHEAD_MS) {
        await this.#wait(aheadMs - MAX_AHEAD_MS, signal);
        // The call or the recording can change during the wait. Check them again.
        continue;
      }
      this.#drainingCarryover = false;
      await stream.write(this.#nextPacket());
      hasWritten = true;
      onWrite?.();
      sentMs += PACKET_MS;
    }
  }

  #nextPacket(): Buffer {
    const source = this.#source;
    if (!source) return SILENCE;
    if (source.kind === "stream") return source.buffer.readPacket(PACKET_BYTES);
    if (!source.loop && source.offset >= source.pcm.length) return SILENCE;
    const packet = Buffer.alloc(PACKET_BYTES);
    let filled = 0;
    while (filled < PACKET_BYTES) {
      if (source.offset >= source.pcm.length) {
        // A one-shot clip stays loaded at its end, and the rest of the packet stays silent.
        if (!source.loop) break;
        source.offset = 0;
      }
      const copied = source.pcm.copy(
        packet,
        filled,
        source.offset,
        source.offset + PACKET_BYTES - filled,
      );
      filled += copied;
      source.offset += copied;
    }
    // Keep a packet-aligned EOF offset until the next packet actually wraps, so setLoop(false)
    // right after the last packet stops instead of queuing a full extra playback.
    return packet;
  }
}

/** Opens calls on one gRPC client, and drops the client after a failure. */
function defaultGrpcStreams(serial: string): {
  prepare(signal: AbortSignal): Promise<void>;
  open(format: AudioFormatRequest, signal: AbortSignal): Promise<AudioInjectionStream>;
  reset(): void;
} {
  let client: EmulatorGrpcClient | null = null;
  return {
    async prepare(signal) {
      client ??= new EmulatorGrpcClient(await ensureEmulatorGrpcEndpoint(serial, signal));
    },
    async open(format, signal) {
      client ??= new EmulatorGrpcClient(await ensureEmulatorGrpcEndpoint(serial, signal));
      return client.injectAudio(format, signal);
    },
    reset() {
      client?.close();
      client = null;
    },
  };
}

export type MicInjectorsOptions = {
  create?: (serial: string) => MicInjector;
  /** Identifies the current emulator boot for `serial`, or null if unavailable. */
  readBootId?: (serial: string) => Promise<string | null> | string | null;
};

/** One injector for each emulator serial, kept for the life of the emulator boot. */
export class MicInjectors {
  readonly #injectors = new Map<string, MicInjector>();
  readonly #bootIds = new Map<string, string | null>();
  readonly #pendingBootIds = new Map<string, string | null>();
  readonly #committedSeq = new Map<string, number>();
  readonly #disposedSeq = new Map<string, number>();
  readonly #create: (serial: string) => MicInjector;
  readonly #readBootId: (serial: string) => Promise<string | null> | string | null;
  #nextSeq = 0;
  #disposedAllSeq = 0;

  constructor(
    createOrOptions: ((serial: string) => MicInjector) | MicInjectorsOptions = (serial) =>
      new MicInjector(serial, {
        verifyBoot: (_signal, options) => this.verifyBoot(serial, options),
      }),
  ) {
    if (typeof createOrOptions === "function") {
      this.#create = createOrOptions;
      this.#readBootId = findEmulatorBootIdentity;
    } else {
      this.#create =
        createOrOptions.create ??
        ((serial) =>
          new MicInjector(serial, {
            verifyBoot: (_signal, options) => this.verifyBoot(serial, options),
          }));
      this.#readBootId = createOrOptions.readBootId ?? findEmulatorBootIdentity;
    }
  }

  /**
   * Starts a tracked microphone operation. Capture this before any async lookup, upload read, or
   * decode so a later stop, emulator disposal, or newer source can supersede it.
   */
  beginOperation(): number {
    return ++this.#nextSeq;
  }

  /** True when a disposal of `serial` or all injectors occurred after `operationId` began. */
  isOperationDisposed(serial: string, operationId: number): boolean {
    return operationId < this.#disposedAllSeq || operationId < (this.#disposedSeq.get(serial) ?? 0);
  }

  /** True when neither a disposal nor a newer committed operation has superseded `operationId`. */
  isOperationCurrent(serial: string, operationId: number): boolean {
    if (this.isOperationDisposed(serial, operationId)) return false;
    if (operationId < (this.#committedSeq.get(serial) ?? 0)) return false;
    return true;
  }

  /** Marks `operationId` as the latest committed mutation for `serial` when still current. */
  commitOperation(serial: string, operationId: number): boolean {
    if (!this.isOperationCurrent(serial, operationId)) return false;
    this.#committedSeq.set(serial, operationId);
    return true;
  }

  #advanceWatermarks(serial: string, seq: number): void {
    if (seq > (this.#disposedSeq.get(serial) ?? 0)) this.#disposedSeq.set(serial, seq);
    if (seq > (this.#committedSeq.get(serial) ?? 0)) this.#committedSeq.set(serial, seq);
  }

  /**
   * Verifies that `serial` still belongs to the same emulator boot. When the boot identity
   * changes (or disappears), disposes the stale injector so a new emulator on the same serial
   * starts clean. Pass `beforeOperationId` when checking on entry to a request that already
   * captured an `operationId`, so older operations are invalidated without self-invalidating
   * a caller that starts on a confirmed new boot (or on boot loss when `preserveOnBootLoss` is
   * set, e.g. `DELETE`). Returns the current boot identity, or null if unavailable.
   */
  async syncBoot(
    serial: string,
    options?: { beforeOperationId?: number; preserveOnBootLoss?: boolean },
  ): Promise<string | null> {
    let bootId: string | null;
    try {
      bootId = await this.#readBootId(serial);
    } catch {
      return this.#bootIds.get(serial) ?? this.#pendingBootIds.get(serial) ?? null;
    }
    const ceilingSeq =
      bootId !== null || options?.preserveOnBootLoss ? options?.beforeOperationId : undefined;
    const injector = this.#injectors.get(serial);
    if (injector) {
      const recorded = this.#bootIds.get(serial);
      const continuityLost =
        injector[HAD_DISCONNECT] && (recorded === undefined || recorded === null);
      if (continuityLost || (recorded !== undefined && recorded !== null && bootId !== recorded)) {
        await this.#deleteWithSeq(serial, { ceilingSeq, nextBootId: bootId });
        return bootId;
      }
      if ((recorded === undefined || recorded === null) && bootId !== null) {
        this.#bootIds.set(serial, bootId);
      }
    } else {
      const pending = this.#pendingBootIds.get(serial);
      if (pending !== undefined && pending !== null && bootId !== pending) {
        this.#advanceWatermarks(serial, ceilingSeq ?? ++this.#nextSeq);
      }
      if (bootId !== null) this.#pendingBootIds.set(serial, bootId);
      else this.#pendingBootIds.delete(serial);
    }
    return bootId;
  }

  /**
   * Returns false when `serial`'s boot changed or disappeared, disposing its stale injector.
   * When `requireKnownBoot` is true (default after a stream disconnect), also disposes the
   * injector if no boot identity was recorded so retained audio cannot carry across boots when
   * continuity cannot be established.
   */
  async verifyBoot(serial: string, options?: { requireKnownBoot?: boolean }): Promise<boolean> {
    const injector = this.#injectors.get(serial);
    if (!injector) return false;
    const requireKnownBoot = options?.requireKnownBoot ?? injector[HAD_DISCONNECT];
    let bootId: string | null;
    try {
      bootId = await this.#readBootId(serial);
    } catch {
      if (this.#injectors.get(serial) !== injector) return false;
      if (requireKnownBoot) {
        await this.#deleteWithSeq(serial, { nextBootId: null });
        return false;
      }
      return true;
    }
    if (this.#injectors.get(serial) !== injector) return false;
    const recorded = this.#bootIds.get(serial);
    if (requireKnownBoot && (recorded === undefined || recorded === null)) {
      await this.#deleteWithSeq(serial, { nextBootId: bootId });
      return false;
    }
    if (recorded !== undefined && recorded !== null && bootId !== recorded) {
      await this.#deleteWithSeq(serial, { nextBootId: bootId });
      return false;
    }
    if ((recorded === undefined || recorded === null) && bootId !== null) {
      this.#bootIds.set(serial, bootId);
    }
    return this.#injectors.get(serial) === injector;
  }

  /**
   * Disposes any injector whose serial is absent from `onlineSerials`, unless its recorded host
   * boot identity is still alive (an ADB-only disconnect while the emulator process keeps
   * running — closing a paused stream would break injection until reboot, LLP 0026 Android rule 3).
   */
  async pruneOffline(onlineSerials: ReadonlySet<string>): Promise<void> {
    const missing = [...this.#injectors.keys()].filter((serial) => !onlineSerials.has(serial));
    if (missing.length === 0) return;
    await Promise.all(
      missing.map(async (serial) => {
        const recorded = this.#bootIds.get(serial);
        if (recorded !== undefined && recorded !== null) {
          try {
            const current = await this.#readBootId(serial);
            if (current === recorded) return;
          } catch {
            return;
          }
        }
        await this.delete(serial);
      }),
    );
  }

  get(serial: string): MicInjector {
    let injector = this.#injectors.get(serial);
    if (!injector) {
      injector = this.#create(serial);
      this.#injectors.set(serial, injector);
      if (this.#pendingBootIds.has(serial)) {
        this.#bootIds.set(serial, this.#pendingBootIds.get(serial) ?? null);
        this.#pendingBootIds.delete(serial);
      } else {
        try {
          const maybeBootId = this.#readBootId(serial);
          if (typeof maybeBootId === "string" || maybeBootId === null) {
            this.#bootIds.set(serial, maybeBootId);
          } else {
            void maybeBootId
              .then((resolved) => {
                if (this.#injectors.get(serial) === injector && !this.#bootIds.has(serial)) {
                  this.#bootIds.set(serial, resolved);
                }
              })
              .catch(() => {});
          }
        } catch {}
      }
    }
    return injector;
  }

  /** True when `serial` currently has an active injector. */
  has(serial: string): boolean {
    return this.#injectors.has(serial);
  }

  /** The status of a serial's injector, without creating one. */
  status(serial: string): MicInjectorStatus {
    return (
      this.#injectors.get(serial)?.status() ?? {
        serial,
        supported: isEmulatorSerial(serial),
        stream: "idle",
        source: { kind: "silence" },
        lastError: null,
      }
    );
  }

  async #deleteWithSeq(
    serial: string,
    options?: { ceilingSeq?: number; nextBootId?: string | null },
  ): Promise<void> {
    this.#advanceWatermarks(serial, options?.ceilingSeq ?? ++this.#nextSeq);
    this.#bootIds.delete(serial);
    if (options?.nextBootId) this.#pendingBootIds.set(serial, options.nextBootId);
    else this.#pendingBootIds.delete(serial);
    const injector = this.#injectors.get(serial);
    if (!injector) return;
    this.#injectors.delete(serial);
    await injector.dispose();
  }

  /**
   * Removes and disposes a serial's injector and invalidates pending operations for `serial`,
   * even when no injector exists yet. Call it when its emulator stops or changes boot, so a new
   * emulator that gets the same serial does not record the old audio.
   */
  async delete(serial: string): Promise<void> {
    await this.#deleteWithSeq(serial);
  }

  async disposeAll(): Promise<void> {
    this.#disposedAllSeq = ++this.#nextSeq;
    this.#bootIds.clear();
    this.#pendingBootIds.clear();
    const injectors = [...this.#injectors.values()];
    this.#injectors.clear();
    await Promise.all(injectors.map((injector) => injector.dispose()));
  }
}
