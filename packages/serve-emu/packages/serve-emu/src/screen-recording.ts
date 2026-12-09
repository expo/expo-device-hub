import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from "mediabunny";
import {
  poseForGeometry,
  type RecordingCanvas,
  type RecordingDeviceState,
  type RecordingGeometry,
  type RecordingPose,
} from "./recording-canvas.ts";
import { createRecordingFileTarget } from "./recording-file-target.ts";
import type { VideoPacket } from "./scrcpy.ts";
import type { StreamMode } from "./shared/api-contracts.ts";

type RecordingMetadata = {
  udid: string;
  deviceName: string;
  runtimeDisplayName: string;
};

export class ScreenRecordingConflictError extends Error {}

export type ScreenRecordingResult = RecordingMetadata & { directory: string };

export type ScreenRecordingStatus =
  | { status: "waiting"; followsFold?: true; independent?: true }
  | {
      status: "recording";
      firstFrameAt: string;
      frames: number;
      queuedBytes: number;
      /** The recording keeps going when a foldable folds or unfolds. */
      followsFold?: true;
      /**
       * The recording has its own encode, apart from the live stream, so no stream setting,
       * source, rotation or fold ends it.
       */
      independent?: true;
    }
  | { status: "finalizing"; independent?: true }
  | { status: "complete" }
  | { status: "failed"; error: string };

/** Why a recording ended, including loss of its independent capture source. */
export type ScreenRecordingStopReason =
  | "session-stop"
  | "duration-limit"
  | "device-ended"
  | "capture-interrupted";

/**
 * Where a recording's packets come from. `capture-recording` is the emulator capture agent's
 * recording consumer, whose timestamps the source moved onto this host's monotonic clock.
 */
export type ScreenRecordingSource = StreamMode | "capture-recording";

/** The recording's own encode settings; absent fields take the recording source's defaults. */
export type RecordingEncodingRequest = {
  /** The longest edge of the canvas; 0 keeps the native size. */
  maxSize?: number;
  fps?: number;
  bitRate?: number;
};

const ENCODING_BOUNDS = {
  maxSize: { min: 0, max: 4096 },
  fps: { min: 1, max: 120 },
  bitRate: { min: 100_000, max: 50_000_000 },
} as const;
/** The smallest longest edge besides 0, as the capture agent accepts it. */
const MIN_RECORDING_MAX_SIZE = 16;

type Sample = {
  data: Buffer;
  isKey: boolean;
  timeUs: bigint;
  /** The full device state that the frame shows, for the `deviceStates` timeline. */
  state?: RecordingDeviceState;
};

/** One entry of the manifest's `deviceStates` timeline. */
export type RecordedDeviceState = { timeMs: number; state: RecordingDeviceState };

/**
 * A timeline entry with its frame's exact time in seconds, computed as the writer's sample
 * timestamp is, so it compares exactly with a fragment boundary.
 */
type TimelineEntry = RecordedDeviceState & { atSeconds: number };

/** A pose-only change waits this long after the previous entry, as in serve-sim's recordings. */
const POSE_COALESCE_MS = 250;

/**
 * Pose changes kept for frames still in the encoder. Only a change adds one, so this covers
 * several seconds even while the hinge moves.
 */
const MAX_POSE_HISTORY = 64;

/** The shown display and how the UI stands on it. A change of either commits at once. */
const sameLayout = (a: RecordingDeviceState, b: RecordingDeviceState) =>
  a.width === b.width &&
  a.height === b.height &&
  a.screen === b.screen &&
  a.contentRect?.x === b.contentRect?.x &&
  a.contentRect?.y === b.contentRect?.y &&
  a.contentRect?.width === b.contentRect?.width &&
  a.contentRect?.height === b.contentRect?.height &&
  a.orientation === b.orientation;

const sameState = (a: RecordingDeviceState, b: RecordingDeviceState) =>
  sameLayout(a, b) && a.hingeAngle === b.hingeAngle;

export type RecordingWriter = {
  add(sample: { data: Buffer; isKey: boolean; timestamp: number; duration: number }): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
  /**
   * Every sample before this time, in seconds, is in a finished fragment of the file. A writer
   * without it counts every added sample as in the file.
   */
  persistedUntil?(): number;
};

