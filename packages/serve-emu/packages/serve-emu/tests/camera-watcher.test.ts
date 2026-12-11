import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  CameraWatcher,
  classifyAccelerometerRotation,
  createCameraEngineRegistry,
  parseCameraWatcherEvent,
  parseDumpsysMediaCamera,
  readCameraUsageOnce,
  type CameraEngineClock,
  type CameraEngineState,
  type CameraMetadata,
  type CameraWatcherAdbResult,
  type CameraWatcherChild,
  type CameraWatcherSnapshot,
  type ReloadEnvironmentClient,
} from "../src/camera.ts";
import { createRouter } from "../src/middleware.ts";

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

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, entry] of this.#timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.#timers.get(nextId)!;
      this.#timers.delete(nextId);
      this.#now = entry.at;
      entry.callback();
      await flushMicrotasks();
    }
    this.#now = target;
    await flushMicrotasks();
  }

  pendingCount(): number {
    return this.#timers.size;
  }
}

class FakeChild extends EventEmitter implements CameraWatcherChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdinChunks: string[] = [];
  readonly signals: Array<NodeJS.Signals | undefined> = [];
  exited = false;
  autoExitOnStop: boolean;

  constructor(options: { autoExitOnStop?: boolean } = {}) {
    super();
    this.autoExitOnStop = options.autoExitOnStop ?? true;
    this.stdin.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stdinChunks.push(text);
      if (this.autoExitOnStop && text.includes("STOP")) {
        queueMicrotask(() => this.finish(0, null));
      }
    });
  }

  emitLine(payload: Record<string, unknown> | string): void {
    const line = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.stdout.write(`${line}\n`);
  }

  finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code, signal);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (!this.exited) {
      queueMicrotask(() => this.finish(null, signal ?? "SIGKILL"));
    }
    return true;
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

const SAMPLE_CAMERAS: CameraMetadata[] = [
  {
    id: "10",
    facing: "back" as const,
    sensorOrientation: 90,
    activeArray: { width: 1280, height: 960 },
    fpsRanges: [
      [2, 15],
      [15, 15],
      [2, 30],
      [30, 30],
    ],
  },
  {
    id: "11",
    facing: "front" as const,
    sensorOrientation: 90,
    activeArray: { width: 1280, height: 960 },
    fpsRanges: [
      [2, 15],
      [15, 15],
      [2, 30],
      [30, 30],
    ],
  },
];

const SAMPLE_READY = {
  type: "ready",
  monoMs: 1000,
  cameras: SAMPLE_CAMERAS,
  display: { width: 1080, height: 2400, rotation: 0 },
  inUseIds: [] as string[],
  physicalRotation: 0,
};

const FAKE_DEX_BYTES = new Uint8Array([0x64, 0x65, 0x78, 0x0a, 1, 2, 3, 4]);
const MINIMAL_JPEG = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);

function adbOk(stdout = ""): CameraWatcherAdbResult {
  return { status: 0, stdout, stderr: "", error: null };
}

function adbFail(status = 1, stderr = "failed"): CameraWatcherAdbResult {
  return { status, stdout: "", stderr, error: null };
}

