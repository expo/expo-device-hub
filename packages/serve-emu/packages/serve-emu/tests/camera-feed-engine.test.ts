import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http2, { type Http2Server, type ServerHttp2Stream } from "node:http2";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEnvironmentIni,
  CameraEngineError,
  CameraFeedEngine,
  cameraLiveSlotPath,
  isValidJpegFrame,
  isValidWebcamIdSyntax,
  MAX_CAMERA_WS_FRAME_BYTES,
  parseEmulatorWebcamList,
  parseIniValues,
  placeholderCameraImage,
  type CameraEngineClock,
  type CameraEngineState,
  type CameraErrorCode,
  type CameraStoppedReason,
} from "../src/camera.ts";
import { LiveSlotWriter } from "../src/camera-feed-files.ts";
import { CameraReloadQueue, MAX_PENDING_SOURCE_OPS } from "../src/camera-reload-queue.ts";
import { EmulatorGrpcClient, GRPC_STATUS_UNIMPLEMENTED } from "../src/emulator-grpc.ts";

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
      await engine.selectSource({ kind: "placeholder" });
      expect(grpcServer.reloads).toHaveLength(1);
      expect(grpcServer.reloads[0]!.config).toContain("placeholder.png");

      // Start browser again while inUse === false, submit two frames -> latest held.
      await engine.start("sock-1");
      engine.submitFrame("sock-1", fakeJpeg("held-1"));
      engine.submitFrame("sock-1", fakeJpeg("held-2"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(1);

      // Transition inUse -> true -> held-2 is applied immediately!
      inUse = true;
      engine.notifyInUseChange();
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(2);
      expect(Uint8Array.from(grpcServer.reloads[1]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("held-2"),
      );

      // Transition inUse -> null (unreadable) -> frames continue to apply!
      inUse = null;
      clock.advance(70);
      engine.submitFrame("sock-1", fakeJpeg("null-ok"));
      await engine.whenIdle();
      expect(grpcServer.reloads).toHaveLength(3);
      expect(Uint8Array.from(grpcServer.reloads[2]!.fileBytesAtReload!)).toEqual(
        fakeJpeg("null-ok"),
      );
    } finally {
      await engine.dispose();
    }
  });

  test("handles gRPC UNIMPLEMENTED (status 12): downgrades liveSupported, notifies owner error then stopped, and rejects later calls until disposed", async () => {
    const events: string[] = [];
    const unimplementedSerials: string[] = [];
    grpcServer.setHandler(() => ({
      kind: "grpc-status",
      status: GRPC_STATUS_UNIMPLEMENTED,
      message: "VirtualSceneService not implemented",
    }));

    const { engine } = createEngine({
      onUnimplemented: (serial) => unimplementedSerials.push(serial),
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
    expect(unimplementedSerials).toEqual([SERIAL]);

    // Subsequent live operations fail with live-unsupported.
    await expect(engine.start("sock-2")).rejects.toMatchObject({ code: "live-unsupported" });
    await expect(engine.selectSource({ kind: "placeholder" })).rejects.toMatchObject({
      code: "live-unsupported",
    });

    await engine.dispose();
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
    await new Promise((r) => setTimeout(r, 10));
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
          const { EmulatorGrpcError } = await import("../src/emulator-grpc.ts");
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
      await new Promise((r) => setTimeout(r, 10));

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

    await new Promise((r) => setTimeout(r, 15));
    expect(d1Done).toBe(false);
    expect(d2Done).toBe(false);
    expect(d3Done).toBe(false);

    releaseReload.resolve();
    await removeEntered.promise;
    await new Promise((r) => setTimeout(r, 15));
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
});
