import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import type { ExecResult } from "../src/exec.ts";
import {
  createLibopusProbe,
  OggOpusPacketReader,
  OPUS_FRAME_BYTES,
  OpusEncoder,
  opusEncoderArgs,
  supportsLibopus,
} from "../src/opus-encoder.ts";
import { dominantFrequency, stereoChannel } from "./fixtures/audio.ts";
import { decodeOggOpus, oggOpusFile, oggPage, sineFrames } from "./fixtures/opus.ts";

const OPUS_HEAD = Buffer.concat([Buffer.from("OpusHead", "latin1"), Buffer.alloc(11)]);
const OPUS_TAGS = Buffer.concat([Buffer.from("OpusTags", "latin1"), Buffer.alloc(8)]);

describe("OggOpusPacketReader", () => {
  test("returns audio packets and skips the OpusHead and OpusTags packets", () => {
    const reader = new OggOpusPacketReader();
    const stream = Buffer.concat([
      oggPage([OPUS_HEAD]),
      oggPage([OPUS_TAGS]),
      oggPage([Buffer.from([1, 2, 3])]),
      oggPage([Buffer.from([4]), Buffer.from([5, 6])]),
    ]);
    expect(reader.push(stream)).toEqual([
      Buffer.from([1, 2, 3]),
      Buffer.from([4]),
      Buffer.from([5, 6]),
    ]);
  });

  test("joins a packet that spans pages and chunks split at any byte", () => {
    const large = Buffer.alloc(600, 7);
    const pages = Buffer.concat([
      oggPage([large.subarray(0, 510)], { continued: true }),
      oggPage([large.subarray(510)]),
      oggPage([Buffer.from([9])]),
    ]);
    const reader = new OggOpusPacketReader();
    const packets: Buffer[] = [];
    for (const byte of pages) packets.push(...reader.push(Buffer.from([byte])));
    expect(packets).toEqual([large, Buffer.from([9])]);
  });

  test("rejects bytes that are not an Ogg page", () => {
    expect(() => new OggOpusPacketReader().push(Buffer.alloc(40, 1))).toThrow("not an Ogg page");
  });

  test("rejects a packet that grows past the bound", () => {
    const reader = new OggOpusPacketReader();
    const segment = Buffer.alloc(255 * 255, 1);
    expect(() => {
      for (let page = 0; page < 3; page++) {
        reader.push(oggPage([segment], { continued: true }));
      }
    }).toThrow("Opus packet exceeds");
  });
});

describe("opusEncoderArgs", () => {
  test("encodes 48 kHz stereo s16le to 20 ms libopus packets with a page per packet", () => {
    const args = opusEncoderArgs().join(" ");
    expect(args).toContain("-probesize 32 -f s16le -ar 48000 -ac 2 -i pipe:0");
    expect(args).toContain("-c:a libopus");
    expect(args).toContain("-frame_duration 20");
    expect(args).toContain("-page_duration 20000");
    expect(args).not.toContain("dtx");
  });
});

function execResult(stdout: string, status: number | null = 0): ExecResult<string> {
  return { status, signal: null, stdout, stderr: "", timedOut: false, error: null };
}

describe("createLibopusProbe", () => {
  test("finds the libopus encoder line, and caches the answer per binary", async () => {
    let runs = 0;
    const probe = createLibopusProbe({
      resolveBinary: () => "ffmpeg-test",
      runExec: async () => {
        runs++;
        return execResult(" V....D libx264  H.264\n A....D libopus  libopus Opus (codec opus)\n");
      },
    });
    expect(await probe()).toBe(true);
    expect(await probe()).toBe(true);
    expect(runs).toBe(1);
  });

  test("answers false for an ffmpeg without libopus, or the built-in opus encoder only", async () => {
    const probe = createLibopusProbe({
      resolveBinary: () => "ffmpeg-test",
      runExec: async () => execResult(" A..X.D opus  Opus\n A....D aac  AAC\n"),
    });
    expect(await probe()).toBe(false);
  });

  test("does not cache a probe that failed to run", async () => {
    // No exit status (a signal), then a non-zero exit (a loader error), then a good run.
    let runs = 0;
    const probe = createLibopusProbe({
      resolveBinary: () => "ffmpeg-test",
      runExec: async () => {
        runs++;
        if (runs === 1) return execResult("", null);
        if (runs === 2) return execResult(" A....D libopus  libopus\n", 127);
        return execResult(" A....D libopus  libopus\n");
      },
    });
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(true);
    expect(runs).toBe(3);
  });
});

type FakeProcess = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: string | null;
  kills: string[];
  kill(signal: string): boolean;
};

