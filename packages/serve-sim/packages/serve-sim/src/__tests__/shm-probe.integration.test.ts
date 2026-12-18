import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcessByStdio } from "child_process";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import net from "net";

import { pollUntil, writeBmp } from "./helpers";

const HELPER_PATH = join(import.meta.dir, "../../dist/simcam/serve-sim-camera-helper");

const SIMCAM_MAGIC = 0x53434d31;
const SIMCAM_PIXEL_BGRA = 0;
const HEADER_BYTES = 64;
const SURFACE_RING = 4;
// SimCamSurfaceTable: surfaceCount + latestIndex + ids[SURFACE_RING].
const TABLE_BYTES = 4 + 4 + SURFACE_RING * 4;
const CONTROL_BYTES = HEADER_BYTES + TABLE_BYTES;
// SimCamContentRect per ring slot: x, y, width, height as uint16.
const CONTENT_BYTES = SURFACE_RING * 8;
const CANVAS_SIZE = 1280;
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// A 0.1 s mono 16-bit silent WAV: a media file that AVFoundation opens but
// that has an audio track and no video track.
function silentWav(): Buffer {
  const sampleRate = 8000;
  const dataBytes = (sampleRate / 10) * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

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
}

let lib:
  | undefined
  | {
      shm_open: (name: Buffer, oflag: number, mode: number) => number;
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
  const { dlopen, FFIType, read } = await import("bun:ffi");
  void read;
  const handle = dlopen("libSystem.dylib", {
    shm_open: { args: [FFIType.cstring, FFIType.i32, FFIType.u16], returns: FFIType.i32 },
    mmap: {
      args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64],
      returns: FFIType.ptr,
    },
    munmap: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    shm_unlink: { args: [FFIType.cstring], returns: FFIType.i32 },
  });
  const { toArrayBuffer } = await import("bun:ffi");
  lib = {
    shm_open: (name, oflag, mode) =>
      Number(handle.symbols.shm_open(name as never, oflag, mode) as number),
    mmap: (addr, len, prot, flags, fd, offset) =>
      handle.symbols.mmap(addr as never, len as never, prot, flags, fd, offset as never) as unknown,
    munmap: (addr, len) => Number(handle.symbols.munmap(addr as never, len as never) as number),
    close: (fd) => Number(handle.symbols.close(fd) as number),
    shm_unlink: (name) => Number(handle.symbols.shm_unlink(name as never) as number),
    toArrayBuffer: (ptr, off, len) => toArrayBuffer(ptr as never, off, len),
  };
  return lib;
}

async function openExistingShm(name: string): Promise<ShmHandle | null> {
  const sys = await loadFfi();
  const fd = sys.shm_open(Buffer.from(`${name}\0`), 0, 0);
  if (fd < 0) return null;
  const size = CONTROL_BYTES + CONTENT_BYTES;
  const ptr = sys.mmap(null, BigInt(size), 1, 1, fd, 0n);
  if (!ptr) {
    sys.close(fd);
    return null;
  }
  const buffer = sys.toArrayBuffer(ptr, 0, size);
  return { ptr, buffer, fd, size };
}

async function closeShm(handle: ShmHandle): Promise<void> {
  const sys = await loadFfi();
  sys.munmap(handle.ptr, BigInt(handle.size));
  sys.close(handle.fd);
}

function readHeader(buffer: ArrayBuffer): {
  magic: number;
  version: number;
  width: number;
  height: number;
  pixelFormat: number;
  bytesPerRow: number;
  pixelByteSize: bigint;
  frameSeq: bigint;
  timestampNs: bigint;
  mirrorMode: number;
} {
  const view = new DataView(buffer);
  return {
    magic: view.getUint32(0, true),
    version: view.getUint32(4, true),
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    pixelFormat: view.getUint32(16, true),
    bytesPerRow: view.getUint32(20, true),
    pixelByteSize: view.getBigUint64(24, true),
    frameSeq: view.getBigUint64(32, true),
    timestampNs: view.getBigUint64(40, true),
    mirrorMode: view.getUint8(48),
  };
}

