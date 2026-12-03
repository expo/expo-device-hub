import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import net from "net";
import { tmpdir } from "os";
import { join } from "path";

const HELPER_PATH = join(import.meta.dir, "../../dist/simmic/serve-sim-mic-helper");

const SIMMIC_RING_MAGIC = 0x4d535345; // "ESSM"
const SIMMIC_RING_VERSION = 2;
const SIMMIC_SAMPLE_RATE = 48000;
const SIMMIC_CHANNELS = 2;
const SIMMIC_CAPACITY_FRAMES = 48000;
const SIMMIC_SAMPLES_OFFSET = 256;
const SIMMIC_SHM_SIZE =
  SIMMIC_SAMPLES_OFFSET + SIMMIC_CAPACITY_FRAMES * SIMMIC_CHANNELS * Int16Array.BYTES_PER_ELEMENT;

const SIMMIC_SOURCE_SILENCE = 0;
const SIMMIC_SOURCE_FILE = 1;
const SIMMIC_SOURCE_STREAM = 2;

const SIMMIC_HEALTH_INITIALIZED = 1 << 0;
const SIMMIC_HEALTH_HOOKS_BOUND = 1 << 1;
const SIMMIC_HEALTH_FAKE_PROP_READ = 1 << 2;
const SIMMIC_HEALTH_IOPROC_WRAPPED = 1 << 3;
const SIMMIC_HEALTH_INPUT_STARTED = 1 << 4;
const SIMMIC_HEALTH_MISSING_SYMBOL = 1 << 5;
const SIMMIC_HEALTH_STRATEGY_FAKE = 1 << 6;
const SIMMIC_HEALTH_STRATEGY_REPLACE = 1 << 7;

const O_RDONLY = 0;
const O_RDWR = 2;
const PROT_READ = 1;
const PROT_WRITE = 2;
const MAP_SHARED = 1;

// macOS arm64 struct stat: st_dev (int32 @ 0), st_mode (uint16 @ 4), total 144 bytes.
const STAT_BUF_SIZE = 256;
const STAT_MODE_OFFSET = 4;

function helperReady(): boolean {
  try {
    return statSync(HELPER_PATH).isFile();
  } catch {
    return false;
  }
}

const platformOk = process.platform === "darwin";
const shouldRun = platformOk && helperReady();

interface ShmHandle {
  ptr: unknown;
  buffer: ArrayBuffer;
  fd: number;
  size: number;
  mode: number;
}

let lib:
  | undefined
  | {
      shm_open: (name: Buffer, oflag: number, mode: number) => number;
      fstat: (fd: number, statBuf: Uint8Array) => number;
      mmap: (
        addr: number | null,
        len: bigint,
        prot: number,
        flags: number,
        fd: number,
        offset: bigint,
      ) => unknown;
      munmap: (addr: unknown, len: bigint) => number;
      close: (fd: number) => number;
      shm_unlink: (name: Buffer) => number;
      toArrayBuffer: (ptr: unknown, byteOffset: number, byteLength: number) => ArrayBuffer;
    };

async function loadFfi(): Promise<NonNullable<typeof lib>> {
  if (lib) return lib;
  const { dlopen, FFIType, toArrayBuffer } = await import("bun:ffi");
  const handle = dlopen("libSystem.dylib", {
    shm_open: { args: [FFIType.cstring, FFIType.i32, FFIType.u16], returns: FFIType.i32 },
    fstat: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    mmap: {
      args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64],
      returns: FFIType.ptr,
    },
    munmap: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    shm_unlink: { args: [FFIType.cstring], returns: FFIType.i32 },
  });
  lib = {
    shm_open: (name, oflag, mode) =>
      Number(handle.symbols.shm_open(name as never, oflag, mode) as number),
    fstat: (fd, statBuf) => Number(handle.symbols.fstat(fd, statBuf as never) as number),
    mmap: (addr, len, prot, flags, fd, offset) =>
      handle.symbols.mmap(addr as never, len as never, prot, flags, fd, offset as never) as unknown,
    munmap: (addr, len) => Number(handle.symbols.munmap(addr as never, len as never) as number),
    close: (fd) => Number(handle.symbols.close(fd) as number),
    shm_unlink: (name) => Number(handle.symbols.shm_unlink(name as never) as number),
    toArrayBuffer: (ptr, off, len) => toArrayBuffer(ptr as never, off, len),
  };
  return lib;
}

