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
const SIMMIC_NO_START_FRAME = 0xffffffffffffffffn;
const SIMMIC_EOF_PAD_FRAMES = 6144;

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
      mach_absolute_time: () => bigint;
      mach_timebase_info: (infoBuf: Uint8Array) => number;
      timebaseNumer: bigint;
      timebaseDenom: bigint;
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
    mach_absolute_time: { args: [], returns: FFIType.u64 },
    mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const tbBuf = new Uint8Array(8);
  handle.symbols.mach_timebase_info(tbBuf as never);
  const tbView = new DataView(tbBuf.buffer);
  const timebaseNumer = BigInt(tbView.getUint32(0, true) || 1);
  const timebaseDenom = BigInt(tbView.getUint32(4, true) || 1);
  lib = {
    shm_open: (name, oflag, mode) =>
      Number(handle.symbols.shm_open(name as never, oflag, mode) as number),
    fstat: (fd, statBuf) => Number(handle.symbols.fstat(fd, statBuf as never) as number),
    mmap: (addr, len, prot, flags, fd, offset) =>
      handle.symbols.mmap(addr as never, len as never, prot, flags, fd, offset as never) as unknown,
    munmap: (addr, len) => Number(handle.symbols.munmap(addr as never, len as never) as number),
    close: (fd) => Number(handle.symbols.close(fd) as number),
    shm_unlink: (name) => Number(handle.symbols.shm_unlink(name as never) as number),
    mach_absolute_time: () => BigInt(handle.symbols.mach_absolute_time() as bigint | number),
    mach_timebase_info: (infoBuf) =>
      Number(handle.symbols.mach_timebase_info(infoBuf as never) as number),
    timebaseNumer,
    timebaseDenom,
    toArrayBuffer: (ptr, off, len) => toArrayBuffer(ptr as never, off, len),
  };
  return lib;
}

async function nowNs(): Promise<bigint> {
  const sys = await loadFfi();
  return (sys.mach_absolute_time() * sys.timebaseNumer) / sys.timebaseDenom;
}

function writeLastReadNs(buffer: ArrayBuffer, ns: bigint): void {
  const view = new DataView(buffer);
  view.setBigUint64(152, ns, true);
}

async function startReaderHeartbeat(buffer: ArrayBuffer): Promise<() => void> {
  writeLastReadNs(buffer, await nowNs());
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    void nowNs().then((ns) => {
      if (!stopped) writeLastReadNs(buffer, ns);
    });
  }, 25);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function isMapFailed(ptr: unknown): boolean {
  if (!ptr) return true;
  if (typeof ptr === "bigint") {
    return ptr === -1n || BigInt.asUintN(64, ptr) === 0xffffffffffffffffn;
  }
  if (typeof ptr === "number") {
    return ptr === -1 || ptr === 0 || !Number.isFinite(ptr) || ptr >= 0xfffffffffffff000;
  }
  return false;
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
  if (isMapFailed(ptr)) {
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
  startFrame: bigint;
  writeFrame: bigint;
  lastWriteNs: bigint;
  hookFlags: number;
  hookAppCount: number;
  fakePropReadCount: number;
  ioProcWrapCount: number;
  lastHookPid: number;
  lastReadNs: bigint;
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
    startFrame: view.getBigUint64(40, true),
    writeFrame: view.getBigUint64(64, true),
    lastWriteNs: view.getBigUint64(72, true),
    hookFlags: view.getUint32(128, true),
    hookAppCount: view.getUint32(132, true),
    fakePropReadCount: view.getUint32(136, true),
    ioProcWrapCount: view.getUint32(140, true),
    lastHookPid: view.getUint32(144, true),
    lastReadNs: view.getBigUint64(152, true),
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

function writeTwoToneWav(
  filePath: string,
  opts: {
    sampleRate: number;
    firstFreqHz: number;
    firstDurationSec: number;
    secondFreqHz: number;
    secondDurationSec: number;
    amplitude?: number;
  },
): void {
  const {
    sampleRate,
    firstFreqHz,
    firstDurationSec,
    secondFreqHz,
    secondDurationSec,
    amplitude = 0.5,
  } = opts;
  const firstFrames = Math.floor(sampleRate * firstDurationSec);
  const secondFrames = Math.floor(sampleRate * secondDurationSec);
  const numFrames = firstFrames + secondFrames;
  const channels = 1;
  const dataBytes = numFrames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const freqHz = i < firstFrames ? firstFreqHz : secondFreqHz;
    const phaseIdx = i < firstFrames ? i : i - firstFrames;
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * phaseIdx) / sampleRate) * amplitude * 32767,
    );
    buf.writeInt16LE(sample, offset);
    offset += 2;
  }
  writeFileSync(filePath, buf);
}