function readSurfaceTable(buffer: ArrayBuffer): {
  surfaceCount: number;
  latestIndex: number;
  ids: number[];
} {
  const view = new DataView(buffer);
  const surfaceCount = view.getUint32(HEADER_BYTES, true);
  const latestIndex = view.getUint32(HEADER_BYTES + 4, true);
  const ids: number[] = [];
  for (let i = 0; i < SURFACE_RING; i++) {
    ids.push(view.getUint32(HEADER_BYTES + 8 + i * 4, true));
  }
  return { surfaceCount, latestIndex, ids };
}

/** Where the upright source sits in the newest surface. */
function readContent(buffer: ArrayBuffer): { x: number; y: number; width: number; height: number } {
  const view = new DataView(buffer);
  const offset = CONTROL_BYTES + readSurfaceTable(buffer).latestIndex * 8;
  return {
    x: view.getUint16(offset, true),
    y: view.getUint16(offset + 2, true),
    width: view.getUint16(offset + 4, true),
    height: view.getUint16(offset + 6, true),
  };
}

let iosurface:
  | undefined
  | {
      lookup: (id: number) => unknown;
      width: (surface: unknown) => number;
      height: (surface: unknown) => number;
      release: (surface: unknown) => void;
      incrementUse: (surface: unknown) => void;
      decrementUse: (surface: unknown) => void;
      readPixel: (surface: unknown, x: number, y: number) => [number, number, number, number];
    };

async function loadIOSurface(): Promise<NonNullable<typeof iosurface>> {
  if (iosurface) return iosurface;
  const { dlopen, FFIType, toArrayBuffer } = await import("bun:ffi");
  const io = dlopen("/System/Library/Frameworks/IOSurface.framework/IOSurface", {
    IOSurfaceLookup: { args: [FFIType.u32], returns: FFIType.ptr },
    IOSurfaceGetWidth: { args: [FFIType.ptr], returns: FFIType.u64 },
    IOSurfaceGetHeight: { args: [FFIType.ptr], returns: FFIType.u64 },
    IOSurfaceGetBytesPerRow: { args: [FFIType.ptr], returns: FFIType.u64 },
    IOSurfaceGetBaseAddress: { args: [FFIType.ptr], returns: FFIType.ptr },
    IOSurfaceLock: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    IOSurfaceUnlock: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    IOSurfaceIncrementUseCount: { args: [FFIType.ptr], returns: FFIType.void },
    IOSurfaceDecrementUseCount: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
    CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const kIOSurfaceLockReadOnly = 1;
  iosurface = {
    lookup: (id) => io.symbols.IOSurfaceLookup(id) as unknown,
    width: (s) => Number(io.symbols.IOSurfaceGetWidth(s as never) as bigint),
    height: (s) => Number(io.symbols.IOSurfaceGetHeight(s as never) as bigint),
    release: (s) => {
      cf.symbols.CFRelease(s as never);
    },
    incrementUse: (s) => {
      io.symbols.IOSurfaceIncrementUseCount(s as never);
    },
    decrementUse: (s) => {
      io.symbols.IOSurfaceDecrementUseCount(s as never);
    },
    readPixel: (s, x, y) => {
      io.symbols.IOSurfaceLock(s as never, kIOSurfaceLockReadOnly, null as never);
      try {
        const bpr = Number(io.symbols.IOSurfaceGetBytesPerRow(s as never) as bigint);
        const base = io.symbols.IOSurfaceGetBaseAddress(s as never);
        const bytes = new Uint8Array(toArrayBuffer(base as never, y * bpr + x * 4, 4));
        // BGRA byte order → [R, G, B, A].
        return [bytes[2]!, bytes[1]!, bytes[0]!, bytes[3]!];
      } finally {
        io.symbols.IOSurfaceUnlock(s as never, kIOSurfaceLockReadOnly, null as never);
      }
    },
  };
  return iosurface;
}

function sendHelperCommand(socketPath: string, cmd: object, timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    c.on("data", (d) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0 && !settled) {
        settled = true;
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
        c.end();
      }
    });
    c.on("error", (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    c.on("close", () => {
      if (!settled) {
        settled = true;
        reject(new Error("socket closed before reply"));
      }
    });
    c.write(JSON.stringify(cmd) + "\n");
    setTimeout(() => {
      if (!settled) {
        settled = true;
        c.destroy();
        reject(new Error("helper command timed out"));
      }
    }, timeoutMs).unref();
  });
}