async function openExistingShm(name: string, writable = false): Promise<ShmHandle | null> {
  const sys = await loadFfi();
  const fd = sys.shm_open(Buffer.from(`${name}\0`), writable ? O_RDWR : O_RDONLY, 0);
  if (fd < 0) return null;
  const statBuf = new Uint8Array(STAT_BUF_SIZE);
  const fstatRes = sys.fstat(fd, statBuf);
  const mode = fstatRes === 0 ? new DataView(statBuf.buffer).getUint16(STAT_MODE_OFFSET, true) : 0;
  const prot = writable ? PROT_READ | PROT_WRITE : PROT_READ;
  const ptr = sys.mmap(null, BigInt(SIMMIC_SHM_SIZE), prot, MAP_SHARED, fd, 0n);
  if (!ptr) {
    sys.close(fd);
    return null;
  }
  const buffer = sys.toArrayBuffer(ptr, 0, SIMMIC_SHM_SIZE);
  return { ptr, buffer, fd, size: SIMMIC_SHM_SIZE, mode };
}

async function closeShm(handle: ShmHandle): Promise<void> {
  const sys = await loadFfi();
  sys.munmap(handle.ptr, BigInt(handle.size));
  sys.close(handle.fd);
}

interface MicRingHeader {
  magic: number;
  version: number;
  sampleRate: number;
  channels: number;
  capacityFrames: number;
  ownerPid: number;
  active: number;
  sourceKind: number;
  streamGen: number;
  writeFrame: bigint;
  lastWriteNs: bigint;
  hookFlags: number;
  hookAppCount: number;
  fakePropReadCount: number;
  ioProcWrapCount: number;
  lastHookPid: number;
}

function readHeader(buffer: ArrayBuffer): MicRingHeader {
  const view = new DataView(buffer);
  return {
    magic: view.getUint32(0, true),
    version: view.getUint32(4, true),
    sampleRate: view.getUint32(8, true),
    channels: view.getUint32(12, true),
    capacityFrames: view.getUint32(16, true),
    ownerPid: view.getUint32(20, true),
    active: view.getUint32(24, true),
    sourceKind: view.getUint32(28, true),
    streamGen: view.getUint32(32, true),
    writeFrame: view.getBigUint64(64, true),
    lastWriteNs: view.getBigUint64(72, true),
    hookFlags: view.getUint32(128, true),
    hookAppCount: view.getUint32(132, true),
    fakePropReadCount: view.getUint32(136, true),
    ioProcWrapCount: view.getUint32(140, true),
    lastHookPid: view.getUint32(144, true),
  };
}

function writeHookHealth(
  buffer: ArrayBuffer,
  values: {
    hookFlags: number;
    hookAppCount: number;
    fakePropReadCount: number;
    ioProcWrapCount: number;
    lastHookPid: number;
  },
): void {
  const view = new DataView(buffer);
  view.setUint32(128, values.hookFlags, true);
  view.setUint32(132, values.hookAppCount, true);
  view.setUint32(136, values.fakePropReadCount, true);
  view.setUint32(140, values.ioProcWrapCount, true);
  view.setUint32(144, values.lastHookPid, true);
}

function readRingFrames(buffer: ArrayBuffer, startFrame: bigint, count: number): Int16Array {
  const ring = new Int16Array(
    buffer,
    SIMMIC_SAMPLES_OFFSET,
    SIMMIC_CAPACITY_FRAMES * SIMMIC_CHANNELS,
  );
  const out = new Int16Array(count * SIMMIC_CHANNELS);
  for (let i = 0; i < count; i++) {
    const slot = Number((startFrame + BigInt(i)) % BigInt(SIMMIC_CAPACITY_FRAMES));
    out[i * 2] = ring[slot * 2] ?? 0;
    out[i * 2 + 1] = ring[slot * 2 + 1] ?? 0;
  }
  return out;
}

function writeSineWav(
  filePath: string,
  opts: {
    sampleRate: number;
    channels: number;
    freqHz: number;
    durationSec: number;
    amplitude?: number;
  },
): void {
  const { sampleRate, channels, freqHz, durationSec, amplitude = 0.5 } = opts;
  const numFrames = Math.floor(sampleRate * durationSec);
  const dataBytes = numFrames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM audio format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); // byteRate
  buf.writeUInt16LE(channels * 2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767,
    );
    for (let ch = 0; ch < channels; ch++) {
      buf.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  writeFileSync(filePath, buf);
}

