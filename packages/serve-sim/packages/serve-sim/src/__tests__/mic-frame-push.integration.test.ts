import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { spawn, type ChildProcess } from "child_process";
import { rmSync, statSync } from "fs";
import net from "net";
import { join } from "path";

import {
  applyMicActionResult,
  claimMicAudioStream,
  closeMicAudioStreams,
  micAudioStreamLost,
  ownsMicAudioStream,
  writeMicAudio,
} from "../capabilities/mic/frames";
import { micHelperSocketFile, sendMicHelperCommand } from "../capabilities/mic/helper";
import { micActionResultForPreview } from "../capabilities/mic/preview";

const HELPER_PATH = join(import.meta.dir, "../../dist/simmic/serve-sim-mic-helper");

const SIMMIC_SAMPLE_RATE = 48_000;
const SIMMIC_CHANNELS = 2;
const SIMMIC_CAPACITY_FRAMES = 48_000;
const SIMMIC_SAMPLES_OFFSET = 256;
const SIMMIC_SHM_SIZE =
  SIMMIC_SAMPLES_OFFSET + SIMMIC_CAPACITY_FRAMES * SIMMIC_CHANNELS * Int16Array.BYTES_PER_ELEMENT;

const O_RDONLY = 0;
const PROT_READ = 1;
const MAP_SHARED = 1;

function helperReady(): boolean {
  try {
    return statSync(HELPER_PATH).isFile();
  } catch {
    return false;
  }
}

const shouldRun = process.platform === "darwin" && helperReady();

interface ShmReader {
  readHeader(): {
    active: number;
    sourceKind: number;
    writeFrame: bigint;
  };
  readRingFrames(startFrame: bigint, count: number): Int16Array;
  close(): void;
}

async function openShmReader(name: string): Promise<ShmReader> {
  const { dlopen, FFIType, toArrayBuffer } = await import("bun:ffi");
  const handle = dlopen("libSystem.dylib", {
    shm_open: { args: [FFIType.cstring, FFIType.i32, FFIType.u16], returns: FFIType.i32 },
    mmap: {
      args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64],
      returns: FFIType.ptr,
    },
    munmap: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  const fd = Number(handle.symbols.shm_open(Buffer.from(`${name}\0`) as never, O_RDONLY, 0));
  if (fd < 0) throw new Error(`shm_open(${name}) failed`);
  const ptr = handle.symbols.mmap(
    null as never,
    BigInt(SIMMIC_SHM_SIZE) as never,
    PROT_READ,
    MAP_SHARED,
    fd,
    0n as never,
  );
  const buffer = toArrayBuffer(ptr as never, 0, SIMMIC_SHM_SIZE);
  const view = new DataView(buffer);
  const ring = new Int16Array(
    buffer,
    SIMMIC_SAMPLES_OFFSET,
    SIMMIC_CAPACITY_FRAMES * SIMMIC_CHANNELS,
  );
  handle.symbols.close(fd);
  return {
    readHeader: () => ({
      active: view.getUint32(24, true),
      sourceKind: view.getUint32(28, true),
      writeFrame: view.getBigUint64(64, true),
    }),
    readRingFrames: (startFrame, count) => {
      const out = new Int16Array(count * SIMMIC_CHANNELS);
      for (let i = 0; i < count; i++) {
        const slot = Number((startFrame + BigInt(i)) % BigInt(SIMMIC_CAPACITY_FRAMES));
        out[i * 2] = ring[slot * 2] ?? 0;
        out[i * 2 + 1] = ring[slot * 2 + 1] ?? 0;
      }
      return out;
    },
    close: () => {
      handle.symbols.munmap(ptr as never, BigInt(SIMMIC_SHM_SIZE) as never);
      handle.close();
    },
  };
}

function makeMonoSinePcm(sampleRate: number, freqHz: number, durationSec: number): Buffer {
  const frames = Math.round(sampleRate * durationSec);
  const buf = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.5 * 32767);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  budgetMs: number,
  intervalMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(intervalMs);
  }
  return false;
}

const describeIf = shouldRun ? describe : describe.skip;