function waitFor(check: () => boolean | Promise<boolean>, budgetMs: number): Promise<boolean> {
  return pollUntil(check, budgetMs, 50);
}

const describeIf = shouldRun ? describe : describe.skip;

describeIf("SimCameraHelper shm probe", () => {
  const TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-10);
  const SHM_NAME = `/sscam-tst-${TAG}`;
  const SOCKET_PATH = `/tmp/sscam-tst-${TAG}.sock`;
  let helper: ChildProcessByStdio<null, null, null> | null = null;
  let helperStderr = "";

  beforeAll(async () => {
    helper = spawn(
      HELPER_PATH,
      ["--shm", SHM_NAME, "--socket", SOCKET_PATH, "--source", "placeholder"],
      { stdio: ["ignore", "ignore", "pipe"] },
    ) as unknown as ChildProcessByStdio<null, null, null>;
    const stderr = (helper as unknown as { stderr: NodeJS.ReadableStream | null }).stderr;
    stderr?.on("data", (chunk: Buffer) => {
      helperStderr += chunk.toString();
    });

    const ok = await waitFor(() => existsSync(SOCKET_PATH), 5000);
    if (!ok) {
      throw new Error(
        `helper never bound socket ${SOCKET_PATH}\n` +
          `helper stderr (first 600 chars):\n${helperStderr.slice(0, 600)}`,
      );
    }
  }, 10_000);

  afterAll(async () => {
    if (helper && !helper.killed) {
      try {
        helper.kill("SIGTERM");
      } catch {}
    }
    try {
      const sys = await loadFfi();
      sys.shm_unlink(Buffer.from(`${SHM_NAME}\0`));
    } catch {}
  });

  test("publishes a shm region with the documented header layout", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const header = readHeader(handle.buffer);
      expect(header.magic).toBe(SIMCAM_MAGIC);
      expect(header.version).toBe(3);
      expect(header.width).toBe(CANVAS_SIZE);
      expect(header.height).toBe(CANVAS_SIZE);
      expect(header.pixelFormat).toBe(SIMCAM_PIXEL_BGRA);
      expect(header.bytesPerRow).toBeGreaterThanOrEqual(CANVAS_SIZE * 4);
      expect(header.pixelByteSize).toBe(BigInt(CANVAS_SIZE * CANVAS_SIZE * 4));
    } finally {
      await closeShm(handle);
    }
  });

  test("frame sequence number advances while running", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const start = readHeader(handle.buffer).frameSeq;
      const advanced = await waitFor(() => readHeader(handle.buffer).frameSeq > start, 2000);
      expect(advanced).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("publishes an IOSurface ring resolvable by global id", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const table = readSurfaceTable(handle.buffer);
      expect(table.surfaceCount).toBe(SURFACE_RING);
      expect(table.latestIndex).toBeLessThan(table.surfaceCount);
      const latestSurfaceId = table.ids[table.latestIndex];
      if (latestSurfaceId === undefined) {
        throw new Error(`missing IOSurface ID at index ${table.latestIndex}`);
      }
      // All ring slots carry a distinct, non-zero global surface id.
      const unique = new Set(table.ids);
      expect(unique.size).toBe(SURFACE_RING);
      expect(table.ids.every((id) => id > 0)).toBe(true);

      // The latest surface resolves cross-process and matches the header dims.
      const io = await loadIOSurface();
      const surface = io.lookup(latestSurfaceId);
      expect(surface).toBeTruthy();
      if (surface) {
        expect(io.width(surface)).toBe(CANVAS_SIZE);
        expect(io.height(surface)).toBe(CANVAS_SIZE);
        io.release(surface);
      }
    } finally {
      await closeShm(handle);
    }
  });

  test("latestIndex stays in range as frames advance", async () => {
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const initialFrameSeq = readHeader(handle.buffer).frameSeq;
      const moved = await waitFor(() => {
        const header = readHeader(handle.buffer);
        const t = readSurfaceTable(handle.buffer);
        return header.frameSeq !== initialFrameSeq && t.latestIndex < t.surfaceCount;
      }, 1000);
      expect(moved).toBe(true);
    } finally {
      await closeShm(handle);
    }
  });

  test("control socket replies to status + switch + setMirror commands", async () => {
    const status = await sendHelperCommand(SOCKET_PATH, { action: "status" });
    expect(status.ok).toBe(true);
    expect(typeof status.source).toBe("string");
    // serve-sim replaces a running helper that reports another protocol or helper revision.
    expect(status.protocol).toBe(3);
    expect(status.helperRevision).toBe(1);

    const swapped = await sendHelperCommand(SOCKET_PATH, {
      action: "switch",
      source: "placeholder",
    });
    expect(swapped.ok).toBe(true);
    expect(swapped.source).toBe("placeholder");

    const mirror = await sendHelperCommand(SOCKET_PATH, {
      action: "setMirror",
      mode: "off",
    });
    expect(mirror.ok).toBe(true);
    expect(mirror.mirror).toBe("off");
  });

  test("dimensions and aspect ratio survive a SwitchSource call", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      const header = readHeader(handle.buffer);
      expect(header.width).toBe(CANVAS_SIZE);
      expect(header.height).toBe(CANVAS_SIZE);
      expect(header.bytesPerRow).toBeGreaterThanOrEqual(header.width * 4);
      expect(readContent(handle.buffer)).toEqual({
        x: 0,
        y: 0,
        width: CANVAS_SIZE,
        height: CANVAS_SIZE,
      });
    } finally {
      await closeShm(handle);
    }
  });

  test("a field of the wrong type gets an error reply and the helper keeps running", async () => {
    const reply = await sendHelperCommand(SOCKET_PATH, { action: "switch", source: 5 });
    expect(reply.ok).toBe(false);
    expect(reply.error).toBe("unknown source");
    const mirror = await sendHelperCommand(SOCKET_PATH, { action: "setMirror", mode: ["on"] });
    expect(mirror.ok).toBe(false);
    expect((await sendHelperCommand(SOCKET_PATH, { action: "status" })).ok).toBe(true);
  });

  test("an image records where its fitted source sits in the canvas", async () => {
    const bmp = join(dirname(SOCKET_PATH), `sscam-wide-${TAG}.bmp`);
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      writeBmp(bmp, 16, 9, () => [0, 0, 0]);
      const switched = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "image",
        arg: bmp,
      });
      expect(switched.ok).toBe(true);
      expect(readContent(handle.buffer)).toEqual({ x: 0, y: 280, width: 1280, height: 720 });
    } finally {
      await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
      await closeShm(handle);
      rmSync(bmp, { force: true });
    }
  });

  test("a failed switch keeps the previous source connected", async () => {
    const restored = await sendHelperCommand(SOCKET_PATH, {
      action: "switch",
      source: "placeholder",
    });
    expect(restored.ok).toBe(true);
    expect(restored.connected).toBe(true);

    const failed = await sendHelperCommand(SOCKET_PATH, {
      action: "switch",
      source: "image",
      arg: join(SOCKET_PATH, "..", "serve-sim-no-such-image.png"),
    });
    expect(failed.ok).toBe(false);
    expect(String(failed.error)).toContain("image");

    const after = await sendHelperCommand(SOCKET_PATH, { action: "status" });
    expect(after.source).toBe("placeholder");
    expect(after.connected).toBe(true);
  });

  test("an image that cannot be published fails the switch and keeps the previous source", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    const io = await loadIOSurface();
    const png = join(dirname(SOCKET_PATH), `sscam-tst-${TAG}.png`);
    const holds: unknown[] = [];
    let inUse = false;
    try {
      writeFileSync(png, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
      for (const id of readSurfaceTable(handle.buffer).ids) {
        const surface = id === 0 ? null : io.lookup(id);
        if (surface) holds.push(surface);
      }
      expect(holds.length).toBeGreaterThan(0);
      // Holding every surface in use leaves PublishFrame no ring slot to write into.
      for (const surface of holds) io.incrementUse(surface);
      inUse = true;

      const failed = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "image",
        arg: png,
      });
      expect(failed.ok).toBe(false);
      expect(String(failed.error)).toContain("no writable camera frame buffer");
      expect(failed.source).toBe("placeholder");
    } finally {
      for (const surface of holds) {
        if (inUse) io.decrementUse(surface);
        io.release(surface);
      }
      rmSync(png, { force: true });
      await closeShm(handle);
    }
    const after = await sendHelperCommand(SOCKET_PATH, { action: "status" });
    expect(after.source).toBe("placeholder");
  });

  test("a failed switch keeps the published image frame without reading its file again", async () => {
    const png = join(dirname(SOCKET_PATH), `sscam-tst-${TAG}-kept.png`);
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    try {
      writeFileSync(png, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
      const image = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "image",
        arg: png,
      });
      expect(image.ok).toBe(true);
      expect(image.source).toBe("image");
      rmSync(png, { force: true });
      const seqBefore = readHeader(handle.buffer).frameSeq;

      const failed = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "image",
        arg: join(dirname(SOCKET_PATH), "serve-sim-no-such-image.png"),
      });
      expect(failed.ok).toBe(false);

      const after = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(after.source).toBe("image");
      expect(after.connected).toBe(true);
      expect(readHeader(handle.buffer).frameSeq).toBe(seqBefore);
    } finally {
      rmSync(png, { force: true });
      await closeShm(handle);
    }
  });

  test("a video file with no video track fails the switch and keeps the previous source", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const wav = join(dirname(SOCKET_PATH), `sscam-tst-${TAG}-audio.wav`);
    try {
      writeFileSync(wav, silentWav());
      const failed = await sendHelperCommand(SOCKET_PATH, {
        action: "switch",
        source: "video",
        arg: wav,
      });
      expect(failed.ok).toBe(false);
      expect(String(failed.error)).toContain("no video track");
      expect(failed.source).toBe("placeholder");
      expect(failed.connected).toBe(true);
    } finally {
      rmSync(wav, { force: true });
    }
    const after = await sendHelperCommand(SOCKET_PATH, { action: "status" });
    expect(after.source).toBe("placeholder");
    expect(after.connected).toBe(true);
  });

  // Samples frameSeq while `pending` runs, and for at least `minWindowMs`, so a
  // stopped source shows up as a gap. The placeholder asks for 30 fps, but on the
  // CI VM it published about 10 fps (gaps up to 103 ms, 2026-12-17), so one
  // 100 ms sample after a fast reply could see no new frame.
  async function frameSeqsDuring<T>(
    buffer: ArrayBuffer,
    pending: Promise<T>,
    minWindowMs = 500,
  ): Promise<{ result: T; seqs: bigint[] }> {
    const started = performance.now();
    const seqs: bigint[] = [readHeader(buffer).frameSeq];
    let finished = false;
    const sampler = (async () => {
      while (!finished) {
        await new Promise((r) => setTimeout(r, 100));
        seqs.push(readHeader(buffer).frameSeq);
      }
    })();
    try {
      return { result: await pending, seqs };
    } finally {
      const left = minWindowMs - (performance.now() - started);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
      finished = true;
      await sampler;
    }
  }

  test("a failed video switch never stops the current source", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    const wav = join(dirname(SOCKET_PATH), `sscam-tst-${TAG}-audio-only.wav`);
    const starts = () => helperStderr.split("placeholder source running").length;
    try {
      writeFileSync(wav, silentWav());
      const startsBefore = starts();
      const { result: failed, seqs } = await frameSeqsDuring(
        handle.buffer,
        sendHelperCommand(SOCKET_PATH, { action: "switch", source: "video", arg: wav }),
      );
      expect(failed.ok).toBe(false);
      expect(String(failed.error)).toContain("no video track");
      // A restarted placeholder logs again; the kept one does not.
      await new Promise((r) => setTimeout(r, 200));
      expect(starts()).toBe(startsBefore);
      const seqAfter = readHeader(handle.buffer).frameSeq;
      await new Promise((r) => setTimeout(r, 300));
      expect(readHeader(handle.buffer).frameSeq).toBeGreaterThan(seqAfter);
      expect(seqs.at(-1)!).toBeGreaterThan(seqs[0]!);
    } finally {
      rmSync(wav, { force: true });
      await closeShm(handle);
    }
  });

  test("a video whose first frame is not ready in time fails before the client gives up", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    // Reading a FIFO blocks until a writer opens it, so this "video" never becomes ready.
    const fifo = join(dirname(SOCKET_PATH), `sscam-tst-${TAG}-slow.mov`);
    const starts = () => helperStderr.split("placeholder source running").length;
    try {
      execFileSync("mkfifo", [fifo]);
      const startsBefore = starts();
      const started = Date.now();
      const { result: failed, seqs } = await frameSeqsDuring(
        handle.buffer,
        // The CLI's client gives up after 3 s; the helper must reply first.
        sendHelperCommand(SOCKET_PATH, { action: "switch", source: "video", arg: fifo }, 2900),
      );
      expect(Date.now() - started).toBeLessThan(2900);
      expect(failed.ok).toBe(false);
      expect(String(failed.error)).toContain("not ready");
      expect(failed.source).toBe("placeholder");
      expect(failed.connected).toBe(true);
      expect(starts()).toBe(startsBefore);
      // Frames kept arriving while the switch waited: every 300 ms window advanced.
      expect(seqs.length).toBeGreaterThan(10);
      for (let i = 3; i < seqs.length; i++) expect(seqs[i]!).toBeGreaterThan(seqs[i - 3]!);
      const seqAfter = readHeader(handle.buffer).frameSeq;
      await new Promise((r) => setTimeout(r, 300));
      expect(readHeader(handle.buffer).frameSeq).toBeGreaterThan(seqAfter);
      const after = await sendHelperCommand(SOCKET_PATH, { action: "status" });
      expect(after.source).toBe("placeholder");
    } finally {
      // Let the abandoned read see end of file, so it ends and releases what it opened.
      try {
        const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
        closeSync(fd);
      } catch {}
      rmSync(fifo, { force: true });
      await closeShm(handle);
    }
  });

  test("placeholder renders the blueprint vertical gradient into the surface", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    const io = await loadIOSurface();
    try {
      const table = readSurfaceTable(handle.buffer);
      const surface = io.lookup(table.ids[table.latestIndex]!);
      expect(surface).toBeTruthy();
      if (!surface) return;
      try {
        // Off-grid samples: top is #019EFF (1, 158, 255), bottom is #0168D4 (1, 104, 212).
        const top = io.readPixel(surface, 10, 10);
        const bottom = io.readPixel(surface, 10, CANVAS_SIZE - 10);
        expect(top[0]).toBeLessThanOrEqual(5);
        expect(top[1]).toBeGreaterThanOrEqual(150);
        expect(top[2]).toBeGreaterThanOrEqual(248);
        expect(top[3]).toBe(255);
        expect(bottom[0]).toBeLessThanOrEqual(5);
        expect(bottom[1]).toBeLessThanOrEqual(112);
        expect(bottom[1]).toBeGreaterThanOrEqual(98);
        expect(bottom[2]).toBeLessThanOrEqual(220);
        expect(bottom[2]).toBeGreaterThanOrEqual(205);
        expect(bottom[3]).toBe(255);
      } finally {
        io.release(surface);
      }
    } finally {
      await closeShm(handle);
    }
  });

  test("stream decodes JPEG, oversized JPEG, and BMP frames into their fitted rects", async () => {
    const dir = dirname(SOCKET_PATH);
    const makeQuadJpeg = (name: string, width: number, height: number): Buffer => {
      const bmp = join(dir, `sscam-${name}-${TAG}.bmp`);
      const jpg = join(dir, `sscam-${name}-${TAG}.jpg`);
      writeBmp(bmp, width, height, (x, y) =>
        y < height / 2
          ? x < width / 2
            ? [255, 0, 0]
            : [0, 255, 0]
          : x < width / 2
            ? [0, 0, 255]
            : [255, 255, 255],
      );
      execFileSync(
        "sips",
        ["-s", "format", "jpeg", "-s", "formatOptions", "90", bmp, "--out", jpg],
        {
          stdio: "ignore",
        },
      );
      const bytes = readFileSync(jpg);
      rmSync(bmp, { force: true });
      rmSync(jpg, { force: true });
      return bytes;
    };
    const bmp4 = join(dir, `sscam-bmp4-${TAG}.bmp`);
    writeBmp(bmp4, 4, 4, () => [255, 0, 0]);
    const bmpBytes = readFileSync(bmp4);
    rmSync(bmp4, { force: true });

    const jpg1280 = makeQuadJpeg("quad1280", 1280, 960);
    const jpgBig = makeQuadJpeg("quadbig", 1600, 900);
    const handle = await openExistingShm(SHM_NAME);
    expect(handle).not.toBeNull();
    if (!handle) return;
    const io = await loadIOSurface();

    const switched = await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "stream" });
    expect(switched.ok).toBe(true);

    const frameSock = net.createConnection(SOCKET_PATH);
    try {
      await new Promise<void>((resolve, reject) => {
        let buf = "";
        frameSock.once("connect", () => {
          frameSock.write(
            JSON.stringify({ action: "frames", selection: switched.streamSelection }) + "\n",
          );
        });
        frameSock.on("data", (d) => {
          buf += d.toString();
          if (buf.includes("\n")) {
            const reply = JSON.parse(buf.slice(0, buf.indexOf("\n")));
            if (reply.ok) resolve();
            else reject(new Error(reply.error ?? "frames handshake failed"));
          }
        });
        frameSock.on("error", reject);
      });

      const sendFrame = (payload: Buffer) => {
        const hdr = Buffer.allocUnsafe(4);
        hdr.writeUInt32BE(payload.length, 0);
        frameSock.write(Buffer.concat([hdr, payload]));
      };

      const readLatestPixels = (points: [number, number][]) => {
        const table = readSurfaceTable(handle.buffer);
        const surface = io.lookup(table.ids[table.latestIndex]!);
        if (!surface) throw new Error("failed to lookup latest surface");
        try {
          return points.map(([x, y]) => io.readPixel(surface, x, y));
        } finally {
          io.release(surface);
        }
      };

      // 1. 1280x960 JPEG drawn 1:1 at (0, 160).
      let seq = readHeader(handle.buffer).frameSeq;
      sendFrame(jpg1280);
      expect(await waitFor(() => readHeader(handle.buffer).frameSeq > seq, 2000)).toBe(true);
      expect(readContent(handle.buffer)).toEqual({ x: 0, y: 160, width: 1280, height: 960 });
      const [barTop, tl, tr, bl, br, barBot] = readLatestPixels([
        [100, 10],
        [100, 260],
        [1180, 260],
        [100, 1000],
        [1180, 1000],
        [100, 1270],
      ]);
      expect(barTop).toEqual([0, 0, 0, 255]);
      expect(barBot).toEqual([0, 0, 0, 255]);
      expect(tl![0]).toBeGreaterThan(230);
      expect(tl![1]).toBeLessThan(25);
      expect(tr![1]).toBeGreaterThan(230);
      expect(tr![0]).toBeLessThan(25);
      expect(bl![2]).toBeGreaterThan(230);
      expect(bl![0]).toBeLessThan(25);
      expect(br![0]).toBeGreaterThan(230);
      expect(br![1]).toBeGreaterThan(230);
      expect(br![2]).toBeGreaterThan(230);

      // 2. Oversized 1600x900 JPEG downscaled to 1280x720 at (0, 280).
      seq = readHeader(handle.buffer).frameSeq;
      sendFrame(jpgBig);
      expect(await waitFor(() => readHeader(handle.buffer).frameSeq > seq, 2000)).toBe(true);
      expect(readContent(handle.buffer)).toEqual({ x: 0, y: 280, width: 1280, height: 720 });
      const [bigBar, bigTL, bigBR] = readLatestPixels([
        [100, 200],
        [100, 360],
        [1180, 920],
      ]);
      expect(bigBar).toEqual([0, 0, 0, 255]);
      expect(bigTL![0]).toBeGreaterThan(230);
      expect(bigTL![2]).toBeLessThan(25);
      expect(bigBR![0]).toBeGreaterThan(230);
      expect(bigBR![1]).toBeGreaterThan(230);
      expect(bigBR![2]).toBeGreaterThan(230);

      // 3. Corrupt payload is ignored without advancing frameSeq, then a 4x4 BMP still publishes at (638, 638).
      seq = readHeader(handle.buffer).frameSeq;
      sendFrame(Buffer.from("not-an-image"));
      await new Promise((r) => setTimeout(r, 100));
      expect(readHeader(handle.buffer).frameSeq).toBe(seq);
      sendFrame(bmpBytes);
      expect(await waitFor(() => readHeader(handle.buffer).frameSeq > seq, 2000)).toBe(true);
      expect(readContent(handle.buffer)).toEqual({ x: 638, y: 638, width: 4, height: 4 });
      const [bmpPx, bmpBar] = readLatestPixels([
        [639, 639],
        [10, 10],
      ]);
      expect(bmpPx).toEqual([255, 0, 0, 255]);
      expect(bmpBar).toEqual([0, 0, 0, 255]);
    } finally {
      frameSock.destroy();
      await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
      await closeShm(handle);
    }
  });

  test("switching to no source reports the camera as disconnected", async () => {
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
    const none = await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "none" });
    expect(none.ok).toBe(true);
    expect(none.source).toBe("none");
    expect(none.connected).toBe(false);
    await sendHelperCommand(SOCKET_PATH, { action: "switch", source: "placeholder" });
  });

  test("shutdown unmaps shm so a fresh shm_open returns -1 (ENOENT)", async () => {
    if (!helper) return;
    const exited = new Promise<number | null>((resolve) => {
      helper!.once("exit", (code) => resolve(code ?? null));
    });
    try {
      await sendHelperCommand(SOCKET_PATH, { action: "shutdown" });
    } catch {}
    const exitCode = await Promise.race([
      exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 3000)),
    ]);
    expect(exitCode).not.toBe("timeout");
    helper = null;

    const sys = await loadFfi();
    // The helper shm_unlink()s during shutdown, but on a loaded CI runner that
    // can land a beat after the process-exit event fires. Poll briefly so the
    // assertion proves "eventually unlinked" rather than racing the cleanup.
    let fd = -1;
    for (let i = 0; i < 40; i++) {
      fd = sys.shm_open(Buffer.from(`${SHM_NAME}\0`), 0, 0);
      if (fd < 0) break;
      sys.close(fd);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (fd >= 0) {
      sys.shm_unlink(Buffer.from(`${SHM_NAME}\0`));
    }
    expect(fd).toBeLessThan(0);
  });
});

