import { setTimeout as sleep } from "node:timers/promises";
import {
  type AudioFormatRequest,
  type AudioInjectionStream,
  EmulatorGrpcClient,
  ensureEmulatorGrpcEndpoint,
} from "./emulator-grpc.ts";
import { MIC_BYTES_PER_SECOND, MIC_FORMAT, type MicPcm } from "./mic-audio.ts";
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
 * - It opens the call only while an app records. A call that opens with no recording can crash
 *   the emulator.
 * - It keeps one call open for the life of the emulator, and sends silence when there is no
 *   source. A call that ends while nothing records breaks later calls until the emulator
 *   restarts. So the injector never ends the call on its own, except in {@link dispose}.
 * - It writes only while an app records. Packets that nothing reads corrupt the next recording.
 * - It uses `MODE_REAL_TIME` and paces the audio itself, at most {@link MAX_AHEAD_MS} ahead.
 *
 * The injector does nothing until the first {@link MicInjector.play} or
 * {@link MicInjector.startStream}, so an emulator whose microphone is never used never gets a
 * call.
 */

/**
 * How often the injector reads the recording state while it waits to open the call. The start
 * of the first recording, until the next poll sees it, is silent.
 */
export const RECORDING_POLL_MS = 250;
/** Audio in one packet. */
export const PACKET_MS = 20;
/** LLP 0026 (Android) — realtime packets that run further ahead overwrite each other. */
export const MAX_AHEAD_MS = 100;

const PACKET_BYTES = (MIC_BYTES_PER_SECOND * PACKET_MS) / 1_000;
const SILENCE = Buffer.alloc(PACKET_BYTES);
const END_TIMEOUT_MS = 1_000;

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
 *
 * {@link MicInjector.endStream} does not tell the owner, because the owner called it.
 */