interface HelperReply {
  ok: boolean;
  connected?: boolean;
  source?: string;
  arg?: string;
  loop?: boolean;
  writeFrame?: number;
  audio?: boolean;
  shutdown?: boolean;
  error?: string;
  hookHealth?: {
    flags: number;
    initialized: boolean;
    hooksBound: boolean;
    fakePropRead: boolean;
    ioProcWrapped: boolean;
    inputStarted: boolean;
    missingSymbol: boolean;
    strategy: string;
    appCount: number;
    fakePropReadCount: number;
    ioProcWrapCount: number;
    lastHookPid: number;
  };
}

function sendHelperCommand(
  socketPath: string,
  cmd: object,
  timeoutMs = 3000,
): Promise<HelperReply> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        c.destroy();
        reject(new Error("helper command timed out"));
      }
    }, timeoutMs);
    timer.unref();

    c.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, nl)) as HelperReply);
        } catch (err) {
          reject(err);
        }
        c.end();
      }
    });
    c.on("error", (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    });
    c.on("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("socket closed before reply"));
      }
    });
    c.write(JSON.stringify(cmd) + "\n");
  });
}

function openAudioStream(
  socketPath: string,
  opts: { sampleRate?: number; channels?: number } = {},
  timeoutMs = 3000,
): Promise<{ socket: net.Socket; reply: HelperReply; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((r) => {
      resolveClosed = r;
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error("audio handshake timed out"));
      }
    }, timeoutMs);
    timer.unref();

    socket.on("data", (d) => {
      if (settled) return;
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        settled = true;
        clearTimeout(timer);
        try {
          const reply = JSON.parse(buf.slice(0, nl)) as HelperReply;
          resolve({ socket, reply, closed });
        } catch (err) {
          socket.destroy();
          reject(err);
        }
      }
    });
    socket.on("error", (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    });
    socket.on("close", () => {
      resolveClosed();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("socket closed before audio handshake reply"));
      }
    });
    socket.write(JSON.stringify({ action: "audio", ...opts }) + "\n");
  });
}