describe("parseCameraWatcherEvent", () => {
  test("parses valid ready, camera, rotation, and display events", () => {
    const ready = parseCameraWatcherEvent(
      JSON.stringify({
        ...SAMPLE_READY,
        inUseIds: ["10", "10", "11"],
        physicalRotation: 1,
      }),
    );
    expect(ready).toEqual({
      type: "ready",
      monoMs: 1000,
      cameras: SAMPLE_CAMERAS,
      display: { width: 1080, height: 2400, rotation: 0 },
      inUseIds: ["10", "11"],
      physicalRotation: 1,
    });

    expect(
      parseCameraWatcherEvent(
        JSON.stringify({ type: "camera", id: "10", available: false, monoMs: 1050 }),
      ),
    ).toEqual({
      type: "camera",
      id: "10",
      available: false,
      monoMs: 1050,
    });

    expect(
      parseCameraWatcherEvent(
        JSON.stringify({ type: "rotation", physicalRotation: 3, monoMs: 1200 }),
      ),
    ).toEqual({
      type: "rotation",
      physicalRotation: 3,
      monoMs: 1200,
    });

    expect(
      parseCameraWatcherEvent(
        JSON.stringify({ type: "display", width: 2400, height: 1080, rotation: 1, monoMs: 1300 }),
      ),
    ).toEqual({
      type: "display",
      width: 2400,
      height: 1080,
      rotation: 1,
      monoMs: 1300,
    });
  });

  test("rejects malformed or out-of-range events safely", () => {
    expect(parseCameraWatcherEvent("")).toBeNull();
    expect(parseCameraWatcherEvent("not json")).toBeNull();
    expect(parseCameraWatcherEvent("[]")).toBeNull();
    expect(parseCameraWatcherEvent('{"type":"unknown"}')).toBeNull();
    expect(parseCameraWatcherEvent('{"type":"camera","id":"","available":false}')).toBeNull();
    expect(parseCameraWatcherEvent('{"type":"camera","id":"10","available":"no"}')).toBeNull();
    expect(parseCameraWatcherEvent('{"type":"rotation","physicalRotation":4}')).toBeNull();
    expect(parseCameraWatcherEvent('{"type":"rotation","physicalRotation":-1}')).toBeNull();
    expect(
      parseCameraWatcherEvent('{"type":"display","width":0,"height":1080,"rotation":0}'),
    ).toBeNull();
    expect(
      parseCameraWatcherEvent('{"type":"display","width":1080,"height":2400,"rotation":9}'),
    ).toBeNull();
  });
});

describe("classifyAccelerometerRotation", () => {
  test("maps all four cardinal gravity vectors to rotations 0, 1, 2, 3", () => {
    expect(classifyAccelerometerRotation(0, 9.81, 0, null)).toBe(0);
    expect(classifyAccelerometerRotation(9.81, 0, 0, null)).toBe(1);
    expect(classifyAccelerometerRotation(0, -9.81, 0, null)).toBe(2);
    expect(classifyAccelerometerRotation(-9.81, 0, 0, null)).toBe(3);
  });

  test("preserves current rotation when device is nearly flat or values are non-finite", () => {
    expect(classifyAccelerometerRotation(0, 0, 9.81, 1)).toBe(1);
    expect(classifyAccelerometerRotation(1.0, 1.0, 9.6, 2)).toBe(2);
    expect(classifyAccelerometerRotation(0, 0, 9.81, null)).toBeNull();
    expect(classifyAccelerometerRotation(Number.NaN, 9.81, 0, 3)).toBe(3);
  });

  test("applies 15-degree hysteresis deadband around 45-degree quadrant boundaries", () => {
    const vec = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      return [Math.sin(rad) * 9.81, Math.cos(rad) * 9.81, 0] as const;
    };

    // From rotation 0 (center 0°), stays 0 through 52°, switches to 1 at 53°.
    expect(classifyAccelerometerRotation(...vec(45), 0)).toBe(0);
    expect(classifyAccelerometerRotation(...vec(52), 0)).toBe(0);
    expect(classifyAccelerometerRotation(...vec(53), 0)).toBe(1);

    // From rotation 1 (center 90°), stays 1 down to 38°, switches back to 0 at 37°.
    expect(classifyAccelerometerRotation(...vec(45), 1)).toBe(1);
    expect(classifyAccelerometerRotation(...vec(38), 1)).toBe(1);
    expect(classifyAccelerometerRotation(...vec(37), 1)).toBe(0);

    // Wrap-around across 0°/360° boundary (315° boundary between 0 and 3).
    expect(classifyAccelerometerRotation(...vec(308), 0)).toBe(0);
    expect(classifyAccelerometerRotation(...vec(307), 0)).toBe(3);
    expect(classifyAccelerometerRotation(...vec(322), 3)).toBe(3);
    expect(classifyAccelerometerRotation(...vec(323), 3)).toBe(0);
  });
});

