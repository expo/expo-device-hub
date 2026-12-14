import { isEmulatorSerial } from "./device-capabilities.ts";
import {
  EmulatorGrpcClient,
  findEmulatorGrpcEndpoint,
  type AudioOutputFormat,
  type EmulatorAudioPacket,
  type EmulatorGrpcDiscoveryDependencies,
} from "./emulator-grpc.ts";
import type { WebRtcAudioSource } from "./webrtc-publisher.ts";
import {
  OPUS_CHANNELS,
  OPUS_FRAME_BYTES,
  OPUS_FRAME_MS,
  OPUS_SAMPLE_RATE,
  OpusEncoder,
  type OpusEncoderOptions,
  supportsLibopus,
} from "./opus-encoder.ts";

/** The format that serve-emu asks `streamAudio` for: what Opus encodes without resampling. */
export const EMULATOR_AUDIO_FORMAT: AudioOutputFormat = {
  samplingRate: OPUS_SAMPLE_RATE,
  channels: OPUS_CHANNELS === 2 ? "stereo" : "mono",
  sampleFormat: "s16",
};
const PCM_FRAME_BYTES = 4;

/**
 * The emulator sends about 10 ms of PCM every 10 ms, up to 10 ms late, while the device plays
 * sound. It sends nothing while the device's audio output is idle. After this long with no PCM,
 * capture treats the emulator as idle and encodes silence.
 */
const IDLE_AFTER_MS = 60;
/**
 * The emulator's audio clock and the host clock differ by a few ms each second. Encoding follows
 * the emulator, and the browser's jitter buffer absorbs the difference. Capture corrects only
 * when the encoded time moves this far from the host clock: it drops or adds one frame.
 */
const MAX_DRIFT_FRAMES = 400 / OPUS_FRAME_MS;
/**
 * Frames that capture encodes at most when the emulator goes idle: the idle-detection time, plus
 * one because the tick that sees it can come up to one frame later.
 */
const MAX_IDLE_FILL_FRAMES = Math.ceil(IDLE_AFTER_MS / OPUS_FRAME_MS) + 1;
/**
 * A tick this late means the event loop was blocked. A late timer can run before the I/O that
 * waited during the block, so the tick first waits one turn of the loop: PCM and ffmpeg's
 * `drain` come in, and the block is not taken for an idle emulator or a stuck encoder.
 */
const TICK_LATE_MS = OPUS_FRAME_MS / 2;
/** A tick this late is an event-loop block, not timer jitter on a loaded host. */
const BLOCK_MS = 100;
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 5_000;
const ENCODER_RESTART_MS = 1_000;
/** ffmpeg that has not read its input for this long is stuck: restart it. */
const ENCODER_STUCK_MS = 500;

/** Reads the emulator's PCM until the call ends. Must close what it opens. */
export type EmulatorAudioStreamOpener = (
  onPacket: (packet: EmulatorAudioPacket) => void,
  signal: AbortSignal,
) => Promise<void>;

export type OpusEncoderLike = Pick<OpusEncoder, "write" | "close">;