describeIf("mic-frames pushed audio integration with SimMicHelper", () => {
  const udid = randomUUID().toUpperCase();
  const tag = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-10);
  const shmName = `/ssmic-psh-${tag}`;
  const socketPath = micHelperSocketFile(udid);
  const owner = Symbol("mic-integration-owner");
  let helper: ChildProcess | null = null;
  let helperStderr = "";
  let shm: ShmReader | null = null;

  async function startHelper(): Promise<void> {
    helperStderr = "";
    const proc = spawn(
      HELPER_PATH,
      ["--shm", shmName, "--socket", socketPath, "--source", "stream"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    helper = proc;
    proc.stderr?.on("data", (chunk: Buffer) => {
      helperStderr += chunk.toString("utf8");
    });
    // The socket file of a helper that just stopped can still be there: wait for an answer.
    const answers = await waitFor(async () => {
      try {
        return (await sendMicHelperCommand(udid, { action: "status" })).pid === proc.pid;
      } catch {
        return false;
      }
    }, 5000);
    if (!answers) {
      throw new Error(
        `SimMicHelper never answered on ${socketPath}\nstderr:\n${helperStderr.slice(0, 800)}`,
      );
    }
  }

  async function stopHelper(): Promise<void> {
    const proc = helper;
    helper = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    try {
      proc.kill("SIGTERM");
    } catch {}
    const clean = await Promise.race([exited.then(() => true), Bun.sleep(1500).then(() => false)]);
    if (!clean && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      await exited;
    }
  }

  /** The result of a `mic.switch` to the stream as `runHostActionAsync` returns it. */
  const switchResult = (stdout: string) =>
    micActionResultForPreview(
      "mic.switch",
      { udid, source: "stream" },
      { stdout, stderr: "", exitCode: 0 },
    );

  /** Selects the stream as a client does, and returns the token of that selection. */
  async function selectStream(): Promise<string> {
    const reply = await sendMicHelperCommand(udid, { action: "switch", source: "stream" });
    expect(reply.ok).toBe(true);
    expect(reply.streamSelection).toMatch(/^[0-9a-f]{16}-[1-9][0-9]*$/);
    expect(reply.streamSelection).toBe(
      `${reply.helperInstance}-${reply.streamSelection!.split("-")[1]}`,
    );
    return reply.streamSelection!;
  }

  /** Sends chunks until the helper refused the claim, as a viewer that keeps sending. */
  async function pushUntilLost(sender: symbol): Promise<boolean> {
    const chunk = makeMonoSinePcm(48_000, 1000, 0.02);
    return waitFor(() => {
      writeMicAudio(udid, 48_000, chunk, sender);
      return micAudioStreamLost(udid);
    }, 2000);
  }

  /** An audio connection of another process, such as the relay of a second Hub. */
  async function rawAudioClient(selection: string): Promise<{
    socket: net.Socket;
    reply: Record<string, unknown>;
    closed: () => boolean;
  }> {
    const socket = net.createConnection(socketPath);
    let closed = false;
    socket.on("close", () => {
      closed = true;
    });
    socket.on("error", () => {});
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      let text = "";
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        const newline = text.indexOf("\n");
        if (newline >= 0) resolve(JSON.parse(text.slice(0, newline)) as Record<string, unknown>);
      });
      socket.once("close", () => reject(new Error("the helper closed the audio connection")));
      socket.write(
        `${JSON.stringify({ action: "audio", sampleRate: 48_000, channels: 1, selection })}\n`,
      );
    });
    return { socket, reply, closed: () => closed };
  }

  beforeAll(async () => {
    rmSync(socketPath, { force: true });
    await startHelper();
    shm = await openShmReader(shmName);
  }, 10_000);

  afterAll(async () => {
    closeMicAudioStreams(owner);
    shm?.close();
    await stopHelper();
    rmSync(socketPath, { force: true });
  });

  test("pushes 1000 Hz mono PCM at 44.1 kHz and 48 kHz, zeroes underruns, and detects switch to silence", async () => {
    expect(shm).not.toBeNull();
    if (!shm) return;

    // The claim comes from the token that serve-sim kept for the switch, as on `/exec-ws`.
    const selected = await sendMicHelperCommand(udid, { action: "switch", source: "stream" });
    applyMicActionResult(
      "mic.switch",
      { udid, source: "stream" },
      switchResult(JSON.stringify(selected)),
      owner,
    );
    expect(ownsMicAudioStream(udid, owner)).toBe(true);

    // 1. Push 1000 Hz mono PCM at 44.1 kHz (100 ms = 4410 input frames -> ~4800 resampled frames).
    const wStart44k = shm.readHeader().writeFrame;
    const pcm44k = makeMonoSinePcm(44_100, 1000, 0.1);
    const chunkBytes44k = 882 * 2; // 20 ms chunks
    for (let offset = 0; offset < pcm44k.length; offset += chunkBytes44k) {
      expect(
        writeMicAudio(
          udid,
          44_100,
          pcm44k.subarray(offset, Math.min(offset + chunkBytes44k, pcm44k.length)),
          owner,
        ),
      ).toBe(true);
    }

    const resampledReady = await waitFor(
      () =>
        shm!.readHeader().active === 1 &&
        shm!.readHeader().writeFrame >= wStart44k + BigInt(4800 + 960),
      2500,
    );
    expect(resampledReady).toBe(true);

    const captured44k = shm.readRingFrames(wStart44k, 4800);
    let nonZero44k = 0;
    let zeroCrossings44k = 0;
    let prev44k = captured44k[0] ?? 0;
    for (let i = 0; i < 4800; i++) {
      const left = captured44k[i * 2] ?? 0;
      const right = captured44k[i * 2 + 1] ?? 0;
      expect(left).toBe(right);
      if (left !== 0) nonZero44k++;
      if ((prev44k < 0 && left >= 0) || (prev44k >= 0 && left < 0)) zeroCrossings44k++;
      prev44k = left;
    }
    expect(nonZero44k).toBeGreaterThan(4000);
    const estHz44k = zeroCrossings44k / 2 / (4800 / SIMMIC_SAMPLE_RATE);
    expect(estHz44k).toBeGreaterThan(950);
    expect(estHz44k).toBeLessThan(1050);

    // 2. Switch sampleRate to 48 kHz (reopens helper audio socket cleanly) and push 100 ms 1000 Hz PCM.
    const wStart48k = shm.readHeader().writeFrame;
    const pcm48k = makeMonoSinePcm(48_000, 1000, 0.1);
    const chunkBytes48k = 960 * 2; // 20 ms chunks
    for (let offset = 0; offset < pcm48k.length; offset += chunkBytes48k) {
      expect(
        writeMicAudio(
          udid,
          48_000,
          pcm48k.subarray(offset, Math.min(offset + chunkBytes48k, pcm48k.length)),
          owner,
        ),
      ).toBe(true);
    }

    // Wait for pushed 4800 frames plus at least 960 trailing underrun silence frames.
    const nativeReady = await waitFor(
      () =>
        shm!.readHeader().active === 1 &&
        shm!.readHeader().writeFrame >= wStart48k + BigInt(4800 + 960),
      2500,
    );
    expect(nativeReady).toBe(true);

    const captured48k = shm.readRingFrames(wStart48k, 4800 + 960);
    // Find first and last non-zero samples in the 48 kHz push window (reopen may write a few frames of silence first).
    let nonZero48k = 0;
    let lastNonZero = -1;
    for (let i = 0; i < captured48k.length / 2; i++) {
      const left = captured48k[i * 2] ?? 0;
      const right = captured48k[i * 2 + 1] ?? 0;
      expect(left).toBe(right);
      if (left !== 0) {
        nonZero48k++;
        lastNonZero = i;
      }
    }
    expect(nonZero48k).toBeGreaterThan(4000);

    // Pausing audio must yield exact silence on underrun after the pushed frames drain.
    const underrunStart = wStart48k + BigInt(lastNonZero + 1);
    const underrunReady = await waitFor(
      () => shm!.readHeader().writeFrame >= underrunStart + 960n,
      1500,
    );
    expect(underrunReady).toBe(true);
    const underrun = shm.readRingFrames(underrunStart, 960);
    for (let i = 0; i < underrun.length; i++) {
      expect(underrun[i]).toBe(0);
    }

    // 3. Switching helper away from stream to silence must evict old stream and mark micAudioStreamLost.
    const switched = await sendMicHelperCommand(udid, { action: "switch", source: "silence" });
    expect(switched.ok).toBe(true);
    await Bun.sleep(50);

    // Pushing after switch triggers reconnect attempt, helper replies ok:false, setting refused.
    // Keep pushing inside waitFor in case the host has not yet observed the old socket's shutdown.
    const lost = await waitFor(() => {
      writeMicAudio(udid, 48_000, pcm48k.subarray(0, chunkBytes48k), owner);
      return micAudioStreamLost(udid);
    }, 2000);
    expect(lost).toBe(true);
    expect(ownsMicAudioStream(udid, owner)).toBe(false);
    expect(writeMicAudio(udid, 48_000, pcm48k.subarray(0, chunkBytes48k), owner)).toBe(false);
  }, 15_000);

  test("the helper refuses a claim that has the token of an older selection, and the owner stays", async () => {
    const older = await selectStream();
    // Another client selects the stream again and connects its audio.
    const current = await selectStream();
    expect(current).not.toBe(older);
    const other = await rawAudioClient(current);
    expect(other.reply).toMatchObject({ ok: true, audio: true });
    try {
      const stale = Symbol("stale-selection");
      expect(claimMicAudioStream(udid, stale, older)).toBe(true);
      expect(await pushUntilLost(stale)).toBe(true);
      expect(ownsMicAudioStream(udid, stale)).toBe(false);

      // The refused handshake did not take the stream from its owner, and made no new selection.
      await Bun.sleep(100);
      expect(other.closed()).toBe(false);
      const status = await sendMicHelperCommand(udid, { action: "status" });
      expect(status.source).toBe("stream");
      expect(status.streamSelection).toBe(current);
    } finally {
      other.socket.destroy();
    }

    // The token of the current selection is accepted.
    const fresh = Symbol("current-selection");
    try {
      expect(claimMicAudioStream(udid, fresh, current)).toBe(true);
      const before = shm!.readHeader().writeFrame;
      const tone = makeMonoSinePcm(48_000, 1000, 0.02);
      const delivered = await waitFor(() => {
        writeMicAudio(udid, 48_000, tone, fresh);
        return shm!.readHeader().active === 1 && shm!.readHeader().writeFrame > before + 960n;
      }, 2500);
      expect(delivered).toBe(true);
      expect(micAudioStreamLost(udid)).toBe(false);
      expect(ownsMicAudioStream(udid, fresh)).toBe(true);
    } finally {
      closeMicAudioStreams(fresh);
    }
  }, 15_000);

  test("the helper refuses a claim that has no token of this helper process", async () => {
    const current = await selectStream();
    const count = current.split("-")[1]!;
    // Tokens of other helper processes: one with the count of the current selection, and one
    // with the count 1.
    for (const selection of [`ffffffffffffffff-${count}`, "0000000000000000-1"]) {
      const sender = Symbol("other-process-token");
      expect(claimMicAudioStream(udid, sender, selection)).toBe(true);
      expect(await pushUntilLost(sender)).toBe(true);
      expect(ownsMicAudioStream(udid, sender)).toBe(false);
    }
    // The counter of helper revision 1 is not a token: the relay makes no claim with it.
    const numeric = Symbol("numeric-selection");
    applyMicActionResult(
      "mic.switch",
      { udid, source: "stream" },
      switchResult(JSON.stringify({ ok: true, streamSelection: Number(count) })),
      numeric,
    );
    expect(ownsMicAudioStream(udid, numeric)).toBe(false);
    expect((await sendMicHelperCommand(udid, { action: "status" })).streamSelection).toBe(current);
  }, 15_000);

  test("a helper that replaced the first one refuses the claim that the first one made", async () => {
    const kept = Symbol("claim-of-first-helper");
    const first = await selectStream();
    expect(claimMicAudioStream(udid, kept, first)).toBe(true);
    const tone = makeMonoSinePcm(48_000, 1000, 0.02);
    expect(writeMicAudio(udid, 48_000, tone, kept)).toBe(true);
    expect(
      await waitFor(async () => {
        writeMicAudio(udid, 48_000, tone, kept);
        return (await sendMicHelperCommand(udid, { action: "status" })).connected === true;
      }, 2500),
    ).toBe(true);

    // Another serve-sim disables the mic and enables it again: a new helper process, and its
    // first selection has the count of the first selection of the old process.
    shm?.close();
    shm = null;
    await stopHelper();
    await startHelper();
    shm = await openShmReader(shmName);
    const second = await selectStream();
    expect(second.split("-")[0]).not.toBe(first.split("-")[0]);
    const other = await rawAudioClient(second);
    expect(other.reply).toMatchObject({ ok: true, audio: true });
    try {
      // The relay kept the claim when its audio connection closed. Its next chunk connects to the
      // new helper with the old token.
      expect(ownsMicAudioStream(udid, kept)).toBe(true);
      expect(await pushUntilLost(kept)).toBe(true);
      expect(ownsMicAudioStream(udid, kept)).toBe(false);
      await Bun.sleep(100);
      expect(other.closed()).toBe(false);
      expect((await sendMicHelperCommand(udid, { action: "status" })).streamSelection).toBe(second);
    } finally {
      other.socket.destroy();
      closeMicAudioStreams(kept);
    }
  }, 20_000);
});