describeIf("SimCameraHelper first source", () => {
  test("a helper whose first source fails reports why in its first status reply", async () => {
    const tag = `${process.pid.toString(36)}${Date.now().toString(36)}`.slice(-10);
    const shmName = `/sscam-tsf-${tag}`;
    const socketPath = `/tmp/sscam-tsf-${tag}.sock`;
    const wav = `/tmp/sscam-tsf-${tag}-audio.wav`;
    writeFileSync(wav, silentWav());
    const helper = spawn(
      HELPER_PATH,
      ["--shm", shmName, "--socket", socketPath, "--source", "video", "--arg", wav],
      { stdio: "ignore" },
    );
    try {
      expect(await waitFor(() => existsSync(socketPath), 5000)).toBe(true);
      // The socket appears only after the first source is known, so the first reply has it.
      const status = await sendHelperCommand(socketPath, { action: "status" });
      expect(status.source).toBe("placeholder");
      expect(status.connected).toBe(true);
      expect(String(status.initialError)).toContain("no video track");

      // A later switch that succeeds clears it.
      const switched = await sendHelperCommand(socketPath, {
        action: "switch",
        source: "placeholder",
      });
      expect(switched.ok).toBe(true);
      expect(switched.initialError).toBeUndefined();
    } finally {
      helper.kill("SIGTERM");
      await new Promise((r) => helper.once("exit", r));
      rmSync(wav, { force: true });
      try {
        (await loadFfi()).shm_unlink(Buffer.from(`${shmName}\0`));
      } catch {}
    }
  }, 15_000);
});