export type EmulatorAudioClock = {
  now(): number;
  /** Wall-clock ms, as in the emulator's packet timestamps. */
  wallNow(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type EmulatorAudioCaptureOptions = {
  serial: string;
  openStream?: EmulatorAudioStreamOpener;
  createEncoder?: (options: OpusEncoderOptions) => OpusEncoderLike;
  clock?: EmulatorAudioClock;
};

export type EmulatorAudioCaptureSnapshot = {
  running: boolean;
  listeners: number;
  packetsEncoded: number;
  /** Frames of silence added: while the emulator sent nothing, or when it fell 400 ms behind. */
  silentFrames: number;
  /** Frames of PCM dropped: the emulator ran 400 ms ahead of the host clock, or from a stall. */
  droppedFrames: number;
  encoderDroppedFrames: number;
  streamRestarts: number;
  encoderRestarts: number;
  lastError: string | null;
};

const realClock: EmulatorAudioClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function streamOpenerForSerial(
  serial: string,
  discovery: EmulatorGrpcDiscoveryDependencies = {},
): EmulatorAudioStreamOpener {
  return async (onPacket, signal) => {
    // @ref-pending LLP 0032#android-capture-with-grpc-streamaudio — the token endpoint, never -grpc
    // Read the emulator's discovery file for every call: a restarted emulator can have a new port
    // and token. Never activate gRPC: `adb emu grpc` opens a port without a token.
    const endpoint = findEmulatorGrpcEndpoint(serial, discovery);
    if (!endpoint?.token) throw new Error(`emulator ${serial} has no gRPC endpoint with a token`);
    const client = new EmulatorGrpcClient(endpoint);
    try {
      await client.streamAudio(EMULATOR_AUDIO_FORMAT, onPacket, signal);
    } finally {
      client.close();
    }
  };
}

function sameFormat(format: AudioOutputFormat): boolean {
  return (
    format.samplingRate === EMULATOR_AUDIO_FORMAT.samplingRate &&
    format.channels === EMULATOR_AUDIO_FORMAT.channels &&
    format.sampleFormat === EMULATOR_AUDIO_FORMAT.sampleFormat
  );
}

/** A FIFO of PCM bytes that hands out fixed-size frames. */
export class PcmQueue {
  #chunks: Buffer[] = [];
  #bytes = 0;

  get bytes(): number {
    return this.#bytes;
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
  }

  /** Takes `size` bytes from the front, padded at the end with zeros (silence) when short. */
  take(size: number): Buffer {
    const frame = Buffer.alloc(size);
    let offset = 0;
    while (offset < size && this.#chunks.length) {
      const head = this.#chunks[0]!;
      const count = Math.min(size - offset, head.length);
      head.copy(frame, offset, 0, count);
      offset += count;
      if (count === head.length) this.#chunks.shift();
      else this.#chunks[0] = head.subarray(count);
    }
    this.#bytes -= offset;
    return frame;
  }

  clear(): void {
    this.#chunks = [];
    this.#bytes = 0;
  }
}

/**
 * Captures one emulator's audio output with gRPC `streamAudio` and encodes it to 20 ms Opus
 * packets. One capture serves every listener of the emulator. It runs while it has at least one
 * listener: the first {@link subscribe} starts it, and the last unsubscribe stops it.
 *
 * While the emulator sends PCM, capture encodes each complete 20 ms frame when it arrives. While
 * the emulator sends nothing (the device is silent, the call reconnects, or the emulator
 * restarts), a 20 ms clock encodes silence. So listeners get a packet every 20 ms while capture
 * runs. While the emulator sends PCM, the encoded time stays within {@link MAX_DRIFT_FRAMES} of
 * the host clock; when it goes idle or after a stall, the clock starts again from the encoded
 * time.
 */
export class EmulatorAudioCapture {
  readonly serial: string;
  readonly #openStream: EmulatorAudioStreamOpener;
  readonly #createEncoder: (options: OpusEncoderOptions) => OpusEncoderLike;
  readonly #clock: EmulatorAudioClock;
  /** One entry for each subscribe call, so the same function can subscribe twice. */
  readonly #listeners = new Set<{ listener: (packet: Buffer) => void }>();
  readonly #queue = new PcmQueue();
  #abort: AbortController | null = null;
  #encoder: OpusEncoderLike | null = null;
  #tickTimer: unknown = null;
  #encoderRestartTimer: unknown = null;
  #nextTickAtMs = 0;
  /**
   * When capture last saw a stall. PCM that the emulator made before it is old. The emulator stamps
   * each packet with the wall-clock time when it made it: on emulator 37, live packets came within
   * 1 ms of their stamp, and after a 1 s block the queued ones were up to 994 ms old.
   */
  #stallSeenAtMs = Number.NEGATIVE_INFINITY;
  /** The end of the last event-loop block that was counted. */
  #blockCountedUntilMs = Number.NEGATIVE_INFINITY;
  /** Turns of the event loop that a late tick waited for, and when the last wait was due. */
  #tickYields = 0;
  #yieldDueAtMs = 0;
  #clockStartMs = 0;
  /** Frames encoded since the clock started: the encoded time, in frames. */
  #frames = 0;
  #lastPcmAtMs = Number.NEGATIVE_INFINITY;
  /** True while the emulator sends nothing, so the 20 ms clock encodes silence. */
  #idle = true;
  #packetsEncoded = 0;
  #silentFrames = 0;
  #droppedFrames = 0;
  #encoderDroppedFrames = 0;
  #encoderBlockedSinceMs: number | null = null;
  #streamRestarts = 0;
  #encoderRestarts = 0;
  #lastError: string | null = null;

  constructor(options: EmulatorAudioCaptureOptions) {
    this.serial = options.serial;
    this.#openStream = options.openStream ?? streamOpenerForSerial(options.serial);
    this.#createEncoder =
      options.createEncoder ?? ((encoderOptions) => new OpusEncoder(encoderOptions));
    this.#clock = options.clock ?? realClock;
  }

  get running(): boolean {
    return this.#abort !== null;
  }

  /** Adds a listener for Opus packets. Returns a function that removes it. */
  subscribe(listener: (packet: Buffer) => void): () => void {
    // @ref-pending LLP 0032#capture-lifetime — capture runs only while a listener (muted or not) exists
    const entry = { listener };
    this.#listeners.add(entry);
    if (!this.#abort) this.#start();
    return () => {
      // A no-op after close() or a second call, so it cannot remove a later subscription.
      if (!this.#listeners.delete(entry)) return;
      if (this.#listeners.size === 0) this.#stop();
    };
  }

  /** Stops capture and removes every listener. */
  close(): void {
    this.#listeners.clear();
    this.#stop();
  }

  snapshot(): EmulatorAudioCaptureSnapshot {
    return {
      running: this.running,
      listeners: this.#listeners.size,
      packetsEncoded: this.#packetsEncoded,
      silentFrames: this.#silentFrames,
      droppedFrames: Math.floor(this.#droppedFrames),
      encoderDroppedFrames: this.#encoderDroppedFrames,
      streamRestarts: this.#streamRestarts,
      encoderRestarts: this.#encoderRestarts,
      lastError: this.#lastError,
    };
  }

  #start(): void {
    const abort = new AbortController();
    this.#abort = abort;
    this.#queue.clear();
    this.#clockStartMs = this.#clock.now();
    this.#frames = 0;
    this.#lastPcmAtMs = Number.NEGATIVE_INFINITY;
    this.#idle = true;
    this.#tickYields = 0;
    this.#blockCountedUntilMs = Number.NEGATIVE_INFINITY;
    this.#stallSeenAtMs = Number.NEGATIVE_INFINITY;
    this.#startEncoder();
    this.#scheduleTick();
    void this.#readLoop(abort.signal);
  }

  #stop(): void {
    const abort = this.#abort;
    if (!abort) return;
    this.#abort = null;
    abort.abort(new Error("emulator audio capture stopped"));
    if (this.#tickTimer !== null) this.#clock.clearTimeout(this.#tickTimer);
    if (this.#encoderRestartTimer !== null) this.#clock.clearTimeout(this.#encoderRestartTimer);
    this.#tickTimer = null;
    this.#encoderRestartTimer = null;
    const encoder = this.#encoder;
    this.#encoder = null;
    void encoder?.close();
    this.#queue.clear();
  }

  #startEncoder(): void {
    this.#encoderBlockedSinceMs = null;
    let encoder: OpusEncoderLike | null = null;
    let exitDuringCreate: string | null = null;
    try {
      encoder = this.#createEncoder({
        onPacket: (packet) => {
          if (!encoder || this.#encoder !== encoder) return;
          this.#packetsEncoded++;
          // A copy: a listener added during this packet gets the next one. A listener can stop
          // capture (and start it again): then this encoder's packet goes to nobody else.
          for (const entry of [...this.#listeners]) {
            if (this.#encoder !== encoder) break;
            if (!this.#listeners.has(entry)) continue;
            try {
              entry.listener(packet);
            } catch {}
          }
        },
        onExit: (reason) => {
          if (!encoder) {
            // A failure before createEncoder returned: handled after the assignment below.
            exitDuringCreate ??= reason;
            return;
          }
          if (this.#encoder !== encoder) return;
          this.#encoderFailed(reason);
        },
      });
      this.#encoder = encoder;
      if (exitDuringCreate !== null) this.#encoderFailed(exitDuringCreate);
    } catch (error) {
      this.#encoderFailed(error instanceof Error ? error.message : String(error));
    }
  }

  #encoderFailed(reason: string): void {
    this.#encoderBlockedSinceMs = null;
    this.#lastError = `Opus encoder: ${reason}`;
    const failed = this.#encoder;
    this.#encoder = null;
    void failed?.close();
    if (!this.#abort || this.#encoderRestartTimer !== null) return;
    this.#encoderRestartTimer = this.#clock.setTimeout(() => {
      this.#encoderRestartTimer = null;
      if (!this.#abort) return;
      this.#encoderRestarts++;
      this.#startEncoder();
    }, ENCODER_RESTART_MS);
  }

  async #readLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      let received = false;
      const openedAt = this.#clock.now();
      try {
        await this.#openStream((packet) => {
          if (signal.aborted) return;
          if (!sameFormat(packet.format)) {
            throw new Error(`streamAudio sent ${JSON.stringify(packet.format)}`);
          }
          if (packet.audio.length % PCM_FRAME_BYTES !== 0) {
            throw new Error(`streamAudio sent ${packet.audio.length} bytes, not whole frames`);
          }
          // Only audio counts as delivered: an empty packet must not reset the backoff.
          if (packet.audio.length) received = true;
          this.#receivePcm(packet.audio, Number(packet.timestampUs) / 1_000);
        }, signal);
        if (!signal.aborted) this.#lastError = "streamAudio ended";
      } catch (error) {
        if (signal.aborted) break;
        this.#lastError = `streamAudio: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (signal.aborted) break;
      this.#streamRestarts++;
      // A call with audio, or one open longer than the longest wait (silent), was healthy.
      attempt = received || this.#clock.now() - openedAt >= RETRY_MAX_MS ? 1 : attempt + 1;
      const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (attempt - 1));
      await new Promise<void>((resolve) => {
        const timer = this.#clock.setTimeout(done, delay);
        function done() {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }
        const onAbort = () => {
          this.#clock.clearTimeout(timer);
          done();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  /** Frames that the host clock says should have been encoded by now. */
  #clockFrames(now: number): number {
    return Math.floor((now - this.#clockStartMs) / OPUS_FRAME_MS);
  }

  /**
   * Counts an event-loop block that just ended once: the late tick or the PCM that waited sees it
   * first, so the result does not depend on which runs first. ffmpeg could not get its `drain`
   * to us during the block, so an encoder block does not count the time that both overlap.
   * After a stall (a block longer than the drift bound; for example, the host slept), capture
   * skips the lost time instead of catching up, and drops the emulator's sound from during it.
   */
  #noteBlock(now: number): void {
    // A block counts from when the waiting timer was due, so timer lateness in each of the tick's
    // waits does not add up to a block. A stall counts from the tick's time, also across its waits.
    const dueAt = this.#tickYields ? this.#yieldDueAtMs : this.#nextTickAtMs;
    const blockStart = Math.max(dueAt, this.#blockCountedUntilMs);
    const blockedSince = this.#encoderBlockedSinceMs;
    if (now - blockStart >= BLOCK_MS) {
      this.#blockCountedUntilMs = now;
      if (blockedSince !== null) {
        this.#encoderBlockedSinceMs = blockedSince + now - Math.max(blockStart, blockedSince);
      }
    }
    const stallMs = now - Math.max(this.#nextTickAtMs, this.#stallSeenAtMs);
    if (stallMs <= MAX_DRIFT_FRAMES * OPUS_FRAME_MS) return;
    this.#stallSeenAtMs = now;
    this.#clockStartMs = now - (this.#frames + 1) * OPUS_FRAME_MS;
    this.#queue.clear();
  }

  #receivePcm(audio: Buffer, madeAtMs: number): void {
    // An empty packet is not sound: it must not keep capture out of its idle state.
    if (!audio.length) return;
    const abort = this.#abort;
    const now = this.#clock.now();
    this.#noteBlock(now);
    // Old PCM, however late it comes, is dropped. It is not sound: the clock fills silence while
    // it comes. A packet with no stamp (0) is kept. Its age is on the wall clock and the time since
    // the stall on the monotonic one, so a step of the wall clock cannot drop live PCM.
    if (madeAtMs && this.#clock.wallNow() - madeAtMs > now - this.#stallSeenAtMs) {
      this.#droppedFrames += audio.length / OPUS_FRAME_BYTES; // The snapshot counts whole frames.
      return;
    }
    this.#lastPcmAtMs = now;
    this.#idle = false;
    this.#queue.push(audio);
    // A listener can stop capture while it gets a packet (an encoder may deliver at once).
    while (this.#queue.bytes >= OPUS_FRAME_BYTES && this.#abort === abort) {
      const frame = this.#queue.take(OPUS_FRAME_BYTES);
      if (this.#frames - this.#clockFrames(now) >= MAX_DRIFT_FRAMES) {
        // The emulator ran ahead of the host clock by MAX_DRIFT_FRAMES: drop one frame.
        this.#droppedFrames++;
        continue;
      }
      this.#encode(frame);
    }
  }

  #scheduleTick(now = this.#clock.now()): void {
    const nextAt = this.#clockStartMs + (this.#clockFrames(now) + 1) * OPUS_FRAME_MS;
    const delay = Math.max(1, nextAt - this.#clock.now());
    this.#nextTickAtMs = nextAt;
    this.#tickTimer = this.#clock.setTimeout(() => this.#tick(), delay);
  }

  #tick(): void {
    this.#tickTimer = null;
    const abort = this.#abort;
    if (!abort) return;
    const now = Math.max(this.#clock.now(), this.#nextTickAtMs); // Bun can fire it 1 ms early.
    this.#noteBlock(now);
    // A block can also come during the wait (it is more than a frame late; less is timer lateness
    // on a loaded host): then wait one more turn.
    const late = this.#tickYields
      ? now - this.#yieldDueAtMs > OPUS_FRAME_MS
      : now - this.#nextTickAtMs > TICK_LATE_MS;
    if (this.#tickYields < 2 && late) {
      this.#tickYields++;
      this.#yieldDueAtMs = this.#clock.now() + 1;
      this.#tickTimer = this.#clock.setTimeout(() => this.#tick(), 1);
      return;
    }
    this.#tickYields = 0;
    let behind = this.#clockFrames(now) - this.#frames;
    if (now - this.#lastPcmAtMs >= IDLE_AFTER_MS) {
      if (!this.#idle) {
        // The emulator just went idle. The encoded time may lead or trail the host clock by up
        // to MAX_DRIFT_FRAMES. Fill what the encoded time trails the clock by, but at least one
        // frame and at most the idle-detection time (MAX_IDLE_FILL_FRAMES), then count the
        // clock from the encoded time. Snapping to the host clock would leave a gap or send a
        // burst of up to 400 ms.
        this.#idle = true;
        behind = Math.min(Math.max(behind, 1), MAX_IDLE_FILL_FRAMES);
        this.#clockStartMs = now - (this.#frames + behind) * OPUS_FRAME_MS;
      }
      // Flush the end of the last sound, then fill with silence up to now.
      if (this.#queue.bytes > 0) {
        this.#encode(this.#queue.take(OPUS_FRAME_BYTES));
        behind--;
      }
      for (; behind > 0 && this.#abort === abort; behind--) {
        this.#silentFrames++;
        this.#encode(Buffer.alloc(OPUS_FRAME_BYTES));
      }
    } else if (behind > MAX_DRIFT_FRAMES) {
      // The emulator fell behind the host clock by MAX_DRIFT_FRAMES: add one frame of silence.
      this.#silentFrames++;
      this.#encode(Buffer.alloc(OPUS_FRAME_BYTES));
    }
    // A listener stopped capture during a packet, or stopped and started it again: that run
    // has its own timer.
    if (this.#abort !== abort) return;
    // Only the tick decides that ffmpeg is stuck: it runs after a turn of the event loop, so a
    // waiting `drain` has come in. Event-loop blocks are not counted (#noteBlock).
    if (
      this.#encoder &&
      this.#encoderBlockedSinceMs !== null &&
      now - this.#encoderBlockedSinceMs >= ENCODER_STUCK_MS
    ) {
      this.#encoderFailed(`ffmpeg did not read its input for ${ENCODER_STUCK_MS} ms`);
    }
    this.#scheduleTick(now);
  }

  #encode(frame: Buffer): void {
    this.#frames++;
    const encoder = this.#encoder;
    if (encoder?.write(frame)) {
      this.#encoderBlockedSinceMs = null;
      return;
    }
    this.#encoderDroppedFrames++;
    // The write can fail the encoder (and a listener can start a new one): then it is not
    // blocked. Time, not a count of frames: one tick can try many frames while ffmpeg drains.
    if (!encoder || this.#encoder !== encoder) return;
    this.#encoderBlockedSinceMs ??= this.#clock.now();
  }
}

/**
 * The WebRTC audio source of one device: its emulator capture. Audio is available only for an
 * emulator, and only when ffmpeg has libopus; otherwise the answer turns audio off.
 */
export function createEmulatorAudioSource(
  serial: string,
  options: {
    capture?: EmulatorAudioCapture;
    canEncode?: (signal?: AbortSignal) => Promise<boolean>;
  } = {},
): WebRtcAudioSource {
  const capture = options.capture ?? new EmulatorAudioCapture({ serial });
  const canEncode = options.canEncode ?? supportsLibopus;
  return {
    available: async (signal) => isEmulatorSerial(serial) && (await canEncode(signal)),
    subscribe: (listener) => capture.subscribe(listener),
    close: () => capture.close(),
    snapshot: () => capture.snapshot(),
  };
}