describe("parseDumpsysMediaCamera and readCameraUsageOnce", () => {
  test("parses active and idle dumpsys media.camera output", () => {
    const active = parseDumpsysMediaCamera(`
Number of camera devices: 2
Active Camera Clients:
[
  (Camera ID: 10, Cost: 100, PID: 4242, Client Package Name: com.example.app)
]
Allowed user IDs: 0
`);
    expect(active).toEqual({
      inUse: true,
      activeCameraIds: ["10"],
      activeCameras: [{ cameraId: "10", facing: "back" }],
      activeFacing: "back",
    });

    const both = parseDumpsysMediaCamera(`
Active Camera Clients:
[
  (Camera ID: 10, Cost: 50, PID: 1000, Client Package Name: com.example.app)
  (Camera ID: 11, Cost: 50, PID: 1000, Client Package Name: com.example.app)
]
`);
    expect(both).toEqual({
      inUse: true,
      activeCameraIds: ["10", "11"],
      activeCameras: [
        { cameraId: "10", facing: "back" },
        { cameraId: "11", facing: "front" },
      ],
      activeFacing: "front",
    });

    expect(
      parseDumpsysMediaCamera(`
Active Camera Clients:
[
]
Allowed user IDs: 0
`),
    ).toEqual({
      inUse: false,
      activeCameraIds: [],
      activeCameras: [],
      activeFacing: null,
    });

    expect(parseDumpsysMediaCamera("Active Camera Clients: []\n")).toEqual({
      inUse: false,
      activeCameraIds: [],
      activeCameras: [],
      activeFacing: null,
    });

    expect(parseDumpsysMediaCamera("Can't find service: media.camera")).toBeNull();
    expect(parseDumpsysMediaCamera("")).toBeNull();
  });

  test("readCameraUsageOnce skips adb for non-emulator serials and handles adb failures", async () => {
    let calls = 0;
    const nonEmu = await readCameraUsageOnce("R5CT1234567", {
      runAdb: async () => {
        calls += 1;
        return adbOk("");
      },
    });
    expect(calls).toBe(0);
    expect(nonEmu).toEqual({
      inUse: null,
      activeCameraIds: [],
      activeCameras: [],
      activeFacing: null,
    });

    const failed = await readCameraUsageOnce("emulator-5554", {
      runAdb: async () => adbFail(1, "offline"),
    });
    expect(failed.inUse).toBeNull();
  });
});

