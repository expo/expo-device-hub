import { EventEmitter } from "node:events";
import http2 from "node:http2";
import type { ServerHttp2Stream } from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  decodeEmulatorImage,
  decodePhysicalModelValue,
  decodePostureNotification,
  decodeReloadEnvironmentResponse,
  EmulatorGrpcClient,
  EmulatorGrpcError,
  encodeImageFormat,
  encodeKeyboardEvent,
  encodeReloadEnvironmentRequest,
  encodeTouchEvent,
  ensureEmulatorGrpcEndpoint,
  findEmulatorAvdDir,
  findEmulatorGrpcEndpoint,
  findEmulatorInstanceId,
  GRPC_STATUS_UNIMPLEMENTED,
  GrpcMessagePacer,
  GrpcMessageParser,
  IMAGE_TRANSPORT_MMAP,
  IMG_FORMAT_RGB888,
  parseEmulatorGrpcPort,
  PHYSICAL_MODEL_HINGE_ANGLE0,
  GrpcReadScheduler,
} from "../src/emulator-grpc.ts";
import type { ExecResult } from "../src/exec.ts";
import { encodeEmulatorImage, grpcFrame } from "./fixtures/grpc.ts";

describe("gRPC message framing", () => {
  test("assembles byte-fragmented messages without cumulative concatenation", () => {
    const first = Buffer.allocUnsafe(4_096);
    for (let index = 0; index < first.length; index++) {
      first[index] = index % 251;
    }
    const second = Buffer.from("next frame");
    const input = Buffer.concat([grpcFrame(first), grpcFrame(second)]);
    const messages: Buffer[] = [];
    const parser = new GrpcMessageParser(8_192, (message) => {
      messages.push(message);
    });

    const originalConcat = Buffer.concat;
    let concatenatedBytes = 0;
    Object.defineProperty(Buffer, "concat", {
      configurable: true,
      value: (list: readonly Uint8Array[], totalLength?: number) => {
        const output = originalConcat(list, totalLength);
        concatenatedBytes += output.length;
        return output;
      },
    });
    try {
      for (let offset = 0; offset < input.length; offset++) {
        parser.push(input.subarray(offset, offset + 1));
      }
    } finally {
      Object.defineProperty(Buffer, "concat", {
        configurable: true,
        value: originalConcat,
      });
    }

    expect(messages).toEqual([first, second]);
    expect(concatenatedBytes).toBeLessThanOrEqual(input.length * 2);
  });

  test("validates fragmented headers before allocating message storage", () => {
    const oversizedHeader = Buffer.from([0, 0, 0, 0, 9]);
    const oversized = new GrpcMessageParser(8, () => {});
    oversized.push(oversizedHeader.subarray(0, 2));
    expect(() => oversized.push(oversizedHeader.subarray(2))).toThrow(
      "gRPC message 9 exceeds 8 byte limit",
    );

    const compressed = new GrpcMessageParser(8, () => {});
    expect(() => compressed.push(Buffer.from([1, 0, 0, 0, 0]))).toThrow(
      "compressed gRPC frames are unsupported",
    );
  });

  test("pauses upstream and emits at most one message per pacing slot", () => {
    class FakeClock {
      nowMs = 0;
      nextId = 1;
      tasks = new Map<number, { at: number; callback: () => void }>();

      now = () => this.nowMs;
      setTimeout = (callback: () => void, delayMs: number): number => {
        const id = this.nextId++;
        this.tasks.set(id, {
          at: this.nowMs + Math.max(0, delayMs),
          callback,
        });
        return id;
      };
      clearTimeout = (id: unknown): void => {
        this.tasks.delete(id as number);
      };
      advance(ms: number): void {
        const target = this.nowMs + ms;
        for (;;) {
          const next = [...this.tasks.entries()]
            .filter(([, task]) => task.at <= target)
            .sort((left, right) => left[1].at - right[1].at)[0];
          if (!next) break;
          const [id, task] = next;
          this.tasks.delete(id);
          this.nowMs = task.at;
          task.callback();
        }
        this.nowMs = target;
      }
    }

    const clock = new FakeClock();
    const stream = {
      pauses: 0,
      resumes: 0,
      pause() {
        this.pauses++;
      },
      resume() {
        this.resumes++;
      },
    };
    const messages: string[] = [];
    const failures: Error[] = [];
    const pacingEvents = { received: 0, emitted: 0, coalesced: 0 };
    const controller = new AbortController();
    const pacer = new GrpcMessagePacer({
      stream,
      maxMessageBytes: 1_024,
      messageIntervalMs: 100,
      signal: controller.signal,
      clock,
      onMessage: (message) => messages.push(message.toString("utf8")),
      onPacingEvent: (event) => {
        pacingEvents[event]++;
      },
      onError: (error) => failures.push(error),
    });

    pacer.push(
      Buffer.concat([
        grpcFrame(Buffer.from("one")),
        grpcFrame(Buffer.from("two")),
        grpcFrame(Buffer.from("three")),
      ]),
    );

    expect(messages).toEqual(["one"]);
    expect(pacingEvents).toEqual({ received: 3, emitted: 1, coalesced: 1 });
    expect(stream.pauses).toBe(1);
    expect(stream.resumes).toBe(0);

    clock.advance(99);
    expect(messages).toEqual(["one"]);
    clock.advance(1);
    expect(messages).toEqual(["one", "three"]);
    expect(stream.resumes).toBe(0);

    clock.advance(100);
    expect(stream.resumes).toBe(1);
    expect(failures).toEqual([]);
    expect(pacingEvents).toEqual({ received: 3, emitted: 2, coalesced: 1 });

    pacer.push(grpcFrame(Buffer.from("four")));
    expect(messages).toEqual(["one", "three", "four"]);
    expect(pacingEvents).toEqual({ received: 4, emitted: 3, coalesced: 1 });
    controller.abort(new Error("stream cancelled"));
    clock.advance(1_000);
    expect(stream.resumes).toBe(1);
    expect(messages).toEqual(["one", "three", "four"]);
  });
});

