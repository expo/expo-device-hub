import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http2, { type Http2Server, type ServerHttp2Stream } from "node:http2";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEnvironmentIni,
  CameraEngineError,
  CameraEngineRegistry,
  CameraFeedEngine,
  cameraLiveSlotPath,
  cameraPlaceholderPath,
  createCameraEngineRegistry,
  handleCameraRequest,
  isValidJpegFrame,
  isValidWebcamIdSyntax,
  MAX_CAMERA_WS_FRAME_BYTES,
  parseEmulatorWebcamList,
  parseIniValues,
  placeholderCameraImage,
  prepareEnvironmentCameraLaunch,
  readCameraCapability,
  readStoredCameraImage,
  removeEngineFiles,
  type CameraEngineClock,
  type CameraEngineState,
  type CameraErrorCode,
  type CameraStoppedReason,
  type HostWebcam,
} from "../src/camera.ts";
import { LiveSlotWriter } from "../src/camera-feed-files.ts";
import { CameraReloadQueue, MAX_PENDING_SOURCE_OPS } from "../src/camera-reload-queue.ts";
import {
  EmulatorGrpcClient,
  EmulatorGrpcError,
  GRPC_STATUS_UNIMPLEMENTED,
} from "../src/emulator-grpc.ts";
import { solidPng } from "./fixtures/png.ts";

const SERIAL = "emulator-5554";
const TEST_TOKEN = "test-grpc-token";

/** Minimal valid JPEG frame carrying an identifiable payload marker (no decode needed). */
function fakeJpeg(tag: string): Uint8Array<ArrayBuffer> {
  const body = Buffer.from(tag, "utf8");
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...body, 0xff, 0xd9]);
}

function grpcFrame(message: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + message.length);
  out.writeUInt8(0, 0);
  out.writeUInt32BE(message.length, 1);
  message.copy(out, 5);
  return out;
}

/** Decode `{ string environment_config = 1 }` from a single gRPC-framed request body. */
function decodeReloadRequestFrame(framed: Buffer): string {
  const length = framed.readUInt32BE(1);
  const body = framed.subarray(5, 5 + length);
  if (body.length === 0) return "";
  if (body[0] !== 0x0a) throw new Error(`unexpected proto tag 0x${body[0]!.toString(16)}`);
  let offset = 1;
  let strLen = 0;
  let shift = 0;
  while (true) {
    const byte = body[offset++]!;
    strLen |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return body.subarray(offset, offset + strLen).toString("utf8");
}

function encodeReloadResponse(success: boolean): Buffer {
  return success ? Buffer.from([0x08, 0x01]) : Buffer.alloc(0);
}

type RecordedReload = {
  path: string;
  authorization: string | undefined;
  config: string;
  fileBytesAtReload: Buffer | null;
  tmpFilesAtReload: string[];
};

type FakeReloadDecision =
  | { kind: "ok"; success: boolean }
  | { kind: "grpc-status"; status: number; message?: string };

class FakeVirtualSceneServer {
  readonly server: Http2Server;
  readonly reloads: RecordedReload[] = [];
  port = 0;
  inFlight = 0;
  maxConcurrent = 0;
  sessionCount = 0;
  #handler: (
    req: RecordedReload,
    index: number,
  ) => Promise<FakeReloadDecision> | FakeReloadDecision = () => ({ kind: "ok", success: true });
  #feedRoot: string;

  constructor(feedRoot: string) {
    this.#feedRoot = feedRoot;
    this.server = http2.createServer();
    this.server.on("session", () => {
      this.sessionCount++;
    });
    this.server.on("stream", (stream: ServerHttp2Stream, headers) => {
      const path = String(headers[":path"] ?? "");
      const authorization = headers.authorization as string | undefined;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        void this.#handleStream(stream, path, authorization, Buffer.concat(chunks));
      });
    });
  }

  setHandler(
    handler: (
      req: RecordedReload,
      index: number,
    ) => Promise<FakeReloadDecision> | FakeReloadDecision,
  ): void {
    this.#handler = handler;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("fake gRPC server has no port");
    this.port = address.port;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  async #handleStream(
    stream: ServerHttp2Stream,
    path: string,
    authorization: string | undefined,
    body: Buffer,
  ): Promise<void> {
    this.inFlight++;
    if (this.inFlight > this.maxConcurrent) this.maxConcurrent = this.inFlight;
    try {
      const config = decodeReloadRequestFrame(body);
      const imageMatch = config.match(/^scene\.mode = imagefile:(.+)$/m);
      let fileBytesAtReload: Buffer | null = null;
      if (imageMatch) {
        fileBytesAtReload = await readFile(imageMatch[1]!).catch(() => null);
      }
      const names = await readdir(this.#feedRoot).catch(() => [] as string[]);
      const tmpFilesAtReload = names.filter((name) => name.endsWith(".tmp"));

      const record: RecordedReload = {
        path,
        authorization,
        config,
        fileBytesAtReload,
        tmpFilesAtReload,
      };
      const index = this.reloads.length;
      this.reloads.push(record);

      const decision = await this.#handler(record, index);
      if (stream.closed || stream.destroyed) return;
      if (decision.kind === "grpc-status") {
        stream.respond({
          ":status": 200,
          "content-type": "application/grpc",
          "grpc-status": String(decision.status),
          ...(decision.message ? { "grpc-message": encodeURIComponent(decision.message) } : {}),
        });
        stream.end();
        return;
      }
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      stream.on("wantTrailers", () => {
        if (!stream.closed && !stream.destroyed) {
          stream.sendTrailers({ "grpc-status": "0" });
        }
      });
      stream.end(grpcFrame(encodeReloadResponse(decision.success)));
    } finally {
      this.inFlight--;
    }
  }
}