/** A fake ffmpeg. By default it exits when its stdin ends; `ignore` lists what it does not obey. */
function fakeSpawn(ignore: ("stdin end" | "SIGTERM")[] = []): {
  spawnProcess: typeof spawn;
  proc: FakeProcess;
} {
  const exit = (code: number | null, signal: string | null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = signal;
    proc.emit("close", code, signal);
  };
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough({ highWaterMark: OPUS_FRAME_BYTES }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kills: [] as string[],
    kill(signal: string) {
      proc.kills.push(signal);
      if (!ignore.includes(signal as "SIGTERM")) exit(null, signal);
      return true;
    },
  }) as FakeProcess;
  proc.stdin.on("finish", () => {
    if (!ignore.includes("stdin end")) exit(0, null);
  });
  return { spawnProcess: (() => proc) as unknown as typeof spawn, proc };
}

describe("OpusEncoder process", () => {
  test("rejects a frame of the wrong size", async () => {
    const { spawnProcess } = fakeSpawn();
    const encoder = new OpusEncoder({ onPacket: () => {}, onExit: () => {}, spawnProcess });
    expect(() => encoder.write(Buffer.alloc(100))).toThrow(RangeError);
    await encoder.close();
  });

  test("drops frames while ffmpeg has not read the last write, and resumes after drain", async () => {
    const { spawnProcess, proc } = fakeSpawn();
    const encoder = new OpusEncoder({ onPacket: () => {}, onExit: () => {}, spawnProcess });
    // The fake stdin buffers one frame; nothing reads it yet.
    expect(encoder.write(Buffer.alloc(OPUS_FRAME_BYTES))).toBe(true);
    expect(encoder.write(Buffer.alloc(OPUS_FRAME_BYTES))).toBe(false);
    proc.stdin.read();
    await Bun.sleep(0);
    expect(encoder.write(Buffer.alloc(OPUS_FRAME_BYTES))).toBe(true);
    // Read the last frame, so stdin can finish and the fake ffmpeg exits without SIGTERM.
    proc.stdin.read();
    await encoder.close();
    expect(proc.kills).toEqual([]);
  });

  test("refuses frames while ffmpeg holds 150 before its first packet, and 30 after it", async () => {
    const { spawnProcess, proc } = fakeSpawn();
    const encoder = new OpusEncoder({ onPacket: () => {}, onExit: () => {}, spawnProcess });
    proc.stdin.write = () => true; // A pipe that does not push back, as Bun's for 2.8 s.
    const frame = () => encoder.write(Buffer.alloc(OPUS_FRAME_BYTES));
    const write = (count: number) => Array.from({ length: count }).filter(frame).length;
    const packets = (count: number) => {
      for (let n = 0; n < count; n++) proc.stdout.emit("data", oggPage([Buffer.from([1])]));
    };
    expect(write(160)).toBe(150); // While ffmpeg starts, it may hold more.
    packets(121);
    expect(write(5)).toBe(1); // 29 held: 1 more fits.
    packets(20);
    expect(write(25)).toBe(20); // 10 held: 20 more fit.
    await encoder.close();
  });

  test("delivers no packet after a listener closes the encoder", async () => {
    const { spawnProcess, proc } = fakeSpawn();
    const packets: Buffer[] = [];
    const encoder: OpusEncoder = new OpusEncoder({
      onPacket: (packet) => {
        packets.push(packet);
        void encoder.close();
      },
      onExit: () => {},
      spawnProcess,
    });
    // One read that holds two pages.
    proc.stdout.emit(
      "data",
      Buffer.concat([oggPage([Buffer.from([1])]), oggPage([Buffer.from([2])])]),
    );
    expect(packets).toEqual([Buffer.from([1])]);
    await encoder.close();
  });

  test("survives repeated stream errors, reports one, and stops ffmpeg", async () => {
    const { spawnProcess, proc } = fakeSpawn();
    const reasons: string[] = [];
    new OpusEncoder({ onPacket: () => {}, onExit: (reason) => reasons.push(reason), spawnProcess });
    proc.stdin.emit("error", new Error("EPIPE"));
    proc.stdin.emit("error", new Error("EPIPE"));
    proc.stdout.emit("error", new Error("closed"));
    proc.stderr.emit("error", new Error("closed"));
    expect(reasons).toEqual(["ffmpeg stdin failed: EPIPE"]);
    // The failed encoder ends ffmpeg's input without a close() from the caller.
    await Bun.sleep(0);
    expect(proc.exitCode).toBe(0);
  });

  test("reports an unexpected exit once, with the stderr tail", () => {
    const { spawnProcess, proc } = fakeSpawn();
    const reasons: string[] = [];
    new OpusEncoder({ onPacket: () => {}, onExit: (reason) => reasons.push(reason), spawnProcess });
    proc.stderr.emit("data", Buffer.from("Unknown encoder 'libopus'\n"));
    proc.exitCode = 1;
    proc.emit("close", 1, null);
    proc.emit("close", 1, null);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("ffmpeg exited with code 1");
    expect(reasons[0]).toContain("Unknown encoder 'libopus'");
  });

  test("reports bad output and does not deliver packets after it", () => {
    const { spawnProcess, proc } = fakeSpawn();
    const reasons: string[] = [];
    const packets: Buffer[] = [];
    new OpusEncoder({
      onPacket: (packet) => packets.push(packet),
      onExit: (reason) => reasons.push(reason),
      spawnProcess,
    });
    proc.stdout.emit("data", Buffer.alloc(40, 1));
    proc.stdout.emit("data", oggPage([Buffer.from([1])]));
    expect(reasons).toEqual(["Opus encoder output is not an Ogg page"]);
    expect(packets).toEqual([]);
  });

  test("close escalates to SIGTERM when ffmpeg does not exit after stdin ends", async () => {
    const { spawnProcess, proc } = fakeSpawn(["stdin end"]);
    const reasons: string[] = [];
    const encoder = new OpusEncoder({
      onPacket: () => {},
      onExit: (reason) => reasons.push(reason),
      spawnProcess,
    });
    await encoder.close();
    expect(proc.kills).toEqual(["SIGTERM"]);
    expect(reasons).toEqual([]);
  });

  test("close escalates to SIGKILL when ffmpeg ignores SIGTERM", async () => {
    const { spawnProcess, proc } = fakeSpawn(["stdin end", "SIGTERM"]);
    const encoder = new OpusEncoder({ onPacket: () => {}, onExit: () => {}, spawnProcess });
    await encoder.close();
    expect(proc.kills).toEqual(["SIGTERM", "SIGKILL"]);
  }, 5_000);
});

