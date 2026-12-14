import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execText } from "./exec.ts";
import { resolveFfmpeg, type FfmpegAvailabilityProbeOptions } from "./h264-encoder.ts";

/** Opus on WebRTC always uses a 48 kHz RTP clock. serve-emu sends stereo. */
export const OPUS_SAMPLE_RATE = 48_000;
export const OPUS_CHANNELS = 2;
/** 20 ms frames: the WebRTC default packet time. */
export const OPUS_FRAME_SAMPLES = 960;
export const OPUS_FRAME_MS = 20;
/** One 20 ms frame of 48 kHz stereo signed 16-bit little-endian PCM. */
export const OPUS_FRAME_BYTES = OPUS_FRAME_SAMPLES * OPUS_CHANNELS * 2;

const OPUS_BITRATE = "96k";
/** A 20 ms Opus packet is at most 1275 bytes per frame; anything near this bound is corrupt. */
const MAX_OPUS_PACKET_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BYTES = 8 * 1024 * 1024;
const PROCESS_GRACE_MS = 500;
const PROCESS_TERM_MS = 1_000;
/**
 * Frames ffmpeg may hold, once it sends packets, before `write()` refuses: it holds about 5, and a
 * caller can write 20 at once after an event-loop block. Bun's child stdin takes about 2.8 s of
 * PCM before `write()` returns false, so the pipe alone shows a stuck ffmpeg late. Before its first
 * packet, ffmpeg starts up: 3 s bounds one that reads its input but never writes.
 */
const MAX_FRAMES_IN_FLIGHT = 30;
const MAX_FRAMES_BEFORE_FIRST_PACKET = 150;

// @ref-pending LLP 0032#android-audio-track — host Opus encode; ffmpeg has libopus on macOS and EAS Linux
/**
 * ffmpeg reads raw PCM on stdin and writes Ogg Opus on stdout, one 20 ms packet per page.
 * libopus does not use DTX unless asked, so silence still produces a packet every 20 ms.
 * `-probesize 32` stops ffmpeg from reading about 1.2 s of input before it starts (seen with
 * ffmpeg 4.4 on Ubuntu 22.04; ffmpeg 9.1 starts at once either way).
 */
export function opusEncoderArgs(): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-fflags",
    "nobuffer",
    "-probesize",
    "32",
    "-f",
    "s16le",
    "-ar",
    String(OPUS_SAMPLE_RATE),
    "-ac",
    String(OPUS_CHANNELS),
    "-i",
    "pipe:0",
    "-c:a",
    "libopus",
    "-application",
    "lowdelay",
    "-frame_duration",
    String(OPUS_FRAME_MS),
    "-b:a",
    OPUS_BITRATE,
    "-f",
    "ogg",
    "-flush_packets",
    "1",
    // Microseconds: flush a page for every packet instead of buffering up to a second.
    "-page_duration",
    String(OPUS_FRAME_MS * 1000),
    "pipe:1",
  ];
}

function isOpusHeader(packet: Buffer): boolean {
  if (packet.length < 8) return false;
  const magic = packet.toString("latin1", 0, 8);
  return magic === "OpusHead" || magic === "OpusTags";
}

/** Splits an Ogg Opus byte stream into Opus packets, without the two header packets. */
export class OggOpusPacketReader {
  #buffer: Buffer = Buffer.alloc(0);
  #partial: Buffer[] = [];
  #partialBytes = 0;