class FakeClock implements CameraEngineClock {
  #now = 0;
  #nextId = 1;
  readonly #timers = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.#now;
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, delayMs), callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.#now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of this.#timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      this.#now = entry.at;
      entry.callback();
    }
    this.#now = target;
  }

  pendingTimers(): number {
    return this.#timers.size;
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let feedDir: string;
let grpcServer: FakeVirtualSceneServer;
const previousRoot = process.env.SERVE_EMU_CAMERA_DIR;

beforeEach(async () => {
  feedDir = await mkdtemp(join(tmpdir(), "serve-emu-feed-engine-"));
  process.env.SERVE_EMU_CAMERA_DIR = feedDir;
  grpcServer = new FakeVirtualSceneServer(feedDir);
  await grpcServer.start();
});

afterEach(async () => {
  await grpcServer.close();
  if (previousRoot === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
  else process.env.SERVE_EMU_CAMERA_DIR = previousRoot;
  await rm(feedDir, { recursive: true, force: true });
});

function createEngine(overrides: Partial<ConstructorParameters<typeof CameraFeedEngine>[0]> = {}) {
  let openClientCalls = 0;
  const engine = new CameraFeedEngine({
    serial: SERIAL,
    feedRoot: () => feedDir,
    placeholderPng: () => placeholderCameraImage().png,
    openGrpcClient: async () => {
      openClientCalls++;
      return new EmulatorGrpcClient({
        port: grpcServer.port,
        token: TEST_TOKEN,
        avdName: "Pixel_9",
      });
    },
    listWebcams: async () => [
      { id: "0x124000046d08e5", name: "HD Pro Webcam C920" },
      { id: "6C707041-05AC-0011-000C-000000000001", name: "MacBook Pro Camera" },
    ],
    ...overrides,
  });
  return { engine, getOpenClientCalls: () => openClientCalls };
}

describe("JPEG and webcam validation", () => {
  test("accepts valid SOI..EOI JPEGs and rejects short, missing SOI, missing EOI, and trailing bytes", () => {
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9))).toBe(true);
    expect(isValidJpegFrame(fakeJpeg("hello"))).toBe(true);

    // Too short (< 4 bytes)
    expect(isValidJpegFrame(Uint8Array.of())).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xd9))).toBe(false);
    // Missing SOI
    expect(isValidJpegFrame(Uint8Array.of(0x00, 0xd8, 0xff, 0xd9))).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff, 0xd9))).toBe(false);
    // Missing EOI (truncated after scan start)
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0x01, 0x02))).toBe(false);
    // Trailing bytes after EOI
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9, 0x00))).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9, 0x0a))).toBe(false);
  });

  test("validates webcam ID syntax and blocks newline / control character injection", () => {
    expect(isValidWebcamIdSyntax("0x124000046d08e5")).toBe(true);
    expect(isValidWebcamIdSyntax("a".repeat(256))).toBe(true);

    expect(isValidWebcamIdSyntax("")).toBe(false);
    expect(isValidWebcamIdSyntax(" ")).toBe(false);
    expect(isValidWebcamIdSyntax(" 0x123")).toBe(false);
    expect(isValidWebcamIdSyntax("0x123 ")).toBe(false);
    expect(isValidWebcamIdSyntax("a".repeat(257))).toBe(false);
    expect(isValidWebcamIdSyntax("cam\nscene.mode = imagefile:/etc/passwd")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\rfoo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\0foo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\x1ffoo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\x7ffoo")).toBe(false);
    expect(isValidWebcamIdSyntax(null)).toBe(false);
  });

  test("parses emulator -webcam-list output (modern and legacy Linux) using raw host IDs, deduplicated", () => {
    const output = [
      "List of web cameras connected to the computer:",
      " Camera 'HD Pro Webcam C920' can be specified by label as 'webcam0' or by id as '0x124000046d08e5' and will use pixel format 'NV12'",
      " Camera 'HD Pro Webcam C920 Duplicate' can be specified by label as 'webcam1' or by id as '0x124000046d08e5' and will use pixel format 'NV12'",
      " Camera 'MacBook Pro Camera' can be specified by label as 'webcam2' or by id as '6C707041-05AC-0011-000C-000000000001' and will use pixel format 'NV12'",
      " Camera 'webcam3' is connected to device '/dev/video0' on channel 0 using pixel format 'YUYV'",
      "",
    ].join("\n");
    expect(parseEmulatorWebcamList(output)).toEqual([
      { id: "0x124000046d08e5", name: "HD Pro Webcam C920" },
      { id: "6C707041-05AC-0011-000C-000000000001", name: "MacBook Pro Camera" },
      { id: "/dev/video0", name: "/dev/video0" },
    ]);
  });

  test("buildEnvironmentIni refuses control characters, empty, and padded values; parseIniValues skips empty keys", () => {
    expect(buildEnvironmentIni()).toBe("version = 1\n");
    expect(buildEnvironmentIni("imagefile:/tmp/a.jpg")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/a.jpg\n",
    );
    expect(() => buildEnvironmentIni("")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni(" imagefile:/tmp/a.jpg")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni("imagefile:/tmp/a.jpg ")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni("imagefile:/tmp/a\nscene.mode = color:#000000")).toThrow(
      CameraEngineError,
    );
    expect(() => buildEnvironmentIni("webcam:id\r\nbackground.image.filename = /etc/x")).toThrow(
      CameraEngineError,
    );

    const parsed = parseIniValues("=orphan\n  =also-orphan\nversion = 1\n");
    expect(parsed.has("")).toBe(false);
    expect(parsed.get("version")).toBe("1");
  });

  test("LiveSlotWriter validates slotCount and never wraps onto the active slot", async () => {
    expect(() => new LiveSlotWriter("emulator-5554", 1)).toThrow(RangeError);
    expect(() => new LiveSlotWriter("emulator-5554", 1.5)).toThrow(RangeError);

    const dir = await mkdtemp(join(tmpdir(), "serve-emu-slot-writer-"));
    try {
      const writer = new LiveSlotWriter("emulator-5554", 3);
      const first = await writer.writeFrame(dir, fakeJpeg("f1"));
      expect(first.slotIndex).toBe(0);
      writer.markActive(first.slotIndex);

      const second = await writer.writeFrame(dir, fakeJpeg("f2"));
      const third = await writer.writeFrame(dir, fakeJpeg("f3"));
      // Even after 2 failed reloads (no markActive), the next write must skip active slot 0.
      const fourth = await writer.writeFrame(dir, fakeJpeg("f4"));
      expect([second.slotIndex, third.slotIndex, fourth.slotIndex]).toEqual([1, 2, 1]);

      writer.clearActive();
      const fifth = await writer.writeFrame(dir, fakeJpeg("f5"));
      expect(fifth.slotIndex).toBe(2);
      const sixth = await writer.writeFrame(dir, fakeJpeg("f6"));
      expect(sixth.slotIndex).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CameraFeedEngine with fake HTTP/2 gRPC server", () => {
  test("serializes reloads, enforces latest-wins, rotates >= 3 slots, uses write-then-rename, and reuses one gRPC client", async () => {
    const clock = new FakeClock();
    const firstReloadEntered = deferred<void>();
    const releaseFirstReload = deferred<void>();
    grpcServer.setHandler(async (_req, index) => {
      if (index === 0) {
        firstReloadEntered.resolve();
        await releaseFirstReload.promise;
      }
      return { kind: "ok", success: true };
    });

    const { engine, getOpenClientCalls } = createEngine({ clock });
    try {
      await engine.start("sock-1");

      // Frame 0 starts immediately on slot 0.
      const frame0 = fakeJpeg("frame-0");
      engine.submitFrame("sock-1", frame0);
      await firstReloadEntered.promise;

      // While frame 0 is in flight, frames 1, 2, 3 arrive -> latest frame (3) wins!
      engine.submitFrame("sock-1", fakeJpeg("frame-1"));
      engine.submitFrame("sock-1", fakeJpeg("frame-2"));
      const frame3 = fakeJpeg("frame-3");
      engine.submitFrame("sock-1", frame3);

      releaseFirstReload.resolve();
      await engine.whenIdle();

      // Advance past 1/15s rate cap so waiting frame 3 runs on slot 1.
      clock.advance(70);
      await engine.whenIdle();

      // Send 2 more frames across rate intervals to verify 3-slot rotation (0 -> 1 -> 2 -> 0).
      clock.advance(70);
      const frame4 = fakeJpeg("frame-4");
      engine.submitFrame("sock-1", frame4);
      await engine.whenIdle();

      clock.advance(70);
      const frame5 = fakeJpeg("frame-5");
      engine.submitFrame("sock-1", frame5);
      await engine.whenIdle();

      // Never overlapped (rule 1).
      expect(grpcServer.maxConcurrent).toBe(1);
      // One persistent gRPC client / HTTP/2 session reused across all reloads (rule 12).
      expect(getOpenClientCalls()).toBe(1);
      expect(grpcServer.sessionCount).toBe(1);

      expect(grpcServer.reloads).toHaveLength(4);
      expect(grpcServer.reloads.map((r) => r.path)).toEqual([
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
      ]);
      expect(grpcServer.reloads.every((r) => r.authorization === `Bearer ${TEST_TOKEN}`)).toBe(
        true,
      );

      // Exact slot rotation: 0 -> 1 -> 2 -> 0.
      expect(grpcServer.reloads.map((r) => r.config)).toEqual([
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 1, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 2, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
      ]);

      // Exact bytes preserved without decode/re-encode (rule 7), and no leftover .tmp files (rule 4).
      expect(Uint8Array.from(grpcServer.reloads[0]!.fileBytesAtReload!)).toEqual(frame0);
      expect(Uint8Array.from(grpcServer.reloads[1]!.fileBytesAtReload!)).toEqual(frame3);
      expect(Uint8Array.from(grpcServer.reloads[2]!.fileBytesAtReload!)).toEqual(frame4);
      expect(Uint8Array.from(grpcServer.reloads[3]!.fileBytesAtReload!)).toEqual(frame5);
      expect(grpcServer.reloads.every((r) => r.tmpFilesAtReload.length === 0)).toBe(true);

      // Streaming is true right after applying frame 5, false once 2s elapse.
      expect(engine.isStreaming()).toBe(true);
      clock.advance(2_000);
      expect(engine.isStreaming()).toBe(false);
    } finally {
      await engine.dispose();
    }
  });

  test("rejects bad JPEGs without touching slots or sending reloads, and enforces owner check", async () => {
    const clock = new FakeClock();
    const { engine } = createEngine({ clock });
    try {
      await engine.start("sock-1");

      // Non-owner rejected.
      expect(() => engine.submitFrame("sock-2", fakeJpeg("other"))).toThrow(CameraEngineError);
      try {
        engine.submitFrame("sock-2", fakeJpeg("other"));
      } catch (err) {
        expect((err as CameraEngineError).code).toBe("not-owner");
      }

      // Bad JPEGs rejected synchronously.
      const badFrames = [
        Uint8Array.of(0xff, 0xd8), // short
        Uint8Array.of(0x00, 0x00, 0xff, 0xd9), // no SOI
        Uint8Array.of(0xff, 0xd8, 0x01, 0x02), // no EOI
        Uint8Array.of(0xff, 0xd8, 0xff, 0xd9, 0x42), // bytes after EOI
      ];
      for (const bad of badFrames) {
        let code: string | undefined;
        try {
          engine.submitFrame("sock-1", bad);
        } catch (err) {
          code = (err as CameraEngineError).code;
        }
        expect(code).toBe("bad-frame");
      }

      expect(grpcServer.reloads).toHaveLength(0);
    } finally {
      await engine.dispose();
    }
  });

  test("source changes run in FIFO order, evict browser owner immediately, drop waiting frames, and are not rate-limited", async () => {
    const clock = new FakeClock();
    const stopped: Array<{ ownerId: string; reason: CameraStoppedReason }> = [];
    const firstFrameStarted = deferred<void>();
    const releaseFirstFrame = deferred<void>();

    grpcServer.setHandler(async (_req, index) => {
      if (index === 0) {
        firstFrameStarted.resolve();
        await releaseFirstFrame.promise;
      }
      return { kind: "ok", success: true };
    });

    const { engine } = createEngine({
      clock,
      listeners: {
        onOwnerStopped: (ownerId, reason) => stopped.push({ ownerId, reason }),
      },
    });
    try {
      const videoPath = join(feedDir, "sample.mp4");
      engine.setVideoPath(videoPath);

      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("in-flight"));
      await firstFrameStarted.promise;

      // Queue a waiting frame while frame 0 is in flight.
      engine.submitFrame("sock-1", fakeJpeg("dropped-waiting"));

      // Queue three source changes back-to-back at t=0 (well within 1/15s of frame 0).
      const toVideo = engine.selectSource({ kind: "video" });
      const toWebcam = engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" });
      const toPlaceholder = engine.stop();

      // Let acceptance microtasks run while frame 0 is STILL held in flight.
      await new Promise((resolve) => setImmediate(resolve));
      // Owner is evicted immediately BEFORE the reload finishes!
      expect(stopped).toEqual([{ ownerId: "sock-1", reason: "replaced" }]);
      // Any late frame from sock-1 is immediately rejected as not-owner.
      expect(() => engine.submitFrame("sock-1", fakeJpeg("late"))).toThrow(CameraEngineError);

      releaseFirstFrame.resolve();
      await Promise.all([toVideo, toWebcam, toPlaceholder]);

      // Order: in-flight frame -> video -> webcam -> placeholder (waiting frame dropped, no rate delay!).
      expect(clock.now()).toBe(0);
      expect(grpcServer.maxConcurrent).toBe(1);
      expect(grpcServer.reloads.map((r) => r.config)).toEqual([
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
        `version = 1\nscene.mode = videofile:${videoPath}\n`,
        "version = 1\nscene.mode = webcam:0x124000046d08e5\n",
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath(SERIAL, feedDir)}\n`,
      ]);
      expect(engine.getState()).toMatchObject({
        source: "placeholder",
        webcamId: null,
        ownerId: null,
      });
    } finally {
      await engine.dispose();
    }
  });

  test("caps live-frame reloads at 15 per second with injectable clock while letting latest frame win", async () => {
    const clock = new FakeClock();
    const { engine } = createEngine({ clock, maxLiveFps: 15 });
    try {
      await engine.start("sock-1");

      // Submit 30 frames over 1000ms (every ~33ms = 30 fps).
      for (let i = 0; i < 30; i++) {
        engine.submitFrame("sock-1", fakeJpeg(`f-${i}`));
        await engine.whenIdle();
        if (i < 29) {
          clock.advance(33);
          await engine.whenIdle();
        }
      }

      // Over [0, 957ms], at most 15 live-frame reloads may start.
      expect(grpcServer.reloads.length).toBeLessThanOrEqual(15);
      expect(grpcServer.reloads.length).toBeGreaterThanOrEqual(14);

      // Advance past the next slot so the last frame (f-29) is delivered.
      clock.advance(100);
      await engine.whenIdle();
      expect(Uint8Array.from(grpcServer.reloads.at(-1)!.fileBytesAtReload!)).toEqual(
        fakeJpeg("f-29"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("respects inUse false/true/null (rule 14): pauses live frames while false, applies latest when true, applies when null", async () => {
    const clock = new FakeClock();
    let inUse: boolean | null = false;
    const { engine } = createEngine({ clock, getInUse: () => inUse });
    try {
      await engine.start("sock-1");

      // While inUse === false, frames are held (latest wins), zero reloads sent.
      engine.submitFrame("sock-1", fakeJpeg("paused-1"));
      engine.submitFrame("sock-1", fakeJpeg("paused-2"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(0);

      // Source changes STILL run while inUse === false!
      await engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" });
      expect(grpcServer.reloads).toHaveLength(1);
      expect(grpcServer.reloads[0]!.config).toBe(
        "version = 1\nscene.mode = webcam:0x124000046d08e5\n",
      );

      // Start browser again while inUse === false: per LLP 0008, switching from webcam
      // detaches to placeholder immediately, while live frames stay held until inUse !== false.
      await engine.start("sock-1");
      expect(grpcServer.reloads).toHaveLength(2);
      expect(grpcServer.reloads[1]!.config).toContain("placeholder.png");
      engine.submitFrame("sock-1", fakeJpeg("held-1"));
      engine.submitFrame("sock-1", fakeJpeg("held-2"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(2);

      // Transition inUse -> true -> held-2 is applied immediately!
      inUse = true;
      engine.notifyInUseChange();
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(3);
      expect(Uint8Array.from(grpcServer.reloads[2]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("held-2"),
      );

      // Transition inUse -> null (unreadable) -> frames continue to apply!
      inUse = null;
      clock.advance(70);
      engine.submitFrame("sock-1", fakeJpeg("null-ok"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(4);
      expect(Uint8Array.from(grpcServer.reloads[3]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("null-ok"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("failed live-frame reload reports reload-failed to owner and continues; failed source reload from browser sends placeholder fallback", async () => {
    const clock = new FakeClock();
    const errors: Array<{ ownerId: string; code: CameraErrorCode; message: string }> = [];
    const stopped: Array<{ ownerId: string; reason: CameraStoppedReason }> = [];

    grpcServer.setHandler(async (_req, index) => {
      // 0: frame-1 succeeds, 1: frame-2 fails, 2: frame-3 succeeds, 3: video fails, 4: placeholder fallback succeeds
      if (index === 1 || index === 3) return { kind: "ok", success: false };
      return { kind: "ok", success: true };
    });

    const { engine } = createEngine({
      clock,
      listeners: {
        onOwnerError: (ownerId, code, message) => errors.push({ ownerId, code, message }),
        onOwnerStopped: (ownerId, reason) => stopped.push({ ownerId, reason }),
      },
    });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("frame-1"));
      await engine.whenIdle();

      clock.advance(70);
      engine.submitFrame("sock-1", fakeJpeg("frame-2-fails"));
      await engine.whenIdle();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ ownerId: "sock-1", code: "reload-failed" });
      expect(engine.getState().ownerId).toBe("sock-1");

      // Engine continues with next frame after a failed live reload.
      clock.advance(70);
      engine.submitFrame("sock-1", fakeJpeg("frame-3-recovers"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(3);
      expect(engine.getState().ownerId).toBe("sock-1");

      // Source reload from browser fails -> requester gets reload-failed, owner stays evicted,
      // and engine sends one placeholder fallback reload so no frozen browser frame remains.
      engine.setVideoPath(join(feedDir, "bad.mp4"));
      await expect(engine.selectSource({ kind: "video" })).rejects.toMatchObject({
        code: "reload-failed",
        status: 502,
      });
      expect(stopped).toEqual([{ ownerId: "sock-1", reason: "replaced" }]);
      expect(grpcServer.reloads).toHaveLength(5);
      expect(grpcServer.reloads[4]!.config).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath(SERIAL, feedDir)}\n`,
      );
      expect(engine.getState()).toMatchObject({
        source: "placeholder",
        ownerId: null,
        streaming: false,
      });
    } finally {
      await engine.dispose();
    }
  });

  test("handles gRPC UNIMPLEMENTED (status 12): downgrades liveSupported, notifies owner error then stopped, and rejects later calls until disposed", async () => {
    const events: string[] = [];
    grpcServer.setHandler(() => ({
      kind: "grpc-status",
      status: GRPC_STATUS_UNIMPLEMENTED,
      message: "VirtualSceneService not implemented",
    }));

    const registry = createCameraEngineRegistry({
      feedRoot: () => feedDir,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });

    const engine = registry.getOrCreate(SERIAL, {
      listeners: {
        onOwnerError: (ownerId, code) => events.push(`error:${ownerId}:${code}`),
        onOwnerStopped: (ownerId, reason) => events.push(`stopped:${ownerId}:${reason}`),
        onStateChange: (state) => events.push(`state:${state.source}:${state.liveSupported}`),
      },
    });

    await engine.start("sock-1");
    events.length = 0;

    engine.submitFrame("sock-1", fakeJpeg("triggers-unimplemented"));
    await engine.whenIdle();

    // Exact event order from LLP 0030 & LLP 0008: error(live-unsupported) -> stopped -> state(liveSupported: false)
    expect(events).toEqual([
      "error:sock-1:live-unsupported",
      "stopped:sock-1:stopped",
      "state:placeholder:false",
    ]);
    expect(engine.isUnimplemented()).toBe(true);
    expect(registry.isUnimplemented(SERIAL)).toBe(true);

    // Capability reports liveSupported: false and emulatorRestartRequired: false.
    const cap = await readCameraCapability(SERIAL, {
      readMode: async () => "environment",
      readVersion: async () => [37, 2, 13],
      registry,
    });
    expect(cap).toMatchObject({
      mode: "environment",
      wiredAtLaunch: true,
      liveSupported: false,
      emulatorRestartRequired: false,
    });

    // Subsequent live operations fail with live-unsupported.
    await expect(engine.start("sock-2")).rejects.toMatchObject({ code: "live-unsupported" });
    await expect(engine.selectSource({ kind: "placeholder" })).rejects.toMatchObject({
      code: "live-unsupported",
    });

    // After disposal (emulator restart), serial reuse starts clean!
    await registry.dispose(SERIAL);
    expect(registry.isUnimplemented(SERIAL)).toBe(false);
    const fresh = registry.getOrCreate(SERIAL);
    expect(fresh).not.toBe(engine);
    expect(fresh.isUnimplemented()).toBe(false);
    await registry.disposeAll();
  });

  test("rejects immediately instead of stranding a source request when UNIMPLEMENTED arrives during async readiness check", async () => {
    let releaseReadMode: (() => void) | null = null;
    let blockReadMode = false;
    let releaseReload: (() => void) | null = null;

    grpcServer.setHandler(
      () =>
        new Promise((resolve) => {
          releaseReload = () =>
            resolve({
              kind: "grpc-status",
              status: GRPC_STATUS_UNIMPLEMENTED,
              message: "VirtualSceneService not implemented",
            });
        }),
    );

    const { engine } = createEngine({
      readMode: async () => {
        if (blockReadMode) {
          await new Promise<void>((resolve) => {
            releaseReadMode = resolve;
          });
        }
        return "environment";
      },
    });

    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("in-flight-unimplemented"));
      // Wait until the live reload is in flight at the fake gRPC server.
      for (let i = 0; i < 50 && !releaseReload; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseReload).not.toBeNull();

      blockReadMode = true;
      const selectPromise = engine.selectSource({ kind: "placeholder" });
      for (let i = 0; i < 50 && !releaseReadMode; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseReadMode).not.toBeNull();

      // UNIMPLEMENTED arrives while selectSource is paused in readMode.
      releaseReload!();
      await engine.whenIdle();
      expect(engine.isUnimplemented()).toBe(true);

      // Resume readMode: selectSource must reject immediately with live-unsupported, not hang until dispose.
      releaseReadMode!();
      const outcome = await Promise.race([
        selectPromise.then(
          () => "resolved" as const,
          (error) => error,
        ),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
      ]);
      expect(outcome).toBeInstanceOf(CameraEngineError);
      expect((outcome as CameraEngineError).code).toBe("live-unsupported");
    } finally {
      await engine.dispose();
    }
  });

  test("serializes ownerDisconnected behind an in-flight start() so no zombie owner remains", async () => {
    const releaseReadMode = deferred<void>();
    const { engine } = createEngine({
      readMode: async () => {
        await releaseReadMode.promise;
        return "environment";
      },
    });
    try {
      const startPromise = engine.start("sock-zombie");
      const disconnectPromise = engine.ownerDisconnected("sock-zombie");
      releaseReadMode.resolve();
      await startPromise;
      await disconnectPromise;

      expect(engine.getState().ownerId).toBeNull();
      expect(engine.getState().source).toBe("placeholder");
      expect(grpcServer.reloads).toHaveLength(1);
      expect(grpcServer.reloads[0]!.config).toContain("placeholder.png");
    } finally {
      await engine.dispose();
    }
  });

  test("does not wrap failed live reloads onto active slot 0", async () => {
    const clock = new FakeClock();
    let count = 0;
    grpcServer.setHandler(() => {
      const idx = count++;
      return { kind: "ok", success: idx === 0 };
    });
    const { engine } = createEngine({ clock, slotCount: 3 });
    try {
      await engine.start("sock-1");
      // Frame 0 succeeds on slot 0 -> slot 0 is active.
      engine.submitFrame("sock-1", fakeJpeg("ok-0"));
      await engine.whenIdle();

      // Frames 1, 2, 3 fail -> slots must be 1, 2, 1 (never wrapping onto active slot 0).
      for (const tag of ["fail-1", "fail-2", "fail-3"]) {
        clock.advance(70);
        engine.submitFrame("sock-1", fakeJpeg(tag));
        await engine.whenIdle();
      }
      expect(grpcServer.reloads.map((r) => r.config)).toEqual([
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 1, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 2, feedDir)}\n`,
        `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 1, feedDir)}\n`,
      ]);
      // Active slot 0 on disk still holds the exact bytes of ok-0.
      expect(Uint8Array.from(await readFile(cameraLiveSlotPath(SERIAL, 0, feedDir)))).toEqual(
        fakeJpeg("ok-0"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("dispose() waits for an in-flight live reload to settle before removing files", async () => {
    const reloadEntered = deferred<void>();
    const releaseReload = deferred<void>();
    const events: string[] = [];
    const { engine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          events.push("reload-start");
          reloadEntered.resolve();
          await releaseReload.promise;
          events.push("reload-end");
          return true;
        },
        close: () => {
          events.push("client-close");
        },
      }),
      removeFiles: async () => {
        events.push("remove-files");
      },
    });
    await engine.start("sock-1");
    engine.submitFrame("sock-1", fakeJpeg("in-flight"));
    await reloadEntered.promise;

    const disposePromise = engine.dispose();
    await new Promise((r) => setImmediate(r));
    expect(events).toEqual(["reload-start", "client-close"]);

    releaseReload.resolve();
    await disposePromise;
    expect(events).toEqual(["reload-start", "client-close", "reload-end", "remove-files"]);
  });

  test("isolates throwing listeners during start, dispose, and UNIMPLEMENTED", async () => {
    let clientClosed = 0;
    const { engine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          throw new EmulatorGrpcError("reloadEnvironment", String(GRPC_STATUS_UNIMPLEMENTED), "no");
        },
        close: () => {
          clientClosed++;
        },
      }),
      listeners: {
        onOwnerStopped: () => {
          throw new Error("listener boom stopped");
        },
        onOwnerError: () => {
          throw new Error("listener boom error");
        },
        onStateChange: () => {
          throw new Error("listener boom state");
        },
      },
    });

    await engine.start("sock-1");
    await engine.start("sock-2");
    expect(engine.getState().ownerId).toBe("sock-2");

    engine.submitFrame("sock-2", fakeJpeg("unimpl"));
    await engine.whenIdle();
    expect(engine.isUnimplemented()).toBe(true);
    expect(clientClosed).toBe(1);

    await engine.dispose();
    expect(engine.isDisposed()).toBe(true);
  });

  test("emits onStateChange on failed owner eviction and on 2s streaming stale transition", async () => {
    const clock = new FakeClock();
    const states: CameraEngineState[] = [];
    const { engine } = createEngine({
      clock,
      listeners: {
        onStateChange: (state) => states.push(state),
      },
    });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("stream-1"));
      await engine.whenIdle();
      expect(states.at(-1)?.streaming).toBe(true);

      // Sending another frame at +1000ms reschedules the lazy 2s stale timer.
      clock.advance(1_000);
      engine.submitFrame("sock-1", fakeJpeg("stream-2"));
      await engine.whenIdle();
      clock.advance(1_500); // 1500ms since stream-2 -> still streaming
      expect(engine.isStreaming()).toBe(true);
      clock.advance(500); // 2000ms since stream-2 -> stale transition emits onStateChange
      expect(engine.isStreaming()).toBe(false);
      expect(states.at(-1)?.streaming).toBe(false);

      // Now fail the placeholder reload when evicting sock-1 -> must still emit onStateChange with ownerId: null.
      grpcServer.setHandler(() => ({ kind: "ok", success: false }));
      states.length = 0;
      await expect(engine.stop()).rejects.toMatchObject({ code: "reload-failed" });
      expect(states.length).toBeGreaterThanOrEqual(1);
      expect(states.at(-1)?.ownerId).toBeNull();
    } finally {
      await engine.dispose();
    }
  });

  test("rejects oversize frames in submitFrame as defense-in-depth", async () => {
    const { engine } = createEngine();
    try {
      await engine.start("sock-1");
      const huge = new Uint8Array(MAX_CAMERA_WS_FRAME_BYTES + 1);
      huge[0] = 0xff;
      huge[1] = 0xd8;
      huge[huge.length - 2] = 0xff;
      huge[huge.length - 1] = 0xd9;
      let caught: unknown;
      try {
        engine.submitFrame("sock-1", huge);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CameraEngineError);
      expect((caught as CameraEngineError).code).toBe("bad-frame");
    } finally {
      await engine.dispose();
    }
  });

  test("validates webcam IDs against host list and rejects webcam0 alias, empty, newline injection, and discovery failure", async () => {
    let webcams: HostWebcam[] = [{ id: "0x124000046d08e5", name: "USB Cam" }];
    let shouldFailDiscovery = false;
    const { engine } = createEngine({
      listWebcams: async () => {
        if (shouldFailDiscovery) throw new Error("emulator binary missing");
        return webcams;
      },
    });
    try {
      await expect(engine.selectSource({ kind: "webcam", id: "" })).rejects.toMatchObject({
        code: "unknown-webcam",
      });
      await expect(engine.selectSource({ kind: "webcam", id: "webcam0" })).rejects.toMatchObject({
        code: "unknown-webcam",
      });
      await expect(
        engine.selectSource({ kind: "webcam", id: "0x124000046d08e5\nscene.mode = color:#ff0000" }),
      ).rejects.toMatchObject({ code: "unknown-webcam" });
      await expect(
        engine.selectSource({ kind: "webcam", id: "not-in-list" }),
      ).rejects.toMatchObject({ code: "unknown-webcam" });

      // Valid host ID succeeds.
      const state = await engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" });
      expect(state).toMatchObject({ source: "webcam", webcamId: "0x124000046d08e5" });
      expect(grpcServer.reloads.at(-1)?.config).toBe(
        "version = 1\nscene.mode = webcam:0x124000046d08e5\n",
      );

      // Discovery failure returns unavailable (502).
      shouldFailDiscovery = true;
      await expect(
        engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" }),
      ).rejects.toMatchObject({ code: "unavailable", status: 502 });
    } finally {
      await engine.dispose();
    }
  });

  test("supports video source (no-video when unset, videofile reload when set, refuses control chars)", async () => {
    const { engine } = createEngine();
    try {
      await expect(engine.selectSource({ kind: "video" })).rejects.toMatchObject({
        code: "no-video",
        status: 409,
      });

      expect(() => engine.setVideoPath("/tmp/bad\nline.mp4")).toThrow(CameraEngineError);

      const videoPath = join(feedDir, "clip-1.mp4");
      engine.setVideoPath(videoPath);
      const state = await engine.selectSource({ kind: "video" });
      expect(state).toMatchObject({ source: "video", storedVideoPath: videoPath });
      expect(grpcServer.reloads.at(-1)?.config).toBe(
        `version = 1\nscene.mode = videofile:${videoPath}\n`,
      );
    } finally {
      await engine.dispose();
    }
  });

  test("environment-mode still-image path gives each upload a unique path, deletes old image after reload, and handles DELETE per source", async () => {
    const { engine } = createEngine();
    try {
      await expect(engine.selectSource({ kind: "image" })).rejects.toMatchObject({
        code: "no-image",
      });

      const png1 = solidPng(32, 24, [255, 0, 0]);
      const png2 = solidPng(32, 24, [0, 0, 255]);

      const first = await engine.setStillImage(png1);
      expect(first.state.source).toBe("image");
      expect(await stat(first.path)).toBeDefined();

      // Second upload gets a different path so emulator does not treat it as a no-op (rule 3).
      const second = await engine.setStillImage(png2);
      expect(second.path).not.toBe(first.path);
      expect(await stat(second.path)).toBeDefined();
      // First file was cleaned up after the replacement reload returned.
      await expect(stat(first.path)).rejects.toThrow();

      // DELETE while source is webcam clears stored image WITHOUT changing webcam source.
      await engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" });
      const reloadsBeforeClear = grpcServer.reloads.length;
      const clearedOnWebcam = await engine.clearStillImage();
      expect(clearedOnWebcam.source).toBe("webcam");
      expect(clearedOnWebcam.storedImagePath).toBeNull();
      expect(grpcServer.reloads.length).toBe(reloadsBeforeClear);
      await expect(stat(second.path)).rejects.toThrow();

      // Upload again, then DELETE while source is image -> reloads to placeholder.
      const third = await engine.setStillImage(png1);
      const clearedOnImage = await engine.clearStillImage();
      expect(clearedOnImage.source).toBe("placeholder");
      expect(clearedOnImage.storedImagePath).toBeNull();
      expect(grpcServer.reloads.at(-1)?.config).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath(SERIAL, feedDir)}\n`,
      );
      await expect(stat(third.path)).rejects.toThrow();
    } finally {
      await engine.dispose();
    }
  });

  test("handleCameraRequest routes GET/POST/DELETE /api/camera/image through the feed engine in environment mode", async () => {
    const registry = createCameraEngineRegistry({
      feedRoot: () => feedDir,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });
    const ctx = { serial: SERIAL, readMode: async () => "environment" as const, registry };
    try {
      const png = solidPng(40, 30, [10, 200, 30]);
      const postReq = new Request("http://host.test/api/camera/image?facing=front", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: Uint8Array.from(png),
      });
      const postRes = await handleCameraRequest(postReq, new URL(postReq.url), ctx);
      expect(postRes?.status).toBe(200);
      const body = (await postRes!.json()) as {
        ok: boolean;
        camera: {
          wiredAtLaunch: boolean;
          launchArgs: string[];
          feeds: Array<{ path: string; digest: string; placeholder: boolean }>;
        };
      };
      expect(body.ok).toBe(true);
      expect(body.camera.wiredAtLaunch).toBe(true);
      expect(body.camera.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);
      // In environment mode both facings describe the one stored image.
      expect(body.camera.feeds[0]!.path).toBe(body.camera.feeds[1]!.path);
      expect(body.camera.feeds[0]!.digest).toBe(body.camera.feeds[1]!.digest);
      expect(body.camera.feeds[0]!.placeholder).toBe(false);

      // GET with either facing serves the same PNG; unknown facing still returns 400.
      const getBack = await handleCameraRequest(
        new Request("http://host.test/api/camera/image?facing=back"),
        new URL("http://host.test/api/camera/image?facing=back"),
        ctx,
      );
      expect(getBack?.status).toBe(200);
      expect(new Uint8Array(await getBack!.arrayBuffer())).toEqual(Uint8Array.from(png));

      const badFacing = await handleCameraRequest(
        new Request("http://host.test/api/camera/image?facing=side"),
        new URL("http://host.test/api/camera/image?facing=side"),
        ctx,
      );
      expect(badFacing?.status).toBe(400);

      // DELETE clears stored image and reloads placeholder.
      const delRes = await handleCameraRequest(
        new Request("http://host.test/api/camera/image?facing=back", { method: "DELETE" }),
        new URL("http://host.test/api/camera/image?facing=back"),
        ctx,
      );
      expect(delRes?.status).toBe(200);
      const afterDel = (await delRes!.json()) as {
        camera: { feeds: Array<{ placeholder: boolean }> };
      };
      expect(afterDel.camera.feeds.every((f) => f.placeholder)).toBe(true);
    } finally {
      await registry.disposeAll();
    }
  });

  test("disposal notifies owner with shutdown, rejects queued ops, removes slot & image files, and allows clean serial reuse", async () => {
    const stopped: Array<{ ownerId: string; reason: CameraStoppedReason }> = [];
    const reloadHeld = deferred<void>();
    const releaseReload = deferred<void>();

    grpcServer.setHandler(async (_req, index) => {
      if (index === 1) {
        reloadHeld.resolve();
        await releaseReload.promise;
      }
      return { kind: "ok", success: true };
    });

    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });

    // Write a live slot file on disk first, then hold a second live frame in flight while
    // sock-1 still owns the feed so dispose() notifies sock-1 with "shutdown" and rejects queued ops.
    const clock = new FakeClock();
    const engineWithClock = registry.getOrCreate(SERIAL, {
      clock,
      listeners: {
        onOwnerStopped: (ownerId, reason) => stopped.push({ ownerId, reason }),
      },
    });
    await engineWithClock.start("sock-1");
    engineWithClock.submitFrame("sock-1", fakeJpeg("slot-file"));
    await engineWithClock.whenIdle();
    expect(await stat(cameraLiveSlotPath(SERIAL, 0, feedDir))).toBeDefined();

    // Hold a second live frame in flight while sock-1 owns the feed, then dispose() -> shutdown.
    clock.advance(100);
    engineWithClock.submitFrame("sock-1", fakeJpeg("held-frame"));
    await reloadHeld.promise;

    await registry.dispose(SERIAL);
    releaseReload.resolve();

    expect(stopped).toEqual([{ ownerId: "sock-1", reason: "shutdown" }]);

    // All slot and placeholder files for this serial were removed.
    expect(await readdir(feedDir)).toEqual([]);

    // Also verify held + queued source ops (including a queued start) reject with unavailable on dispose.
    const held2 = deferred<void>();
    const release2 = deferred<void>();
    grpcServer.setHandler(async () => {
      held2.resolve();
      await release2.promise;
      return { kind: "ok", success: true };
    });
    const engine2 = registry.getOrCreate(SERIAL);
    const heldResult = engine2.selectSource({ kind: "placeholder" }).catch((err) => err);
    await held2.promise;
    const queuedStopResult = engine2.stop().catch((err) => err);
    const queuedStartResult = engine2.start("sock-2").catch((err) => err);
    await new Promise((r) => setImmediate(r));

    await registry.dispose(SERIAL);
    release2.resolve();

    expect(await heldResult).toMatchObject({ code: "unavailable" });
    expect(await queuedStopResult).toMatchObject({ code: "unavailable" });
    expect(await queuedStartResult).toMatchObject({ code: "unavailable" });
    expect(await readdir(feedDir)).toEqual([]);

    // Reusing the same serial creates a brand-new working engine starting at slot 0.
    grpcServer.setHandler(() => ({ kind: "ok", success: true }));
    const reused = registry.getOrCreate(SERIAL);
    await reused.start("sock-3");
    reused.submitFrame("sock-3", fakeJpeg("reused-0"));
    await reused.whenIdle();
    expect(grpcServer.reloads.at(-1)?.config).toBe(
      `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
    );
    await registry.disposeAll();
  });

  test("reports emulator-restart-required vs live-unsupported when emulator is not in environment mode", async () => {
    const restartEngine = new CameraFeedEngine({
      serial: SERIAL,
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readMode: async () => "imagefile",
      isVersionSupported: async () => true,
    });
    await expect(restartEngine.start("sock-1")).rejects.toMatchObject({
      code: "emulator-restart-required",
      status: 409,
    });
    await expect(restartEngine.selectSource({ kind: "placeholder" })).rejects.toMatchObject({
      code: "emulator-restart-required",
      status: 409,
    });
    await restartEngine.dispose();

    const oldEngine = new CameraFeedEngine({
      serial: SERIAL,
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readMode: async () => "imagefile",
      isVersionSupported: async () => false,
    });
    await expect(oldEngine.start("sock-1")).rejects.toMatchObject({
      code: "live-unsupported",
      status: 409,
    });
    await oldEngine.dispose();
  });
});

describe("CameraFeedEngine adversarial cases", () => {
  test("a source change accepted mid-burst lets the in-flight frame finish, then no frame reload follows the source reload", async () => {
    const clock = new FakeClock();
    const stopped: Array<{ ownerId: string; reason: CameraStoppedReason }> = [];
    const frameEntered = deferred<void>();
    const releaseFrame = deferred<void>();
    grpcServer.setHandler(async (_req, index) => {
      if (index === 0) {
        frameEntered.resolve();
        await releaseFrame.promise;
      }
      return { kind: "ok", success: true };
    });
    const { engine } = createEngine({
      clock,
      listeners: { onOwnerStopped: (ownerId, reason) => stopped.push({ ownerId, reason }) },
    });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("burst-0"));
      await frameEntered.promise;
      for (let i = 1; i <= 20; i++) engine.submitFrame("sock-1", fakeJpeg(`burst-${i}`));

      const switched = engine.selectSource({ kind: "placeholder" });
      // Acceptance is async (mode/version checks); wait until the owner is evicted.
      while (stopped.length === 0) await Bun.sleep(1);
      expect(stopped).toEqual([{ ownerId: "sock-1", reason: "stopped" }]);

      // The evicted owner can no longer queue frames, even before the source reload runs.
      expect(() => engine.submitFrame("sock-1", fakeJpeg("late"))).toThrow(
        expect.objectContaining({ code: "not-owner" }),
      );

      releaseFrame.resolve();
      const state = await switched;
      clock.advance(1_000);
      await engine.whenIdle();

      expect(state.source).toBe("placeholder");
      expect(grpcServer.maxConcurrent).toBe(1);
      expect(grpcServer.reloads).toHaveLength(2);
      expect(Uint8Array.from(grpcServer.reloads[0]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("burst-0"),
      );
      expect(grpcServer.reloads[1]!.config).toBe(
        `version = 1\nscene.mode = imagefile:${cameraPlaceholderPath(SERIAL, feedDir)}\n`,
      );
    } finally {
      await engine.dispose();
    }
  });

  test("a burst of 100 frames at 60 fps starts at most 15 live reloads per second, spaced at least 1/15 s apart, latest frame each time", async () => {
    const clock = new FakeClock();
    // whenIdle() resolves only after a started reload returns, and the clock moves only
    // between whenIdle() calls. The step is 1/4 of the 1/15 s interval, so the rate timer
    // fires on a step boundary and a new reload started at the clock value of that step.
    // The extra 1e-9 ms keeps float rounding from moving a timer to the next step.
    const step = 1_000 / 60 + 1e-9;
    const startedAt: number[] = [];
    const recordStarts = () => {
      while (startedAt.length < grpcServer.reloads.length) startedAt.push(clock.now());
    };
    const { engine } = createEngine({ clock });
    try {
      await engine.start("sock-1");
      for (let i = 0; i < 100; i++) {
        engine.submitFrame("sock-1", fakeJpeg(`b-${i}`));
        await engine.whenIdle();
        recordStarts();
        clock.advance(step);
        await engine.whenIdle();
        recordStarts();
      }
      // At most 15 starts fit in any 1 s window.
      const inFirstSecond = startedAt.filter((at) => at < 1_000);
      expect(inFirstSecond.length).toBeLessThanOrEqual(15);
      expect(inFirstSecond.length).toBeGreaterThanOrEqual(14);
      for (let i = 1; i < startedAt.length; i++) {
        expect(startedAt[i]! - startedAt[i - 1]!).toBeGreaterThanOrEqual(1_000 / 15 - 1e-3);
      }
      for (let i = 15; i < startedAt.length; i++) {
        expect(startedAt[i]! - startedAt[i - 15]!).toBeGreaterThanOrEqual(1_000 - 1e-3);
      }
      // Each reload carried the newest frame available at its start, so the frames strictly increase.
      const tags = grpcServer.reloads.map((r) =>
        Number(Buffer.from(r.fileBytesAtReload!.subarray(4, -2)).toString("utf8").slice(2)),
      );
      expect(tags).toEqual([...tags].sort((a, b) => a - b));
      expect(new Set(tags).size).toBe(tags.length);
      expect(tags.at(-1)).toBe(99);

      // A source change during the same burst is not rate-limited.
      engine.submitFrame("sock-1", fakeJpeg("b-100"));
      const before = grpcServer.reloads.length;
      await engine.selectSource({ kind: "placeholder" });
      expect(grpcServer.reloads.length).toBe(before + 1);
      expect(grpcServer.reloads.at(-1)!.config).toContain("placeholder.png");
    } finally {
      await engine.dispose();
    }
  });

  test("reload failures mid-burst (success:false, then INTERNAL) report reload-failed, keep one session, and later frames still apply", async () => {
    const clock = new FakeClock();
    const errors: CameraErrorCode[] = [];
    grpcServer.setHandler((_req, index) => {
      if (index === 1) return { kind: "ok", success: false };
      if (index === 2) return { kind: "grpc-status", status: 13, message: "internal" };
      return { kind: "ok", success: true };
    });
    const { engine, getOpenClientCalls } = createEngine({
      clock,
      listeners: { onOwnerError: (_ownerId, code) => errors.push(code) },
    });
    try {
      await engine.start("sock-1");
      for (let i = 0; i < 5; i++) {
        engine.submitFrame("sock-1", fakeJpeg(`m-${i}`));
        await engine.whenIdle();
        clock.advance(70);
        await engine.whenIdle();
      }
      expect(errors).toEqual(["reload-failed", "reload-failed"]);
      expect(grpcServer.reloads).toHaveLength(5);
      expect(engine.getState()).toMatchObject({
        source: "browser",
        ownerId: "sock-1",
        liveSupported: true,
      });
      // gRPC status errors are not transport errors, so the client and session stay.
      expect(getOpenClientCalls()).toBe(1);
      expect(grpcServer.sessionCount).toBe(1);
      expect(Uint8Array.from(grpcServer.reloads[4]!.fileBytesAtReload!)).toEqual(fakeJpeg("m-4"));
      // Five reloads rotate through three slots, so no two consecutive reloads share a path.
      const configs = grpcServer.reloads.map((r) => r.config);
      for (let i = 1; i < configs.length; i++) expect(configs[i]).not.toBe(configs[i - 1]);
    } finally {
      await engine.dispose();
    }
  });

  test("UNIMPLEMENTED during a still-image upload rejects with live-unsupported, removes the new file, and keeps the old image", async () => {
    const events: string[] = [];
    let unimplemented = false;
    grpcServer.setHandler(() =>
      unimplemented
        ? { kind: "grpc-status", status: GRPC_STATUS_UNIMPLEMENTED, message: "nope" }
        : { kind: "ok", success: true },
    );
    const registry = createCameraEngineRegistry({
      feedRoot: () => feedDir,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });
    const engine = registry.getOrCreate(SERIAL, {
      listeners: {
        onOwnerError: (ownerId, code) => events.push(`error:${ownerId}:${code}`),
        onOwnerStopped: (ownerId, reason) => events.push(`stopped:${ownerId}:${reason}`),
      },
    });
    try {
      const first = await engine.setStillImage(solidPng(4, 4, [255, 0, 0]));
      await engine.start("sock-1");
      unimplemented = true;

      await expect(engine.setStillImage(solidPng(4, 4, [0, 255, 0]))).rejects.toMatchObject({
        code: "live-unsupported",
      });
      expect(events).toEqual(["stopped:sock-1:replaced"]);
      expect(engine.getStoredImagePath()).toBe(first.path);
      expect(engine.getState().liveSupported).toBe(false);
      expect(registry.isUnimplemented(SERIAL)).toBe(true);
      const images = (await readdir(feedDir)).filter((name) => name.includes("-image-"));
      expect(images.map((name) => join(feedDir, name))).toEqual([first.path]);
      expect(() => engine.submitFrame("sock-1", fakeJpeg("x"))).toThrow(
        expect.objectContaining({ code: "live-unsupported" }),
      );
    } finally {
      await registry.disposeAll();
    }
  });

  test("dispose during an in-flight frame reload, then serial reuse, gives a clean engine that the old reload cannot touch", async () => {
    const oldEntered = deferred<void>();
    const releaseOld = deferred<void>();
    grpcServer.setHandler(async (_req, index) => {
      if (index === 0) {
        oldEntered.resolve();
        await releaseOld.promise;
      }
      return { kind: "ok", success: true };
    });
    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });
    const oldStates: CameraEngineState[] = [];
    const old = registry.getOrCreate(SERIAL, {
      listeners: { onStateChange: (state) => oldStates.push(state) },
    });
    await old.start("sock-old");
    old.submitFrame("sock-old", fakeJpeg("old-frame"));
    await oldEntered.promise;
    registry.markUnimplemented(SERIAL);

    await registry.dispose(SERIAL);
    expect(old.isDisposed()).toBe(true);
    expect(registry.isUnimplemented(SERIAL)).toBe(false);

    const fresh = registry.getOrCreate(SERIAL);
    expect(fresh).not.toBe(old);
    expect(fresh.getState()).toMatchObject({
      source: "placeholder",
      ownerId: null,
      liveSupported: true,
      storedImagePath: null,
    });
    const statesBefore = oldStates.length;
    releaseOld.resolve();
    await old.whenIdle();
    await fresh.start("sock-new");
    fresh.submitFrame("sock-new", fakeJpeg("new-frame"));
    await fresh.whenIdle();

    // The old engine emitted nothing after disposal, and the new engine starts at slot 0.
    expect(oldStates.length).toBe(statesBefore);
    expect(grpcServer.reloads.at(-1)!.config).toBe(
      `version = 1\nscene.mode = imagefile:${cameraLiveSlotPath(SERIAL, 0, feedDir)}\n`,
    );
    expect(Uint8Array.from(grpcServer.reloads.at(-1)!.fileBytesAtReload!)).toEqual(
      fakeJpeg("new-frame"),
    );
    await registry.disposeAll();
    expect(await readdir(feedDir)).toEqual([]);
  });

  test("inUse flapping: false holds only the latest frame, true sends it once, false again pauses, null applies", async () => {
    const clock = new FakeClock();
    let inUse: boolean | null = true;
    const { engine } = createEngine({ clock, getInUse: () => inUse });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("t-0"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(1);

      for (let round = 0; round < 5; round++) {
        inUse = false;
        engine.notifyInUseChange();
        clock.advance(100);
        engine.submitFrame("sock-1", fakeJpeg(`f-${round}-a`));
        engine.submitFrame("sock-1", fakeJpeg(`f-${round}-b`));
        await engine.whenIdle();
        clock.advance(500);
        await engine.whenIdle();
        expect(grpcServer.reloads).toHaveLength(1 + round);

        inUse = true;
        engine.notifyInUseChange();
        engine.notifyInUseChange();
        await engine.whenIdle();
        expect(grpcServer.reloads).toHaveLength(2 + round);
        expect(Uint8Array.from(grpcServer.reloads.at(-1)!.fileBytesAtReload!)).toEqual(
          fakeJpeg(`f-${round}-b`),
        );
      }

      // No duplicate send when inUse stays true and no new frame arrives.
      clock.advance(1_000);
      engine.notifyInUseChange();
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(6);

      inUse = null;
      clock.advance(100);
      engine.submitFrame("sock-1", fakeJpeg("unknown"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(7);
    } finally {
      await engine.dispose();
    }
  });

  test("a bad frame (bytes after EOI) is refused and does not replace the valid waiting frame", async () => {
    const clock = new FakeClock();
    const { engine } = createEngine({ clock });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("first"));
      await engine.whenIdle();
      // The next frame waits on the 1/15 s cap.
      engine.submitFrame("sock-1", fakeJpeg("good-waiting"));
      const trailing = Uint8Array.from([...fakeJpeg("trailing"), 0x00]);
      expect(() => engine.submitFrame("sock-1", trailing)).toThrow(
        expect.objectContaining({ code: "bad-frame" }),
      );
      const cutAfterEoiMarkerByte = Uint8Array.from([0xff, 0xd8, 0x01, 0xff]);
      expect(() => engine.submitFrame("sock-1", cutAfterEoiMarkerByte)).toThrow(
        expect.objectContaining({ code: "bad-frame" }),
      );
      clock.advance(100);
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(2);
      expect(Uint8Array.from(grpcServer.reloads[1]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("good-waiting"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("a webcam ID with a newline or control character is refused before discovery, even if the host list contains it", async () => {
    const injected = "cam\nscene.mode = imagefile:/etc/passwd";
    let listCalls = 0;
    const { engine } = createEngine({
      listWebcams: async () => {
        listCalls++;
        return [
          { id: injected, name: "evil" },
          { id: "cam\u0000x", name: "nul" },
          { id: "real-cam", name: "Real" },
        ];
      },
    });
    try {
      for (const id of [injected, "cam\u0000x", "cam\rx", "real-cam\n", "", "webcam0", "real"]) {
        await expect(engine.selectSource({ kind: "webcam", id })).rejects.toMatchObject({
          code: "unknown-webcam",
        });
      }
      expect(grpcServer.reloads).toHaveLength(0);
      // Only the syntactically valid IDs ("webcam0", "real") reached the host list check.
      expect(listCalls).toBe(2);
      const state = await engine.selectSource({ kind: "webcam", id: "real-cam" });
      expect(state).toMatchObject({ source: "webcam", webcamId: "real-cam" });
      expect(grpcServer.reloads.map((r) => r.config)).toEqual([
        "version = 1\nscene.mode = webcam:real-cam\n",
      ]);
    } finally {
      await engine.dispose();
    }
  });
});

describe("CameraFeedEngine review regression tests", () => {
  test("start() detaches active image/video/webcam to placeholder (LLP 0008) and rejects with reload-failed if detach fails", async () => {
    let failNextReload = false;
    grpcServer.setHandler(() =>
      failNextReload ? { kind: "ok", success: false } : { kind: "ok", success: true },
    );
    const { engine } = createEngine({ getInUse: () => false });
    try {
      const uploaded = await engine.setStillImage(solidPng(8, 8, [200, 10, 10]));
      expect(await Bun.file(uploaded.path).exists()).toBe(true);

      // If detach reload fails, start() rejects with reload-failed, source stays image, no owner, file stays.
      failNextReload = true;
      await expect(engine.start("sock-1")).rejects.toMatchObject({ code: "reload-failed" });
      expect(engine.getState()).toMatchObject({ source: "image", ownerId: null });
      expect(await Bun.file(uploaded.path).exists()).toBe(true);

      // Once detach succeeds, emulator reloads to placeholder, uploaded.path stays stored for re-selection,
      // and clearStillImage() can immediately unlink it safely because the emulator is already off it.
      failNextReload = false;
      const started = await engine.start("sock-1");
      expect(started).toMatchObject({ source: "browser", ownerId: "sock-1" });
      expect(grpcServer.reloads.at(-1)?.config).toContain("placeholder.png");
      expect(await Bun.file(uploaded.path).exists()).toBe(true);

      await engine.clearStillImage();
      expect(engine.getStoredImagePath()).toBeNull();
      expect(await Bun.file(uploaded.path).exists()).toBe(false);

      // Detaching from video while inUse === false also sends a placeholder reload.
      const videoPath = join(feedDir, "clip.mp4");
      engine.setVideoPath(videoPath);
      await engine.selectSource({ kind: "video" });
      const reloadsBeforeVideoDetach = grpcServer.reloads.length;
      await engine.start("sock-2");
      expect(grpcServer.reloads).toHaveLength(reloadsBeforeVideoDetach + 1);
      expect(grpcServer.reloads.at(-1)?.config).toContain("placeholder.png");
    } finally {
      await engine.dispose();
    }
  });

  test("setStillImage preserves an in-flight image file when close/dispose({ skipFileCleanup: true }) cancels the gRPC stream, while unlinking unsent queued uploads (rule 3)", async () => {
    const reloadEntered = deferred<void>();
    let rejectInFlight: ((error: Error) => void) | null = null;
    const { engine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: () =>
          new Promise<boolean>((_resolve, reject) => {
            rejectInFlight = reject;
            reloadEntered.resolve();
          }),
        close: () => {
          // Matches real EmulatorGrpcClient.close(), which cancels every active stream immediately.
          rejectInFlight?.(new Error("emulator gRPC client is closed"));
        },
      }),
    });

    const inFlightUpload = engine.setStillImage(solidPng(8, 8, [12, 34, 56]));
    await reloadEntered.promise;
    // Queue a second upload behind the in-flight RPC so it is never dispatched before close.
    const queuedUpload = engine.setStillImage(solidPng(8, 8, [78, 90, 12]));
    await new Promise((r) => setImmediate(r));

    const disposePromise = engine.dispose({ skipFileCleanup: true });

    await expect(inFlightUpload).rejects.toMatchObject({ code: "unavailable" });
    await expect(queuedUpload).rejects.toMatchObject({ code: "unavailable" });
    await disposePromise;

    const files = await readdir(feedDir);
    const imageFiles = files.filter((name) => name.includes("-image-"));
    // Only the dispatched in-flight upload stays on disk; the unsent queued upload was cleaned up.
    expect(imageFiles).toHaveLength(1);
    expect(imageFiles[0]).toContain("-image-1-");
  });

  test("serial reuse via getOrCreate and prepareEnvironmentCameraLaunch waits for pending disposal to finish before writing files", async () => {
    const removeEntered = deferred<void>();
    const releaseRemove = deferred<void>();
    let holdFirstRemove = true;
    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      openGrpcClient: async () =>
        new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      removeFiles: async (serial, root, options) => {
        if (holdFirstRemove) {
          holdFirstRemove = false;
          removeEntered.resolve();
          await releaseRemove.promise;
        }
        await removeEngineFiles(serial, root, options);
      },
    });

    // Case 1: getOrCreate + setStillImage races with an in-flight dispose().
    const oldEngine = registry.getOrCreate(SERIAL);
    const oldImg = await oldEngine.setStillImage(solidPng(6, 6, [1, 2, 3]));
    expect(await Bun.file(oldImg.path).exists()).toBe(true);

    const disposeTask = registry.dispose(SERIAL);
    await removeEntered.promise;

    // Create fresh engine while old removeEngineFiles is still blocked.
    const freshEngine = registry.getOrCreate(SERIAL);
    const newImgTask = freshEngine.setStillImage(solidPng(6, 6, [4, 5, 6]));
    await Bun.sleep(15);

    // Release the old dispose cleanup; the fresh engine's file must not be deleted by it.
    releaseRemove.resolve();
    await disposeTask;
    const newImg = await newImgTask;
    expect(await Bun.file(oldImg.path).exists()).toBe(false);
    expect(await Bun.file(newImg.path).exists()).toBe(true);

    // Case 2: prepareEnvironmentCameraLaunch waits for a pending dispose before writing placeholder.
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-prep-race-"));
    const prevEnv = process.env.SERVE_EMU_CAMERA_DIR;
    process.env.SERVE_EMU_CAMERA_DIR = feedDir;
    try {
      const remove2Entered = deferred<void>();
      const releaseRemove2 = deferred<void>();
      let holdSecond = true;
      const registry2 = new CameraEngineRegistry({
        feedRoot: () => feedDir,
        placeholderPng: () => placeholderCameraImage().png,
        openGrpcClient: async () =>
          new EmulatorGrpcClient({ port: grpcServer.port, token: TEST_TOKEN, avdName: "Pixel_9" }),
        readMode: async () => "environment",
        isVersionSupported: async () => true,
        removeFiles: async (serial, root, options) => {
          if (holdSecond) {
            holdSecond = false;
            remove2Entered.resolve();
            await releaseRemove2.promise;
          }
          await removeEngineFiles(serial, root, options);
        },
      });
      registry2.getOrCreate(SERIAL);
      const d2 = registry2.dispose(SERIAL);
      await remove2Entered.promise;

      const prepTask = prepareEnvironmentCameraLaunch(SERIAL, avdDir, registry2);
      await Bun.sleep(15);
      releaseRemove2.resolve();
      await d2;
      await prepTask;

      expect(await Bun.file(cameraPlaceholderPath(SERIAL, feedDir)).exists()).toBe(true);
      expect(await readFile(join(avdDir, "environment.ini"), "utf8")).toContain(
        `imagefile:${cameraPlaceholderPath(SERIAL, feedDir)}`,
      );
    } finally {
      if (prevEnv === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
      else process.env.SERVE_EMU_CAMERA_DIR = prevEnv;
      await rm(avdDir, { recursive: true, force: true });
      await registry.disposeAll();
    }
  });

  test("live slots use fixed temp names cleaned by removeEngineFiles and recover if feedDir is deleted", async () => {
    const fixedTmp = `${cameraLiveSlotPath(SERIAL, 0, feedDir)}.tmp`;
    await writeFile(fixedTmp, "stale");
    await removeEngineFiles(SERIAL, feedDir);
    expect(await Bun.file(fixedTmp).exists()).toBe(false);

    const clock = new FakeClock();
    const { engine } = createEngine({ clock });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("frame-a"));
      await engine.whenIdle();
      expect((await readdir(feedDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      // Removing feedDir between frames still recovers cleanly on the next live frame.
      await rm(feedDir, { recursive: true, force: true });
      clock.advance(100);
      engine.submitFrame("sock-1", fakeJpeg("frame-b"));
      await engine.whenIdle();
      expect(Uint8Array.from(grpcServer.reloads.at(-1)!.fileBytesAtReload!)).toEqual(
        fakeJpeg("frame-b"),
      );
      expect((await readdir(feedDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await engine.dispose();
    }
  });

  test("rejects webcam discovery and cleans up staged upload when UNIMPLEMENTED arrives mid-operation", async () => {
    // Part 1: UNIMPLEMENTED during async webcam discovery rejects promptly without hanging.
    let releaseReload1: (() => void) | null = null;
    let releaseWebcams: (() => void) | null = null;
    grpcServer.setHandler(
      () =>
        new Promise((resolve) => {
          releaseReload1 = () =>
            resolve({
              kind: "grpc-status",
              status: GRPC_STATUS_UNIMPLEMENTED,
              message: "VirtualSceneService not implemented",
            });
        }),
    );
    const { engine: engine1 } = createEngine({
      listWebcams: async () => {
        await new Promise<void>((resolve) => {
          releaseWebcams = resolve;
        });
        return [{ id: "0x124000046d08e5", name: "USB Cam" }];
      },
    });
    try {
      await engine1.start("sock-1");
      engine1.submitFrame("sock-1", fakeJpeg("unimpl-during-webcam"));
      for (let i = 0; i < 50 && !releaseReload1; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseReload1).not.toBeNull();

      const webcamPromise = engine1.selectSource({ kind: "webcam", id: "0x124000046d08e5" });
      for (let i = 0; i < 50 && !releaseWebcams; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseWebcams).not.toBeNull();

      releaseReload1!();
      await engine1.whenIdle();
      expect(engine1.isUnimplemented()).toBe(true);

      releaseWebcams!();
      const outcome = await Promise.race([
        webcamPromise.then(
          () => "resolved" as const,
          (error) => error,
        ),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
      ]);
      expect(outcome).toBeInstanceOf(CameraEngineError);
      expect((outcome as CameraEngineError).code).toBe("live-unsupported");
    } finally {
      await engine1.dispose();
    }

    // Part 2: UNIMPLEMENTED during setStillImage file write rejects promptly and removes staged PNG.
    let releaseReload2: (() => void) | null = null;
    let triggerOnFeedRoot = false;
    const engine2 = new CameraFeedEngine({
      serial: SERIAL,
      feedRoot: () => {
        if (triggerOnFeedRoot && releaseReload2) {
          triggerOnFeedRoot = false;
          releaseReload2();
        }
        return feedDir;
      },
      placeholderPng: () => placeholderCameraImage().png,
      openGrpcClient: async () => ({
        reloadEnvironment: () =>
          new Promise<boolean>((_resolve, reject) => {
            releaseReload2 = () =>
              reject(
                new EmulatorGrpcError(
                  "reloadEnvironment",
                  String(GRPC_STATUS_UNIMPLEMENTED),
                  "VirtualSceneService not implemented",
                ),
              );
          }),
        close: () => {},
      }),
    });
    try {
      await engine2.start("sock-1");
      engine2.submitFrame("sock-1", fakeJpeg("unimpl-during-upload"));
      for (let i = 0; i < 50 && !releaseReload2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseReload2).not.toBeNull();

      triggerOnFeedRoot = true;
      const uploadPromise = engine2.setStillImage(solidPng(16, 16, [1, 2, 3]));
      const outcome = await Promise.race([
        uploadPromise.then(
          () => "resolved" as const,
          (error) => error,
        ),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
      ]);
      expect(outcome).toBeInstanceOf(CameraEngineError);
      expect((outcome as CameraEngineError).code).toBe("live-unsupported");
      expect(engine2.getStoredImagePath()).toBeNull();
      const leftovers = (await readdir(feedDir)).filter((name) => name.includes("-image-"));
      expect(leftovers).toEqual([]);
    } finally {
      await engine2.dispose();
    }
  });

  test("failed second switch queued behind a browser frame keeps the working first source instead of falling back to placeholder", async () => {
    let releaseFrame: (() => void) | null = null;
    grpcServer.setHandler(async (_req, index) => {
      if (index === 0) {
        await new Promise<void>((resolve) => {
          releaseFrame = resolve;
        });
        return { kind: "ok", success: true };
      }
      // 1: still-image upload succeeds, 2: webcam reload fails
      if (index === 1) return { kind: "ok", success: true };
      return { kind: "ok", success: false };
    });

    const { engine } = createEngine();
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("in-flight-browser"));
      for (let i = 0; i < 50 && !releaseFrame; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(releaseFrame).not.toBeNull();

      // Queue two source switches while the browser frame reload is in flight.
      const uploadPromise = engine.setStillImage(solidPng(32, 24, [10, 200, 30]));
      const webcamPromise = engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" });

      releaseFrame!();

      const uploaded = await uploadPromise;
      await expect(webcamPromise).rejects.toMatchObject({ code: "reload-failed" });

      // Only 3 reloads must have been sent (browser frame, image upload, failed webcam) — NO placeholder fallback!
      expect(grpcServer.reloads).toHaveLength(3);
      expect(engine.getState()).toMatchObject({
        source: "image",
        ownerId: null,
        storedImagePath: uploaded.path,
      });
    } finally {
      await engine.dispose();
    }
  });

  test("clearStillImage rejects promptly instead of hanging when placeholder preparation fails", async () => {
    let failPlaceholder = false;
    const { engine } = createEngine({
      placeholderPng: () => {
        if (failPlaceholder) throw new Error("placeholder generation failed");
        return placeholderCameraImage().png;
      },
    });
    try {
      await engine.setStillImage(solidPng(16, 16, [50, 60, 70]));
      expect(engine.getState().source).toBe("image");

      // Remove any existing placeholder file and make regeneration throw.
      await rm(cameraPlaceholderPath(SERIAL, feedDir), { force: true });
      failPlaceholder = true;

      const clearPromise = engine.clearStillImage();
      const outcome = await Promise.race([
        clearPromise.then(
          () => "resolved" as const,
          (error) => error,
        ),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 500)),
      ]);
      expect(outcome).toBeInstanceOf(CameraEngineError);
      expect((outcome as CameraEngineError).code).toBe("unavailable");
      expect((outcome as CameraEngineError).message).toContain("placeholder generation failed");
    } finally {
      await engine.dispose();
    }
  });

  test("triggers browser placeholder fallback when prepareSceneMode or beforeCommit fails after owner eviction", async () => {
    const states: CameraEngineState[] = [];
    const { engine } = createEngine({
      listeners: { onStateChange: (s) => states.push(s) },
    });
    try {
      const uploaded = await engine.setStillImage(solidPng(16, 16, [1, 2, 3]));
      expect(uploaded.state.source).toBe("image");

      await engine.start("sock-1");
      const frameBlock = deferred<void>();
      const frameReady = deferred<void>();
      grpcServer.setHandler(async (req) => {
        if (req.config.includes("live-0.jpg")) {
          frameReady.resolve();
          await frameBlock.promise;
        }
        return { kind: "ok", success: true };
      });
      engine.submitFrame("sock-1", fakeJpeg("live-before-fail"));
      await frameReady.promise;

      // Queue clearStillImage (no reload because source is browser) followed by selectSource(image):
      // selectSource(image) passes acceptance (storedImagePath is still set), evicts owner, then clearStillImage clears storedImagePath before selectSource runs -> prepareSceneMode throws no-image!
      const clearPromise = engine.clearStillImage();
      const selectImagePromise = engine.selectSource({ kind: "image" });
      frameBlock.resolve();

      await clearPromise;
      await expect(selectImagePromise).rejects.toMatchObject({ code: "no-image" });

      // Engine must have fallen back to placeholder so no frozen browser frame remains.
      expect(engine.getState().source).toBe("placeholder");
      expect(engine.getState().ownerId).toBeNull();
      expect(grpcServer.reloads.at(-1)?.config).toContain("placeholder.png");

      // Also verify beforeCommit failure after owner eviction triggers placeholder fallback.
      await engine.start("sock-2");
      let commitCalls = 0;
      await expect(
        engine.selectSource(
          { kind: "webcam", id: "0x124000046d08e5" },
          {
            beforeCommit: () => {
              commitCalls++;
              // 1st..3rd calls happen during acceptance; 4th happens inside op.run after eviction.
              if (commitCalls >= 4) throw new Error("session changed mid-queue");
            },
          },
        ),
      ).rejects.toThrow("session changed mid-queue");
      expect(engine.getState().source).toBe("placeholder");
      expect(engine.getState().ownerId).toBeNull();
    } finally {
      await engine.dispose();
    }
  });

  test("dispose() aborts listWebcams via AbortSignal and clearStillImage checks disposed post-await", async () => {
    let observedSignal: AbortSignal | undefined;
    const listStarted = deferred<void>();
    const { engine } = createEngine({
      listWebcams: async (signal) => {
        observedSignal = signal;
        listStarted.resolve();
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return [];
      },
    });

    const webcamOutcome = engine
      .selectSource({ kind: "webcam", id: "0x124000046d08e5" })
      .catch((error) => error);
    await listStarted.promise;
    expect(observedSignal?.aborted).toBe(false);

    await engine.dispose();
    expect(observedSignal?.aborted).toBe(true);
    const webcamError = await webcamOutcome;
    expect(webcamError).toBeInstanceOf(CameraEngineError);
    expect((webcamError as CameraEngineError).code).toBe("unavailable");

    // Also verify clearStillImage() racing with dispose() mid-reload rejects cleanly without emitting post-dispose state.
    const clearReloadEntered = deferred<void>();
    const releaseClearReload = deferred<void>();
    let postDisposeStateEmits = 0;
    let disposed = false;
    const { engine: clearEngine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          if (config.includes("placeholder.png")) {
            clearReloadEntered.resolve();
            await releaseClearReload.promise;
          }
          return true;
        },
        close: () => {},
      }),
      listeners: {
        onStateChange: () => {
          if (disposed) postDisposeStateEmits += 1;
        },
      },
    });
    await clearEngine.setStillImage(solidPng(8, 8, [9, 9, 9]));
    const clearOutcome = clearEngine.clearStillImage().then(
      () => null,
      (err) => err,
    );
    await clearReloadEntered.promise;
    disposed = true;
    const clearDispose = clearEngine.dispose();
    releaseClearReload.resolve();
    const [clearErr] = await Promise.all([clearOutcome, clearDispose]);
    expect(clearErr).toBeInstanceOf(CameraEngineError);
    expect((clearErr as CameraEngineError).code).toBe("unavailable");
    expect(postDisposeStateEmits).toBe(0);
  });

  test("clearStillImage does not emit spurious onStateChange when no image was stored, and setVideoPath guards disposed, padded paths, and emits onStateChange", async () => {
    const states: CameraEngineState[] = [];
    const { engine } = createEngine({
      listeners: { onStateChange: (s) => states.push(s) },
    });

    await engine.clearStillImage();
    expect(states).toHaveLength(0);

    expect(() => engine.setVideoPath(" /tmp/clip.mp4")).toThrow(CameraEngineError);
    expect(() => engine.setVideoPath("/tmp/clip.mp4 ")).toThrow(CameraEngineError);
    expect(() => engine.setVideoPath("   ")).toThrow(CameraEngineError);
    expect(states).toHaveLength(0);

    engine.setVideoPath("/tmp/clip.mp4");
    expect(states).toHaveLength(1);
    expect(states[0]?.storedVideoPath).toBe("/tmp/clip.mp4");

    // Same value does not emit again.
    engine.setVideoPath("/tmp/clip.mp4");
    expect(states).toHaveLength(1);

    await engine.dispose();
    expect(() => engine.setVideoPath("/tmp/other.mp4")).toThrow(CameraEngineError);
  });

  test("readStoredImage retries once on true concurrent ENOENT during replacement, and setStillImage rejects before staging when queue is full", async () => {
    const reloadEntered = deferred<void>();
    const releaseReload = deferred<void>();
    let blockFirst = true;
    grpcServer.setHandler(async () => {
      if (blockFirst) {
        blockFirst = false;
        reloadEntered.resolve();
        await releaseReload.promise;
      }
      return { kind: "ok", success: true };
    });

    const { engine } = createEngine();
    try {
      // Fill the reload queue (1 in-flight + MAX_PENDING_SOURCE_OPS queued).
      const inflight = engine.selectSource({ kind: "placeholder" });
      await reloadEntered.promise;
      const queued: Promise<unknown>[] = [];
      for (let i = 0; i < MAX_PENDING_SOURCE_OPS; i++) {
        queued.push(engine.selectSource({ kind: "placeholder" }));
      }
      const filesBefore = await readdir(feedDir);
      await expect(engine.setStillImage(solidPng(8, 8, [1, 2, 3]))).rejects.toMatchObject({
        code: "unavailable",
        message: "camera reload queue is full",
      });
      // No PNG staged on disk for the rejected upload.
      const filesAfter = await readdir(feedDir);
      expect(filesAfter).toEqual(filesBefore);

      releaseReload.resolve();
      await Promise.all([inflight, ...queued]);

      // Exercise the ENOENT retry branch in readStoredImage: first lookup returns a removed
      // path so the initial readFile hits ENOENT, then the retry resolves to the replaced path.
      const png1 = solidPng(8, 8, [10, 20, 30]);
      const png2 = solidPng(8, 8, [40, 50, 60]);
      const first = await engine.setStillImage(png1);
      await rm(first.path);
      const originalLookup = engine.storedOrPlaceholderPath.bind(engine);
      let lookupCalls = 0;
      let secondPath = "";
      engine.storedOrPlaceholderPath = () => {
        lookupCalls += 1;
        return lookupCalls === 1 ? first.path : secondPath;
      };
      const second = await engine.setStillImage(png2);
      secondPath = second.path;
      const bytes = await engine.readStoredImage();
      engine.storedOrPlaceholderPath = originalLookup;
      expect(lookupCalls).toBe(2);
      expect(bytes).toEqual(Buffer.from(png2));
    } finally {
      await engine.dispose();
    }
  });

  test("stop() and ownerDisconnected() bypass full source queue capacity while start() respects capacity", async () => {
    const firstReloadEntered = deferred<void>();
    const releaseFirstReload = deferred<void>();
    let reloadIndex = 0;
    grpcServer.setHandler(async () => {
      if (reloadIndex++ === 0) {
        firstReloadEntered.resolve();
        await releaseFirstReload.promise;
      }
      return { kind: "ok", success: true };
    });

    const { engine } = createEngine();
    try {
      // Hold one reload in flight, then fill #sourceQueue to MAX_PENDING_SOURCE_OPS.
      const inFlight = engine.selectSource({ kind: "placeholder" });
      await firstReloadEntered.promise;

      const queued: Array<Promise<CameraEngineState>> = [];
      for (let i = 0; i < MAX_PENDING_SOURCE_OPS; i++) {
        queued.push(engine.selectSource({ kind: "placeholder" }));
      }
      // Wait for all acceptance steps to enqueue.
      await new Promise((r) => setImmediate(r));

      // Regular selectSource() and start() both reject while the source queue is full.
      await expect(engine.selectSource({ kind: "placeholder" })).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(engine.start("sock-blocked")).rejects.toMatchObject({
        code: "unavailable",
      });

      // stop() bypasses MAX_PENDING_SOURCE_OPS so it still enqueues its placeholder reload.
      const stopPromise = engine.stop();
      releaseFirstReload.resolve();
      await Promise.all([inFlight, ...queued, stopPromise]);
      expect(grpcServer.reloads).toHaveLength(1 + MAX_PENDING_SOURCE_OPS + 1);

      // Verify ownerDisconnected() also succeeds when the queue is nearly full and bypassCapacity
      // allows enqueueing past MAX_PENDING_SOURCE_OPS on CameraReloadQueue directly.
      const secondEntered = deferred<void>();
      const releaseSecond = deferred<void>();
      let secondIdx = 0;
      grpcServer.setHandler(async () => {
        if (secondIdx++ === 0) {
          secondEntered.resolve();
          await releaseSecond.promise;
        }
        return { kind: "ok", success: true };
      });

      const inFlight2 = engine.selectSource({ kind: "placeholder" });
      await secondEntered.promise;
      const queued2: Array<Promise<CameraEngineState>> = [];
      for (let i = 0; i < MAX_PENDING_SOURCE_OPS - 1; i++) {
        queued2.push(engine.selectSource({ kind: "placeholder" }));
      }
      // start() takes the 32nd (last) slot in #sourceQueue, so the queue is completely full
      // when ownerDisconnected() arrives and must bypass MAX_PENDING_SOURCE_OPS.
      const startDisconnectPromise = engine.start("sock-disconnect");
      const disconnectPromise = engine.ownerDisconnected("sock-disconnect");
      releaseSecond.resolve();
      await Promise.all([inFlight2, ...queued2, startDisconnectPromise, disconnectPromise]);
      expect(engine.getState().ownerId).toBeNull();
      expect(engine.getState().source).toBe("placeholder");
    } finally {
      await engine.dispose();
    }

    // Direct queue check: normal enqueue rejects at MAX_PENDING_SOURCE_OPS while bypassCapacity succeeds.
    const queueInFlight = deferred<void>();
    const clock = new FakeClock();
    const ran: string[] = [];
    const queue = new CameraReloadQueue({
      serial: SERIAL,
      clock,
      minLiveIntervalMs: 66,
      openGrpcClient: async () => {
        throw new Error("unused");
      },
      priorDispose: null,
      isDisposed: () => false,
      getInactiveError: () => null,
      isWaitingFrameValid: () => false,
      isInUsePaused: () => false,
      runLiveFrame: async () => {},
    });
    queue.enqueueSource({
      run: async () => {
        ran.push("in-flight");
        await queueInFlight.promise;
      },
      rejectOnDispose: () => {},
    });
    for (let i = 0; i < MAX_PENDING_SOURCE_OPS; i++) {
      queue.enqueueSource({
        run: async () => {
          ran.push(`q-${i}`);
        },
        rejectOnDispose: () => {},
      });
    }
    let rejectedFull: CameraEngineError | null = null;
    queue.enqueueSource({
      run: async () => {
        ran.push("should-not-run");
      },
      rejectOnDispose: (err) => {
        rejectedFull = err;
      },
    });
    expect(rejectedFull).toBeInstanceOf(CameraEngineError);
    expect(rejectedFull!.code).toBe("unavailable");

    let bypassRejected: CameraEngineError | null = null;
    queue.enqueueSource(
      {
        run: async () => {
          ran.push("bypassed");
        },
        rejectOnDispose: (err) => {
          bypassRejected = err;
        },
      },
      { bypassCapacity: true },
    );
    expect(bypassRejected).toBeNull();
    queueInFlight.resolve();
    await queue.whenIdle();
    expect(ran.at(-1)).toBe("bypassed");
    expect(ran).not.toContain("should-not-run");
  });

  test("concurrent dispose() calls all wait until whenIdle() and removeFiles() finish", async () => {
    const reloadEntered = deferred<void>();
    const releaseReload = deferred<void>();
    const removeEntered = deferred<void>();
    const releaseRemove = deferred<void>();
    let removeCalls = 0;
    let reentrantDispose: Promise<void> | null = null;

    const { engine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          reloadEntered.resolve();
          await releaseReload.promise;
          return true;
        },
        close: () => {},
      }),
      removeFiles: async () => {
        removeCalls++;
        removeEntered.resolve();
        await releaseRemove.promise;
      },
      listeners: {
        onOwnerStopped: () => {
          reentrantDispose = engine.dispose();
        },
      },
    });

    await engine.start("sock-1");
    engine.submitFrame("sock-1", fakeJpeg("in-flight"));
    await reloadEntered.promise;

    let d1Done = false;
    let d2Done = false;
    let d3Done = false;
    const d1 = engine.dispose().then(() => {
      d1Done = true;
    });
    const d2 = engine.dispose().then(() => {
      d2Done = true;
    });
    expect(reentrantDispose).not.toBeNull();
    const d3 = reentrantDispose!.then(() => {
      d3Done = true;
    });

    await new Promise((r) => setImmediate(r));
    expect(d1Done).toBe(false);
    expect(d2Done).toBe(false);
    expect(d3Done).toBe(false);

    releaseReload.resolve();
    await removeEntered.promise;
    await new Promise((r) => setImmediate(r));
    expect(d1Done).toBe(false);
    expect(d2Done).toBe(false);
    expect(d3Done).toBe(false);

    releaseRemove.resolve();
    await Promise.all([d1, d2, d3]);
    expect(d1Done).toBe(true);
    expect(d2Done).toBe(true);
    expect(d3Done).toBe(true);
    expect(removeCalls).toBe(1);
  });

  test("listener calling dispose() synchronously inside onStateChange on first live frame leaves zero dangling streaming timers", async () => {
    const clock = new FakeClock();
    let disposeFromListener: Promise<void> | null = null;
    const { engine } = createEngine({
      clock,
      listeners: {
        onStateChange: (state) => {
          if (state.streaming) {
            disposeFromListener = engine.dispose();
          }
        },
      },
    });

    await engine.start("sock-1");
    engine.submitFrame("sock-1", fakeJpeg("first-frame"));
    await engine.whenIdle();
    expect(disposeFromListener).not.toBeNull();
    await disposeFromListener!;

    expect(engine.isDisposed()).toBe(true);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("serializes start() behind in-flight live frames and queued source ops (LLP 0008 barrier)", async () => {
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondEntered = deferred<void>();
    const releaseSecond = deferred<void>();
    let idx = 0;
    grpcServer.setHandler(async () => {
      const current = idx++;
      if (current === 0) {
        firstEntered.resolve();
        await releaseFirst.promise;
      } else if (current === 1) {
        secondEntered.resolve();
        await releaseSecond.promise;
      }
      return { kind: "ok", success: true };
    });

    const events: string[] = [];
    let sock1Stopped = deferred<void>();
    let sock2Stopped = deferred<void>();
    let sock3Stopped = deferred<void>();
    const { engine } = createEngine({
      listeners: {
        onOwnerStopped: (id, reason) => {
          events.push(`stopped:${id}:${reason}`);
          if (id === "sock-1") sock1Stopped.resolve();
          if (id === "sock-2") sock2Stopped.resolve();
          if (id === "sock-3") sock3Stopped.resolve();
        },
        onStateChange: (state) => events.push(`state:${state.source}:${state.ownerId ?? "none"}`),
      },
    });
    try {
      await engine.start("sock-1");
      events.length = 0;

      // Hold sock-1's live frame in flight, queue placeholder, then queue start("sock-2").
      engine.submitFrame("sock-1", fakeJpeg("in-flight-1"));
      await firstEntered.promise;

      const selectPromise = engine.selectSource({ kind: "placeholder" });
      let start2Resolved = false;
      const start2Promise = engine.start("sock-2").then((state) => {
        start2Resolved = true;
        return state;
      });

      // Wait for acceptance to evict sock-1: start("sock-2") has not committed yet.
      await sock1Stopped.promise;
      expect(events).toEqual(["stopped:sock-1:stopped"]);
      expect(start2Resolved).toBe(false);
      expect(engine.getState().ownerId).toBeNull();

      releaseFirst.resolve();
      await secondEntered.promise;
      // Even while placeholder reload is in flight, start("sock-2") must still wait behind it.
      expect(start2Resolved).toBe(false);

      releaseSecond.resolve();
      const [selectState, start2State] = await Promise.all([selectPromise, start2Promise]);
      expect(selectState.source).toBe("placeholder");
      expect(selectState.ownerId).toBeNull();
      expect(start2State.source).toBe("browser");
      expect(start2State.ownerId).toBe("sock-2");
      expect(events).toEqual([
        "stopped:sock-1:stopped",
        "state:placeholder:none",
        "state:browser:sock-2",
      ]);

      // start("sock-3") taking over from sock-2 while a frame is in flight waits for the frame before committing.
      const takeOverEntered = deferred<void>();
      const releaseTakeOver = deferred<void>();
      grpcServer.setHandler(async () => {
        takeOverEntered.resolve();
        await releaseTakeOver.promise;
        return { kind: "ok", success: true };
      });
      events.length = 0;
      engine.submitFrame("sock-2", fakeJpeg("in-flight-2"));
      await takeOverEntered.promise;

      let start3Resolved = false;
      const start3Promise = engine.start("sock-3").then((state) => {
        start3Resolved = true;
        return state;
      });
      await sock2Stopped.promise;
      expect(events).toEqual(["stopped:sock-2:replaced"]);
      expect(start3Resolved).toBe(false);

      // A queued start("sock-3") superseded by start("sock-4") evicts sock-3 and never grants sock-3 ownership.
      const start4Promise = engine.start("sock-4");
      await sock3Stopped.promise;
      releaseTakeOver.resolve();
      await Promise.all([start3Promise, start4Promise]);
      expect(engine.getState().ownerId).toBe("sock-4");
      expect(events).toEqual([
        "stopped:sock-2:replaced",
        "stopped:sock-3:replaced",
        "state:browser:sock-4",
      ]);
    } finally {
      await engine.dispose();
    }
  });

  test("delivers owner error, stopped, and stateChange even if onUnimplemented synchronously calls dispose()", async () => {
    grpcServer.setHandler(() => ({
      kind: "grpc-status",
      status: GRPC_STATUS_UNIMPLEMENTED,
      message: "not implemented",
    }));
    const events: string[] = [];
    let reentrantDispose: Promise<void> | null = null;
    const { engine } = createEngine({
      onUnimplemented: () => {
        events.push("onUnimplemented");
        reentrantDispose = engine.dispose();
      },
      listeners: {
        onOwnerError: (id, code) => events.push(`error:${id}:${code}`),
        onOwnerStopped: (id, reason) => events.push(`stopped:${id}:${reason}`),
        onStateChange: (state) => events.push(`state:${state.liveSupported}`),
      },
    });
    await engine.start("sock-1");
    events.length = 0;

    engine.submitFrame("sock-1", fakeJpeg("unimpl-reentrant"));
    await engine.whenIdle();
    expect(reentrantDispose).not.toBeNull();
    await reentrantDispose!;

    expect(events).toEqual([
      "onUnimplemented",
      "error:sock-1:live-unsupported",
      "stopped:sock-1:stopped",
      "state:false",
    ]);
  });

  test("UNIMPLEMENTED rejects operations already queued in #sourceQueue with live-unsupported", async () => {
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    grpcServer.setHandler(async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return {
        kind: "grpc-status",
        status: GRPC_STATUS_UNIMPLEMENTED,
        message: "VirtualSceneService not implemented",
      };
    });

    const sock1Stopped = deferred<void>();
    let readModeCalls = 0;
    const thirdReadModeDone = deferred<void>();
    const { engine } = createEngine({
      readMode: async () => {
        readModeCalls += 1;
        if (readModeCalls === 3) {
          queueMicrotask(() => thirdReadModeDone.resolve());
        }
        return "environment";
      },
      listeners: {
        onOwnerStopped: (id) => {
          if (id === "sock-1") sock1Stopped.resolve();
        },
      },
    });
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("trigger"));
      await firstEntered.promise;

      const queuedSelect = engine.selectSource({ kind: "placeholder" }).then(
        () => null,
        (err) => err,
      );
      const queuedStart = engine.start("sock-2").then(
        () => null,
        (err) => err,
      );
      // Wait until both acceptance steps have enqueued their ops behind the in-flight reload.
      await sock1Stopped.promise;
      await thirdReadModeDone.promise;
      await new Promise((r) => setImmediate(r));

      releaseFirst.resolve();
      const [selectErr, startErr] = await Promise.all([queuedSelect, queuedStart]);
      expect(selectErr).toBeInstanceOf(CameraEngineError);
      expect((selectErr as CameraEngineError).code).toBe("live-unsupported");
      expect(startErr).toBeInstanceOf(CameraEngineError);
      expect((startErr as CameraEngineError).code).toBe("live-unsupported");
      expect(engine.isUnimplemented()).toBe(true);
    } finally {
      await engine.dispose();
    }
  });

  test("setInUse() emits onStateChange and flushes a waiting frame on false -> null transition (rule 14)", async () => {
    const clock = new FakeClock();
    const states: Array<boolean | null> = [];
    const { engine } = createEngine({
      clock,
      listeners: {
        onStateChange: (state) => states.push(state.inUse),
      },
    });
    try {
      await engine.start("sock-1");
      engine.setInUse(false);
      expect(engine.getState().inUse).toBe(false);
      expect(states.at(-1)).toBe(false);

      engine.submitFrame("sock-1", fakeJpeg("held-until-null"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(0);

      // false -> null must flush the held frame immediately.
      engine.setInUse(null);
      await engine.whenIdle();
      expect(engine.getState().inUse).toBeNull();
      expect(states.at(-1)).toBeNull();
      expect(grpcServer.reloads).toHaveLength(1);
      expect(Uint8Array.from(grpcServer.reloads[0]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("held-until-null"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("CameraReloadQueue recovers cleanly if runLiveFrame rejects unexpectedly", async () => {
    const clock = new FakeClock();
    const ran: string[] = [];
    const queue = new CameraReloadQueue({
      serial: SERIAL,
      clock,
      minLiveIntervalMs: 66,
      openGrpcClient: async () => {
        throw new Error("unused");
      },
      priorDispose: null,
      isDisposed: () => false,
      getInactiveError: () => null,
      isWaitingFrameValid: () => true,
      isInUsePaused: () => false,
      runLiveFrame: async () => {
        ran.push("live-reject");
        throw new Error("unexpected live frame failure");
      },
    });

    queue.setWaitingFrame({ ownerId: "sock-1", jpeg: fakeJpeg("boom") });
    queue.enqueueSource({
      run: async () => {
        ran.push("after-reject");
      },
      rejectOnDispose: () => {},
    });
    await queue.whenIdle();
    expect(ran).toEqual(["live-reject", "after-reject"]);
  });

  test("readStoredImage() racing with dispose() returns null and never recreates placeholder.png", async () => {
    const priorGate = deferred<void>();
    const { engine } = createEngine({ priorDispose: priorGate.promise });

    // Start readStoredImage while waiting on priorDispose, then dispose before priorDispose settles.
    const racingRead = engine.readStoredImage();
    const disposePromise = engine.dispose();
    priorGate.resolve();

    const [bytes] = await Promise.all([racingRead, disposePromise]);
    expect(bytes).toBeNull();

    // Calling readStoredImage after dispose also returns null without creating placeholder.png.
    expect(await engine.readStoredImage()).toBeNull();
    const placeholderPath = cameraPlaceholderPath(SERIAL, feedDir);
    await expect(stat(placeholderPath)).rejects.toThrow();
    expect(await readdir(feedDir)).toEqual([]);
  });

  test("start() beforeCommit failure after evicting a browser owner sends placeholder fallback", async () => {
    const { engine } = createEngine();
    try {
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("frame-before-takeover"));
      await engine.whenIdle();

      let commitCalls = 0;
      await expect(
        engine.start("sock-2", {
          beforeCommit: () => {
            commitCalls += 1;
            // 1st and 2nd calls happen during acceptance; 3rd runs inside op.run after eviction.
            if (commitCalls >= 3) throw new Error("session changed on start takeover");
          },
        }),
      ).rejects.toThrow("session changed on start takeover");

      expect(engine.getState().source).toBe("placeholder");
      expect(engine.getState().ownerId).toBeNull();
      expect(grpcServer.reloads.at(-1)?.config).toContain("placeholder.png");
    } finally {
      await engine.dispose();
    }
  });

  test("browser fallback reload receiving UNIMPLEMENTED after dispose() does not fire onUnimplemented", async () => {
    const fallbackEntered = deferred<void>();
    const releaseFallback = deferred<void>();
    let unimplementedCalls = 0;
    let callIndex = 0;
    const { engine } = createEngine({
      onUnimplemented: () => {
        unimplementedCalls += 1;
      },
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          const idx = callIndex++;
          if (idx === 0) return true; // live frame succeeds
          if (idx === 1) return false; // webcam reload fails -> triggers browser fallback
          fallbackEntered.resolve();
          await releaseFallback.promise;
          const { EmulatorGrpcError } = await import("../src/emulator-grpc.ts");
          throw new EmulatorGrpcError("reloadEnvironment", String(GRPC_STATUS_UNIMPLEMENTED), "no");
        },
        close: () => {},
      }),
    });

    await engine.start("sock-1");
    engine.submitFrame("sock-1", fakeJpeg("live"));
    await engine.whenIdle();

    const webcamOutcome = engine.selectSource({ kind: "webcam", id: "0x124000046d08e5" }).then(
      () => null,
      (err) => err,
    );
    await fallbackEntered.promise;
    const disposePromise = engine.dispose();
    releaseFallback.resolve();
    await Promise.all([webcamOutcome, disposePromise]);

    expect(unimplementedCalls).toBe(0);
    expect(engine.isUnimplemented()).toBe(false);
  });

  test("readStoredCameraImage recovers only existing serial-scoped still images under feedRoot referenced by environment.ini and rejects unsafe sequence numbers", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-stored-ini-avd-"));
    const otherDir = await mkdtemp(join(tmpdir(), "serve-emu-stored-ini-other-"));
    try {
      const validPath = join(feedDir, `${SERIAL}-image-7-abcd1234.png`);
      const overflowPath = join(feedDir, `${SERIAL}-image-99999999999999999999-abcd1234.png`);
      const otherSerialPath = join(feedDir, "emulator-5556-image-2-11112222.png");
      const outsidePath = join(otherDir, `${SERIAL}-image-3-33334444.png`);
      const placeholderPath = cameraPlaceholderPath(SERIAL, feedDir);
      const liveSlotPath = cameraLiveSlotPath(SERIAL, 0, feedDir);
      const escapeLinkPath = join(feedDir, `${SERIAL}-image-4-55556666.png`);
      const crossSerialLinkPath = join(feedDir, `${SERIAL}-image-9-77778888.png`);
      await Promise.all([
        writeFile(validPath, solidPng(16, 16, [1, 2, 3])),
        writeFile(overflowPath, solidPng(16, 16, [1, 2, 3])),
        writeFile(otherSerialPath, solidPng(16, 16, [4, 5, 6])),
        writeFile(outsidePath, solidPng(16, 16, [7, 8, 9])),
        writeFile(placeholderPath, placeholderCameraImage().png),
        writeFile(liveSlotPath, fakeJpeg("slot")),
      ]);
      await symlink(outsidePath, escapeLinkPath);
      await symlink(otherSerialPath, crossSerialLinkPath);

      // Valid stored still image inside feedDir for this serial.
      await writeFile(
        join(avdDir, "environment.ini"),
        `version = 1\nscene.mode = imagefile:${validPath}\n`,
      );
      expect(await readStoredCameraImage(SERIAL, feedDir, avdDir)).toEqual({
        path: validPath,
        seq: 7,
      });

      // Placeholder, live slot, wrong serial, outside feedDir, symlink escape, in-root cross-serial symlink alias, missing file, bad version, unsafe seq -> null.
      for (const content of [
        `version = 1\nscene.mode = imagefile:${placeholderPath}\n`,
        `version = 1\nscene.mode = imagefile:${liveSlotPath}\n`,
        `version = 1\nscene.mode = imagefile:${otherSerialPath}\n`,
        `version = 1\nscene.mode = imagefile:${outsidePath}\n`,
        `version = 1\nscene.mode = imagefile:${escapeLinkPath}\n`,
        `version = 1\nscene.mode = imagefile:${crossSerialLinkPath}\n`,
        `version = 1\nscene.mode = imagefile:${overflowPath}\n`,
        `version = 1\nscene.mode = imagefile:${join(feedDir, `${SERIAL}-image-8-missing0.png`)}\n`,
        `version = 2\nscene.mode = imagefile:${validPath}\n`,
        `version = 1\nscene.mode = webcam:cam-0\n`,
      ]) {
        await writeFile(join(avdDir, "environment.ini"), content);
        expect(await readStoredCameraImage(SERIAL, feedDir, avdDir)).toBeNull();
      }

      // Missing AVD dir or unreadable environment.ini -> null.
      await rm(join(avdDir, "environment.ini"));
      expect(await readStoredCameraImage(SERIAL, feedDir, avdDir)).toBeNull();
      expect(await readStoredCameraImage(SERIAL, feedDir, null)).toBeNull();
    } finally {
      await rm(avdDir, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  test("deduplicates concurrent hydration across read/select/clear and retries after a transient null AVD dir", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-hydrate-race-avd-"));
    try {
      const persistedPath = join(feedDir, `${SERIAL}-image-5-abcd1234.png`);
      const persistedPng = solidPng(20, 20, [99, 88, 77]);
      await writeFile(persistedPath, persistedPng);
      await writeFile(
        join(avdDir, "environment.ini"),
        `version = 1\nscene.mode = imagefile:${persistedPath}\n`,
      );

      // 1. Transient null AVD dir must NOT permanently disable hydration.
      let avdDirCalls = 0;
      let returnNullAvd = true;
      const { engine: retryEngine } = createEngine({
        readAvdDir: async () => {
          avdDirCalls++;
          return returnNullAvd ? null : avdDir;
        },
      });
      try {
        // First read sees transient null -> placeholder path, does not latch.
        expect(await retryEngine.resolveStoredOrPlaceholderPath()).toBe(
          cameraPlaceholderPath(SERIAL, feedDir),
        );
        expect(avdDirCalls).toBe(1);

        // Next read sees real avdDir -> recovers persistedPath!
        returnNullAvd = false;
        expect(await retryEngine.resolveStoredOrPlaceholderPath()).toBe(persistedPath);
        expect(avdDirCalls).toBe(2);
        // Further reads are latched and do not re-query readAvdDir.
        expect(await retryEngine.resolveStoredOrPlaceholderPath()).toBe(persistedPath);
        expect(avdDirCalls).toBe(2);
      } finally {
        await retryEngine.dispose({ skipFileCleanup: true });
      }

      // 2. Concurrent readStoredImage + selectSource("image") + clearStillImage share one hydration promise.
      const hydrateGate = deferred<void>();
      const hydrateEntered = deferred<void>();
      let concurrentCalls = 0;
      const { engine: concurrentEngine } = createEngine({
        readAvdDir: async () => {
          concurrentCalls++;
          hydrateEntered.resolve();
          await hydrateGate.promise;
          return avdDir;
        },
      });
      try {
        const readPromise = concurrentEngine.readStoredImage();
        await hydrateEntered.promise;
        const selectPromise = concurrentEngine.selectSource({ kind: "image" });
        const clearPromise = concurrentEngine.clearStillImage();

        hydrateGate.resolve();
        const [readBytes, selectedState, clearedState] = await Promise.all([
          readPromise,
          selectPromise,
          clearPromise,
        ]);
        expect(concurrentCalls).toBe(1);
        expect(readBytes).toEqual(Buffer.from(persistedPng));
        expect(selectedState.source).toBe("image");
        expect(clearedState.source).toBe("placeholder");
        expect(clearedState.storedImagePath).toBeNull();
      } finally {
        await concurrentEngine.dispose();
      }
    } finally {
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("concurrent getOrCreateSynced calls with async fallback boot_id on a fresh registry do not close the new engine", async () => {
    const gateA = deferred<string | null>();
    const gateB = deferred<string | null>();
    let fallbackCalls = 0;
    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readInstanceId: () => null,
      readFallbackInstanceId: async () => {
        const idx = fallbackCalls++;
        if (idx === 0) return gateA.promise;
        if (idx === 1) return gateB.promise;
        return "boot-1";
      },
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });

    try {
      const pA = registry.getOrCreateSynced(SERIAL);
      const pB = registry.getOrCreateSynced(SERIAL);
      // Let call A resolve first and create the engine, then let call B finish its syncInstance.
      gateA.resolve("boot-1");
      const engineA = await pA;
      gateB.resolve("boot-1");
      const engineB = await pB;

      expect(engineB).toBe(engineA);
      expect(engineA.isDisposed()).toBe(false);
      expect(registry.get(SERIAL)).toBe(engineA);
      // No redundant third fallback lookup from #ensureInstanceCaptured.
      expect(fallbackCalls).toBe(2);
    } finally {
      await registry.disposeAll();
    }
  });

  test("syncInstance concurrent with setVersionSupported and pending capture does not wipe the override", async () => {
    const syncFallbackEntered = deferred<void>();
    const syncFallbackGate = deferred<string | null>();
    const captureFallbackGate = deferred<string | null>();
    let fallbackCalls = 0;

    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readInstanceId: () => null,
      readFallbackInstanceId: async () => {
        const idx = fallbackCalls++;
        if (idx === 0) {
          syncFallbackEntered.resolve();
          return syncFallbackGate.promise;
        }
        return captureFallbackGate.promise;
      },
      readMode: async () => "environment",
      isVersionSupported: async () => true,
    });

    try {
      const syncPromise = registry.syncInstance(SERIAL);
      await syncFallbackEntered.promise;

      // Record an override while syncInstance is awaiting fallback; its async capture stays pending.
      registry.setVersionSupported(SERIAL, false);

      // syncInstance finishes while #pendingInstanceReads is still pending: must NOT close/wipe override.
      syncFallbackGate.resolve("boot-1");
      await syncPromise;
      expect(await registry.isVersionSupported("environment", SERIAL)).toBe(false);

      captureFallbackGate.resolve("boot-1");
      await registry.syncInstance(SERIAL);
      expect(await registry.isVersionSupported("environment", SERIAL)).toBe(false);
    } finally {
      await registry.disposeAll();
    }
  });

  test("syncInstance mid-close with concurrent dispose() returns null and does not cache untracked mode or avdDir", async () => {
    const reloadEntered = deferred<void>();
    const releaseReload = deferred<void>();
    const clientClosed = deferred<void>();
    let currentPrimary: string | null = "pid:100:/avd";
    let readModeCalls = 0;

    const registry = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          reloadEntered.resolve();
          await releaseReload.promise;
          return true;
        },
        close: () => {
          clientClosed.resolve();
        },
      }),
      readInstanceId: () => currentPrimary,
      readFallbackInstanceId: async () => "boot-old",
      readMode: async () => {
        readModeCalls++;
        return "environment";
      },
      isVersionSupported: async () => true,
    });

    try {
      // Seed instance "pid:100:/avd" with an in-flight reload so registry.close() waits on whenIdle().
      registry.setMode(SERIAL, "environment", "pid:100:/avd");
      const engine = registry.getOrCreate(SERIAL);
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("in-flight"));
      await reloadEntered.promise;

      // Simulate restart where primary disappeared; readMode -> syncInstance enters close(SERIAL).
      currentPrimary = null;
      const modePromise = registry.readMode(SERIAL);
      await clientClosed.promise;

      // Concurrent dispose() bumps generation mid-close.
      const disposePromise = registry.dispose(SERIAL);
      releaseReload.resolve();
      const [mode] = await Promise.all([modePromise, disposePromise]);

      expect(mode).toBe("environment");
      expect(readModeCalls).toBe(1);
      // Because syncInstance was invalidated (returned null), mode was NOT cached as untracked state.
      expect(registry.hasState(SERIAL)).toBe(false);

      // Same check when dispose() happens while readFallbackInstanceId is awaiting AFTER close() completes.
      const fallbackAfterCloseEntered = deferred<void>();
      const fallbackAfterCloseGate = deferred<string | null>();
      let primary2: string | null = "pid:200:/avd";
      const registryFallbackRace = new CameraEngineRegistry({
        feedRoot: () => feedDir,
        placeholderPng: () => placeholderCameraImage().png,
        readInstanceId: () => primary2,
        readFallbackInstanceId: async () => {
          fallbackAfterCloseEntered.resolve();
          return fallbackAfterCloseGate.promise;
        },
        readMode: async () => "environment",
      });
      try {
        registryFallbackRace.setMode(SERIAL, "environment", "pid:200:/avd");
        primary2 = null;
        const syncAfterClose = registryFallbackRace.syncInstance(SERIAL);
        await fallbackAfterCloseEntered.promise;
        await registryFallbackRace.dispose(SERIAL);
        fallbackAfterCloseGate.resolve("boot-stale-after-close");
        expect(await syncAfterClose).toBeNull();
        expect(registryFallbackRace.hasState(SERIAL)).toBe(false);
      } finally {
        await registryFallbackRace.disposeAll();
      }

      // Same check for readAvdDir when syncInstance is invalidated mid-read.
      const avdGate = deferred<string | null>();
      const avdEntered = deferred<void>();
      let readAvdCalls2 = 0;
      const registry2 = new CameraEngineRegistry({
        feedRoot: () => feedDir,
        placeholderPng: () => placeholderCameraImage().png,
        readInstanceId: () => null,
        readFallbackInstanceId: async () => {
          avdEntered.resolve();
          return avdGate.promise;
        },
        readAvdDir: async () => {
          readAvdCalls2++;
          return "/avd/stale";
        },
      });
      try {
        const avdPromise = registry2.readAvdDir(SERIAL);
        await avdEntered.promise;
        await registry2.dispose(SERIAL);
        avdGate.resolve("boot-stale");
        expect(await avdPromise).toBe("/avd/stale");
        expect(readAvdCalls2).toBe(1);
        expect(registry2.hasState(SERIAL)).toBe(false);
      } finally {
        await registry2.disposeAll();
      }
    } finally {
      await registry.disposeAll();
    }
  });

  test("close() followed by dispose() (concurrent or sequential) awaits whenIdle() and still deletes engine files", async () => {
    // 1. Concurrent close() + dispose() while a reload is in flight.
    const reloadEntered = deferred<void>();
    const releaseReload = deferred<void>();
    const events: string[] = [];
    const { engine } = createEngine({
      openGrpcClient: async () => ({
        reloadEnvironment: async () => {
          events.push("reload-start");
          reloadEntered.resolve();
          await releaseReload.promise;
          events.push("reload-end");
          return true;
        },
        close: () => {
          events.push("client-close");
        },
      }),
      removeFiles: async () => {
        events.push("remove-files");
      },
    });

    await engine.start("sock-1");
    engine.submitFrame("sock-1", fakeJpeg("in-flight"));
    await reloadEntered.promise;

    const closeP = engine.close();
    const disposeP1 = engine.dispose();
    const disposeP2 = engine.dispose();

    await new Promise((r) => setImmediate(r));
    expect(events).toEqual(["reload-start", "client-close"]);

    releaseReload.resolve();
    await Promise.all([closeP, disposeP1, disposeP2]);
    expect(events).toEqual(["reload-start", "client-close", "reload-end", "remove-files"]);

    // 2. Sequential close() (preserves files) followed by dispose() (deletes files).
    const { engine: engine2 } = createEngine();
    const uploaded = await engine2.setStillImage(solidPng(8, 8, [7, 8, 9]));
    await engine2.close();
    expect(await Bun.file(uploaded.path).exists()).toBe(true);

    await engine2.dispose();
    expect(await Bun.file(uploaded.path).exists()).toBe(false);
  });

  test("hydration emits onStateChange and advances imageSeq monotonically past hydrated seq", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-hydrate-seq-avd-"));
    try {
      const persistedPath = join(feedDir, `${SERIAL}-image-7-abcd1234.png`);
      await writeFile(persistedPath, solidPng(16, 16, [10, 20, 30]));
      await writeFile(
        join(avdDir, "environment.ini"),
        `version = 1\nscene.mode = imagefile:${persistedPath}\n`,
      );

      const states: Array<{ source: string; storedImagePath: string | null }> = [];
      const { engine } = createEngine({
        readAvdDir: async () => avdDir,
        listeners: {
          onStateChange: (state) => {
            states.push({ source: state.source, storedImagePath: state.storedImagePath });
          },
        },
      });
      try {
        expect(await engine.resolveStoredOrPlaceholderPath()).toBe(persistedPath);
        expect(states).toContainEqual({ source: "image", storedImagePath: persistedPath });

        const uploaded = await engine.setStillImage(solidPng(16, 16, [40, 50, 60]));
        const match = uploaded.path.match(/-image-(\d+)-/);
        expect(match).not.toBeNull();
        expect(Number(match![1])).toBeGreaterThanOrEqual(8);
      } finally {
        await engine.dispose();
      }
    } finally {
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("cold-cache readMode across external restart does not poison newer instance, closeAll/disposeAll invalidate in-flight cold reads, setMode clears stale instanceIds, and getOrCreateSynced honors beforeCreate", async () => {
    // 1. Cold-cache readMode for old PID must not overwrite newer instance's #avdDirs/#modeCache.
    const modeReadEntered = deferred<void>();
    const releaseModeRead = deferred<void>();
    let currentPrimary = "pid:100:/avds/Old.avd";
    let modeReadCalls = 0;
    const registry1 = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readInstanceId: () => currentPrimary,
      readAvdDir: async () => (currentPrimary.includes("New") ? "/avds/New.avd" : "/avds/Old.avd"),
      readModeDetailed: async () => {
        modeReadCalls += 1;
        if (modeReadCalls === 1) {
          modeReadEntered.resolve();
          await releaseModeRead.promise;
          return { mode: "imagefile", authoritative: true, avdDir: "/avds/Old.avd" };
        }
        return { mode: "environment", authoritative: true, avdDir: "/avds/New.avd" };
      },
    });
    try {
      const staleModePromise = registry1.readMode(SERIAL);
      await modeReadEntered.promise;

      currentPrimary = "pid:200:/avds/New.avd";
      const newEngine = await registry1.getOrCreateSynced(SERIAL);
      expect(await registry1.readAvdDir(SERIAL)).toBe("/avds/New.avd");

      releaseModeRead.resolve();
      await staleModePromise;

      // Newer instance's cached AVD dir and engine stayed intact (stale read did not overwrite #instanceIds).
      expect(await registry1.readAvdDir(SERIAL)).toBe("/avds/New.avd");
      expect(await registry1.readMode(SERIAL)).toBe("environment");
      expect(newEngine.isDisposed()).toBe(false);
    } finally {
      await registry1.disposeAll();
    }

    // 2. closeAll() and disposeAll() invalidate cold in-flight readMode calls (tracked via #modeReadsInFlight).
    for (const action of ["closeAll", "disposeAll"] as const) {
      const entered = deferred<void>();
      const release = deferred<void>();
      const reg = new CameraEngineRegistry({
        feedRoot: () => feedDir,
        placeholderPng: () => placeholderCameraImage().png,
        readModeDetailed: async () => {
          entered.resolve();
          await release.promise;
          return { mode: "environment", authoritative: true, avdDir: "/avds/Test.avd" };
        },
      });
      try {
        const readPromise = reg.readMode(SERIAL);
        await entered.promise;
        await reg[action]();
        release.resolve();
        await readPromise;
        expect(reg.hasState(SERIAL)).toBe(false);
      } finally {
        await reg.disposeAll();
      }
    }

    // 3. setMode() without explicit instanceId clears stale #instanceIds before starting fallback capture.
    const fallbackGate = deferred<string | null>();
    let primary3: string | null = "pid:100:/avds/Old.avd";
    const registry3 = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readInstanceId: () => primary3,
      readFallbackInstanceId: () => fallbackGate.promise,
      readModeDetailed: async () => ({ mode: "imagefile", authoritative: true }),
    });
    try {
      registry3.setMode(SERIAL, "imagefile", "pid:100:/avds/Old.avd");
      primary3 = null;
      registry3.setMode(SERIAL, "environment");
      // Stale pid:100 must be gone so a concurrent syncInstance does not wipe the new environment mode.
      const syncPromise = registry3.syncInstance(SERIAL);
      fallbackGate.resolve("boot:new");
      await syncPromise;
      expect(await registry3.readMode(SERIAL)).toBe("environment");
    } finally {
      await registry3.disposeAll();
    }

    // 4. getOrCreateSynced invokes beforeCreate after syncInstance and before inserting an engine.
    const syncEntered = deferred<void>();
    const releaseSync = deferred<string | null>();
    let aborted = false;
    const registry4 = new CameraEngineRegistry({
      feedRoot: () => feedDir,
      placeholderPng: () => placeholderCameraImage().png,
      readInstanceId: async () => {
        syncEntered.resolve();
        return releaseSync.promise;
      },
    });
    try {
      const createPromise = registry4.getOrCreateSynced(SERIAL, {}, () => {
        if (aborted) throw new Error("session closed during sync");
      });
      await syncEntered.promise;
      aborted = true;
      releaseSync.resolve("pid:300:/avds/Test.avd");
      await expect(createPromise).rejects.toThrow("session closed during sync");
      expect(registry4.get(SERIAL)).toBeUndefined();
    } finally {
      await registry4.disposeAll();
    }

    // 5. resolveStoredOrPlaceholderPath re-syncs instance identity after waiting on a pending dispose.
    const avdA = await mkdtemp(join(tmpdir(), "serve-emu-resync-avd-a-"));
    const avdB = await mkdtemp(join(tmpdir(), "serve-emu-resync-avd-b-"));
    try {
      const imgB = join(feedDir, `${SERIAL}-image-2-bbbb2222.png`);
      await writeFile(imgB, solidPng(12, 12, [1, 2, 3]));
      await writeFile(
        join(avdB, "environment.ini"),
        `version = 1\nscene.mode = imagefile:${imgB}\n`,
      );

      const removeEntered = deferred<void>();
      const releaseRemove = deferred<void>();
      let primary5 = "pid:501:/avds/A.avd";
      const registry5 = new CameraEngineRegistry({
        feedRoot: () => feedDir,
        placeholderPng: () => placeholderCameraImage().png,
        readInstanceId: () => primary5,
        readAvdDir: async () => (primary5.includes("502") ? avdB : avdA),
        removeFiles: async () => {
          removeEntered.resolve();
          await releaseRemove.promise;
        },
      });
      try {
        const disposeP = registry5.dispose(SERIAL);
        await removeEntered.promise;

        const resolveP = registry5.resolveStoredOrPlaceholderPath(SERIAL);
        await new Promise((r) => setImmediate(r));
        // Emulator restarts to B while dispose is still finishing.
        primary5 = "pid:502:/avds/B.avd";
        releaseRemove.resolve();
        await disposeP;

        expect(await resolveP).toBe(imgB);
      } finally {
        await registry5.disposeAll();
      }
    } finally {
      await rm(avdA, { recursive: true, force: true });
      await rm(avdB, { recursive: true, force: true });
    }
  });
});