const ffmpegHasLibopus = await supportsLibopus();

/** Encodes frames with the real ffmpeg. Stops early, and always closes, when ffmpeg fails. */
async function encodeWithFfmpeg(
  frames: Buffer[],
): Promise<{ packets: Buffer[]; reasons: string[] }> {
  const packets: Buffer[] = [];
  const reasons: string[] = [];
  const encoder = new OpusEncoder({
    onPacket: (packet) => packets.push(packet),
    onExit: (reason) => reasons.push(reason),
  });
  try {
    for (const frame of frames) {
      while (!encoder.write(frame)) {
        if (reasons.length) return { packets, reasons };
        await Bun.sleep(1);
      }
    }
    // Packets start within about 100 ms (`-probesize 32`); the deadline is for slow CI hosts.
    // libopus holds back its lookahead until more input or the end of the stream.
    const deadline = Date.now() + 5_000;
    while (packets.length < frames.length - 5 && !reasons.length && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    return { packets, reasons };
  } finally {
    await encoder.close();
  }
}

describe("OpusEncoder with ffmpeg", () => {
  // Needs ffmpeg with libopus; the Android audio output EAS workflow installs it and runs this.
  test.skipIf(!ffmpegHasLibopus)(
    "encodes 20 ms frames to packets that decode to the same tone on each channel",
    async () => {
      const { packets, reasons } = await encodeWithFfmpeg(sineFrames(440, 50, 0.5, 1_000));
      expect(reasons).toEqual([]);
      expect(packets.length).toBeGreaterThanOrEqual(45);
      // No downmix: each channel keeps its own tone (LLP 0032, stereo from capture to playback).
      const samples = decodeOggOpus(oggOpusFile(packets), 2);
      const [left, right] = [stereoChannel(samples, 0), stereoChannel(samples, 1)];
      expect(dominantFrequency(left.subarray(4_800, 4_800 + 19_200))).toBe(440);
      expect(dominantFrequency(right.subarray(4_800, 4_800 + 19_200))).toBe(1_000);
    },
    15_000,
  );

  test.skipIf(!ffmpegHasLibopus)(
    "encodes a packet for every frame of silence (no DTX)",
    async () => {
      const silence = Array.from({ length: 50 }, () => Buffer.alloc(OPUS_FRAME_BYTES));
      const { packets, reasons } = await encodeWithFfmpeg(silence);
      expect(reasons).toEqual([]);
      expect(packets.length).toBeGreaterThanOrEqual(45);
      // DTX would send nothing, or 1-2 byte packets, for most frames of silence.
      expect(packets.every((packet) => packet.length >= 3)).toBe(true);
    },
    15_000,
  );
});