function estimateFreqHz(pcmStereo: Int16Array, frameCount: number): number {
  let zeroCrossings = 0;
  let prev = pcmStereo[0] ?? 0;
  for (let i = 1; i < frameCount; i++) {
    const sample = pcmStereo[i * 2] ?? 0;
    if ((prev < 0 && sample >= 0) || (prev >= 0 && sample < 0)) {
      zeroCrossings++;
    }
    prev = sample;
  }
  return zeroCrossings / 2 / (frameCount / SIMMIC_SAMPLE_RATE);
}

interface HelperReply {
  ok: boolean;
  protocol?: number;
  helperRevision?: number;
  streamSelection?: number;
  initialError?: string;
  connected?: boolean;
  source?: string;
  playbackState?: string;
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

function sendRawLine(socketPath: string, line: string, timeoutMs = 3000): Promise<HelperReply> {
  return new Promise((resolve, reject) => {
    const c = new net.Socket();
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
    c.on("connect", () => {
      c.write(line);
    });
    c.connect(socketPath);
  });
}

function sendHelperCommand(
  socketPath: string,
  cmd: object,
  timeoutMs = 3000,
): Promise<HelperReply> {
  return sendRawLine(socketPath, JSON.stringify(cmd) + "\n", timeoutMs);
}

function openAudioStream(
  socketPath: string,
  opts: { sampleRate?: number; channels?: number; selection?: unknown } = {},
  timeoutMs = 3000,
): Promise<{ socket: net.Socket; reply: HelperReply; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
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
    socket.on("connect", () => {
      socket.write(JSON.stringify({ action: "audio", ...opts }) + "\n");
    });
    socket.connect(socketPath);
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

async function waitForHelperReady(
  socketPath: string,
  proc: ChildProcess,
  budgetMs = 5000,
): Promise<HelperReply | null> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) return null;
    try {
      const reply = await sendHelperCommand(socketPath, { action: "status" }, 500);
      if (reply.ok) return reply;
    } catch {
      // Retry ENOENT / ECONNREFUSED until the helper finishes listening.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

const describeIf = shouldRun ? describe : describe.skip;

describeIf("SimMicHelper integration", () => {
  const TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-10);
  const SHM_NAME = `/ssmic-tst-${TAG}`;
  const SOCKET_PATH = `/tmp/ssmic-tst-${TAG}.sock`;
  let tempDir = "";
  let tone440Path = "";
  let shortTone1000Path = "";
  let tinyTone30msPath = "";
  let twoTonePath = "";
  let corruptWavPath = "";
  let emptyWavPath = "";
  let helper: ChildProcess | null = null;
  let helperStderr = "";

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serve-sim-mic-test-"));
    tone440Path = join(tempDir, "tone-440-44k-mono.wav");
    shortTone1000Path = join(tempDir, "tone-1000-48k-stereo.wav");
    tinyTone30msPath = join(tempDir, "tone-1000-30ms-48k.wav");
    twoTonePath = join(tempDir, "two-tone-1000-500-48k.wav");
    corruptWavPath = join(tempDir, "corrupt.wav");
    emptyWavPath = join(tempDir, "empty.wav");

    // 0.5 s @ 44.1 kHz with 440 Hz = 220.0 exact cycles so loop wrap is click-free.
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
    // 30 ms = 1440 frames (< 1920-frame 40 ms injector priming cushion).
    writeSineWav(tinyTone30msPath, {
      sampleRate: 48000,
      channels: 1,
      freqHz: 1000,
      durationSec: 0.03,
      amplitude: 0.5,
    });
    writeTwoToneWav(twoTonePath, {
      sampleRate: 48000,
      firstFreqHz: 1000,
      firstDurationSec: 0.4,
      secondFreqHz: 500,
      secondDurationSec: 0.6,
      amplitude: 0.5,
    });
    writeFileSync(corruptWavPath, "not a valid wav file");
    writeSineWav(emptyWavPath, {
      sampleRate: 48000,
      channels: 1,
      freqHz: 440,
      durationSec: 0,
      amplitude: 0.5,
    });

    helper = spawn(HELPER_PATH, ["--shm", SHM_NAME, "--socket", SOCKET_PATH], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    helper.stderr?.on("data", (chunk: Buffer) => {
      helperStderr += chunk.toString("utf8");
    });

    const ready = await waitForHelperReady(SOCKET_PATH, helper, 5000);
    if (!ready) {
      throw new Error(
        `SimMicHelper never responded to status on ${SOCKET_PATH}\n` +
          `stderr:\n${helperStderr.slice(0, 800)}`,
      );
    }
  }, 10_000);

  afterAll(async () => {
    if (helper && helper.exitCode === null && helper.signalCode === null) {
      const proc = helper;
      const exited = new Promise<void>((resolve) => {
        proc.once("exit", () => resolve());
      });
      try {
        proc.kill("SIGTERM");
      } catch {}
      const exitedCleanly = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      if (!exitedCleanly && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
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

  test("rejects unknown or host-mic CLI sources without creating shm", async () => {
    for (const badSource of ["microphone", "webcam", "mic", "default"]) {
      const badShm = `/ssmic-bad-${TAG}`;
      const res = spawnSync(HELPER_PATH, ["--shm", badShm, "--source", badSource], {
        encoding: "utf8",
        timeout: 2000,
      });
      expect(res.status).not.toBe(0);
      expect(await openExistingShm(badShm)).toBeNull();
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
      expect(header.startFrame).toBe(SIMMIC_NO_START_FRAME);
      expect(header.writeFrame).toBe(0n);
      expect(header.lastWriteNs).toBeGreaterThan(0n);
      expect(header.lastReadNs).toBe(0n);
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
    expect(initial.playbackState).toBe("idle");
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

  test("file source arms until reader heartbeat wakes it, pauses on idle, and resumes from paused position", async () => {
    const handle = await openExistingShm(SHM_NAME, true);
    expect(handle).not.toBeNull();
    if (!handle) return;
    let stopHeartbeat: (() => void) | null = null;
    try {
      writeLastReadNs(handle.buffer, 0n);
      const wBefore = readHeader(handle.buffer).writeFrame;
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: twoTonePath,
        loop: false,
      });
      expect(switched.ok).toBe(true);
      expect(switched.source).toBe("file");
      expect(switched.playbackState).toBe("armed");
      expect(switched.connected).toBe(false);

      // Must remain armed and not advance writeFrame while no app is pulling audio.
      await new Promise((r) => setTimeout(r, 150));
      const armedHeader = readHeader(handle.buffer);
      expect(armedHeader.active).toBe(0);
      expect(armedHeader.sourceKind).toBe(SIMMIC_SOURCE_FILE);
      expect(armedHeader.writeFrame).toBe(wBefore);

      // Simulating a recording app (lastReadNs heartbeat) must wake immediately at frame 0 (1000 Hz).
      stopHeartbeat = await startReaderHeartbeat(handle.buffer);
      const woke = await waitFor(() => readHeader(handle.buffer).active === 1, 1000);
      expect(woke).toBe(true);
      const playingStatus = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(playingStatus.playbackState).toBe("playing");
      expect(playingStatus.connected).toBe(true);

      const startFrame1 = readHeader(handle.buffer).startFrame;
      expect(startFrame1).toBe(wBefore);
      // Let ~250 ms of the 400 ms 1000 Hz first half write, then stop recording.
      const playedFirst = await waitFor(
        () => readHeader(handle.buffer).writeFrame >= startFrame1 + 12_000n,
        1000,
      );
      expect(playedFirst).toBe(true);
      const firstHalfPcm = readRingFrames(handle.buffer, startFrame1, 9600);
      const firstHz = estimateFreqHz(firstHalfPcm, 9600);
      expect(firstHz).toBeGreaterThan(940);
      expect(firstHz).toBeLessThan(1060);

      // Stop reader heartbeat -> helper must pause within ~350 ms without advancing to EOF.
      stopHeartbeat();
      stopHeartbeat = null;
      const paused = await waitFor(() => readHeader(handle.buffer).active === 0, 1000);
      expect(paused).toBe(true);
      const pausedStatus = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(pausedStatus.playbackState).toBe("armed");
      expect(pausedStatus.connected).toBe(false);

      const wPaused = readHeader(handle.buffer).writeFrame;
      await new Promise((r) => setTimeout(r, 150));
      expect(readHeader(handle.buffer).writeFrame).toBe(wPaused);

      // Resume reader heartbeat -> must resume from paused position and advance into 500 Hz second half.
      stopHeartbeat = await startReaderHeartbeat(handle.buffer);
      const resumed = await waitFor(() => readHeader(handle.buffer).active === 1, 1000);
      expect(resumed).toBe(true);
      const startFrame2 = readHeader(handle.buffer).startFrame;
      expect(startFrame2).toBe(wPaused);

      // Wait for the rest of the clip to finish (non-looping -> ended).
      const ended = await waitFor(() => readHeader(handle.buffer).active === 0, 2000);
      expect(ended).toBe(true);
      stopHeartbeat();
      stopHeartbeat = null;

      const endedStatus = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(endedStatus.playbackState).toBe("ended");
      expect(endedStatus.connected).toBe(false);

      // Inspect the 9600 real frames immediately before the EOF zero-padding tail -> must be 500 Hz.
      const wEnd = readHeader(handle.buffer).writeFrame;
      const eofPad = BigInt(SIMMIC_EOF_PAD_FRAMES);
      expect(wEnd - startFrame2).toBeGreaterThanOrEqual(12_000n + eofPad);
      const tailPcm = readRingFrames(handle.buffer, wEnd - eofPad - 9600n, 9600);
      const secondHz = estimateFreqHz(tailPcm, 9600);
      expect(secondHz).toBeGreaterThan(450);
      expect(secondHz).toBeLessThan(550);
      const padPcm = readRingFrames(handle.buffer, wEnd - eofPad, SIMMIC_EOF_PAD_FRAMES);
      for (let i = 0; i < padPcm.length; i++) {
        expect(padPcm[i]).toBe(0);
      }

      // Explicit `action: "play"` replays the ended file from frame 0 (1000 Hz) even with no reader.
      writeLastReadNs(handle.buffer, 0n);
      const replay = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(replay.ok).toBe(true);
      expect(replay.playbackState).toBe("playing");
      expect(replay.connected).toBe(true);
      const startFrame3 = readHeader(handle.buffer).startFrame;
      expect(startFrame3).toBe(wEnd);
      expect(
        await waitFor(() => readHeader(handle.buffer).writeFrame >= startFrame3 + 9600n, 1000),
      ).toBe(true);
      const replayPcm = readRingFrames(handle.buffer, startFrame3, 9600);
      const replayHz = estimateFreqHz(replayPcm, 9600);
      expect(replayHz).toBeGreaterThan(940);
      expect(replayHz).toBeLessThan(1060);
    } finally {
      if (stopHeartbeat) stopHeartbeat();
      writeLastReadNs(handle.buffer, 0n);
      await closeShm(handle);
    }
  });

  test("switch to looping file and play paces at 48 kHz (±5%) with click-free loop seam", async () => {
    const handle = await openExistingShm(SHM_NAME, true);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      writeLastReadNs(handle.buffer, 0n);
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
      expect(switched.playbackState).toBe("armed");
      expect(switched.connected).toBe(false);

      const played = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(played.ok).toBe(true);
      expect(played.playbackState).toBe("playing");
      expect(played.connected).toBe(true);

      const h0 = readHeader(handle.buffer);
      expect(h0.active).toBe(1);
      expect(h0.sourceKind).toBe(SIMMIC_SOURCE_FILE);
      expect(h0.streamGen).toBeGreaterThan(genBefore);
      expect(h0.writeFrame).toBeGreaterThan(0n);

      // Measure pacing over >= 1.0 s so 44.1 kHz (44100 fps) would fail ±5% of 48 kHz.
      // Wait well past the initial 60 ms startup burst before anchoring the steady-state window.
      await new Promise((r) => setTimeout(r, 200));
      const t0 = performance.now();
      const w0 = readHeader(handle.buffer).writeFrame;
      await new Promise((r) => setTimeout(r, 1050));
      const w1 = readHeader(handle.buffer).writeFrame;
      const elapsedSec = (performance.now() - t0) / 1000;

      const rate = Number(w1 - w0) / elapsedSec;
      expect(rate).toBeGreaterThanOrEqual(45_600);
      expect(rate).toBeLessThanOrEqual(50_400);

      // Capture 30,000 contiguous frames (0.625 s > 0.5 s WAV duration) to span a full loop wrap.
      const inspectFrames = 30_000;
      const latestWrite = readHeader(handle.buffer).writeFrame;
      expect(latestWrite).toBeGreaterThanOrEqual(BigInt(inspectFrames));
      const pcm = readRingFrames(handle.buffer, latestWrite - BigInt(inspectFrames), inspectFrames);

      const maxTheoreticalStep = ((2 * Math.PI * 440) / SIMMIC_SAMPLE_RATE) * 0.5 * 32767;
      let sumSq = 0;
      let zeroCrossings = 0;
      let maxStep = 0;
      let prevSample = pcm[0] ?? 0;
      for (let i = 0; i < inspectFrames; i++) {
        const left = pcm[i * 2] ?? 0;
        const right = pcm[i * 2 + 1] ?? 0;
        // Mono WAV must be duplicated identically to both channels.
        expect(left).toBe(right);
        sumSq += (left / 32767) ** 2;
        if (i > 0) {
          const step = Math.abs(left - prevSample);
          if (step > maxStep) maxStep = step;
        }
        if ((prevSample < 0 && left >= 0) || (prevSample >= 0 && left < 0)) {
          zeroCrossings++;
        }
        prevSample = left;
      }

      // No click or phase jump across the loop seam.
      expect(maxStep).toBeLessThanOrEqual(maxTheoreticalStep + 150);

      const rms = Math.sqrt(sumSq / inspectFrames);
      // 0.5 amplitude sine wave has RMS = 0.5 / sqrt(2) ~= 0.354.
      expect(rms).toBeGreaterThan(0.25);
      expect(rms).toBeLessThan(0.45);

      const estHz = zeroCrossings / 2 / (inspectFrames / SIMMIC_SAMPLE_RATE);
      expect(estHz).toBeGreaterThan(420);
      expect(estHz).toBeLessThan(460);
    } finally {
      await closeShm(handle);
    }
  });

  test("switch to non-looping file and play sets active=0 and playbackState=ended once EOF is reached", async () => {
    const handle = await openExistingShm(SHM_NAME, true);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      writeLastReadNs(handle.buffer, 0n);
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: shortTone1000Path,
        loop: false,
      });
      expect(switched.ok).toBe(true);
      expect(switched.source).toBe("file");
      expect(switched.loop).toBe(false);
      expect(switched.playbackState).toBe("armed");
      expect(switched.connected).toBe(false);

      const played = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(played.ok).toBe(true);
      expect(played.playbackState).toBe("playing");
      expect(played.connected).toBe(true);

      const finished = await waitFor(() => readHeader(handle.buffer).active === 0, 2000);
      expect(finished).toBe(true);

      const status = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(status.ok).toBe(true);
      expect(status.source).toBe("file");
      expect(status.playbackState).toBe("ended");
      expect(status.connected).toBe(false);

      // A 30 ms clip (1440 frames, shorter than the injector's 1920-frame priming cushion)
      // must publish its real frames plus SIMMIC_EOF_PAD_FRAMES zero padding so readers clear
      // priming and interpolation lookahead for every real sample.
      const wBeforeTiny = readHeader(handle.buffer).writeFrame;
      const tinySwitch = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tinyTone30msPath,
        loop: false,
      });
      expect(tinySwitch.ok).toBe(true);
      const tinyPlay = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(tinyPlay.ok).toBe(true);
      expect(await waitFor(() => readHeader(handle.buffer).active === 0, 2000)).toBe(true);

      const hTiny = readHeader(handle.buffer);
      expect(hTiny.startFrame).toBe(wBeforeTiny);
      const tinyTotal = Number(hTiny.writeFrame - hTiny.startFrame);
      expect(tinyTotal).toBe(1440 + SIMMIC_EOF_PAD_FRAMES);
      // Verify the 40 ms priming cushion + 512-frame callback lookahead (2434 frames) is satisfied.
      expect(tinyTotal).toBeGreaterThanOrEqual(1920 + 514);
      const tinyPcm = readRingFrames(handle.buffer, hTiny.startFrame, 1440);
      const tinyHz = estimateFreqHz(tinyPcm, 1440);
      expect(tinyHz).toBeGreaterThan(940);
      expect(tinyHz).toBeLessThan(1060);
      const tinyPad = readRingFrames(
        handle.buffer,
        hTiny.startFrame + 1440n,
        SIMMIC_EOF_PAD_FRAMES,
      );
      for (let i = 0; i < tinyPad.length; i++) {
        expect(tinyPad[i]).toBe(0);
      }
    } finally {
      await closeShm(handle);
    }
  });