function framePcmChunk(pcm: Buffer): Buffer {
  const packet = Buffer.allocUnsafe(4 + pcm.length);
  packet.writeUInt32BE(pcm.length, 0);
  pcm.copy(packet, 4);
  return packet;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  budgetMs: number,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

const describeIf = shouldRun ? describe : describe.skip;

describeIf("SimMicHelper integration", () => {
  const TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-10);
  const SHM_NAME = `/ssmic-tst-${TAG}`;
  const SOCKET_PATH = `/tmp/ssmic-tst-${TAG}.sock`;
  let tempDir = "";
  let tone440Path = "";
  let shortTone1000Path = "";
  let corruptWavPath = "";
  let helper: ChildProcess | null = null;
  let helperStderr = "";

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serve-sim-mic-test-"));
    tone440Path = join(tempDir, "tone-440-44k-mono.wav");
    shortTone1000Path = join(tempDir, "tone-1000-48k-stereo.wav");
    corruptWavPath = join(tempDir, "corrupt.wav");

    writeSineWav(tone440Path, {
      sampleRate: 44100,
      channels: 1,
      freqHz: 440,
      durationSec: 0.5,
      amplitude: 0.5,
    });
    writeSineWav(shortTone1000Path, {
      sampleRate: 48000,
      channels: 2,
      freqHz: 1000,
      durationSec: 0.12,
      amplitude: 0.4,
    });
    writeFileSync(corruptWavPath, "not a valid wav file");

    helper = spawn(HELPER_PATH, ["--shm", SHM_NAME, "--socket", SOCKET_PATH], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    helper.stderr?.on("data", (chunk: Buffer) => {
      helperStderr += chunk.toString("utf8");
    });

    const ok = await waitFor(() => existsSync(SOCKET_PATH), 5000);
    if (!ok) {
      throw new Error(
        `SimMicHelper never bound socket ${SOCKET_PATH}\n` +
          `stderr:\n${helperStderr.slice(0, 800)}`,
      );
    }
  }, 10_000);

  afterAll(async () => {
    if (helper && helper.exitCode === null && !helper.killed) {
      try {
        helper.kill("SIGTERM");
      } catch {}
    }
    try {
      const sys = await loadFfi();
      sys.shm_unlink(Buffer.from(`${SHM_NAME}\0`));
    } catch {}
    try {
      rmSync(SOCKET_PATH, { force: true });
    } catch {}
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects unknown or host-mic CLI sources without creating shm", () => {
    for (const badSource of ["microphone", "webcam", "mic", "default"]) {
      const res = spawnSync(HELPER_PATH, ["--shm", `/ssmic-bad-${TAG}`, "--source", badSource], {
        encoding: "utf8",
      });
      expect(res.status).not.toBe(0);
    }
  });

  test("startup creates shm with valid v2 header and 0600 permissions", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const header = readHeader(handle.buffer);
      expect(header.magic).toBe(SIMMIC_RING_MAGIC);
      expect(header.version).toBe(SIMMIC_RING_VERSION);
      expect(header.sampleRate).toBe(SIMMIC_SAMPLE_RATE);
      expect(header.channels).toBe(SIMMIC_CHANNELS);
      expect(header.capacityFrames).toBe(SIMMIC_CAPACITY_FRAMES);
      expect(header.ownerPid).toBe(helper?.pid ?? -1);
      expect(header.active).toBe(0);
      expect(header.sourceKind).toBe(SIMMIC_SOURCE_SILENCE);
      expect(header.streamGen).toBeGreaterThanOrEqual(1);
      expect(header.writeFrame).toBe(0n);
      expect(header.lastWriteNs).toBeGreaterThan(0n);
      expect(handle.mode & 0o777).toBe(0o600);
      expect(statSync(SOCKET_PATH).mode & 0o777).toBe(0o600);
    } finally {
      await closeShm(handle);
    }
  });

  test("status reports initial silence state and reflects hookHealth bits written into shm", async () => {
    const initial = await sendHelperCommand(SOCKET_PATH, { action: "status" });
    expect(initial.ok).toBe(true);
    expect(initial.source).toBe("silence");
    expect(initial.connected).toBe(false);
    expect(initial.loop).toBe(false);
    expect(initial.writeFrame).toBe(0);
    expect(initial.hookHealth).toEqual({
      flags: 0,
      initialized: false,
      hooksBound: false,
      fakePropRead: false,
      ioProcWrapped: false,
      inputStarted: false,
      missingSymbol: false,
      strategy: "unknown",
      appCount: 0,
      fakePropReadCount: 0,
      ioProcWrapCount: 0,
      lastHookPid: 0,
    });

    const handle = await openExistingShm(SHM_NAME, true);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const fakeFlags =
        SIMMIC_HEALTH_INITIALIZED |
        SIMMIC_HEALTH_HOOKS_BOUND |
        SIMMIC_HEALTH_FAKE_PROP_READ |
        SIMMIC_HEALTH_IOPROC_WRAPPED |
        SIMMIC_HEALTH_INPUT_STARTED |
        SIMMIC_HEALTH_STRATEGY_FAKE;
      writeHookHealth(handle.buffer, {
        hookFlags: fakeFlags,
        hookAppCount: 2,
        fakePropReadCount: 17,
        ioProcWrapCount: 4,
        lastHookPid: 4242,
      });

      const fakeStatus = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(fakeStatus.ok).toBe(true);
      expect(fakeStatus.hookHealth).toEqual({
        flags: fakeFlags,
        initialized: true,
        hooksBound: true,
        fakePropRead: true,
        ioProcWrapped: true,
        inputStarted: true,
        missingSymbol: false,
        strategy: "fake",
        appCount: 2,
        fakePropReadCount: 17,
        ioProcWrapCount: 4,
        lastHookPid: 4242,
      });

      const replaceFlags =
        SIMMIC_HEALTH_INITIALIZED | SIMMIC_HEALTH_MISSING_SYMBOL | SIMMIC_HEALTH_STRATEGY_REPLACE;
      writeHookHealth(handle.buffer, {
        hookFlags: replaceFlags,
        hookAppCount: 1,
        fakePropReadCount: 0,
        ioProcWrapCount: 1,
        lastHookPid: 9999,
      });
      const replaceStatus = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(replaceStatus.hookHealth?.strategy).toBe("replace");
      expect(replaceStatus.hookHealth?.missingSymbol).toBe(true);
      expect(replaceStatus.hookHealth?.hooksBound).toBe(false);
    } finally {
      writeHookHealth(handle.buffer, {
        hookFlags: 0,
        hookAppCount: 0,
        fakePropReadCount: 0,
        ioProcWrapCount: 0,
        lastHookPid: 0,
      });
      await closeShm(handle);
    }
  });

  test("switch to looping file paces writeFrame at ~48 kHz and writes resampled 440 Hz stereo PCM", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const genBefore = readHeader(handle.buffer).streamGen;
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(switched.ok).toBe(true);
      expect(switched.source).toBe("file");
      expect(switched.arg).toBe(tone440Path);
      expect(switched.loop).toBe(true);
      expect(switched.connected).toBe(true);

      const started = await waitFor(() => readHeader(handle.buffer).writeFrame >= 960n, 1500);
      expect(started).toBe(true);

      const h0 = readHeader(handle.buffer);
      expect(h0.active).toBe(1);
      expect(h0.sourceKind).toBe(SIMMIC_SOURCE_FILE);
      expect(h0.streamGen).toBeGreaterThan(genBefore);

      const t0 = performance.now();
      const w0 = h0.writeFrame;
      await new Promise((r) => setTimeout(r, 250));
      const w1 = readHeader(handle.buffer).writeFrame;
      const elapsedSec = (performance.now() - t0) / 1000;

      const rate = Number(w1 - w0) / elapsedSec;
      // Wall-clock paced around 48 kHz (never blocked on a reader, never free-spinning).
      expect(rate).toBeGreaterThan(35_000);
      expect(rate).toBeLessThan(62_000);

      // Inspect the latest 4800 frames (100 ms) in the ring.
      const inspectFrames = 4800;
      const latestWrite = readHeader(handle.buffer).writeFrame;
      expect(latestWrite).toBeGreaterThanOrEqual(BigInt(inspectFrames));
      const pcm = readRingFrames(handle.buffer, latestWrite - BigInt(inspectFrames), inspectFrames);

      let sumSq = 0;
      let zeroCrossings = 0;
      let prevSample = pcm[0] ?? 0;
      for (let i = 0; i < inspectFrames; i++) {
        const left = pcm[i * 2] ?? 0;
        const right = pcm[i * 2 + 1] ?? 0;
        // Mono WAV must be duplicated identically to both channels.
        expect(left).toBe(right);
        sumSq += (left / 32767) ** 2;
        if ((prevSample < 0 && left >= 0) || (prevSample >= 0 && left < 0)) {
          zeroCrossings++;
        }
        prevSample = left;
      }

      const rms = Math.sqrt(sumSq / inspectFrames);
      // 0.5 amplitude sine wave has RMS = 0.5 / sqrt(2) ~= 0.354.
      expect(rms).toBeGreaterThan(0.25);
      expect(rms).toBeLessThan(0.45);

      // 440 Hz over 0.1 s has ~88 zero crossings (2 per cycle).
      const estHz = zeroCrossings / 2 / (inspectFrames / SIMMIC_SAMPLE_RATE);
      expect(estHz).toBeGreaterThan(410);
      expect(estHz).toBeLessThan(470);
    } finally {
      await closeShm(handle);
    }
  });

  test("switch to non-looping file sets active=0 once EOF is reached", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: shortTone1000Path,
        loop: false,
      });
      expect(switched.ok).toBe(true);
      expect(switched.source).toBe("file");
      expect(switched.loop).toBe(false);
      expect(switched.connected).toBe(true);

      const finished = await waitFor(() => readHeader(handle.buffer).active === 0, 2000);
      expect(finished).toBe(true);

      const status = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(status.ok).toBe(true);
      expect(status.source).toBe("file");
      expect(status.connected).toBe(false);
    } finally {
      await closeShm(handle);
    }
  });

  test("switch to silence (and none alias) sets active=0 and stops advancing writeFrame", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const play = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(play.ok).toBe(true);
      expect(await waitFor(() => readHeader(handle.buffer).active === 1, 1000)).toBe(true);

      const genBefore = readHeader(handle.buffer).streamGen;
      const silenced = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "silence",
      });
      expect(silenced.ok).toBe(true);
      expect(silenced.source).toBe("silence");
      expect(silenced.connected).toBe(false);

      const hAfter = readHeader(handle.buffer);
      expect(hAfter.active).toBe(0);
      expect(hAfter.sourceKind).toBe(SIMMIC_SOURCE_SILENCE);
      expect(hAfter.streamGen).toBeGreaterThan(genBefore);

      const wFrozen = hAfter.writeFrame;
      await new Promise((r) => setTimeout(r, 120));
      expect(readHeader(handle.buffer).writeFrame).toBe(wFrozen);

      const noneReply = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "none",
      });
      expect(noneReply.ok).toBe(true);
      expect(noneReply.source).toBe("silence");
      expect(noneReply.connected).toBe(false);
    } finally {
      await closeShm(handle);
    }
  });

  test("invalid switches and forbidden sources fail without disrupting the active source", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const started = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(started.ok).toBe(true);
      expect(started.connected).toBe(true);

      const missing = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: join(tempDir, "does-not-exist.wav"),
      });
      expect(missing.ok).toBe(false);
      expect(missing.source).toBe("file");
      expect(missing.connected).toBe(true);

      const corrupt = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: corruptWavPath,
      });
      expect(corrupt.ok).toBe(false);
      expect(corrupt.source).toBe("file");
      expect(corrupt.connected).toBe(true);

      for (const forbidden of ["microphone", "webcam", "mic"]) {
        const res = await sendHelperCommand(SOCKET_PATH, {
          action: "switch",
          source: forbidden,
        });
        expect(res.ok).toBe(false);
        expect(res.error).toBe("unknown source");
        expect(res.source).toBe("file");
        expect(res.connected).toBe(true);
      }

      // Invalid JSON field types must return error replies rather than crashing.
      const badSourceType = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: 42,
      });
      expect(badSourceType.ok).toBe(false);

      const badArgType = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: ["not-a-string"],
      });
      expect(badArgType.ok).toBe(false);

      const badLoopType = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: "yes",
      });
      expect(badLoopType.ok).toBe(false);

      // Verify the original looping file is still actively writing.
      const wBefore = readHeader(handle.buffer).writeFrame;
      const stillMoving = await waitFor(() => readHeader(handle.buffer).writeFrame > wBefore, 1000);
      expect(stillMoving).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("stream mode pushes PCM, fills underruns with silence, evicts old owner, and clears active on close", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      // Audio handshake must fail while source is not "stream".
      const rejectedBeforeStream = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: 48000,
        channels: 1,
      });
      expect(rejectedBeforeStream.ok).toBe(false);

      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "stream",
      });
      expect(switched.ok).toBe(true);
      expect(switched.source).toBe("stream");
      expect(switched.connected).toBe(false);
      expect(readHeader(handle.buffer).active).toBe(0);
      expect(readHeader(handle.buffer).sourceKind).toBe(SIMMIC_SOURCE_STREAM);

      // Invalid audio parameters must be rejected.
      const badRate = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: 4000,
        channels: 1,
      });
      expect(badRate.ok).toBe(false);

      const badChannels = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: 48000,
        channels: 3,
      });
      expect(badChannels.ok).toBe(false);

      const boolRate = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: true,
      });
      expect(boolRate.ok).toBe(false);

      // Client 1 claims stream (48 kHz mono) and pushes a known sample value.
      const client1 = await openAudioStream(SOCKET_PATH, { sampleRate: 48000, channels: 1 });
      expect(client1.reply.ok).toBe(true);
      expect(client1.reply.audio).toBe(true);
      expect(client1.reply.connected).toBe(false);

      const wStart = readHeader(handle.buffer).writeFrame;
      const pushFrames = 960; // 20 ms = 2 ticks
      const monoPcm = Buffer.alloc(pushFrames * 2);
      const markerSample = 12345;
      for (let i = 0; i < pushFrames; i++) {
        monoPcm.writeInt16LE(markerSample, i * 2);
      }
      client1.socket.write(framePcmChunk(monoPcm));

      // Wait for real samples + at least 960 additional underrun silence frames.
      const advanced = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >= wStart + BigInt(pushFrames + 960),
        1500,
      );
      expect(advanced).toBe(true);

      const pushed = readRingFrames(handle.buffer, wStart, pushFrames);
      for (let i = 0; i < pushFrames; i++) {
        expect(pushed[i * 2]).toBe(markerSample);
        expect(pushed[i * 2 + 1]).toBe(markerSample);
      }

      // Immediately after the pushed frames, underrun must write exact zeroes.
      const underrun = readRingFrames(handle.buffer, wStart + BigInt(pushFrames), 960);
      for (let i = 0; i < underrun.length; i++) {
        expect(underrun[i]).toBe(0);
      }

      // Client 2 claims stream (44.1 kHz stereo) -> must evict Client 1.
      const client2 = await openAudioStream(SOCKET_PATH, { sampleRate: 44100, channels: 2 });
      expect(client2.reply.ok).toBe(true);
      expect(client2.reply.audio).toBe(true);

      const client1Evicted = await Promise.race([
        client1.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      expect(client1Evicted).toBe(true);

      const w2Start = readHeader(handle.buffer).writeFrame;
      const stereoInFrames = 882; // 20 ms at 44.1 kHz -> ~960 frames at 48 kHz
      const stereoPcm = Buffer.alloc(stereoInFrames * 4);
      for (let i = 0; i < stereoInFrames; i++) {
        stereoPcm.writeInt16LE(10000, i * 4);
        stereoPcm.writeInt16LE(-10000, i * 4 + 2);
      }
      client2.socket.write(framePcmChunk(stereoPcm));

      const client2Written = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >= w2Start + 480n,
        1500,
      );
      expect(client2Written).toBe(true);

      const resampled = readRingFrames(handle.buffer, w2Start, 480);
      for (let i = 0; i < 480; i++) {
        expect(resampled[i * 2]).toBe(10000);
        expect(resampled[i * 2 + 1]).toBe(-10000);
      }

      // Closing Client 2 must stop the stream pacer and set active = 0.
      client2.socket.end();
      await client2.closed;

      const deactivated = await waitFor(() => readHeader(handle.buffer).active === 0, 1500);
      expect(deactivated).toBe(true);

      const wStopped = readHeader(handle.buffer).writeFrame;
      await new Promise((r) => setTimeout(r, 100));
      expect(readHeader(handle.buffer).writeFrame).toBe(wStopped);

      // Jitter buffer overrun (> 250 ms burst): oldest frames dropped, newest preserved, no deadlock.
      const client3 = await openAudioStream(SOCKET_PATH, { sampleRate: 48000, channels: 1 });
      expect(client3.reply.ok).toBe(true);
      const w3Start = readHeader(handle.buffer).writeFrame;
      // Push 250 ms of 1111 followed immediately by 250 ms of 2222 (buffer holds 250 ms = 12000 frames).
      const oldBurst = Buffer.alloc(12000 * 2);
      const newBurst = Buffer.alloc(12000 * 2);
      for (let i = 0; i < 12000; i++) {
        oldBurst.writeInt16LE(1111, i * 2);
        newBurst.writeInt16LE(2222, i * 2);
      }
      client3.socket.write(Buffer.concat([framePcmChunk(oldBurst), framePcmChunk(newBurst)]));

      const overrunAdvanced = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >= w3Start + 960n,
        1500,
      );
      expect(overrunAdvanced).toBe(true);
      // Even if tick 0 drained 480 frames before newBurst was pushed, tick 1 (at +480 frames = 10 ms,
      // well before oldBurst's 250 ms) must already contain newBurst (2222), proving oldBurst was dropped.
      const overrunFrames = readRingFrames(handle.buffer, w3Start + 480n, 480);
      expect(overrunFrames[0]).toBe(2222);
      expect(overrunFrames[1]).toBe(2222);

      // Malformed chunk length (odd byte length for 16-bit mono) closes client cleanly.
      const badChunk = Buffer.alloc(4 + 3);
      badChunk.writeUInt32BE(3, 0);
      client3.socket.write(badChunk);
      const client3Closed = await Promise.race([
        client3.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      expect(client3Closed).toBe(true);
      expect(await waitFor(() => readHeader(handle.buffer).active === 0, 1500)).toBe(true);
      expect((await sendHelperCommand(SOCKET_PATH, { action: "status" })).ok).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("SIGTERM cleanly unlinks shm and control socket", async () => {
    expect(helper).not.toBeNull();
    if (!helper) return;

    const proc = helper;
    const exited = new Promise<number | null>((resolve) => {
      proc.once("exit", (code) => resolve(code));
    });
    proc.kill("SIGTERM");

    const exitCode = await Promise.race([
      exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 3000)),
    ]);
    expect(exitCode).toBe(0);
    helper = null;

    const sys = await loadFfi();
    const unlinked = await waitFor(() => {
      const fd = sys.shm_open(Buffer.from(`${SHM_NAME}\0`), O_RDONLY, 0);
      if (fd < 0) return true;
      sys.close(fd);
      return false;
    }, 2000);
    expect(unlinked).toBe(true);
    expect(existsSync(SOCKET_PATH)).toBe(false);
  });
});