export const DEFAULT_RECORDING_LIMITS = {
  // Above one hour at 6 Mbps, so the duration limit finalizes before the byte limit fails.
  maxFileBytes: 4 * 1024 ** 3,
  maxDurationMs: 60 * 60 * 1000,
  minFreeBytes: 256 * 1024 ** 2,
};
type WriterOptions = {
  path: string;
  codec: string;
  width: number;
  height: number;
  maxFileBytes: number;
  minFreeBytes: number;
};

export type RecordingOptions = RecordingMetadata & {
  directory: string;
  /** Used when the recording has its own encode; a recording of the stream's packets ignores it. */
  encoding?: RecordingEncodingRequest;
  maxQueuedBytes?: number;
  maxFileBytes?: number;
  maxDurationMs?: number;
  minFreeBytes?: number;
  /** Bound on finish(); a stalled writer fails the recording instead of hanging shutdown. */
  finalizeTimeoutMs?: number;
  /** Test seam. Production uses a host monotonic clock paired with epoch time. */
  clock?: { monotonicUs(): bigint; epochMs(): number };
  createWriter?: (options: WriterOptions) => Promise<RecordingWriter>;
};

async function createMp4Writer(options: WriterOptions): Promise<RecordingWriter> {
  const file = await createRecordingFileTarget(options);
  // The sample that the muxer works on. A fragment finishes when the next one starts, so every
  // sample before the one that finished it is in the file.
  let addingTimestamp = 0;
  let persistedUntil = 0;
  const output = new Output({
    // Each closed fragment plays on its own, so a crash keeps everything before the open one.
    format: new Mp4OutputFormat({
      fastStart: "fragmented",
      onMoof: () => {
        persistedUntil = Math.max(persistedUntil, addingTimestamp);
      },
    }),
    target: file.target,
  });
  const source = new EncodedVideoPacketSource("avc");
  output.addVideoTrack(source);
  try {
    await output.start();
  } catch (error) {
    await file.close();
    throw error;
  }
  let sequence = 0;
  return {
    persistedUntil: () => persistedUntil,
    async add(sample) {
      const first = sequence === 0;
      addingTimestamp = sample.timestamp;
      await source.add(
        new EncodedPacket(
          sample.data,
          sample.isKey ? "key" : "delta",
          sample.timestamp,
          sample.duration,
          sequence++,
        ),
        first
          ? {
              decoderConfig: {
                codec: options.codec,
                codedWidth: options.width,
                codedHeight: options.height,
              },
            }
          : undefined,
      );
    },
    finish: async () => {
      try {
        await output.finalize();
      } finally {
        await file.close();
      }
    },
    cancel: async () => {
      try {
        await output.cancel();
      } finally {
        await file.close();
      }
    },
  };
}

function parameterSets(data: Buffer): { sps: Buffer | null; pps: Buffer | null } {
  let sps: Buffer | null = null;
  let pps: Buffer | null = null;
  const starts: { start: number; payload: number }[] = [];
  for (let i = 0; i + 3 <= data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    const length = data[i + 2] === 1 ? 3 : data[i + 2] === 0 && data[i + 3] === 1 ? 4 : 0;
    if (!length) continue;
    starts.push({ start: i, payload: i + length });
    i += length - 1;
  }
  for (const [i, start] of starts.entries()) {
    const nal = data.subarray(start.payload, starts[i + 1]?.start ?? data.length);
    if ((nal[0] & 31) === 7) sps = Buffer.from(nal);
    if ((nal[0] & 31) === 8) pps = Buffer.from(nal);
  }
  return { sps, pps };
}