describe("emulator gRPC discovery", () => {
  test("finds a token-bearing discovery file in the process temp directory", () => {
    const file = join(tmpdir(), "avd", "running", "pid_1.ini");
    const endpoint = findEmulatorGrpcEndpoint("emulator-5554", {
      readDirectory: () => ["pid_1.ini"],
      processIsAlive: () => true,
      readText: (path) => {
        if (path !== file) throw new Error("not the process temp directory");
        return "port.serial=5554\ngrpc.port=8554\ngrpc.token=discovered-token";
      },
      modifiedMs: () => 1,
    });
    expect(endpoint).toEqual({ port: 8554, token: "discovered-token", avdName: null });
  });

  test("parses active and newly started endpoint output", () => {
    expect(parseEmulatorGrpcPort('OK: { "port": "8554" }')).toBe(8554);
    expect(parseEmulatorGrpcPort("OK: gRPC endpoint available at port 43127")).toBe(43127);
  });

  test("rejects missing and invalid ports", () => {
    expect(parseEmulatorGrpcPort("OK")).toBeNull();
    expect(parseEmulatorGrpcPort("port 70000")).toBeNull();
  });

  test("selects the newest live discovery file for the requested emulator", () => {
    const files = new Map([
      ["/run/pid_10.ini", "port.serial=5554\ngrpc.port=8554\ngrpc.token=older"],
      [
        "/run/pid_11_info.ini",
        "port.serial=5554\ngrpc.port=8555\ngrpc.token=newer\navd.name=Pixel_9",
      ],
      ["/run/pid_12.ini", "port.serial=5556\ngrpc.port=8556"],
    ]);
    const endpoint = findEmulatorGrpcEndpoint("emulator-5554", {
      discoveryDirs: () => ["/run"],
      readDirectory: () => ["pid_10.ini", "pid_11_info.ini", "pid_12.ini"],
      processIsAlive: () => true,
      readText: (path) => files.get(path)!,
      modifiedMs: (path) => (path.includes("11") ? 20 : 10),
    });

    expect(endpoint).toEqual({
      port: 8555,
      token: "newer",
      avdName: "Pixel_9",
    });
  });

  test("retries activation and preserves the discovered bearer token", async () => {
    let attempts = 0;
    let active = false;
    const warnings: string[] = [];
    const success = (): ExecResult<string> => ({
      status: 0,
      signal: null,
      stdout: 'OK: { "port": "8554" }',
      stderr: "",
      timedOut: false,
      error: null,
    });
    const endpoint = await ensureEmulatorGrpcEndpoint("emulator-5554", undefined, {
      discoveryDirs: () => ["/run"],
      readDirectory: () => (active ? ["pid_11.ini"] : []),
      processIsAlive: () => true,
      readText: () => "port.serial=5554\ngrpc.port=8554\ngrpc.token=secret\navd.name=Pixel_9",
      modifiedMs: () => 1,
      portIsReachable: async (port) => active && port === 8554,
      pickAvailablePort: async () => 8554,
      runAdb: async () => {
        attempts++;
        if (attempts === 1) {
          return { ...success(), status: 1, stdout: "KO: busy" };
        }
        active = true;
        return success();
      },
      wait: async () => {},
      warn: (message) => warnings.push(message),
    });

    expect(attempts).toBe(2);
    expect(endpoint).toEqual({
      port: 8554,
      token: "secret",
      avdName: "Pixel_9",
    });
    expect(warnings).toEqual([]);
  });

  test("warns when an explicitly selected endpoint has no bearer token", async () => {
    const warnings: string[] = [];
    await ensureEmulatorGrpcEndpoint("emulator-5554", undefined, {
      discoveryDirs: () => ["/run"],
      readDirectory: () => ["pid_11.ini"],
      processIsAlive: () => true,
      readText: () => "port.serial=5554\ngrpc.port=8554",
      modifiedMs: () => 1,
      portIsReachable: async () => true,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("has no bearer token");
    expect(warnings[0]).toContain("explicitly selected");
  });

  test("findEmulatorInstanceId tracks emulator PID independently of gRPC activation and changes on restart", () => {
    let alive = new Set(["pid_1001.ini"]);
    let texts: Record<string, string> = {
      "/run/pid_1001.ini": "port.serial=5554\navd.dir=/avds/Pixel_9.avd\n",
    };
    let mtimes: Record<string, number> = { "/run/pid_1001.ini": 100 };
    const deps = {
      discoveryDirs: () => ["/run"],
      readDirectory: () => Object.keys(texts).map((p) => p.slice("/run/".length)),
      processIsAlive: (file: string) => alive.has(file),
      readText: (path: string) => texts[path]!,
      modifiedMs: (path: string) => mtimes[path] ?? 0,
    };

    const idBeforeGrpc = findEmulatorInstanceId("emulator-5554", deps);
    expect(idBeforeGrpc).toBe("pid:1001:/avds/Pixel_9.avd");
    expect(findEmulatorAvdDir("emulator-5554", deps)).toBe("/avds/Pixel_9.avd");

    // Activating gRPC rewrites pid_1001.ini with grpc.port and a new mtime; instance ID stays stable.
    texts["/run/pid_1001.ini"] =
      "port.serial=5554\navd.dir=/avds/Pixel_9.avd\ngrpc.port=8554\ngrpc.token=abc\n";
    mtimes["/run/pid_1001.ini"] = 200;
    expect(findEmulatorInstanceId("emulator-5554", deps)).toBe(idBeforeGrpc);
    expect(findEmulatorAvdDir("emulator-5554", deps)).toBe("/avds/Pixel_9.avd");

    // External restart on the same port starts a new qemu PID (stale pid_1001.ini is dead).
    alive = new Set(["pid_2002.ini"]);
    texts["/run/pid_2002.ini"] = "port.serial=5554\navd.dir=/avds/Pixel_9.avd\n";
    mtimes["/run/pid_2002.ini"] = 300;
    const idAfterRestart = findEmulatorInstanceId("emulator-5554", deps);
    expect(idAfterRestart).toBe("pid:2002:/avds/Pixel_9.avd");
    expect(idAfterRestart).not.toBe(idBeforeGrpc);
    expect(findEmulatorAvdDir("emulator-5554", deps)).toBe("/avds/Pixel_9.avd");
  });

  test("ignores pid_0.ini without calling process.kill(0, 0) and falls back across entries in findEmulatorAvdDir", () => {
    const originalKill = process.kill;
    const killedPids: number[] = [];
    Object.defineProperty(process, "kill", {
      configurable: true,
      value: (pid: number, signal?: number | NodeJS.Signals) => {
        killedPids.push(pid);
        return originalKill.call(process, pid, signal as never);
      },
    });
    try {
      const endpoint = findEmulatorGrpcEndpoint("emulator-5554", {
        discoveryDirs: () => ["/run"],
        readDirectory: () => ["pid_0.ini"],
        readText: () => "port.serial=5554\ngrpc.port=8554\n",
        modifiedMs: () => 100,
      });
      expect(endpoint).toBeNull();
      expect(killedPids).toEqual([]);
    } finally {
      Object.defineProperty(process, "kill", {
        configurable: true,
        value: originalKill,
      });
    }

    const files = new Map<string, string>([
      ["/run/pid_20.ini", "port.serial=5554\ngrpc.port=8555\n"],
      ["/run/pid_10.ini", "port.serial=5554\navd.dir=/avds/Fallback_AVD.avd\n"],
    ]);
    const avdDir = findEmulatorAvdDir("emulator-5554", {
      discoveryDirs: () => ["/run"],
      readDirectory: () => ["pid_20.ini", "pid_10.ini"],
      processIsAlive: () => true,
      readText: (path) => files.get(path)!,
      modifiedMs: (path) => (path.includes("20") ? 200 : 100),
    });
    expect(avdDir).toBe("/avds/Fallback_AVD.avd");
  });
});

describe("gRPC receive work scheduling", () => {
  test("splits a large chunk across turns and drains its suffix before finishing", async () => {
    const messages: string[] = [];
    const events: string[] = [];
    const parser = new GrpcMessageParser(100, (body) => {
      messages.push(body.toString());
      events.push(body.toString());
    });
    const chunks: number[] = [];
    const scheduler = new GrpcReadScheduler({
      stream: { pause() {}, resume() {} },
      batchBytes: 8,
      consume(chunk) {
        chunks.push(chunk.length);
        parser.push(chunk);
      },
      onError(error) {
        throw error;
      },
    });
    scheduler.push(Buffer.concat(["one", "two", "end"].map((s) => grpcFrame(Buffer.from(s)))));
    expect(messages).toEqual(["one"]);
    setImmediate(() => events.push("other I/O"));
    await new Promise<void>((resolve) => scheduler.finish(resolve));
    expect(messages).toEqual(["one", "two", "end"]);
    expect(events.indexOf("other I/O")).toBeLessThan(events.indexOf("end"));
    expect(chunks).toEqual([8, 8, 8]);
    scheduler.close();
  });

  test("budgets multiple data events together and resumes on the next turn", async () => {
    let paused = false;
    let bytes = 0;
    const scheduler = new GrpcReadScheduler({
      stream: {
        pause() {
          paused = true;
        },
        resume() {
          paused = false;
        },
      },
      batchBytes: 4,
      consume(chunk) {
        bytes += chunk.length;
      },
      onError(error) {
        throw error;
      },
    });
    scheduler.push(Buffer.alloc(2));
    expect(paused).toBe(false);
    scheduler.push(Buffer.alloc(2));
    expect(paused).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(paused).toBe(false);
    expect(bytes).toBe(4);
    scheduler.close();
  });

  test("close and parse errors cancel pending receive work", async () => {
    for (const fails of [false, true]) {
      let bytes = 0;
      const errors: unknown[] = [];
      const scheduler = new GrpcReadScheduler({
        stream: { pause() {}, resume() {} },
        batchBytes: 4,
        consume(chunk) {
          bytes += chunk.length;
          if (fails) throw new Error("bad frame");
        },
        onError(error) {
          errors.push(error);
        },
      });
      scheduler.push(Buffer.alloc(20));
      scheduler.close();
      scheduler.push(Buffer.alloc(20));
      await new Promise((resolve) => setImmediate(resolve));
      expect(bytes).toBe(4);
      expect(errors).toHaveLength(fails ? 1 : 0);
    }
  });
});

describe("EmulatorGrpcClient HTTP/2 integration", () => {
  test("sends the discovered bearer token and decodes a screenshot", async () => {
    const imageBody = encodeEmulatorImage({
      format: IMG_FORMAT_RGB888,
      width: 2,
      height: 1,
      image: Buffer.from([1, 2, 3, 4, 5, 6]),
      seq: 1,
      timestampUs: 1n,
    });
    let authorization: string | undefined;
    let receiveWindow: number | undefined;
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      authorization = headers.authorization as string | undefined;
      receiveWindow = stream.session?.remoteSettings.initialWindowSize;
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        "grpc-status": "0",
      });
      stream.end(grpcFrame(imageBody));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({
      port: address.port,
      token: "discovered-token",
      avdName: "Pixel_9",
    });

    try {
      const image = await client.getScreenshot({ format: 2 });
      expect(authorization).toBe("Bearer discovered-token");
      expect(receiveWindow).toBe(8 * 1024 * 1024);
      expect(image).toMatchObject({ width: 2, height: 1, format: 2, seq: 1 });
      expect(image.image).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("reads the hinge angle and streams posture changes", async () => {
    const requests: Array<{ path: string; body: Buffer }> = [];
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      const path = String(headers[":path"]);
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => requests.push({ path, body: Buffer.concat(chunks) }));
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        {
          waitForTrailers: true,
        },
      );
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      if (path.endsWith("/getPhysicalModel")) {
        stream.end(grpcFrame(physicalModelValue(0, [42])));
      } else {
        stream.write(grpcFrame(notification(null)));
        stream.write(grpcFrame(notification(2)));
        stream.end(grpcFrame(notification(1)));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({ port: address.port, token: null, avdName: null });
    try {
      expect(await client.getPhysicalModel(PHYSICAL_MODEL_HINGE_ANGLE0)).toEqual([42]);
      const postures: string[] = [];
      await client.streamPostures(
        (posture) => postures.push(posture),
        new AbortController().signal,
      );
      expect(postures).toEqual(["half_opened", "closed"]);
      expect(requests.map(({ path }) => path)).toEqual([
        "/android.emulation.control.EmulatorController/getPhysicalModel",
        "/android.emulation.control.EmulatorController/streamNotification",
      ]);
      // target: HINGE_ANGLE0, and an empty request for the stream.
      expect(requests[0]!.body).toEqual(grpcFrame(Buffer.from([0x08, 10])));
      expect(requests[1]!.body).toEqual(grpcFrame(Buffer.alloc(0)));
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("fails a screenshot stream that stalls after a decoded image", async () => {
    const imageBody = encodeEmulatorImage({
      format: IMG_FORMAT_RGB888,
      width: 2,
      height: 1,
      image: Buffer.from([1, 2, 3, 4, 5, 6]),
    });
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
      });
      stream.write(grpcFrame(imageBody));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      { unaryTimeoutMs: 25, streamInactivityTimeoutMs: 25 },
    );
    const images: unknown[] = [];

    try {
      await expect(
        client.streamScreenshot(
          { format: 2 },
          (image) => images.push(image),
          new AbortController().signal,
          { maxFps: 60 },
        ),
      ).rejects.toThrow("no decoded message received for 25ms; health probe failed");
      expect(images).toHaveLength(1);
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("keeps a quiet static screenshot stream healthy with unary probes", async () => {
    const imageBody = encodeEmulatorImage({
      format: IMG_FORMAT_RGB888,
      width: 2,
      height: 1,
      image: Buffer.from([1, 2, 3, 4, 5, 6]),
    });
    const requests: Buffer[] = [];
    const payloadBytes: number[] = [];
    const decodeBytes: number[] = [];
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => requests.push(Buffer.concat(chunks)));
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        ...(headers[":path"]?.toString().endsWith("/getScreenshot") ? { "grpc-status": "0" } : {}),
      });
      if (headers[":path"]?.toString().endsWith("/getScreenshot")) {
        stream.end(grpcFrame(imageBody));
      } else {
        stream.write(grpcFrame(imageBody));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      { unaryTimeoutMs: 100, streamInactivityTimeoutMs: 25 },
    );
    const controller = new AbortController();
    const images: unknown[] = [];
    const sources: string[] = [];

    try {
      await client.streamScreenshot(
        { format: IMG_FORMAT_RGB888, width: 720, height: 720 },
        (image, source) => {
          images.push(image);
          sources.push(source);
          if (images.length === 2) controller.abort();
        },
        controller.signal,
        {
          maxFps: 60,
          onPacingEvent: (event, detail) => {
            if (event === "received") payloadBytes.push(detail.messageBytes);
          },
          onDecode: (event) => decodeBytes.push(event.messageBytes),
        },
      );
      expect(images).toHaveLength(2);
      expect(sources).toEqual(["stream", "probe"]);
      const expectedRequest = grpcFrame(
        Buffer.from([0x08, 0x02, 0x18, 0xd0, 0x05, 0x20, 0xd0, 0x05]),
      );
      expect(requests).toEqual([expectedRequest, expectedRequest]);
      expect(payloadBytes).toEqual([imageBody.length]);
      expect(decodeBytes).toEqual([imageBody.length]);
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

/** A PhysicalModelValue with a status and packed floats, as the emulator returns it. */
function physicalModelValue(status: number, data: number[]): Buffer {
  const floats = Buffer.alloc(data.length * 4);
  data.forEach((value, index) => floats.writeFloatLE(value, index * 4));
  const parameter = Buffer.concat([Buffer.from([0x0a, floats.length]), floats]);
  // A negative int32 enum is the ten-byte varint of its 64-bit two's complement.
  const statusBytes: number[] = [];
  for (let rest = BigInt.asUintN(64, BigInt(status)); rest; rest >>= 7n) {
    statusBytes.push(Number(rest & 0x7fn) | (rest > 0x7fn ? 0x80 : 0));
  }
  return Buffer.concat([
    Buffer.from([0x08, 10]),
    Buffer.from(status ? [0x10, ...statusBytes] : []),
    Buffer.from([0x1a, parameter.length]),
    parameter,
  ]);
}

/** A Notification with a posture, or with a boot notification when `posture` is null. */
function notification(posture: number | null): Buffer {
  if (posture === null) return Buffer.from([0x2a, 0x02, 0x08, 0x05]);
  const value = posture ? Buffer.from([0x18, posture]) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from([0x22, value.length]), value]);
}

describe("emulator physical model protobuf", () => {
  test("decodes the hinge angle, and a disabled or unknown sensor as null", () => {
    expect(decodePhysicalModelValue(physicalModelValue(0, [87.5]))).toEqual([87.5]);
    expect(decodePhysicalModelValue(physicalModelValue(0, []))).toEqual([]);
    expect(decodePhysicalModelValue(physicalModelValue(-2, []))).toBeNull();
    expect(decodePhysicalModelValue(physicalModelValue(-3, []))).toBeNull();
    expect(() => decodePhysicalModelValue(Buffer.from([0x10, 0x07]))).toThrow(
      "physical model status 7",
    );
  });

  test("decodes pushed postures and ignores other notifications", () => {
    expect(decodePostureNotification(notification(1))).toBe("closed");
    expect(decodePostureNotification(notification(2))).toBe("half_opened");
    expect(decodePostureNotification(notification(3))).toBe("opened");
    expect(decodePostureNotification(notification(0))).toBeNull();
    expect(decodePostureNotification(notification(null))).toBeNull();
  });
});

describe("emulator image protobuf", () => {
  test("encodes RGB888 dimensions without a transport and preserves native-size zeros", () => {
    expect(encodeImageFormat({ format: IMG_FORMAT_RGB888, width: 720, height: 720 })).toEqual(
      Buffer.from([0x08, 0x02, 0x18, 0xd0, 0x05, 0x20, 0xd0, 0x05]),
    );
    expect(encodeImageFormat({ format: IMG_FORMAT_RGB888, width: 0, height: 0 })).toEqual(
      Buffer.from([0x08, 0x02]),
    );
  });

  test("encodes ImageFormat.transport field 6 with an MMAP file handle", () => {
    expect(
      encodeImageFormat({
        format: IMG_FORMAT_RGB888,
        width: 3,
        height: 4,
        transport: {
          channel: IMAGE_TRANSPORT_MMAP,
          handle: "file:///tmp/x",
        },
      }),
    ).toEqual(
      Buffer.from([
        0x08,
        0x02,
        0x18,
        0x03,
        0x20,
        0x04,
        0x32,
        0x11,
        0x08,
        0x01,
        0x12,
        0x0d,
        ...Buffer.from("file:///tmp/x"),
      ]),
    );
  });

  test("requires a client-owned file URL for MMAP", () => {
    expect(() =>
      encodeImageFormat({
        format: IMG_FORMAT_RGB888,
        transport: { channel: IMAGE_TRANSPORT_MMAP, handle: "/tmp/x" },
      }),
    ).toThrow("requires a file:/// handle");
  });

  test("decodes metadata-only MMAP image notifications with empty bytes", () => {
    const format = Buffer.from([
      0x08,
      0x02,
      0x18,
      0x03,
      0x20,
      0x04,
      0x32,
      0x11,
      0x08,
      0x01,
      0x12,
      0x0d,
      ...Buffer.from("file:///tmp/x"),
    ]);
    const image = decodeEmulatorImage(
      Buffer.from([0x0a, format.length, ...format, 0x28, 0x07, 0x30, 0x7b]),
    );

    expect(image).toMatchObject({
      format: IMG_FORMAT_RGB888,
      width: 3,
      height: 4,
      seq: 7,
      timestampUs: 123n,
    });
    expect(image.image).toHaveLength(0);
  });

  test("rejects truncated length-delimited fields", () => {
    expect(() => decodeEmulatorImage(Buffer.from([0x0a, 0x05, 0x08]))).toThrow(
      "truncated protobuf length-delimited field",
    );
  });

  test("rejects overlong varints", () => {
    const overlong = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
    expect(() => decodeEmulatorImage(overlong)).toThrow("protobuf varint exceeds 10 bytes");
  });
});

describe("emulator keyboard protobuf", () => {
  test("encodes explicit key-down and key-up event types", () => {
    expect(encodeKeyboardEvent({ evdev: 28, eventType: "down" })).toEqual(
      Buffer.from([0x08, 0x01, 0x18, 0x1c]),
    );
    expect(encodeKeyboardEvent({ evdev: 28, eventType: "up" })).toEqual(
      Buffer.from([0x08, 0x01, 0x10, 0x01, 0x18, 0x1c]),
    );
    expect(encodeKeyboardEvent({ evdev: 28, eventType: "press" })).toEqual(
      Buffer.from([0x08, 0x01, 0x10, 0x02, 0x18, 0x1c]),
    );
  });

  test("defaults key requests to a complete keypress", () => {
    expect(encodeKeyboardEvent({ key: "GoBack" })).toEqual(
      Buffer.concat([Buffer.from([0x10, 0x02, 0x22, 0x06]), Buffer.from("GoBack")]),
    );
  });
});

describe("emulator touch protobuf", () => {
  test("keeps an all-zero touch as a present empty sub-message", () => {
    expect(encodeTouchEvent([{ x: 0, y: 0, identifier: 0, pressure: 0 }])).toEqual(
      Buffer.from([0x0a, 0x00]),
    );
  });
});

describe("VirtualSceneService reloadEnvironment", () => {
  test("encodes environment_config and decodes bool success", () => {
    const config = "version = 1\nscene.mode = color:#ff0000\n";
    const encoded = encodeReloadEnvironmentRequest(config);
    expect(encoded[0]).toBe(0x0a);
    expect(encoded.subarray(2).toString("utf8")).toBe(config);
    expect(decodeReloadEnvironmentResponse(Buffer.from([0x08, 0x01]))).toBe(true);
    expect(decodeReloadEnvironmentResponse(Buffer.from([0x08, 0x00]))).toBe(false);
    expect(decodeReloadEnvironmentResponse(Buffer.alloc(0))).toBe(false);
  });

  test("calls VirtualSceneService/reloadEnvironment with bearer auth, framed protobuf body, and surfaces UNIMPLEMENTED as EmulatorGrpcError", async () => {
    let callCount = 0;
    const seenPaths: string[] = [];
    const seenAuth: Array<string | undefined> = [];
    const seenBodies: Buffer[] = [];
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      seenPaths.push(String(headers[":path"]));
      seenAuth.push(headers.authorization as string | undefined);
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      const idx = callCount++;
      stream.on("end", () => {
        seenBodies.push(Buffer.concat(chunks));
        if (idx === 2) {
          stream.respond({
            ":status": 200,
            "content-type": "application/grpc",
            "grpc-status": String(GRPC_STATUS_UNIMPLEMENTED),
            "grpc-message": "not%20supported",
          });
          stream.end();
          return;
        }
        stream.respond({
          ":status": 200,
          "content-type": "application/grpc",
          "grpc-status": "0",
        });
        stream.end(grpcFrame(idx === 0 ? Buffer.from([0x08, 0x01]) : Buffer.alloc(0)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({
      port: address.port,
      token: "secret-tok",
      avdName: "Pixel_9",
    });

    const firstConfig = "version = 1\nscene.mode = imagefile:/tmp/café-📷.jpg\n";
    const secondConfig = `version = 1\nscene.mode = imagefile:/tmp/${"a".repeat(160)}.jpg\n`;
    const thirdConfig = "version = 1\n";

    try {
      expect(await client.reloadEnvironment(firstConfig)).toBe(true);
      expect(await client.reloadEnvironment(secondConfig)).toBe(false);
      let caught: unknown;
      try {
        await client.reloadEnvironment(thirdConfig);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmulatorGrpcError);
      expect((caught as EmulatorGrpcError).grpcStatus).toBe(GRPC_STATUS_UNIMPLEMENTED);
      expect((caught as EmulatorGrpcError).grpcMessage).toBe("not supported");
      expect(seenPaths).toEqual([
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
        "/android.emulation.control.incubating.VirtualSceneService/reloadEnvironment",
      ]);
      expect(seenAuth).toEqual(["Bearer secret-tok", "Bearer secret-tok", "Bearer secret-tok"]);
      expect(seenBodies).toEqual([
        grpcFrame(encodeReloadEnvironmentRequest(firstConfig)),
        grpcFrame(encodeReloadEnvironmentRequest(secondConfig)),
        grpcFrame(encodeReloadEnvironmentRequest(thirdConfig)),
      ]);
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("rejects truncated varint, trailing bytes, empty grpc-status, missing grpc-status with HTTP status, and GOAWAY/close", async () => {
    type Case =
      | "truncated-varint"
      | "trailing-bytes"
      | "empty-grpc-status"
      | "missing-grpc-status"
      | "goaway";
    let currentCase: Case = "truncated-varint";
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.resume();
      if (currentCase === "truncated-varint") {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" });
        stream.end(grpcFrame(Buffer.from([0x08, 0x80])));
      } else if (currentCase === "trailing-bytes") {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" });
        stream.end(Buffer.concat([grpcFrame(Buffer.from([0x08, 0x01])), Buffer.from([0x99])]));
      } else if (currentCase === "empty-grpc-status") {
        stream.respond({
          ":status": 200,
          "content-type": "application/grpc",
          "grpc-status": "",
          "grpc-message": "bad%20status",
        });
        stream.end();
      } else if (currentCase === "missing-grpc-status") {
        stream.respond({ ":status": 502, "content-type": "text/plain" });
        stream.end("bad gateway");
      } else if (currentCase === "goaway") {
        stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({ port: address.port, token: null, avdName: null });
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      currentCase = "truncated-varint";
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(
        "truncated protobuf varint",
      );

      currentCase = "trailing-bytes";
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow("trailing bytes");

      currentCase = "empty-grpc-status";
      let emptyErr: unknown;
      try {
        await client.reloadEnvironment("version = 1\n");
      } catch (err) {
        emptyErr = err;
      }
      expect(emptyErr).toBeInstanceOf(EmulatorGrpcError);
      expect(Number.isNaN((emptyErr as EmulatorGrpcError).grpcStatus)).toBe(true);

      currentCase = "missing-grpc-status";
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow("HTTP 502");

      currentCase = "goaway";
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(/GOAWAY|closed/i);
      expect(sessionErrors.length).toBeGreaterThanOrEqual(1);
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow("closed");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("rejects reloadEnvironment when the peer resets the HTTP/2 stream (RST_STREAM)", async () => {
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      let sentSettings = false;
      let sentRst = false;
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!sentSettings && buf.length >= 24) {
          sentSettings = true;
          sock.write(Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]));
          sock.write(Buffer.from([0, 0, 0, 4, 1, 0, 0, 0, 0]));
        }
        if (sentSettings && !sentRst && buf.length > 33) {
          sentRst = true;
          // RST_STREAM frame on stream 1 with NGHTTP2_INTERNAL_ERROR (2)
          sock.write(Buffer.from([0, 0, 4, 3, 0, 0, 0, 0, 1, 0, 0, 0, 2]));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({ port: address.port, token: null, avdName: null });
    try {
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(
        /stream reset|NGHTTP2_INTERNAL_ERROR/i,
      );
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("enforces unaryTimeoutMs via shared deadline check, honors AbortSignal, handles split chunks, and cancels on close", async () => {
    let mode: "split" | "stall" = "split";
    const activeStreams: ServerHttp2Stream[] = [];
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream) => {
      activeStreams.push(stream);
      if (mode === "split") {
        stream.respond(
          {
            ":status": 200,
            "content-type": "application/grpc",
          },
          { waitForTrailers: true },
        );
        stream.on("wantTrailers", () => {
          stream.sendTrailers({ "grpc-status": "0" });
        });
        const frame = grpcFrame(Buffer.from([0x08, 0x01]));
        stream.write(frame.subarray(0, 3));
        stream.write(frame.subarray(3));
        stream.end();
        return;
      }
      // Stall without responding until client cancels/closes.
      stream.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient(
      { port: address.port, token: "tok", avdName: "Pixel_9" },
      { unaryTimeoutMs: 60 },
    );

    try {
      // Split response chunks + trailers path.
      expect(await client.reloadEnvironment("version = 1\nscene.mode = color:#010203\n")).toBe(
        true,
      );

      // Shared deadline check cancels stalled RPC after unaryTimeoutMs.
      mode = "stall";
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow("timed out");

      // Explicit AbortSignal cancels immediately.
      const controller = new AbortController();
      const abortedCall = client.reloadEnvironment("version = 1\n", controller.signal);
      controller.abort(new Error("caller cancelled"));
      await expect(abortedCall).rejects.toThrow("caller cancelled");

      // Closing the client rejects an in-flight reload immediately.
      const inflight = client.reloadEnvironment("version = 1\n");
      client.close();
      await expect(inflight).rejects.toThrow("closed");
    } finally {
      client.close();
      for (const s of activeStreams) {
        try {
          s.destroy();
        } catch {}
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("destroys the underlying HTTP/2 session on GOAWAY and fires onSessionError once", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.resume();
      // Send GOAWAY with lastStreamID=0 (unaccepted stream) without destroying the server session
      // so the client must cancel the unaccepted call and destroy the session.
      stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const client = new EmulatorGrpcClient({ port: address.port, token: null, avdName: null });
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(/GOAWAY/i);
      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for HTTP/2 session to close")),
            1000,
          ),
        ),
      ]);
      // Allow any follow-up close events to settle.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain("GOAWAY");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("fires onSessionError once with the root error when session error is followed by close", async () => {
    // Allocate and immediately close a local port so connect fails with ECONNREFUSED
    // (emitting session "error" followed by "close").
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const closedPort = address.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const client = new EmulatorGrpcClient({ port: closedPort, token: null, avdName: null });
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => {
      sessionErrors.push(err);
      throw new Error("listener error should be isolated");
    });
    const secondListenerErrors: Error[] = [];
    client.onSessionError((err) => secondListenerErrors.push(err));

    try {
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(/ECONNREFUSED/i);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionErrors).toHaveLength(1);
      expect(secondListenerErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toMatch(/ECONNREFUSED/i);
      expect(secondListenerErrors[0]).toBe(sessionErrors[0]);
    } finally {
      client.close();
    }
  });

  test("drains accepted unary commands on GOAWAY(NO_ERROR), rejects new and unaccepted calls, then closes once idle", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    const receivedStreams: ServerHttp2Stream[] = [];
    let resolveBothReceived!: () => void;
    const bothReceived = new Promise<void>((resolve) => {
      resolveBothReceived = resolve;
    });

    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.resume();
      receivedStreams.push(stream);
      if (receivedStreams.length === 2) {
        resolveBothReceived();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");

    let clientSession!: http2.ClientHttp2Session;
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      {
        connect: (authority, options) => {
          clientSession = http2.connect(authority, options);
          return clientSession;
        },
      },
    );
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      const acceptedSendKey = client.sendKey({ evdev: 28 });
      const unacceptedReload = client.reloadEnvironment("version = 1\n");
      await bothReceived;

      const acceptedStream = receivedStreams[0]!;
      expect(acceptedStream.id).toBe(1);
      expect(receivedStreams[1]!.id).toBe(3);

      // Simulate RFC 9113 GOAWAY(NO_ERROR, lastStreamID=1): stream 1 is accepted, stream 3 is not.
      clientSession.emit("goaway", http2.constants.NGHTTP2_NO_ERROR, 1);

      // Stream 3 (> lastStreamID) rejects immediately.
      await expect(unacceptedReload).rejects.toThrow(/GOAWAY/i);

      // New requests while draining reject immediately, while session stays open for stream 1.
      await expect(client.sendKey({ evdev: 28 })).rejects.toThrow(/GOAWAY/i);
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(/GOAWAY/i);
      expect(clientSession.destroyed).toBe(false);
      expect(sessionErrors).toHaveLength(0);

      // Finish the accepted stream; sendKey resolves cleanly, then the session closes and notifies once.
      acceptedStream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        "grpc-status": "0",
      });
      acceptedStream.end();

      await acceptedSendKey;
      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for drained HTTP/2 session to close")),
            1000,
          ),
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(clientSession.destroyed).toBe(true);
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain("GOAWAY");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("destroys the session immediately on GOAWAY(NO_ERROR) when no streams are active", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    let serverSessionRef: http2.ServerHttp2Session | null = null;
    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSessionRef = serverSession;
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.resume();
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        "grpc-status": "0",
      });
      stream.end(grpcFrame(Buffer.from([0x08, 0x01])));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");

    const client = new EmulatorGrpcClient({ port: address.port, token: null, avdName: null });
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      // Complete one call so the session is connected and idle (0 active streams).
      expect(await client.reloadEnvironment("version = 1\n")).toBe(true);
      expect(serverSessionRef).not.toBeNull();

      serverSessionRef!.goaway(http2.constants.NGHTTP2_NO_ERROR, 1);

      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for idle HTTP/2 session to close")),
            1000,
          ),
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain("GOAWAY");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("terminates immediately on non-zero GOAWAY even with an accepted stream in flight", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    let resolveStreamReceived!: () => void;
    const streamReceived = new Promise<void>((resolve) => {
      resolveStreamReceived = resolve;
    });
    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.resume();
      resolveStreamReceived();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");

    let clientSession!: http2.ClientHttp2Session;
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      {
        connect: (authority, options) => {
          clientSession = http2.connect(authority, options);
          return clientSession;
        },
      },
    );
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      const inflight = client.sendKey({ evdev: 28 });
      await streamReceived;

      clientSession.emit("goaway", http2.constants.NGHTTP2_INTERNAL_ERROR, 1);

      await expect(inflight).rejects.toThrow(/GOAWAY/i);
      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for HTTP/2 session to close")),
            1000,
          ),
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain(`code ${http2.constants.NGHTTP2_INTERNAL_ERROR}`);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("bounds how long an accepted streaming call can keep a draining session alive", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    let resolveStreamReceived!: () => void;
    const streamReceived = new Promise<void>((resolve) => {
      resolveStreamReceived = resolve;
    });
    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      resolveStreamReceived();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");

    let clientSession!: http2.ClientHttp2Session;
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      {
        goawayDrainTimeoutMs: 40,
        connect: (authority, options) => {
          clientSession = http2.connect(authority, options);
          return clientSession;
        },
      },
    );
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      const postureStream = client.streamPostures(() => {}, new AbortController().signal);
      await streamReceived;

      clientSession.emit("goaway", http2.constants.NGHTTP2_NO_ERROR, 1);

      await expect(postureStream).rejects.toThrow(/GOAWAY/i);
      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for draining streaming session to close")),
            1000,
          ),
        ),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain("GOAWAY");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("drains accepted reloadEnvironment on GOAWAY(NO_ERROR) and rejects new calls with GOAWAY even when session.closed is true", async () => {
    let resolveServerSessionClosed!: () => void;
    const serverSessionClosed = new Promise<void>((resolve) => {
      resolveServerSessionClosed = resolve;
    });
    const receivedStreams: ServerHttp2Stream[] = [];
    let resolveBothReceived!: () => void;
    const bothReceived = new Promise<void>((resolve) => {
      resolveBothReceived = resolve;
    });

    const server = http2.createServer();
    server.on("session", (serverSession) => {
      serverSession.on("error", () => {});
      serverSession.on("close", () => resolveServerSessionClosed());
    });
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => {});
      stream.resume();
      receivedStreams.push(stream);
      if (receivedStreams.length === 2) {
        resolveBothReceived();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");

    let clientSession!: http2.ClientHttp2Session;
    const client = new EmulatorGrpcClient(
      { port: address.port, token: null, avdName: null },
      {
        connect: (authority, options) => {
          clientSession = http2.connect(authority, options);
          return clientSession;
        },
      },
    );
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    try {
      const acceptedReload = client.reloadEnvironment("version = 1\n");
      const unacceptedSendKey = client.sendKey({ evdev: 28 });
      await bothReceived;

      const acceptedStream = receivedStreams[0]!;
      expect(acceptedStream.id).toBe(1);
      expect(receivedStreams[1]!.id).toBe(3);

      // Simulate Node.js HTTP/2 GOAWAY where session.closed flips true during drain.
      Object.defineProperty(clientSession, "closed", { configurable: true, get: () => true });
      clientSession.emit("goaway", http2.constants.NGHTTP2_NO_ERROR, 1);

      await expect(unacceptedSendKey).rejects.toThrow(/GOAWAY/i);
      await expect(client.reloadEnvironment("version = 1\n")).rejects.toThrow(/GOAWAY/i);
      await expect(client.sendKey({ evdev: 28 })).rejects.toThrow(/GOAWAY/i);
      expect(sessionErrors).toHaveLength(0);

      acceptedStream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        "grpc-status": "0",
      });
      acceptedStream.end(grpcFrame(Buffer.from([0x08, 0x01])));

      expect(await acceptedReload).toBe(true);
      await Promise.race([
        serverSessionClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for drained reloadEnvironment session")),
            1000,
          ),
        ),
      ]);
      expect(clientSession.destroyed).toBe(true);
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]!.message).toContain("GOAWAY");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("preserves buffered final frame when session closes while GrpcReadScheduler finishes a completed stream", async () => {
    class MockStream extends EventEmitter {
      id = 1;
      rstCode = 0;
      pause() {}
      resume() {}
      close() {}
      end() {}
    }
    class MockSession extends EventEmitter {
      closed = false;
      destroyed = false;
      lastStream: MockStream | null = null;
      setLocalWindowSize() {}
      request() {
        this.lastStream = new MockStream();
        return this.lastStream;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    const session = new MockSession();
    const client = new EmulatorGrpcClient(
      { port: 8554, token: null, avdName: null },
      { connect: (() => session) as unknown as typeof http2.connect },
    );
    const received: number[] = [];
    const sessionErrors: Error[] = [];
    client.onSessionError((err) => sessionErrors.push(err));

    const payload = encodeEmulatorImage({
      format: IMG_FORMAT_RGB888,
      width: 200,
      height: 200,
      image: Buffer.alloc(128 * 1024, 0xab),
    });
    const framed = grpcFrame(payload);

    const streamPromise = client.streamScreenshot(
      { format: IMG_FORMAT_RGB888, width: 200, height: 200 },
      (img) => {
        received.push(img.image.length);
      },
      new AbortController().signal,
    );

    const stream = session.lastStream!;
    stream.emit("response", { ":status": 200, "content-type": "application/grpc" });
    stream.emit("data", framed);
    stream.emit("trailers", { "grpc-status": "0" });
    stream.emit("close");
    // Peer closes the HTTP/2 session before GrpcReadScheduler's setImmediate finishes draining.
    session.emit("close");

    await streamPromise;
    expect(received).toEqual([128 * 1024]);
    expect(sessionErrors).toHaveLength(1);
    client.close();
  });

  test("preserves non-zero EmulatorGrpcError status when a peer follows headers with RST_STREAM(CANCEL)", async () => {
    class MockStream extends EventEmitter {
      id = 1;
      rstCode = 0;
      close() {}
      end() {}
    }
    class MockSession extends EventEmitter {
      closed = false;
      destroyed = false;
      streams: MockStream[] = [];
      setLocalWindowSize() {}
      request() {
        const stream = new MockStream();
        stream.id = this.streams.length * 2 + 1;
        this.streams.push(stream);
        return stream;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    const session = new MockSession();
    const client = new EmulatorGrpcClient(
      { port: 8554, token: null, avdName: null },
      { connect: (() => session) as unknown as typeof http2.connect },
    );

    const reloadPromise = client.reloadEnvironment("version = 1\n");
    const reloadStream = session.streams[0]!;
    reloadStream.emit("response", {
      ":status": 200,
      "content-type": "application/grpc",
      "grpc-status": String(GRPC_STATUS_UNIMPLEMENTED),
      "grpc-message": "unknown%20service",
    });
    reloadStream.rstCode = http2.constants.NGHTTP2_CANCEL;
    reloadStream.emit("close");

    const reloadErr = await reloadPromise.catch((err) => err);
    expect(reloadErr).toBeInstanceOf(EmulatorGrpcError);
    expect((reloadErr as EmulatorGrpcError).grpcStatus).toBe(GRPC_STATUS_UNIMPLEMENTED);

    const keyPromise = client.sendKey({ evdev: 28 });
    const keyStream = session.streams[1]!;
    keyStream.emit("response", {
      ":status": 200,
      "content-type": "application/grpc",
      "grpc-status": String(GRPC_STATUS_UNIMPLEMENTED),
      "grpc-message": "unimplemented",
    });
    keyStream.rstCode = http2.constants.NGHTTP2_CANCEL;
    keyStream.emit("close");

    const keyErr = await keyPromise.catch((err) => err);
    expect(keyErr).toBeInstanceOf(EmulatorGrpcError);
    expect((keyErr as EmulatorGrpcError).grpcStatus).toBe(GRPC_STATUS_UNIMPLEMENTED);
    client.close();
  });
});