  /** Returns the packets that `chunk` completes. Throws when the stream is not valid Ogg. */
  push(chunk: Buffer): Buffer[] {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    const packets: Buffer[] = [];
    for (;;) {
      if (this.#buffer.length < 27) break;
      if (this.#buffer.toString("latin1", 0, 4) !== "OggS" || this.#buffer[4] !== 0) {
        throw new Error("Opus encoder output is not an Ogg page");
      }
      const segmentCount = this.#buffer[26]!;
      const headerBytes = 27 + segmentCount;
      if (this.#buffer.length < headerBytes) break;
      let bodyBytes = 0;
      for (let index = 0; index < segmentCount; index++) bodyBytes += this.#buffer[27 + index]!;
      if (this.#buffer.length < headerBytes + bodyBytes) break;

      let offset = headerBytes;
      for (let index = 0; index < segmentCount; index++) {
        const size = this.#buffer[27 + index]!;
        this.#partial.push(this.#buffer.subarray(offset, offset + size));
        this.#partialBytes += size;
        offset += size;
        if (this.#partialBytes > MAX_OPUS_PACKET_BYTES) {
          throw new Error(`Opus packet exceeds ${MAX_OPUS_PACKET_BYTES} bytes`);
        }
        // A segment shorter than 255 bytes ends the packet; 255 continues it.
        if (size < 255) {
          const packet = Buffer.concat(this.#partial, this.#partialBytes);
          this.#partial = [];
          this.#partialBytes = 0;
          if (packet.length && !isOpusHeader(packet)) packets.push(packet);
        }
      }
      // Copy the rest, so a kept tail does not pin the whole chunk.
      this.#buffer = Buffer.from(this.#buffer.subarray(headerBytes + bodyBytes));
    }
    // No separate bound on #buffer: the loop consumes every complete page, and one Ogg page is at
    // most 27 + 255 + 255 * 255 bytes.
    return packets;
  }
}

export type OpusEncoderOptions = {
  /** Called with each 20 ms Opus packet, in order. */
  onPacket: (packet: Buffer) => void;
  /** Called once when ffmpeg or its output fails before {@link OpusEncoder.close}. */
  onExit: (reason: string) => void;
  spawnProcess?: typeof spawn;
};

/** Encodes 20 ms PCM frames to Opus packets with an ffmpeg child process. */
export class OpusEncoder {
  readonly #options: OpusEncoderOptions;
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #reader = new OggOpusPacketReader();
  readonly #processDone: Promise<void>;
  #resolveProcessDone!: () => void;
  #stderr = "";
  #closed = false;
  #failed = false;
  #waitingForDrain = false;
  #framesIn = 0;
  #packetsOut = 0;
  #closeTask: Promise<void> | null = null;

  constructor(options: OpusEncoderOptions) {
    this.#options = options;
    this.#processDone = new Promise((resolve) => {
      this.#resolveProcessDone = resolve;
    });
    const spawnProcess = options.spawnProcess ?? spawn;
    this.#proc = spawnProcess(resolveFfmpeg(), opusEncoderArgs(), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#proc.stdout.on("data", (chunk: Buffer) => this.#append(chunk));
    // `on`, not `once`: a second stream error must not be an unhandled 'error' event.
    this.#proc.stdout.on("error", (error) => this.#fail(`ffmpeg stdout failed: ${error.message}`));
    this.#proc.stderr.on("data", (chunk: Buffer) => {
      // Keep only a short tail for the failure message.
      this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-2_000);
    });
    this.#proc.stderr.on("error", () => {});
    this.#proc.stdin.on("error", (error) => this.#fail(`ffmpeg stdin failed: ${error.message}`));
    this.#proc.stdin.on("drain", () => {
      this.#waitingForDrain = false;
    });
    this.#proc.on("error", (error) => {
      this.#fail(`ffmpeg failed to start: ${error.message}`);
      this.#resolveProcessDone();
    });
    this.#proc.once("close", (code, signal) => {
      const stderr = this.#stderr.trim();
      this.#fail(
        `ffmpeg exited with code ${code ?? "null"} signal ${signal ?? "null"}${stderr ? `: ${stderr}` : ""}`,
      );
      this.#resolveProcessDone();
    });
  }

  /**
   * Writes one 20 ms frame. Returns false, and drops the frame, while ffmpeg has not read the
   * previous input or holds too many frames, or after the encoder stopped.
   */
  write(frame: Buffer): boolean {
    if (frame.length !== OPUS_FRAME_BYTES) {
      throw new RangeError(`an Opus input frame must be ${OPUS_FRAME_BYTES} bytes`);
    }
    if (this.#closed || this.#failed || this.#waitingForDrain || !this.#proc.stdin.writable) {
      return false;
    }
    const limit = this.#packetsOut ? MAX_FRAMES_IN_FLIGHT : MAX_FRAMES_BEFORE_FIRST_PACKET;
    if (this.#framesIn - this.#packetsOut >= limit) return false;
    try {
      this.#waitingForDrain = !this.#proc.stdin.write(frame);
      this.#framesIn++;
      return true;
    } catch (error) {
      this.#fail(`ffmpeg input write failed: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /** Stops ffmpeg. Idempotent; escalates to SIGKILL so that shutdown never hangs. */
  close(): Promise<void> {
    this.#closed = true;
    this.#closeTask ??= this.#shutdown();
    return this.#closeTask;
  }

  #append(chunk: Buffer): void {
    if (this.#closed || this.#failed) return;
    let packets: Buffer[];
    try {
      packets = this.#reader.push(chunk);
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error));
      return;
    }
    for (const packet of packets) {
      // onPacket may close the encoder; deliver nothing after that.
      if (this.#closed || this.#failed) break;
      this.#packetsOut++;
      this.#options.onPacket(packet);
    }
  }

  #fail(reason: string): void {
    if (this.#closed || this.#failed) return;
    this.#failed = true;
    try {
      this.#options.onExit(reason);
    } catch {}
    // Stop ffmpeg also when the caller does not close a failed encoder.
    void this.close();
  }

  async #shutdown(): Promise<void> {
    if (this.#proc.exitCode !== null || this.#proc.signalCode !== null) {
      // Exited; 'close' follows when its pipes close.
      await this.#processDone;
      return;
    }
    try {
      this.#proc.stdin.end();
    } catch {}
    for (const [signal, waitMs] of [
      [null, PROCESS_GRACE_MS],
      ["SIGTERM", PROCESS_TERM_MS],
      ["SIGKILL", PROCESS_TERM_MS],
    ] as const) {
      if (signal) {
        try {
          this.#proc.kill(signal);
        } catch {}
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exited = await Promise.race([
        this.#processDone.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), waitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (exited) return;
    }
  }
}

/** Checks whether ffmpeg has libopus. It caches the answer per binary, not a probe that failed. */
export function createLibopusProbe(
  options: FfmpegAvailabilityProbeOptions = {},
): (signal?: AbortSignal) => Promise<boolean> {
  const resolveBinary = options.resolveBinary ?? resolveFfmpeg;
  const runExec = options.runExec ?? execText;
  const answers = new Map<string, boolean>();
  return async (signal?: AbortSignal): Promise<boolean> => {
    const binary = resolveBinary();
    const known = answers.get(binary);
    if (known !== undefined) return known;
    const result = await runExec(binary, ["-hide_banner", "-encoders"], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BYTES,
      signal,
      lane: "background",
    });
    // `ffmpeg -encoders` exits 0 when it runs. Any other exit (a loader error, or a wrapper
    // script before ffmpeg is installed) is a probe that failed to run.
    if (result.error || result.timedOut || result.status !== 0) return false;
    // A line such as " A....D libopus    libopus Opus (codec opus)".
    const available = /^\s*A\S*\s+libopus\s/m.test(result.stdout);
    answers.set(binary, available);
    return available;
  };
}

export const supportsLibopus = createLibopusProbe();