describe("CameraWatcher controller", () => {
  test("pushes DEX with chmod 0444 on cache miss, caches on hit, and handles mid-session attach", async () => {
    const clock = new FakeClock();
    const adbCalls: string[][] = [];
    const spawned: { args: string[]; child: FakeChild }[] = [];

    const watcher = new CameraWatcher({
      serial: "emulator-5554",
      runtime: {
        dexPath: "/fake/camera-watcher.dex",
        readDexBytes: async () => FAKE_DEX_BYTES,
        clock,
        runAdb: async (_serial, args) => {
          adbCalls.push(args);
          if (args[0] === "shell" && args[1]?.startsWith("[ -f ")) {
            return adbFail(1);
          }
          return adbOk();
        },
        spawnAdb: (_serial, args) => {
          const child = new FakeChild();
          spawned.push({ args, child });
          return child;
        },
      },
    });

    watcher.start();
    await flushMicrotasks();

    expect(adbCalls.length).toBe(3);
    expect(adbCalls[0]![0]).toBe("shell");
    expect(adbCalls[0]![1]).toMatch(
      /^\[ -f \/data\/local\/tmp\/serve-emu-camera-watcher-[0-9a-f]{12}\.dex \]$/,
    );
    expect(adbCalls[1]![0]).toBe("push");
    expect(adbCalls[2]![1]).toMatch(
      /^chmod 0444 .+ && mv -f .+ \/data\/local\/tmp\/serve-emu-camera-watcher-[0-9a-f]{12}\.dex$/,
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args[1]).toContain(
      "app_process / dev.expo.serveemu.CameraWatcher --sensor=auto",
    );

    // Emit mid-session attach ready split across two chunks with CRLF.
    const readyLine = `${JSON.stringify({ ...SAMPLE_READY, inUseIds: ["10"] })}\r\n`;
    spawned[0]!.child.stdout.write(readyLine.slice(0, 40));
    spawned[0]!.child.stdout.write(readyLine.slice(40));
    const snap = await watcher.waitUntilInitialRead();

    expect(snap.mode).toBe("dex");
    expect(snap.inUse).toBe(true);
    expect(snap.activeCameraIds).toEqual(["10"]);
    expect(snap.activeCameras).toEqual([{ cameraId: "10", facing: "back" }]);
    expect(snap.activeFacing).toBe("back");
    expect(snap.physicalRotation).toBe(0);
    expect(snap.cameras).toEqual(SAMPLE_CAMERAS);
    expect(snap.display).toEqual({ width: 1080, height: 2400, rotation: 0 });
    // Zero dumpsys calls performed during mid-session attach.
    expect(adbCalls.some((args) => args.includes("dumpsys"))).toBe(false);

    watcher.setSensorMode("on");
    expect(spawned[0]!.child.stdinChunks.join("")).toContain("SENSOR ON\n");

    await watcher.dispose();
    expect(spawned[0]!.child.stdinChunks.join("")).toContain("STOP\n");
    expect(watcher.getSnapshot().mode).toBe("disposed");
  });

  test("applies 0 ms delay on open and 100 ms debounce on close for front<->back switching", async () => {
    const clock = new FakeClock();
    const child = new FakeChild();
    const snapshots: CameraWatcherSnapshot[] = [];

    const watcher = new CameraWatcher({
      serial: "emulator-5554",
      inUseDropDebounceMs: 100,
      onChange: (snap) => snapshots.push(snap),
      runtime: {
        dexPath: "/fake/camera-watcher.dex",
        readDexBytes: async () => FAKE_DEX_BYTES,
        clock,
        runAdb: async () => adbOk(), // cache hit
        spawnAdb: () => child,
      },
    });

    watcher.start();
    await flushMicrotasks();
    child.emitLine(SAMPLE_READY);
    await flushMicrotasks();

    expect(watcher.getSnapshot().inUse).toBe(false);

    // Camera opens -> 0 ms delay!
    child.emitLine({ type: "camera", id: "10", available: false, monoMs: 1100 });
    await flushMicrotasks();
    expect(watcher.getSnapshot().inUse).toBe(true);
    expect(watcher.getSnapshot().activeFacing).toBe("back");

    // Front<->back switch: app closes 10, then opens 11 asynchronously 40 ms later.
    child.emitLine({ type: "camera", id: "10", available: true, monoMs: 1200 });
    await flushMicrotasks();
    await clock.advance(40);
    expect(watcher.getSnapshot().inUse).toBe(true);

    child.emitLine({ type: "camera", id: "11", available: false, monoMs: 1240 });
    await flushMicrotasks();
    await clock.advance(80); // Past original 100 ms window — timer must have been cancelled!
    expect(watcher.getSnapshot().inUse).toBe(true);
    expect(watcher.getSnapshot().activeCameraIds).toEqual(["11"]);
    expect(watcher.getSnapshot().activeFacing).toBe("front");

    // Verify inUse never dipped to false between open and switch.
    const postOpenInUse = snapshots.slice(snapshots.findIndex((s) => s.inUse === true));
    expect(postOpenInUse.every((s) => s.inUse === true)).toBe(true);

    // Real close: 11 closes and nothing reopens -> drops to false at 100 ms.
    child.emitLine({ type: "camera", id: "11", available: true, monoMs: 1500 });
    await flushMicrotasks();
    await clock.advance(99);
    expect(watcher.getSnapshot().inUse).toBe(true);
    await clock.advance(1);
    expect(watcher.getSnapshot().inUse).toBe(false);
    expect(watcher.getSnapshot().activeCameraIds).toEqual([]);
    expect(watcher.getSnapshot().activeFacing).toBeNull();

    // Rotation & display updates.
    child.emitLine({ type: "rotation", physicalRotation: 1, monoMs: 1600 });
    child.emitLine({ type: "display", width: 2400, height: 1080, rotation: 1, monoMs: 1960 });
    await flushMicrotasks();
    expect(watcher.getSnapshot().physicalRotation).toBe(1);
    expect(watcher.getSnapshot().display).toEqual({ width: 2400, height: 1080, rotation: 1 });

    await watcher.dispose();
  });

  test("falls back immediately to 1 Hz dumpsys polling when DEX artifact is missing", async () => {
    const clock = new FakeClock();
    let dumpsysOutput = "Active Camera Clients:\n[\n]\n";
    let spawnCount = 0;

    const watcher = new CameraWatcher({
      serial: "emulator-5554",
      fallbackPollIntervalMs: 1_000,
      runtime: {
        dexPath: "/missing/camera-watcher.dex",
        readDexBytes: async () => {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
        clock,
        runAdb: async (_serial, args) => {
          if (args.includes("dumpsys")) return adbOk(dumpsysOutput);
          return adbOk();
        },
        spawnAdb: () => {
          spawnCount += 1;
          return new FakeChild();
        },
      },
    });

    watcher.start();
    const initial = await watcher.waitUntilInitialRead();
    expect(spawnCount).toBe(0);
    expect(initial.mode).toBe("fallback");
    expect(initial.inUse).toBe(false);

    // Camera opens -> picked up on next 1 Hz poll.
    dumpsysOutput =
      "Active Camera Clients:\n[\n  (Camera ID: 10, Client Package Name: com.example.app)\n]\n";
    await clock.advance(1_000);
    expect(watcher.getSnapshot().inUse).toBe(true);
    expect(watcher.getSnapshot().activeFacing).toBe("back");

    // Camera closes -> picked up on next 1 Hz poll.
    dumpsysOutput = "Active Camera Clients:\n[\n]\n";
    await clock.advance(1_000);
    expect(watcher.getSnapshot().inUse).toBe(false);

    // Stay in fallback without attempting DEX spawns.
    await clock.advance(10_000);
    expect(spawnCount).toBe(0);

    await watcher.dispose();
  });

  test("falls back during ready timeout/crash, recovers on restart, and caps rapid retries", async () => {
    const clock = new FakeClock();
    const children: FakeChild[] = [];
    let dumpsysOutput =
      "Active Camera Clients:\n[\n  (Camera ID: 10, Client Package Name: com.example.app)\n]\n";

    const watcher = new CameraWatcher({
      serial: "emulator-5554",
      readyTimeoutMs: 500,
      fallbackPollIntervalMs: 1_000,
      maxRestarts: 2,
      restartBaseDelayMs: 500,
      stableUptimeMs: 10_000,
      runtime: {
        dexPath: "/fake/camera-watcher.dex",
        readDexBytes: async () => FAKE_DEX_BYTES,
        clock,
        runAdb: async (_serial, args) => {
          if (args.includes("dumpsys")) return adbOk(dumpsysOutput);
          return adbOk();
        },
        spawnAdb: () => {
          const child = new FakeChild();
          children.push(child);
          return child;
        },
      },
    });

    watcher.start();
    await flushMicrotasks();
    expect(children).toHaveLength(1);

    // First launch hangs past readyTimeoutMs -> enters fallback immediately and schedules restart #1.
    await clock.advance(500);
    expect(watcher.getSnapshot().mode).toBe("fallback");
    expect(watcher.getSnapshot().inUse).toBe(true);

    // Restart #1 fires at +500 ms and succeeds -> recovers to DEX mode!
    await clock.advance(500);
    expect(children).toHaveLength(2);
    children[1]!.emitLine(SAMPLE_READY);
    await flushMicrotasks();
    expect(watcher.getSnapshot().mode).toBe("dex");
    expect(watcher.getSnapshot().inUse).toBe(false);

    // Stay healthy >= stableUptimeMs so failure count resets.
    await clock.advance(11_000);

    // Now crash rapidly 3 times (> maxRestarts = 2) -> stays on fallback without spawning a 4th retry.
    children[1]!.finish(1, null);
    await flushMicrotasks();
    expect(watcher.getSnapshot().mode).toBe("fallback");

    // Retry #1 after 500 ms -> crashes immediately.
    await clock.advance(500);
    expect(children).toHaveLength(3);
    children[2]!.finish(1, null);
    await flushMicrotasks();

    // Retry #2 after 1500 ms -> crashes immediately.
    await clock.advance(1_500);
    expect(children).toHaveLength(4);
    children[3]!.finish(1, null);
    await flushMicrotasks();

    // Failure #3 exceeds maxRestarts=2 -> no further spawns even after 30 s.
    await clock.advance(30_000);
    expect(children).toHaveLength(4);
    expect(watcher.getSnapshot().mode).toBe("fallback");

    await watcher.dispose();
  });

  test("escalates to SIGKILL during dispose if helper ignores STOP", async () => {
    const clock = new FakeClock();
    const stubbornChild = new FakeChild({ autoExitOnStop: false });

    const watcher = new CameraWatcher({
      serial: "emulator-5554",
      exitTimeoutMs: 200,
      runtime: {
        dexPath: "/fake/camera-watcher.dex",
        readDexBytes: async () => FAKE_DEX_BYTES,
        clock,
        runAdb: async () => adbOk(),
        spawnAdb: () => stubbornChild,
      },
    });

    watcher.start();
    await flushMicrotasks();
    stubbornChild.emitLine(SAMPLE_READY);
    await flushMicrotasks();

    const disposePromise = watcher.dispose();
    await flushMicrotasks();
    expect(stubbornChild.stdinChunks.join("")).toContain("STOP\n");
    expect(stubbornChild.signals).toEqual([]);

    await clock.advance(200);
    await disposePromise;
    expect(stubbornChild.signals).toEqual(["SIGKILL"]);
    expect(clock.pendingCount()).toBe(0);
  });
});

describe("CameraWatcher integration with CameraFeedEngine, CameraEngineRegistry, and router", () => {
  test("drives CameraFeedEngine rule 14 pause/resume, metadata, and front<->back switch without drops", async () => {
    const feedDir = await mkdtemp(join(tmpdir(), "serve-emu-cam-watcher-int-"));
    const clock = new FakeClock();
    const child = new FakeChild();
    const reloads: string[] = [];
    const stateEvents: CameraEngineState[] = [];

    const grpcClient: ReloadEnvironmentClient = {
      reloadEnvironment: async (iniText) => {
        reloads.push(iniText);
        return true;
      },
      close: () => {},
    };

    const registry = createCameraEngineRegistry({
      feedRoot: () => feedDir,
      clock,
      readMode: async () => "environment",
      openGrpcClient: async () => grpcClient,
      watcherRuntime: {
        dexPath: "/fake/camera-watcher.dex",
        readDexBytes: async () => FAKE_DEX_BYTES,
        clock,
        runAdb: async () => adbOk(),
        spawnAdb: () => child,
      },
    });

    try {
      const lease1 = registry.acquireWatcher("emulator-5554");
      const lease2 = registry.acquireWatcher("emulator-5554");
      expect(lease1.watcher).toBe(lease2.watcher);

      const engine = registry.getOrCreate("emulator-5554", {
        listeners: {
          onStateChange: (state) => stateEvents.push(state),
        },
      });
      await engine.start("owner-1");

      await flushMicrotasks();
      child.emitLine(SAMPLE_READY); // inUseIds: [] -> inUse becomes false
      await flushMicrotasks();

      expect(engine.getState().inUse).toBe(false);
      expect(engine.getState().physicalRotation).toBe(0);
      expect(engine.getState().cameras).toEqual(SAMPLE_CAMERAS);
      expect(engine.getState().display).toEqual({ width: 1080, height: 2400, rotation: 0 });

      // Rule 14: frame submitted while inUse === false stays buffered (0 reloads).
      engine.submitFrame("owner-1", MINIMAL_JPEG);
      await flushMicrotasks();
      expect(reloads).toHaveLength(0);

      // Camera opens -> 0 ms delay -> engine wakes up and sends the buffered frame immediately!
      child.emitLine({ type: "camera", id: "10", available: false, monoMs: 1100 });
      await flushMicrotasks();
      await engine.whenIdle();
      expect(engine.getState().inUse).toBe(true);
      expect(engine.getState().activeFacing).toBe("back");
      expect(reloads).toHaveLength(1);

      // Physical rotation update propagates to engine state.
      child.emitLine({ type: "rotation", physicalRotation: 1, monoMs: 1200 });
      await flushMicrotasks();
      expect(engine.getState().physicalRotation).toBe(1);
      expect(stateEvents.some((s) => s.physicalRotation === 1)).toBe(true);

      // Registry readCameraActivity uses live watcher snapshot (zero dumpsys).
      const activity = await registry.readCameraActivity("emulator-5554");
      expect(activity.inUse).toBe(true);
      expect(activity.activeFacing).toBe("back");
      expect(activity.physicalRotation).toBe(1);

      // Releasing first lease keeps watcher alive; releasing second disposes it and resets engine.inUse to null.
      await lease1.release();
      expect(registry.getWatcher("emulator-5554")).toBe(lease1.watcher);
      await lease2.release();
      expect(registry.getWatcher("emulator-5554")).toBeUndefined();
      expect(lease1.watcher.isDisposed()).toBe(true);
      expect(engine.getState().inUse).toBeNull();
    } finally {
      await registry.disposeAll();
      await rm(feedDir, { recursive: true, force: true });
    }
  });

  test("router exposes acquireCameraWatcher and readCameraActivity and disposes watchers on stopAll", async () => {
    const clock = new FakeClock();
    const child = new FakeChild();
    let dumpsysCalls = 0;

    const router = createRouter(
      {},
      {
        readCameraMode: async () => "environment",
        cameraWatcherRuntime: {
          dexPath: "/fake/camera-watcher.dex",
          readDexBytes: async () => FAKE_DEX_BYTES,
          clock,
          runAdb: async (_serial, args) => {
            if (args.includes("dumpsys")) {
              dumpsysCalls += 1;
              return adbOk("Active Camera Clients:\n[\n  (Camera ID: 11)\n]\n");
            }
            return adbOk();
          },
          spawnAdb: () => child,
        },
      },
    );

    // Without an active watcher, readCameraActivity uses one-shot dumpsys.
    const oneShot = await router.readCameraActivity("emulator-5554");
    expect(dumpsysCalls).toBe(1);
    expect(oneShot.inUse).toBe(true);
    expect(oneShot.activeFacing).toBe("front");

    // With an active watcher, readCameraActivity uses live snapshot (no extra dumpsys).
    const lease = router.acquireCameraWatcher("emulator-5554");
    await flushMicrotasks();
    child.emitLine({ ...SAMPLE_READY, inUseIds: ["10"], physicalRotation: 2 });
    await flushMicrotasks();

    const live = await router.readCameraActivity("emulator-5554");
    expect(dumpsysCalls).toBe(1);
    expect(live.inUse).toBe(true);
    expect(live.activeFacing).toBe("back");
    expect(live.physicalRotation).toBe(2);

    await router.stopAll();
    expect(lease.watcher.isDisposed()).toBe(true);
    // Releasing after stopAll is a safe no-op.
    await lease.release();
  });
});