/** One capture generation. Failure is isolated from preview; only finish publishes an artifact. */
export class ScreenRecording {
  readonly #options: RecordingOptions;
  readonly #clock: NonNullable<RecordingOptions["clock"]>;
  readonly #maxQueuedBytes: number;
  #status: ScreenRecordingStatus = { status: "waiting" };
  #sps: Buffer | null = null;
  #pps: Buffer | null = null;
  #pending: Sample | null = null;
  #first: {
    pts: bigint;
    monotonicUs: bigint;
    epochMs: number;
    width: number;
    height: number;
  } | null = null;
  #writer: RecordingWriter | null = null;
  #writes: Promise<void> = Promise.resolve();
  #manifestWrites: Promise<void> = Promise.resolve();
  #queuedBytes = 0;
  #frames = 0;
  #durationTimer: ReturnType<typeof setTimeout> | null = null;
  #stopReason: ScreenRecordingStopReason = "session-stop";
  #interruptionReason: string | undefined;
  #outputName = "recording.mp4.partial";
  readonly #limits: typeof DEFAULT_RECORDING_LIMITS;
  #finishTask: Promise<ScreenRecordingResult> | null = null;
  #failureTask: Promise<void> | null = null;
  #failureManifest: Promise<void> | null = null;
  #readyResolve!: () => void;
  #readyReject!: (reason: Error) => void;
  readonly ready: Promise<void>;
  #foldCanvas: RecordingCanvas | null = null;
  #followsFold = false;
  #independent = false;
  /** Hinge readings by the monotonic time they arrived, oldest first. */
  #poses: { atUs: bigint; pose: RecordingPose }[] = [];
  /** How many timeline entries the last partial manifest published. */
  #publishedStates = 0;
  readonly #deviceStates: TimelineEntry[] = [];
  /** A written frame's pose-only change that waits for the coalescing interval. */
  #heldState: TimelineEntry | null = null;

  private constructor(options: RecordingOptions) {
    this.#options = options;
    this.#limits = {
      maxFileBytes: options.maxFileBytes ?? DEFAULT_RECORDING_LIMITS.maxFileBytes,
      maxDurationMs: options.maxDurationMs ?? DEFAULT_RECORDING_LIMITS.maxDurationMs,
      minFreeBytes: options.minFreeBytes ?? DEFAULT_RECORDING_LIMITS.minFreeBytes,
    };
    this.#clock = options.clock ?? {
      monotonicUs: () => BigInt(Math.round(performance.now() * 1000)),
      epochMs: () => Date.now(),
    };
    this.#maxQueuedBytes = options.maxQueuedBytes ?? 16 * 1024 * 1024;
    this.ready = new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    void this.ready.catch(() => {});
  }

  static async create(options: RecordingOptions): Promise<ScreenRecording> {
    for (const [name, value] of Object.entries({
      maxFileBytes: options.maxFileBytes,
      maxDurationMs: options.maxDurationMs,
      minFreeBytes: options.minFreeBytes,
    })) {
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) ||
          value < (name === "minFreeBytes" ? 0 : 1) ||
          (name === "maxDurationMs" && value > 86_400_000))
      ) {
        throw new Error(`Invalid recording limit ${name}.`);
      }
    }
    for (const [name, { min, max }] of Object.entries(ENCODING_BOUNDS)) {
      const value = options.encoding?.[name as keyof RecordingEncodingRequest];
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) ||
          value < min ||
          value > max ||
          (name === "maxSize" && value > 0 && value < MIN_RECORDING_MAX_SIZE))
      ) {
        throw new Error(`Invalid recording encoding ${name}.`);
      }
    }
    // The caller supplies a fresh session directory. Never overwrite another recording.
    await mkdir(options.directory, { recursive: false });
    const recording = new ScreenRecording(options);
    await recording.#manifest({ status: "waiting" });
    return recording;
  }

  get active(): boolean {
    return this.#status.status === "waiting" || this.#status.status === "recording";
  }

  snapshot(): ScreenRecordingStatus {
    const followsFold = this.#followsFold ? ({ followsFold: true } as const) : {};
    const independent = this.#independent ? ({ independent: true } as const) : {};
    if (this.#status.status === "recording" && this.#first) {
      return {
        status: "recording",
        firstFrameAt: new Date(this.#first.epochMs).toISOString(),
        frames: this.#frames,
        queuedBytes: this.#queuedBytes,
        ...followsFold,
        ...independent,
      };
    }
    if (this.#status.status === "waiting")
      return { status: "waiting", ...followsFold, ...independent };
    if (this.#status.status === "finalizing") return { status: "finalizing", ...independent };
    return { ...this.#status };
  }

  // @ref LLP 0023#recording-source-in-serve-emu — the status says that nothing in the UI ends it
  /**
   * The recording has its own encode from the emulator capture agent, apart from every app and
   * capture generation. Apps then neither feed it nor refuse stream changes for it.
   */
  markIndependent(): void {
    this.#independent = true;
  }

  get independent(): boolean {
    return this.#independent;
  }

  /** The clock that frame timestamps from this host and pose readings use, in microseconds. */
  monotonicUs(): bigint {
    return this.#clock.monotonicUs();
  }

  /**
   * The device shut down or went away: finish at once with what the recording has, so that a
   * later stop request publishes it.
   */
  endWithDevice(): Promise<ScreenRecordingResult> {
    if (this.active) this.#stopReason = "device-ended";
    return this.finish();
  }

  // @ref LLP 0023#recording-source-in-serve-emu — publish valid footage after capture is interrupted
  /** Finish captured footage normally, preserving the existing reason once finalization starts. */
  endWithCaptureInterruption(reason?: string): Promise<ScreenRecordingResult> {
    if (this.active) {
      this.#stopReason = "capture-interrupted";
      this.#interruptionReason = reason;
    }
    return this.finish();
  }

  /**
   * The canvas that every capture generation of this recording encodes a foldable on. The first
   * layout wins, so a restarted capture keeps the recording's frame size.
   */
  foldCanvas(layout: RecordingCanvas): RecordingCanvas {
    this.#foldCanvas ??= layout;
    return this.#foldCanvas;
  }

  /**
   * The capture encodes this recording on the fold canvas and gives each frame its geometry, so
   * the recording survives a fold.
   */
  followFold(): void {
    this.#followsFold = true;
  }

  get followsFold(): boolean {
    return this.#followsFold;
  }

  /**
   * How the device stands from now on. Each field updates the last reading, and an absent field
   * keeps its value. Frames captured from now on show it.
   */
  observePose(update: RecordingPose): void {
    const last = this.#poses.at(-1)?.pose ?? {};
    const pose: RecordingPose = {
      ...((update.hingeAngle ?? last.hingeAngle) !== undefined
        ? { hingeAngle: update.hingeAngle ?? last.hingeAngle }
        : {}),
      ...((update.orientation ?? last.orientation) !== undefined
        ? { orientation: update.orientation ?? last.orientation }
        : {}),
    };
    if (pose.hingeAngle === last.hingeAngle && pose.orientation === last.orientation) return;
    this.#poses.push({ atUs: this.#clock.monotonicUs(), pose });
    if (this.#poses.length > MAX_POSE_HISTORY) this.#poses.shift();
  }

  /**
   * The last reading before a frame was captured. A fold canvas frame's PTS is the host
   * monotonic time at which serve-emu submitted its image, on the same clock as the readings.
   */
  #poseAt(ptsUs: bigint): RecordingPose {
    let index = -1;
    for (let i = this.#poses.length - 1; i >= 0; i--) {
      if (this.#poses[i]!.atUs <= ptsUs) {
        index = i;
        break;
      }
    }
    if (index < 0) return {};
    // Later frames are not older, so earlier readings are no longer needed.
    if (index > 0) this.#poses.splice(0, index);
    return this.#poses[0]!.pose;
  }

  accept(
    packet: VideoPacket,
    size: { width: number; height: number },
    source: ScreenRecordingSource,
    geometry?: RecordingGeometry,
  ): void {
    if (!this.active) return;
    // Frames with a geometry come from the fold canvas and enter the `deviceStates` timeline.
    const state =
      geometry && packet.type === "frame"
        ? {
            ...geometry,
            contentRect: { ...geometry.contentRect },
            ...poseForGeometry(
              geometry,
              this.#poseAt(packet.pts),
              this.#foldCanvas?.displays.closedHinge,
            ),
          }
        : undefined;
    try {
      if (packet.type === "session") {
        if (
          this.#first &&
          (packet.width !== this.#first.width || packet.height !== this.#first.height)
        ) {
          this.fail(new Error("Recording does not support display size changes yet."));
        }
        return;
      }
      const sets = parameterSets(packet.data);
      for (const [previous, next] of [
        [this.#sps, sets.sps],
        [this.#pps, sets.pps],
      ]) {
        if (this.#first && previous && next && !previous.equals(next)) {
          this.fail(new Error("Recording does not support codec configuration changes yet."));
          return;
        }
      }
      this.#sps = sets.sps ?? this.#sps;
      this.#pps = sets.pps ?? this.#pps;
      if (packet.isConfig) return;
      if (!this.#first) {
        if (!packet.isKey || !this.#sps || !this.#pps) return;
        if (this.#sps.length < 4 || size.width <= 0 || size.height <= 0)
          throw new Error("Invalid recording codec configuration.");
        const monotonicUs = this.#clock.monotonicUs();
        // gRPC packets use this process's encoder-submission clock, including idle repeats, and
        // the capture recording source moves the agent's capture times onto that clock.
        const captureDelayMs =
          source === "grpc-screenshot" || source === "capture-recording"
            ? Number(monotonicUs - packet.pts) / 1000
            : 0;
        this.#first = {
          pts: packet.pts,
          monotonicUs: monotonicUs - BigInt(Math.round(captureDelayMs * 1000)),
          epochMs: this.#clock.epochMs() - captureDelayMs,
          ...size,
        };
        const config = Buffer.concat([
          Buffer.from([0, 0, 0, 1]),
          this.#sps,
          Buffer.from([0, 0, 0, 1]),
          this.#pps,
        ]);
        const codec = `avc1.${this.#sps.subarray(1, 4).toString("hex")}`;
        this.#writes = (this.#options.createWriter ?? createMp4Writer)({
          path: join(this.#options.directory, "recording.mp4.partial"),
          codec,
          ...size,
          maxFileBytes: this.#limits.maxFileBytes,
          minFreeBytes: this.#limits.minFreeBytes,
        })
          .then((writer) => {
            this.#writer = writer;
            this.#readyResolve();
          })
          .catch((error) => this.fail(error));
        this.#pending = {
          data: Buffer.concat([config, packet.data]),
          isKey: true,
          timeUs: 0n,
          ...(state ? { state } : {}),
        };
        if (this.#pending.data.length > this.#maxQueuedBytes)
          throw new Error("Recording disk queue exceeded its byte limit.");
        this.#status = {
          status: "recording",
          firstFrameAt: new Date(this.#first.epochMs).toISOString(),
          frames: 0,
          queuedBytes: 0,
        };
        this.#frames = 1;
        // A killed process never reaches finish; this lets the uploader place the partial file.
        void this.#manifest({ status: "recording", ...this.#fileFields() }).catch((error) =>
          this.fail(error),
        );
        this.#durationTimer = setTimeout(
          () => this.#finishAtDurationLimit(),
          this.#limits.maxDurationMs,
        );
        this.#durationTimer.unref();
        return;
      }
      const timeUs = packet.pts - this.#first.pts;
      if (
        timeUs >= BigInt(this.#limits.maxDurationMs) * 1000n ||
        this.#clock.monotonicUs() - this.#first.monotonicUs >=
          BigInt(this.#limits.maxDurationMs) * 1000n
      ) {
        this.#finishAtDurationLimit();
        return;
      }
      if (!this.#pending || timeUs <= this.#pending.timeUs)
        throw new Error("Recording source timestamps stopped increasing.");
      this.#enqueue(this.#pending, timeUs - this.#pending.timeUs);
      this.#throwIfFailed();
      this.#pending = {
        data: Buffer.from(packet.data),
        isKey: packet.isKey,
        timeUs,
        ...(state ? { state } : {}),
      };
      this.#frames++;
      if (this.#queuedBytes + this.#pending.data.length > this.#maxQueuedBytes)
        throw new Error("Recording disk queue exceeded its byte limit.");
    } catch (error) {
      this.fail(error);
    }
  }

  #finishAtDurationLimit(): void {
    if (!this.active) return;
    this.#stopReason = "duration-limit";
    void this.finish().catch(() => {});
  }

  fail(reason: unknown): void {
    if (this.#status.status === "complete" || this.#status.status === "failed") return;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    if (this.#durationTimer) clearTimeout(this.#durationTimer);
    this.#status = { status: "failed", error: error.message };
    this.#pending = null;
    this.#readyReject(error);
    // The manifest does not wait for the writer: a stalled write chain must still leave the failure on disk.
    this.#failureManifest = this.#manifest({
      status: "failed",
      error: error.message,
      ...this.#fileFields(),
    }).catch(() => {});
    // Drain already scheduled writes before closing their file handle.
    this.#failureTask = Promise.allSettled([
      this.#failureManifest,
      this.#writes.then(() => this.#writer?.cancel()),
    ]).then(() => {});
  }

  /**
   * Where the frames are and how to place them, once the first keyframe arrived. A partial file
   * lists only the timeline of the frames that it holds; a complete one lists all of it.
   */
  #fileFields(timeline: "in-file" | "all" = "in-file"): Record<string, unknown> {
    if (!this.#first) return {};
    const states = timeline === "all" ? this.#deviceStates : this.#statesInFile();
    return {
      recording: this.#outputName,
      firstFrameWallClock: { iso8601: new Date(this.#first.epochMs).toISOString() },
      width: this.#first.width,
      height: this.#first.height,
      ...(states.length
        ? {
            deviceStates: states.map(
              ({ timeMs, state }): RecordedDeviceState => ({
                timeMs,
                state: structuredClone(state),
              }),
            ),
          }
        : {}),
    };
  }

  /** The timeline entries whose first frame is in a finished fragment of the file. */
  #statesInFile(): TimelineEntry[] {
    const persistedUntil = this.#writer?.persistedUntil?.() ?? Number.POSITIVE_INFINITY;
    // `timeMs` is rounded and can fall below the boundary of the fragment that holds its frame.
    return this.#deviceStates.filter((entry) => entry.atSeconds < persistedUntil);
  }

  /** Rewrites the partial manifest when more of the timeline reached the file. */
  #publishStates(): void {
    if (this.#status.status !== "recording") return;
    const count = this.#statesInFile().length;
    if (count <= this.#publishedStates) return;
    this.#publishedStates = count;
    // A killed process leaves the timeline of the frames in the partial file.
    void this.#manifest({ status: "recording", ...this.#fileFields() }).catch((error) =>
      this.fail(error),
    );
  }

  // @ref LLP 0018#device-state-timeline — the timeline follows serve-sim's recording manifest
  /** Adds a written frame's state to the timeline: a layout change at once, a hinge change coalesced. */
  #recordState(timeUs: bigint, state: RecordingDeviceState): void {
    const written = {
      timeMs: Math.round(Number(timeUs) / 1000),
      atSeconds: Number(timeUs) / 1e6,
      state,
    };
    const last = this.#deviceStates.at(-1);
    if (!last) {
      this.#commitState({ ...written, timeMs: 0 });
      return;
    }
    if (sameState(last.state, state)) {
      this.#heldState = null;
      return;
    }
    if (sameLayout(last.state, state) && written.timeMs - last.timeMs < POSE_COALESCE_MS) {
      this.#heldState = written;
      return;
    }
    this.#commitState(written);
  }

  #commitState(entry: TimelineEntry): void {
    this.#heldState = null;
    this.#deviceStates.push(entry);
  }

  finish(): Promise<ScreenRecordingResult> {
    if (this.#finishTask) return this.#finishTask;
    if (this.#durationTimer) clearTimeout(this.#durationTimer);
    this.#finishTask = this.#finish();
    return this.#finishTask;
  }

  async #finish(): Promise<ScreenRecordingResult> {
    if (!this.#first || !this.#pending || this.#status.status === "failed") {
      const error = new Error(
        this.#status.status === "failed"
          ? this.#status.error
          : "Recording received no decodable frame.",
      );
      this.fail(error);
      await this.#awaitFailureRecorded();
      throw error;
    }
    const first = this.#first;
    const elapsedUs = this.#clock.monotonicUs() - first.monotonicUs;
    const durationUs =
      this.#stopReason === "duration-limit"
        ? BigInt(this.#limits.maxDurationMs) * 1000n
        : elapsedUs;
    this.#enqueue(
      this.#pending,
      durationUs > this.#pending.timeUs ? durationUs - this.#pending.timeUs : 1n,
    );
    this.#pending = null;
    const timeoutMs = this.#options.finalizeTimeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Recording finalization exceeded ${timeoutMs} ms.`)),
        timeoutMs,
      );
      timer.unref();
    });
    try {
      this.#throwIfFailed();
      this.#status = { status: "finalizing" };
      return await Promise.race([this.#finalize(durationUs), deadline]);
    } catch (error) {
      this.fail(error);
      await this.#awaitFailureRecorded();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A stalled writer never drains; wait for the failure manifest only, and not past a bound. */
  async #awaitFailureRecorded(): Promise<void> {
    await Promise.race([
      this.#failureManifest,
      new Promise((resolve) => setTimeout(resolve, 5_000).unref()),
    ]);
  }

  async #finalize(durationUs: bigint): Promise<ScreenRecordingResult> {
    await this.#writes;
    this.#throwIfFailed();
    if (!this.#writer) throw new Error("Recording writer did not start.");
    await this.#writer.finish();
    this.#throwIfFailed();
    await rename(
      join(this.#options.directory, "recording.mp4.partial"),
      join(this.#options.directory, "recording.mp4"),
    );
    this.#outputName = "recording.mp4";
    this.#throwIfFailed();
    // The final written state stays, even inside the coalescing interval.
    if (this.#heldState) this.#deviceStates.push(this.#heldState);
    this.#heldState = null;
    const { udid, deviceName, runtimeDisplayName, directory } = this.#options;
    const result = { udid, deviceName, runtimeDisplayName, directory };
    await this.#manifest({
      status: "complete",
      ...this.#fileFields("all"),
      durationSeconds: Number(durationUs) / 1e6,
      stopReason: this.#stopReason,
      ...(this.#interruptionReason ? { interruptionReason: this.#interruptionReason } : {}),
      frames: this.#frames,
    });
    this.#throwIfFailed();
    this.#status = { status: "complete" };
    return result;
  }

  #hasFailed(): boolean {
    return this.#status.status === "failed";
  }

  #throwIfFailed(): void {
    if (this.#status.status === "failed") throw new Error(this.#status.error);
  }

  #enqueue(sample: Sample, durationUs: bigint): void {
    if (this.#queuedBytes + sample.data.length > this.#maxQueuedBytes) {
      this.fail(new Error("Recording disk queue exceeded its byte limit."));
      return;
    }
    this.#queuedBytes += sample.data.length;
    this.#writes = this.#writes
      .then(async () => {
        if (this.#status.status === "failed") return;
        if (!this.#writer) throw new Error("Recording writer did not start.");
        await this.#writer.add({
          data: sample.data,
          isKey: sample.isKey,
          timestamp: Number(sample.timeUs) / 1e6,
          duration: Number(durationUs) / 1e6,
        });
        // Only a written frame enters the timeline. The write can outlast a failure.
        if (sample.state && !this.#hasFailed()) {
          this.#recordState(sample.timeUs, sample.state);
        }
        if (this.#deviceStates.length) this.#publishStates();
        this.#readyResolve();
      })
      .catch((error) => this.fail(error))
      .finally(() => {
        this.#queuedBytes -= sample.data.length;
      });
  }

  #manifest(fields: Record<string, unknown>): Promise<void> {
    const task = this.#manifestWrites.then(async () => {
      const { udid, deviceName, runtimeDisplayName } = this.#options;
      const path = join(this.#options.directory, "session.json");
      await writeFile(
        `${path}.partial`,
        JSON.stringify({ version: 1, udid, deviceName, runtimeDisplayName, ...fields }, null, 2),
      );
      await rename(`${path}.partial`, path);
    });
    this.#manifestWrites = task.catch(() => {});
    return task;
  }
}