export type MicStreamEndReason = "replaced" | "stopped" | "disposed";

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
  /** Opens an `injectAudio` call. */
  openStream?(format: AudioFormatRequest, signal: AbortSignal): Promise<AudioInjectionStream>;
  /** Called when a call fails, so the next open can find the emulator again. */
  resetStream?(): void;
  now?(): number;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  log?(message: string): void;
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
  readonly #openStream: (
    format: AudioFormatRequest,
    signal: AbortSignal,
  ) => Promise<AudioInjectionStream>;
  readonly #resetStream: () => void;
  readonly #now: () => number;
  readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #log: (message: string) => void;
  /** Stops the loop. */
  readonly #abort = new AbortController();
  /** Cancels the call. Separate, so that dispose can end the call cleanly after the loop. */
  readonly #streamAbort = new AbortController();
  #source: Source | null = null;
  #nextStreamId = 0;
  /** The last known recording state. Live audio is kept only while it is true. */
  #recording = false;
  #state: MicrophoneStreamState = "idle";
  #lastError: string | null = null;
  #stream: AudioInjectionStream | null = null;
  #run: Promise<void> | null = null;

  constructor(serial: string, dependencies: MicInjectorDependencies = {}) {
    this.serial = serial;
    this.#isRecording =
      dependencies.isRecording ??
      (async (signal) => isMicRecording(await readMicRecordingClients(serial, { signal })));
    const grpc = dependencies.openStream ? null : defaultGrpcStreams(serial);
    this.#openStream = dependencies.openStream ?? grpc!.open;
    this.#resetStream = dependencies.resetStream ?? grpc?.reset ?? (() => {});
    this.#now = dependencies.now ?? (() => performance.now());
    this.#wait = dependencies.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
    this.#log = dependencies.log ?? ((message) => console.warn(`serve-emu mic: ${message}`));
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
   * Changes the loop flag of the loaded clip and keeps its position. A finished clip that now
   * loops starts again from the beginning.
   */
  setLoop(loop: boolean): MicInjectorStatus {
    const clip = this.#clip();
    clip.loop = loop;
    if (loop && clip.offset >= clip.pcm.length) clip.offset = 0;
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
    if (!this.#recording) {
      // LLP 0026 (Android rule 2a) — audio that nothing records must not queue.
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
    return {
      kind: "audio",
      label: source.label,
      loop: source.loop,
      positionMs: Math.round((source.offset / MIC_BYTES_PER_SECOND) * 1_000),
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
    await this.#run?.catch(() => {});
    const stream = this.#stream;
    this.#stream = null;
    if (stream) {
      // End the call cleanly when possible, then cancel it.
      const ended = stream.end().catch(() => {});
      await Promise.race([ended, sleep(END_TIMEOUT_MS)]);
    }
    this.#streamAbort.abort(new Error("microphone injector disposed"));
    this.#resetStream();
    this.#recording = false;
    this.#state = "idle";
  }

  #start(): void {
    if (this.#run) return;
    this.#state = "waiting";
    this.#run = this.#loop().finally(() => {
      this.#run = null;
    });
  }

  async #loop(): Promise<void> {
    const signal = this.#abort.signal;
    while (!signal.aborted) {
      try {
        this.#state = "waiting";
        await this.#waitForRecording(signal);
        await this.#sendAudio(signal);
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        // A broken emulator fails every attempt. Log each new error once.
        if (message !== this.#lastError) this.#log(`${this.serial}: ${message}`);
        this.#lastError = message;
        this.#state = "waiting";
        this.#recording = false;
        if (this.#source?.kind === "stream") this.#source.buffer.clear();
        this.#stream = null;
        this.#resetStream();
        // Wait a little before the next attempt, so a broken emulator does not spin.
        await this.#wait(RECORDING_POLL_MS, signal).catch(() => {});
      }
    }
  }

  /** Resolves when an app records. */
  // LLP 0026 (Android) — a call opened with no recording crashed the emulator.
  async #waitForRecording(signal: AbortSignal): Promise<void> {
    while (true) {
      if (await this.#isRecording(signal)) {
        this.#recording = true;
        this.#state = "starting";
        return;
      }
      this.#recording = false;
      this.#state = "waiting";
      await this.#wait(RECORDING_POLL_MS, signal);
    }
  }

  /** Opens the call and sends paced packets until the call fails or the injector stops. */
  async #sendAudio(signal: AbortSignal): Promise<void> {
    const stream = await this.#openStream(MIC_FORMAT, this.#streamAbort.signal);
    this.#stream = stream;
    if (signal.aborted) return;
    this.#state = "streaming";
    this.#lastError = null;
    let failure: unknown = null;
    // The call opened because an app records. Keep the recording state current while it is open.
    this.#recording = true;
    let wakePaused: (() => void) | null = null;
    const wake = () => {
      const resolve = wakePaused;
      wakePaused = null;
      resolve?.();
    };
    const waitForResume = (waitSignal: AbortSignal): Promise<void> => {
      if (this.#recording || failure) return Promise.resolve();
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
          const active = await this.#isRecording(watchSignal);
          this.#recording = active;
          if (!active && this.#source?.kind === "stream") this.#source.buffer.clear();
          if (active) wake();
        } catch {
          // Keep the last known state. A real failure also fails the call.
        }
      }
    })().catch(() => {});
    try {
      await this.#pace(
        stream,
        signal,
        () => this.#recording,
        waitForResume,
        () => failure,
      );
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
  ): Promise<void> {
    let startedAt = this.#now();
    let sentMs = 0;
    let paused = false;
    while (!signal.aborted) {
      if (failure()) throw failure();
      if (!isRecording()) {
        // LLP 0026 (Android) — realtime packets that nothing reads corrupt the next recording.
        if (!paused) {
          // Live audio queued just before the stop would play stale at the next recording.
          const source = this.#source;
          if (source?.kind === "stream") source.buffer.clear();
        }
        paused = true;
        await waitForResume(signal);
        continue;
      }
      if (paused) {
        paused = false;
        startedAt = this.#now();
        sentMs = 0;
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
      await stream.write(this.#nextPacket());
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
    // Wrap a loop at once, so a looping clip never reads as finished between two packets.
    if (source.loop && source.offset >= source.pcm.length) source.offset = 0;
    return packet;
  }
}

/** Opens calls on one gRPC client, and drops the client after a failure. */
function defaultGrpcStreams(serial: string): {
  open(format: AudioFormatRequest, signal: AbortSignal): Promise<AudioInjectionStream>;
  reset(): void;
} {
  let client: EmulatorGrpcClient | null = null;
  return {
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

/** One injector for each emulator serial, kept for the life of serve-emu. */
export class MicInjectors {
  readonly #injectors = new Map<string, MicInjector>();
  readonly #create: (serial: string) => MicInjector;

  constructor(create: (serial: string) => MicInjector = (serial) => new MicInjector(serial)) {
    this.#create = create;
  }

  get(serial: string): MicInjector {
    let injector = this.#injectors.get(serial);
    if (!injector) {
      injector = this.#create(serial);
      this.#injectors.set(serial, injector);
    }
    return injector;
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

  /**
   * Removes and disposes a serial's injector. Call it after its emulator stops, so a new
   * emulator that gets the same serial does not record the old audio.
   */
  async delete(serial: string): Promise<void> {
    const injector = this.#injectors.get(serial);
    if (!injector) return;
    this.#injectors.delete(serial);
    await injector.dispose();
  }

  async disposeAll(): Promise<void> {
    const injectors = [...this.#injectors.values()];
    this.#injectors.clear();
    await Promise.all(injectors.map((injector) => injector.dispose()));
  }
}