  test("switch to silence (and none alias) sets active=0, stops advancing writeFrame, and rejects play", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(switched.ok).toBe(true);
      const play = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(play.ok).toBe(true);
      expect(await waitFor(() => readHeader(handle.buffer).active === 1, 1000)).toBe(true);

      const genBefore = readHeader(handle.buffer).streamGen;
      const silenced = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "silence",
      });
      expect(silenced.ok).toBe(true);
      expect(silenced.source).toBe("silence");
      expect(silenced.playbackState).toBe("idle");
      expect(silenced.connected).toBe(false);

      const playOnSilence = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(playOnSilence.ok).toBe(false);
      expect(playOnSilence.error).toContain("Select an audio file");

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

  test("invalid JSON, invalid switches, relative paths, and forbidden sources fail without disrupting active source", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(switched.ok).toBe(true);
      const started = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(started.ok).toBe(true);
      expect(started.connected).toBe(true);

      const invalidJson = await sendRawLine(SOCKET_PATH, "{not valid json\n");
      expect(invalidJson.ok).toBe(false);
      expect(invalidJson.error).toBe("invalid json");
      expect(invalidJson.source).toBe("file");
      expect(invalidJson.connected).toBe(true);

      const relativePath = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: "relative/tone.wav",
      });
      expect(relativePath.ok).toBe(false);
      expect(relativePath.source).toBe("file");
      expect(relativePath.connected).toBe(true);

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

  test("stream mode enforces prefill, resamples odd-chunk 44.1 kHz sine, fills underruns, handles overrun & eviction", async () => {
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
      expect(switched.playbackState).toBe("idle");
      expect(switched.connected).toBe(false);
      expect(readHeader(handle.buffer).active).toBe(0);
      expect(readHeader(handle.buffer).sourceKind).toBe(SIMMIC_SOURCE_STREAM);

      const playOnStream = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(playOnStream.ok).toBe(false);
      expect(playOnStream.error).toContain("Select an audio file");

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

      // Client 1 claims stream (48 kHz mono): send 10 ms (< 30 ms prefill) and confirm not yet active,
      // then top up to 40 ms (1920 frames) and confirm real samples + underrun silence.
      const client1 = await openAudioStream(SOCKET_PATH, { sampleRate: 48000, channels: 1 });
      expect(client1.reply.ok).toBe(true);
      expect(client1.reply.audio).toBe(true);
      expect(client1.reply.connected).toBe(false);

      const wStart = readHeader(handle.buffer).writeFrame;
      const markerSample = 12345;
      const firstPartFrames = 480; // 10 ms (< 30 ms prefill)
      const secondPartFrames = 1440; // +30 ms -> 40 ms total (1920 frames)
      const pushFrames = firstPartFrames + secondPartFrames;

      const part1 = Buffer.alloc(firstPartFrames * 2);
      for (let i = 0; i < firstPartFrames; i++) part1.writeInt16LE(markerSample, i * 2);
      client1.socket.write(framePcmChunk(part1));
      await new Promise((r) => setTimeout(r, 40));
      expect(readHeader(handle.buffer).active).toBe(0);

      const part2 = Buffer.alloc(secondPartFrames * 2);
      for (let i = 0; i < secondPartFrames; i++) part2.writeInt16LE(markerSample, i * 2);
      client1.socket.write(framePcmChunk(part2));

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
      // Send a 440 Hz cosine wave (non-zero at both start and end) split into odd chunk sizes.
      const client2 = await openAudioStream(SOCKET_PATH, { sampleRate: 44100, channels: 2 });
      expect(client2.reply.ok).toBe(true);
      expect(client2.reply.audio).toBe(true);

      const client1Evicted = await Promise.race([
        client1.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      expect(client1Evicted).toBe(true);

      const w2Start = readHeader(handle.buffer).writeFrame;
      const inRate = 44100;
      const inputFrames = 4410; // 100 ms -> 4800 expected output frames at 48 kHz
      const amp = 0.6;
      const freqHz = 440;
      const chunkPattern = [441, 137, 1, 251, 73, 1];
      const packets: Buffer[] = [];
      let cursor = 0;
      let patIdx = 0;
      while (cursor < inputFrames) {
        const chunkLen = Math.min(
          chunkPattern[patIdx % chunkPattern.length] ?? 1,
          inputFrames - cursor,
        );
        patIdx++;
        const chunkBuf = Buffer.alloc(chunkLen * 4);
        for (let i = 0; i < chunkLen; i++) {
          const sample = Math.round(
            Math.cos((2 * Math.PI * freqHz * (cursor + i)) / inRate) * amp * 32767,
          );
          chunkBuf.writeInt16LE(sample, i * 4);
          chunkBuf.writeInt16LE(-sample, i * 4 + 2);
        }
        packets.push(framePcmChunk(chunkBuf));
        cursor += chunkLen;
      }
      client2.socket.write(Buffer.concat(packets));

      const expectedOutFrames = Math.round((inputFrames * SIMMIC_SAMPLE_RATE) / inRate);
      const tailSilenceFrames = 960;
      const client2Written = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >=
            w2Start + BigInt(expectedOutFrames + tailSilenceFrames),
        2000,
      );
      expect(client2Written).toBe(true);

      const capturedLen = expectedOutFrames + tailSilenceFrames;
      const captured = readRingFrames(handle.buffer, w2Start, capturedLen);
      // Scan backwards to find the last non-zero resampled frame before underrun silence.
      let lastNonZero = -1;
      for (let i = capturedLen - 1; i >= 0; i--) {
        if ((captured[i * 2] ?? 0) !== 0 || (captured[i * 2 + 1] ?? 0) !== 0) {
          lastNonZero = i;
          break;
        }
      }
      const actualOutFrames = lastNonZero + 1;
      expect(Math.abs(actualOutFrames - expectedOutFrames)).toBeLessThanOrEqual(2);

      const maxResampledSlope = ((2 * Math.PI * freqHz) / SIMMIC_SAMPLE_RATE) * amp * 32767;
      let maxStepL = 0;
      let maxStepR = 0;
      for (let i = 0; i < actualOutFrames; i++) {
        const l = captured[i * 2] ?? 0;
        const r = captured[i * 2 + 1] ?? 0;
        expect(l + r).toBe(0);
        if (i > 0) {
          const stepL = Math.abs(l - (captured[(i - 1) * 2] ?? 0));
          const stepR = Math.abs(r - (captured[(i - 1) * 2 + 1] ?? 0));
          if (stepL > maxStepL) maxStepL = stepL;
          if (stepR > maxStepR) maxStepR = stepR;
        }
      }
      expect(maxStepL).toBeLessThanOrEqual(maxResampledSlope + 35);
      expect(maxStepR).toBeLessThanOrEqual(maxResampledSlope + 35);

      // Closing Client 2 must stop the stream pacer and set active = 0.
      client2.socket.end();
      await client2.closed;

      const deactivated = await waitFor(() => readHeader(handle.buffer).active === 0, 1500);
      expect(deactivated).toBe(true);

      const wStopped = readHeader(handle.buffer).writeFrame;
      await new Promise((r) => setTimeout(r, 100));
      expect(readHeader(handle.buffer).writeFrame).toBe(wStopped);

      // Jitter buffer overrun (> 250 ms burst): scan captured window for < 12000 frames of 1111
      // followed by 12000 contiguous frames of 2222 (resilient to read coalescing/splitting).
      const client3 = await openAudioStream(SOCKET_PATH, { sampleRate: 48000, channels: 1 });
      expect(client3.reply.ok).toBe(true);
      const w3Start = readHeader(handle.buffer).writeFrame;
      const burstFrames = 12_000; // 250 ms = full jitter buffer capacity
      const oldBurst = Buffer.alloc(burstFrames * 2);
      const newBurst = Buffer.alloc(burstFrames * 2);
      for (let i = 0; i < burstFrames; i++) {
        oldBurst.writeInt16LE(1111, i * 2);
        newBurst.writeInt16LE(2222, i * 2);
      }
      client3.socket.write(Buffer.concat([framePcmChunk(oldBurst), framePcmChunk(newBurst)]));

      // Wait until at least 16,800 frames (350 ms) have drained so all surviving 1111 + 12000 of 2222 landed.
      const overrunWindowFrames = 16_800;
      const overrunAdvanced = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >= w3Start + BigInt(overrunWindowFrames),
        2000,
      );
      expect(overrunAdvanced).toBe(true);

      const overrunPcm = readRingFrames(handle.buffer, w3Start, overrunWindowFrames);
      let count1111 = 0;
      let idx = 0;
      while (idx < overrunWindowFrames && overrunPcm[idx * 2] === 1111) {
        count1111++;
        idx++;
      }
      let run2222 = 0;
      while (idx < overrunWindowFrames && overrunPcm[idx * 2] === 2222) {
        run2222++;
        idx++;
      }
      expect(count1111).toBeLessThan(burstFrames);
      expect(run2222).toBe(burstFrames);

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

      // Switching source away from "stream" evicts an active stream owner cleanly.
      const client4 = await openAudioStream(SOCKET_PATH, { sampleRate: 48000, channels: 1 });
      expect(client4.reply.ok).toBe(true);
      const swSilence = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "silence",
      });
      expect(swSilence.ok).toBe(true);
      const client4Evicted = await Promise.race([
        client4.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      expect(client4Evicted).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("reports protocol, helperRevision, and incrementing streamSelection, and rejects stale audio selection without evicting active owner", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    let activeClient: { socket: net.Socket; reply: HelperReply; closed: Promise<void> } | null =
      null;
    try {
      const silenceStatus = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "silence",
      });
      expect(silenceStatus.ok).toBe(true);
      expect(silenceStatus.protocol).toBe(SIMMIC_RING_VERSION);
      expect(silenceStatus.helperRevision).toBe(1);
      expect(silenceStatus.streamSelection).toBeUndefined();

      const sw1 = await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "stream" });
      expect(sw1.ok).toBe(true);
      expect(sw1.protocol).toBe(SIMMIC_RING_VERSION);
      expect(sw1.helperRevision).toBe(1);
      expect(typeof sw1.streamSelection).toBe("number");
      const sel1 = sw1.streamSelection!;
      expect(sel1).toBeGreaterThan(0);

      const sw2 = await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "stream" });
      expect(sw2.ok).toBe(true);
      const sel2 = sw2.streamSelection!;
      expect(sel2).toBeGreaterThan(sel1);

      const statusInStream = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(statusInStream.ok).toBe(true);
      expect(statusInStream.protocol).toBe(SIMMIC_RING_VERSION);
      expect(statusInStream.helperRevision).toBe(1);
      expect(statusInStream.streamSelection).toBe(sel2);

      // Claim stream with current selection.
      activeClient = await openAudioStream(SOCKET_PATH, {
        sampleRate: 48000,
        channels: 1,
        selection: sel2,
      });
      expect(activeClient.reply.ok).toBe(true);
      expect(activeClient.reply.audio).toBe(true);

      // Stale selection (sel1) and invalid selection types must be rejected WITHOUT evicting activeClient.
      const staleClaim = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: 48000,
        channels: 1,
        selection: sel1,
      });
      expect(staleClaim.ok).toBe(false);
      expect(staleClaim.error).toContain("selected again");

      const boolSelection = await sendHelperCommand(SOCKET_PATH, {
        action: "audio",
        sampleRate: 48000,
        channels: 1,
        selection: true,
      });
      expect(boolSelection.ok).toBe(false);

      const activeWasEvicted = await Promise.race([
        activeClient.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 120)),
      ]);
      expect(activeWasEvicted).toBe(false);

      // Confirm activeClient still owns the stream and can push PCM frames into SHM.
      const wStart = readHeader(handle.buffer).writeFrame;
      const pushFrames = 1920; // 40 ms >= 30 ms prefill
      const pcm = Buffer.alloc(pushFrames * 2);
      for (let i = 0; i < pushFrames; i++) pcm.writeInt16LE(7777, i * 2);
      activeClient.socket.write(framePcmChunk(pcm));

      const wrote = await waitFor(
        () =>
          readHeader(handle.buffer).active === 1 &&
          readHeader(handle.buffer).writeFrame >= wStart + BigInt(pushFrames),
        1500,
      );
      expect(wrote).toBe(true);
      const frames = readRingFrames(handle.buffer, wStart, pushFrames);
      expect(frames[0]).toBe(7777);
      expect(frames[1]).toBe(7777);
    } finally {
      if (activeClient) {
        activeClient.socket.end();
        await activeClient.closed;
      }
      await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "silence" });
      await closeShm(handle);
    }
  });

  test("rejects embedded NUL path and empty 0-frame WAV without crashing or disrupting active source", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(switched.ok).toBe(true);
      const started = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(started.ok).toBe(true);
      expect(started.connected).toBe(true);

      // Embedded NUL byte must return an error reply without throwing NSCharacterConversionException.
      const nulReply = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: `${tone440Path}\u0000.wav`,
      });
      expect(nulReply.ok).toBe(false);
      expect(nulReply.source).toBe("file");
      expect(nulReply.connected).toBe(true);

      // Empty 0-frame WAV must be rejected before stopping the current source.
      const emptyReply = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: emptyWavPath,
      });
      expect(emptyReply.ok).toBe(false);
      expect(emptyReply.error).toContain("empty");
      expect(emptyReply.source).toBe("file");
      expect(emptyReply.connected).toBe(true);

      // Verify the previous looping file is still actively writing frames.
      const wBefore = readHeader(handle.buffer).writeFrame;
      expect(await waitFor(() => readHeader(handle.buffer).writeFrame > wBefore, 1000)).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("switching to a file right after a reader heartbeat stops stays armed until a newer heartbeat arrives", async () => {
    const handle = await openExistingShm(SHM_NAME, true);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "silence" });

      // Simulate a recording app whose lastReadNs heartbeat arrived immediately before the switch
      // (well within the 200 ms reader-active window).
      writeLastReadNs(handle.buffer, await nowNs());
      const wBefore = readHeader(handle.buffer).writeFrame;

      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: twoTonePath,
        loop: false,
      });
      expect(switched.ok).toBe(true);
      expect(switched.playbackState).toBe("armed");
      expect(switched.connected).toBe(false);

      // Must stay armed and not write frames despite the stale recent heartbeat.
      await new Promise((r) => setTimeout(r, 120));
      const stillArmed = readHeader(handle.buffer);
      expect(stillArmed.active).toBe(0);
      expect(stillArmed.writeFrame).toBe(wBefore);

      // A newer heartbeat arriving after arming must wake playback immediately.
      writeLastReadNs(handle.buffer, await nowNs());
      const woke = await waitFor(() => readHeader(handle.buffer).active === 1, 1000);
      expect(woke).toBe(true);
    } finally {
      writeLastReadNs(handle.buffer, 0n);
      await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "silence" });
      await closeShm(handle);
    }
  });

  test("startup with missing --source file falls back to silence, reports initialError, and clears it after valid switch", async () => {
    const initShm = `/ssmic-init-${TAG}`;
    const initSock = `/tmp/ssmic-init-${TAG}.sock`;
    const missingFile = join(tempDir, "startup-missing.wav");
    let stderr = "";
    const proc = spawn(
      HELPER_PATH,
      ["--shm", initShm, "--socket", initSock, "--source", "file", "--arg", missingFile],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      const status = await waitForHelperReady(initSock, proc, 5000);
      expect(status).not.toBeNull();
      if (!status) {
        throw new Error(`fallback helper failed to start\nstderr:\n${stderr.slice(0, 800)}`);
      }
      expect(status.ok).toBe(true);
      expect(status.protocol).toBe(SIMMIC_RING_VERSION);
      expect(status.helperRevision).toBe(1);
      expect(status.source).toBe("silence");
      expect(status.connected).toBe(false);
      expect(typeof status.initialError).toBe("string");
      expect(status.initialError!.length).toBeGreaterThan(0);

      const recovered = await sendHelperCommand(initSock, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: false,
      });
      expect(recovered.ok).toBe(true);
      expect(recovered.source).toBe("file");
      expect(recovered.initialError).toBeUndefined();

      const afterStatus = await sendHelperCommand(initSock, { action: "status" });
      expect(afterStatus.ok).toBe(true);
      expect(afterStatus.initialError).toBeUndefined();
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          proc.once("exit", () => resolve());
        });
        try {
          proc.kill("SIGTERM");
        } catch {}
        const clean = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
        ]);
        if (!clean && proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      }
      try {
        const sys = await loadFfi();
        sys.shm_unlink(Buffer.from(`${initShm}\0`));
      } catch {}
      try {
        rmSync(initSock, { force: true });
      } catch {}
    }
  });

  test("SIGTERM while a looping file source is actively writing cleanly exits and unlinks shm and socket", async () => {
    expect(helper).not.toBeNull();
    if (!helper) return;

    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "file",
        arg: tone440Path,
        loop: true,
      });
      expect(switched.ok).toBe(true);
      const play = await sendHelperCommand(SOCKET_PATH, { action: "play" });
      expect(play.ok).toBe(true);
      expect(play.connected).toBe(true);
      const wBefore = readHeader(handle.buffer).writeFrame;
      expect(await waitFor(() => readHeader(handle.buffer).writeFrame > wBefore, 1000)).toBe(true);
    } finally {
      await closeShm(handle);
    }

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
