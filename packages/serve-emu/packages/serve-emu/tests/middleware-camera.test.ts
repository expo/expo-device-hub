import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Device } from "../src/adb.ts";
import {
  CameraEngineError,
  cameraFeedPath,
  cameraPlaceholderPath,
  createCameraEngineRegistry,
  placeholderCameraImage,
  prepareEnvironmentCameraLaunch,
  type CameraMode,
  readCameraModeDetailed,
} from "../src/camera.ts";
import type { RunningAvd } from "../src/emulator.ts";
import type { execText } from "../src/exec.ts";
import { MicInjectors, type MicInjector } from "../src/mic-injector.ts";
import { createRouter, type EmuApp, type RouterDependencies } from "../src/middleware.ts";
import {
  parseCameraStatusResponse,
  type CameraFacing,
  type CameraFeedStatus,
  type CameraStatus,
} from "../src/shared/api-contracts.ts";
import { solidPng } from "./fixtures/png.ts";

type JsonObject = Record<string, unknown>;

const SERIAL = "emulator-5554";
const LAUNCHED = "emulator-5556";

async function responseJson(response: Response): Promise<JsonObject> {
  return (await response.json()) as JsonObject;
}

function get(path: string): Request {
  return new Request(`http://router.test${path}`);
}

function post(path: string, body: JsonObject): Request {
  return new Request(`http://router.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postImage(path: string, png: Uint8Array): Request {
  return new Request(`http://router.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: Uint8Array.from(png),
  });
}

function del(path: string): Request {
  return new Request(`http://router.test${path}`, { method: "DELETE" });
}

function fakeApp(serial: string, stopped: string[]): EmuApp {
  return {
    session: { mode: "scrcpy", meta: { deviceName: `Device ${serial}` } },
    isStreaming: () => true,
    health: () => ({ status: "streaming" }),
    handleRequest: async (request: Request) =>
      Response.json({ serial, path: new URL(request.url).pathname }),
    attachWebSocket: () => {},
    stop: async () => {
      stopped.push(serial);
    },
  } as unknown as EmuApp;
}

type FakeState = {
  devices: Device[];
  avds: string[];
  running: RunningAvd[];
  created: string[];
  stopped: string[];
  launches: number;
  cameraFeed: boolean;
  cameraWired: boolean;
};

function fakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    devices: [],
    avds: [],
    running: [],
    created: [],
    stopped: [],
    launches: 0,
    cameraFeed: false,
    cameraWired: false,
    ...overrides,
  };
}

function routerDependencies(state: FakeState): RouterDependencies {
  return {
    listDevices: async () => state.devices.filter((device) => device.state === "device"),
    listAllDevices: async () => state.devices.map((device) => ({ ...device })),
    listAvds: async () => [...state.avds],
    listRunningAvds: async () => state.running.map((running) => ({ ...running })),
    resolveRunningAvds: async (devices) => {
      const serials = new Set(devices.map((device) => device.serial));
      return state.running
        .filter((running) => serials.has(running.serial))
        .map((running) => ({ ...running }));
    },
    createApp: async ({ serial }) => {
      state.created.push(serial);
      return fakeApp(serial, state.stopped);
    },
    startEmulator: async ({ avd }) => {
      state.launches += 1;
      const running = state.running.find((entry) => entry.avd === avd);
      if (running) {
        return {
          serial: running.serial,
          proc: null,
          ownsProcess: false,
          cameraFeed: false,
          stop: () => {},
        };
      }
      state.devices.push({ serial: LAUNCHED, state: "device" });
      state.running.push({ serial: LAUNCHED, avd, state: "device" });
      return {
        serial: LAUNCHED,
        proc: null,
        ownsProcess: true,
        cameraFeed: state.cameraFeed,
        stop: () => {},
      };
    },
    stopEmulator: async (serial) => {
      state.devices = state.devices.filter((device) => device.serial !== serial);
      state.running = state.running.filter((running) => running.serial !== serial);
    },
    readCameraWiring: async () => state.cameraWired,
    readEmulatorVersion: async () => null,
  };
}

function onlineState(overrides: Partial<FakeState> = {}): FakeState {
  return fakeState({ devices: [{ serial: SERIAL, state: "device" }], ...overrides });
}

function runningAvdState(avd: string, overrides: Partial<FakeState> = {}): FakeState {
  return fakeState({
    avds: [avd],
    devices: [
      { serial: SERIAL, state: "device" },
      { serial: LAUNCHED, state: "device" },
    ],
    running: [{ serial: LAUNCHED, avd, state: "device" }],
    ...overrides,
  });
}

async function cameraStatus(response: Response): Promise<CameraStatus> {
  return parseCameraStatusResponse(await response.json()).camera;
}

function feed(status: CameraStatus, facing: CameraFacing): CameraFeedStatus {
  const found = status.feeds.find((entry) => entry.facing === facing);
  if (!found) throw new Error(`status has no ${facing} feed`);
  return found;
}

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

let root: string;
const previousRoot = process.env.SERVE_EMU_CAMERA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "serve-emu-middleware-camera-"));
  process.env.SERVE_EMU_CAMERA_DIR = root;
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
  else process.env.SERVE_EMU_CAMERA_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
});

describe("createRouter camera routes", () => {
  test("reports an unwired serial and still names the flags that would wire it", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));

    const status = await cameraStatus(await router.handleRequest(get("/api/camera")));

    expect(status).toMatchObject({
      serial: SERIAL,
      supported: true,
      wiredAtLaunch: false,
    });
    expect(status.launchArgs).toEqual([
      "-camera-back",
      `imagefile:${cameraFeedPath(SERIAL, "back")}`,
      "-camera-front",
      `imagefile:${cameraFeedPath(SERIAL, "front")}`,
    ]);
  });

  test("reports the wiring the running emulator's config yields", async () => {
    const readWired = async (state: FakeState) => {
      const router = createRouter({}, routerDependencies(state));
      return (await cameraStatus(await router.handleRequest(get("/api/camera")))).wiredAtLaunch;
    };

    expect(await readWired(onlineState({ cameraWired: true }))).toBe(true);
    expect(await readWired(onlineState())).toBe(false);
  });

  test("a posted PNG becomes the reported feed for its facing", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));
    const png = solidPng(64, 48, [1, 2, 3]);

    const posted = await router.handleRequest(postImage("/api/camera/image?facing=front", png));
    expect(posted.status).toBe(200);

    const status = await cameraStatus(await router.handleRequest(get("/api/camera")));
    expect(feed(status, "front")).toMatchObject({
      present: true,
      placeholder: false,
      width: 64,
      height: 48,
      bytes: png.byteLength,
      digest: digestOf(png),
    });
    expect(feed(status, "back").present).toBe(false);
  });

  test("serves the stored PNG back byte for byte and 404s before a feed exists", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));
    const png = solidPng(48, 36, [9, 8, 7]);

    const missing = await router.handleRequest(get("/api/camera/image?facing=front"));
    expect(missing.status).toBe(404);
    expect(await responseJson(missing)).toMatchObject({
      ok: false,
      code: "not_found",
      error: expect.stringContaining("no camera image is set"),
    });

    expect(
      (await router.handleRequest(postImage("/api/camera/image?facing=front", png))).status,
    ).toBe(200);

    const served = await router.handleRequest(get("/api/camera/image?facing=front"));
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(Uint8Array.from(png));
  });

  test("DELETE restores the placeholder image", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));
    const png = solidPng(32, 24, [4, 5, 6]);

    expect(
      (await router.handleRequest(postImage("/api/camera/image?facing=back", png))).status,
    ).toBe(200);

    const cleared = await cameraStatus(
      await router.handleRequest(del("/api/camera/image?facing=back")),
    );
    expect(feed(cleared, "back")).toMatchObject({
      placeholder: true,
      digest: placeholderCameraImage().digest,
    });
  });

  test("rejects a JPEG body and leaves the live feed alone", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));
    const png = solidPng(40, 30, [2, 2, 2]);
    expect(
      (await router.handleRequest(postImage("/api/camera/image?facing=back", png))).status,
    ).toBe(200);

    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]);
    const response = await router.handleRequest(postImage("/api/camera/image?facing=back", jpeg));
    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject({
      ok: false,
      error: expect.stringContaining("PNG only"),
    });

    const status = await cameraStatus(await router.handleRequest(get("/api/camera")));
    expect(feed(status, "back").digest).toBe(digestOf(png));
  });

  test("rejects an unknown facing", async () => {
    const router = createRouter({}, routerDependencies(onlineState()));

    const response = await router.handleRequest(
      postImage("/api/camera/image?facing=selfie", solidPng(16, 16, [0, 0, 0])),
    );

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject({
      ok: false,
      error: expect.stringContaining("facing must be one of"),
    });
  });

  test("refuses a non-boolean camera flag instead of launching without feeds", async () => {
    const state = onlineState({ avds: ["Pixel_9"], cameraFeed: true });
    const router = createRouter({}, routerDependencies(state));

    const response = await router.handleRequest(
      post("/api/avds/start", { avd: "Pixel_9", camera: "yes" }),
    );

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject({
      ok: false,
      error: expect.stringContaining("camera must be a boolean"),
    });
    expect(state.launches).toBe(0);
  });

  test("refuses a camera launch that reused an unwired running AVD", async () => {
    const state = runningAvdState("Pixel_9");
    const router = createRouter({}, routerDependencies(state));

    const response = await router.handleRequest(
      post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
    );

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toMatchObject({
      ok: false,
      error: expect.stringContaining("already running"),
    });
  });

  test("accepts a camera launch that reused an already wired running AVD", async () => {
    const state = runningAvdState("Pixel_9", { cameraWired: true });
    const router = createRouter({}, routerDependencies(state));

    const response = await router.handleRequest(
      post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      ok: true,
      serial: LAUNCHED,
      avd: "Pixel_9",
    });
  });

  test("camera routes never start a stream session", async () => {
    const state = onlineState();
    const router = createRouter({}, routerDependencies(state));
    const png = solidPng(24, 24, [6, 6, 6]);

    expect((await router.handleRequest(get("/api/camera"))).status).toBe(200);
    expect(
      (await router.handleRequest(postImage("/api/camera/image?facing=front", png))).status,
    ).toBe(200);
    expect((await router.handleRequest(get("/api/camera/image?facing=front"))).status).toBe(200);
    expect((await router.handleRequest(del("/api/camera/image?facing=front"))).status).toBe(200);

    expect(state.created).toEqual([]);
  });

  test("rejects a cross-origin browser upload before touching the feed", async () => {
    const state = onlineState();
    const router = createRouter({}, routerDependencies(state));

    const response = await router.handleRequest(
      new Request("http://router.test/api/camera/image?facing=back", {
        method: "POST",
        headers: {
          "Content-Type": "image/png",
          Origin: "https://attacker.test",
        },
        body: Uint8Array.from(solidPng(16, 16, [1, 1, 1])),
      }),
    );

    expect(response.status).toBe(403);
    expect(await responseJson(response)).toEqual({
      ok: false,
      error: {
        code: "forbidden",
        message: "Browser origin is not allowed to mutate serve-emu state",
      },
    });

    const status = await cameraStatus(await router.handleRequest(get("/api/camera")));
    expect(feed(status, "back").present).toBe(false);
  });

  test("disposes the camera engine via router.disposeCamera, POST /api/avds/stop, and stopAll", async () => {
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });
    const state = onlineState();
    const router = createRouter(
      {},
      {
        ...routerDependencies(state),
        readCameraMode: async () => "environment",
        cameraRegistry: registry,
      },
    );

    const engine = registry.getOrCreate(SERIAL);
    await engine.start("owner-a");
    expect(registry.get(SERIAL)).toBe(engine);

    await router.disposeCamera(SERIAL);
    expect(engine.isDisposed()).toBe(true);
    expect(registry.get(SERIAL)).toBeUndefined();

    // POST /api/avds/stop disposes the stopped emulator's engine.
    const engine2 = registry.getOrCreate(SERIAL);
    await engine2.start("owner-b");
    const stopRes = await router.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
    expect(stopRes.status).toBe(200);
    expect(engine2.isDisposed()).toBe(true);

    // stopAll() disposes all remaining engines.
    const engine3 = registry.getOrCreate(LAUNCHED);
    await engine3.start("owner-c");
    await router.stopAll();
    expect(engine3.isDisposed()).toBe(true);
  });

  test("reports environment launchArgs for an unwired emulator when emulator version supports live mode", async () => {
    const router = createRouter(
      {},
      {
        ...routerDependencies(onlineState()),
        readEmulatorVersion: async () => [37, 2, 13],
      },
    );
    const status = await cameraStatus(await router.handleRequest(get("/api/camera")));
    expect(status.wiredAtLaunch).toBe(false);
    expect(status.launchArgs).toEqual([
      "-camera-back",
      "environment",
      "-camera-front",
      "environment",
    ]);
  });

  test("POST /api/avds/start disposes a stale engine on serial reuse after crash while preserving an existing engine on reattach", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-restart-avd-"));
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });
    const state = onlineState({ avds: ["Pixel_9"], cameraFeed: true, cameraWired: true });
    let ownsNextLaunch = true;
    const router = createRouter(
      {},
      {
        ...routerDependencies(state),
        readCameraMode: async () => "environment",
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
        startEmulator: async ({ avd, camera }) => {
          state.launches += 1;
          if (!ownsNextLaunch) {
            return {
              serial: SERIAL,
              proc: null,
              ownsProcess: false,
              cameraFeed: false,
              stop: () => {},
            };
          }
          if (camera) {
            // Simulate startEmulator preparing a fresh environment-mode boot on the same serial
            // without going through a registry-aware hook (e.g. external crash + restart).
            await prepareEnvironmentCameraLaunch(SERIAL, avdDir);
          }
          state.devices = [{ serial: SERIAL, state: "device" }];
          state.running = [{ serial: SERIAL, avd, state: "device" }];
          return {
            serial: SERIAL,
            proc: null,
            ownsProcess: true,
            cameraFeed: Boolean(camera),
            cameraMode: camera ? "environment" : null,
            stop: () => {},
          };
        },
      },
    );

    try {
      // Upload a custom still image and mark UNIMPLEMENTED to simulate prior emulator state.
      const customPng = solidPng(32, 24, [12, 34, 56]);
      const uploadRes = await router.handleRequest(
        postImage("/api/camera/image?facing=back", customPng),
      );
      expect(uploadRes.status).toBe(200);
      const oldEngine = registry.get(SERIAL)!;
      expect(oldEngine).toBeDefined();
      expect(oldEngine.getStoredImagePath()).not.toBeNull();
      registry.markUnimplemented(SERIAL);

      // Reattach (ownsProcess: false) must NOT dispose the running emulator's engine.
      ownsNextLaunch = false;
      const reattachRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(reattachRes.status).toBe(200);
      expect(oldEngine.isDisposed()).toBe(false);
      expect(registry.get(SERIAL)).toBe(oldEngine);

      // Emulator crashes (no /api/avds/stop) and is restarted on the same serial (ownsProcess: true).
      ownsNextLaunch = true;
      const restartRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(restartRes.status).toBe(200);
      expect(oldEngine.isDisposed()).toBe(true);
      expect(registry.get(SERIAL)).toBeUndefined();
      expect(registry.isUnimplemented(SERIAL)).toBe(false);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      // GET /api/camera/image must return 200 with the fresh placeholder PNG, not 404.
      const imgRes = await router.handleRequest(get("/api/camera/image?facing=back"));
      expect(imgRes.status).toBe(200);
      expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(
        Uint8Array.from(placeholderCameraImage().png),
      );
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("rejects camera routes when stopped, maps CameraEngineError on /api/avds/start, cleans up owned launch on selectSerial failure, and preserves files if killEmulator rejects", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-mw-guard-avd-"));
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });
    let launchBehavior: "camera-error" | "select-fail" = "camera-error";
    let stopCalled = 0;
    const state = onlineState({ avds: ["Pixel_9"] });
    const router = createRouter(
      {},
      {
        ...routerDependencies(state),
        readCameraMode: async () => "environment",
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
        createApp: async () => {
          throw new Error("cannot open stream");
        },
        startEmulator: async ({ camera }) => {
          if (launchBehavior === "camera-error") {
            throw new CameraEngineError("unavailable", "control char in camera dir");
          }
          if (camera) {
            await prepareEnvironmentCameraLaunch("emulator-5558", avdDir, registry);
          }
          return {
            serial: "emulator-5558",
            proc: null,
            ownsProcess: true,
            cameraFeed: Boolean(camera),
            cameraMode: camera ? "environment" : null,
            stop: () => {
              stopCalled++;
            },
          };
        },
        stopEmulator: async () => {
          throw new Error("adb emu kill failed");
        },
      },
    );

    try {
      // 1. /api/avds/start preserves CameraEngineError status + code (502, unavailable) instead of 400.
      const errRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(errRes.status).toBe(502);
      expect(await responseJson(errRes)).toMatchObject({ ok: false, code: "unavailable" });

      // 2. /api/avds/start cleans up owned launch camera files when selectSerial fails.
      launchBehavior = "select-fail";
      const failSelectRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: true }),
      );
      expect(failSelectRes.status).toBe(400);
      expect(stopCalled).toBe(1);
      expect(registry.hasState("emulator-5558")).toBe(false);
      expect(await Bun.file(cameraPlaceholderPath("emulator-5558", root)).exists()).toBe(false);

      // 3. /api/avds/stop closes runtime resources before killEmulator, and preserves files on disk if killEmulator rejects.
      const uploadRes = await router.handleRequest(
        postImage("/api/camera/image?facing=back", solidPng(16, 16, [4, 5, 6])),
      );
      expect(uploadRes.status).toBe(200);
      const engineBeforeStop = registry.get(SERIAL)!;
      const storedPath = engineBeforeStop.getStoredImagePath()!;
      expect(await Bun.file(storedPath).exists()).toBe(true);

      const stopRes = await router.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
      expect(stopRes.status).toBe(400);
      expect(engineBeforeStop.isDisposed()).toBe(true);
      expect(await Bun.file(storedPath).exists()).toBe(true);

      // 4. Camera routes and POST /api/avds/start return 503 after router.stopAll().
      await router.stopAll();
      const stoppedRes = await router.handleRequest(get("/api/camera"));
      expect(stoppedRes.status).toBe(503);
      expect(await responseJson(stoppedRes)).toMatchObject({ ok: false, code: "unavailable" });
      const stoppedStartRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(stoppedStartRes.status).toBe(503);
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("rejects in-flight camera uploads with 409 when camera generation bumps via stop/dispose, stops launches completing after stopAll, and prefers readCameraMode over readCameraWiring", async () => {
    // 1. Generation guard rejects an in-flight POST with 409 even if stoppingSerials is cleared.
    let releaseReadMode!: () => void;
    let resolveEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    const slowReadMode = new Promise<CameraMode>((resolve) => {
      releaseReadMode = () => resolve("environment");
    });
    let blockNextReadMode = false;
    let devices: Array<{ serial: string; state: string }> = [{ serial: SERIAL, state: "device" }];
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({ reloadEnvironment: async () => true, close: () => {} }),
    });
    const router = createRouter(
      { serial: SERIAL },
      {
        listDevices: async () => devices,
        listAllDevices: async () => devices,
        cameraRegistry: registry,
        readCameraMode: async () => {
          if (blockNextReadMode) {
            blockNextReadMode = false;
            resolveEntered();
            return slowReadMode;
          }
          return "environment";
        },
        readCameraWiring: async () => false,
        stopEmulator: async () => {
          devices = [];
        },
        startEmulator: async ({ avd }) => ({
          serial: SERIAL,
          proc: null,
          ownsProcess: false,
          cameraFeed: false,
          stop: () => {
            void avd;
          },
        }),
      },
    );

    try {
      // readCameraMode ("environment") wins over readCameraWiring (false) on reattach check.
      const reattachRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(reattachRes.status).toBe(200);

      blockNextReadMode = true;
      const uploadPromise = router.handleRequest(
        postImage("/api/camera/image?facing=back", solidPng(8, 8, [11, 22, 33])),
      );
      await enteredPromise;

      // Stop the emulator and trigger device refresh so stoppingSerials is cleared before the upload resumes.
      const stopRes = await router.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
      expect(stopRes.status).toBe(200);
      await router.handleRequest(get("/api/devices"));
      devices = [{ serial: SERIAL, state: "device" }];

      releaseReadMode();
      const uploadRes = await uploadPromise;
      expect(uploadRes.status).toBe(409);
    } finally {
      await router.stopAll();
      await registry.disposeAll();
    }

    // 2. An owned POST /api/avds/start finishing after router.stopAll() stops its emulator,
    // disposes its camera state, and returns 503 without mutating the stopped registry.
    let releaseLaunch!: () => void;
    let launchStarted!: () => void;
    const launchStartedPromise = new Promise<void>((resolve) => {
      launchStarted = resolve;
    });
    let lateStopCalled = 0;
    const registry2 = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => null,
    });
    const router2 = createRouter(
      { serial: SERIAL },
      {
        listDevices: async () => [],
        listAllDevices: async () => [],
        cameraRegistry: registry2,
        startEmulator: async () => {
          launchStarted();
          await new Promise<void>((resolve) => {
            releaseLaunch = resolve;
          });
          return {
            serial: "emulator-5560",
            proc: null,
            ownsProcess: true,
            cameraFeed: true,
            cameraMode: "environment",
            emulatorVersion: [37, 2, 13],
            stop: () => {
              lateStopCalled += 1;
            },
          };
        },
      },
    );
    try {
      const startPromise = router2.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      await launchStartedPromise;
      await router2.stopAll();
      releaseLaunch();
      const startRes = await startPromise;
      expect(startRes.status).toBe(503);
      expect(lateStopCalled).toBe(1);
      expect(registry2.hasState("emulator-5560")).toBe(false);
    } finally {
      await registry2.disposeAll();
    }
  });

  test("POST /api/avds/stop disposes camera files without waiting for slow microphone teardown and does not delete a replacement start's placeholder", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-mw-stop-race-avd-"));
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({ reloadEnvironment: async () => true, close: () => {} }),
    });
    let micDisposeEntered!: () => void;
    const micDisposeEnteredPromise = new Promise<void>((resolve) => {
      micDisposeEntered = resolve;
    });
    let releaseMicDispose!: () => void;
    const micDisposeGate = new Promise<void>((resolve) => {
      releaseMicDispose = resolve;
    });
    const micInjectors = new MicInjectors({
      readBootId: () => null,
      create: () =>
        ({
          dispose: async () => {
            micDisposeEntered();
            await micDisposeGate;
          },
        }) as unknown as MicInjector,
    });
    micInjectors.get(SERIAL);

    let blockKill = false;
    let killEntered!: () => void;
    const killEnteredPromise = new Promise<void>((resolve) => {
      killEntered = resolve;
    });
    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => {
      releaseKill = resolve;
    });

    const state = onlineState({ avds: ["Pixel_9"], cameraFeed: true, cameraWired: true });
    const router = createRouter(
      {},
      {
        ...routerDependencies(state),
        readCameraMode: async () => "environment",
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
        micInjectors,
        stopEmulator: async () => {
          if (blockKill) {
            blockKill = false;
            killEntered();
            await killGate;
          }
        },
        startEmulator: async ({ avd, camera }) => {
          if (camera) {
            await prepareEnvironmentCameraLaunch(SERIAL, avdDir, registry);
          }
          state.devices = [{ serial: SERIAL, state: "device" }];
          state.running = [{ serial: SERIAL, avd, state: "device" }];
          return {
            serial: SERIAL,
            proc: null,
            ownsProcess: true,
            cameraFeed: Boolean(camera),
            cameraMode: camera ? "environment" : null,
            stop: () => {},
          };
        },
      },
    );

    try {
      // 1. Slow microphone teardown during POST /api/avds/stop while replacement start reuses SERIAL.
      expect(
        (
          await router.handleRequest(
            postImage("/api/camera/image?facing=back", solidPng(16, 16, [8, 9, 10])),
          )
        ).status,
      ).toBe(200);
      const oldEngine = registry.get(SERIAL)!;
      expect(oldEngine).toBeDefined();

      const stopPromise = router.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
      await micDisposeEnteredPromise;

      const startRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(startRes.status).toBe(200);
      expect(oldEngine.isDisposed()).toBe(true);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      releaseMicDispose();
      expect((await stopPromise).status).toBe(200);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      const imgRes = await router.handleRequest(get("/api/camera/image?facing=back"));
      expect(imgRes.status).toBe(200);
      expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(
        Uint8Array.from(placeholderCameraImage().png),
      );

      // 2. Replacement start reusing SERIAL while killEmulator is still returning supersedes the old stop's camera disposal.
      blockKill = true;
      const stopDuringKillPromise = router.handleRequest(
        post("/api/avds/stop", { serial: SERIAL }),
      );
      await killEnteredPromise;

      const startDuringKillRes = await router.handleRequest(
        post("/api/avds/start", { avd: "Pixel_9", camera: true, select: false }),
      );
      expect(startDuringKillRes.status).toBe(200);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      releaseKill();
      expect((await stopDuringKillPromise).status).toBe(200);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);
    } finally {
      await router.stopAll();
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("router stopAll closes runtime camera resources without deleting active files and reattach recovers the upload, while POST /api/avds/stop deletes them", async () => {
    let grpcClosed = 0;
    const reloads: string[] = [];
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-router-shutdown-avd-"));
    const makeRegistry = () =>
      createCameraEngineRegistry({
        feedRoot: () => root,
        readMode: async () => "environment",
        readAvdDir: async () => avdDir,
        isVersionSupported: async () => true,
        openGrpcClient: async () => ({
          reloadEnvironment: async (config) => {
            reloads.push(config);
            await writeFile(join(avdDir, "environment.ini"), config, "utf8");
            return true;
          },
          close: () => {
            grpcClosed += 1;
          },
        }),
      });

    try {
      await prepareEnvironmentCameraLaunch(SERIAL, avdDir);
      const registry1 = makeRegistry();
      const router1 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry1,
        },
      );

      const customPng = solidPng(48, 36, [21, 42, 63]);
      const uploadRes = await router1.handleRequest(
        postImage("/api/camera/image?facing=back", customPng),
      );
      expect(uploadRes.status).toBe(200);
      const engine1 = registry1.get(SERIAL)!;
      const uploadedPath = engine1.getStoredImagePath()!;
      expect(uploadedPath).not.toBeNull();
      expect(await Bun.file(uploadedPath).exists()).toBe(true);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      // Stopping the router closes runtime resources without deleting the running emulator's active files.
      await router1.stopAll();
      expect(engine1.isDisposed()).toBe(true);
      expect(grpcClosed).toBe(1);
      expect(await Bun.file(uploadedPath).exists()).toBe(true);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      // A new router reattaching to the same still-running emulator recovers the uploaded PNG.
      const registry2 = makeRegistry();
      const router2 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry2,
        },
      );
      try {
        const status = await cameraStatus(await router2.handleRequest(get("/api/camera")));
        expect(feed(status, "back")).toMatchObject({
          present: true,
          placeholder: false,
          width: 48,
          height: 36,
          digest: digestOf(customPng),
        });
        const imgRes = await router2.handleRequest(get("/api/camera/image?facing=front"));
        expect(imgRes.status).toBe(200);
        expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(Uint8Array.from(customPng));

        // Explicitly stopping the emulator DOES delete its feed files.
        const stopRes = await router2.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
        expect(stopRes.status).toBe(200);
        expect(await Bun.file(uploadedPath).exists()).toBe(false);
        expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(false);
      } finally {
        await registry2.disposeAll();
      }
    } finally {
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("externally restarting an emulator on the same serial while offline invalidates cached mode, engine, and gRPC client", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-ext-restart-avd-"));
    let currentInstanceId = "pid:1001:/avds/Old.avd";
    let currentMode: "imagefile" | "environment" | null = "imagefile";
    let modeReads = 0;
    const reloads: Array<{ clientId: number; config: string }> = [];
    const closedClients: number[] = [];
    let nextClientId = 0;

    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: async () => {
        modeReads += 1;
        return {
          mode: currentMode,
          authoritative: true,
          avdDir: currentMode === "environment" ? avdDir : null,
        };
      },
      readInstanceId: () => currentInstanceId,
      isVersionSupported: async () => true,
      openGrpcClient: async () => {
        const clientId = ++nextClientId;
        return {
          reloadEnvironment: async (config) => {
            reloads.push({ clientId, config });
            await writeFile(join(avdDir, "environment.ini"), config, "utf8");
            return true;
          },
          close: () => {
            closedClients.push(clientId);
          },
        };
      },
    });
    const router = createRouter(
      {},
      {
        ...routerDependencies(onlineState()),
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
      },
    );

    try {
      // Boot 1: imagefile mode cached by GET /api/camera.
      const status1 = await cameraStatus(await router.handleRequest(get("/api/camera")));
      expect(status1.wiredAtLaunch).toBe(true);
      expect(modeReads).toBe(1);

      // External restart on port 5554 while offline (no intervening camera request) -> Boot 2 in environment mode.
      currentInstanceId = `pid:2002:${avdDir}`;
      currentMode = "environment";
      await Bun.write(cameraPlaceholderPath(SERIAL, root), placeholderCameraImage().png);

      const png2 = solidPng(32, 24, [10, 120, 200]);
      const upload2 = await router.handleRequest(postImage("/api/camera/image?facing=back", png2));
      expect(upload2.status).toBe(200);
      // Must have re-read mode as environment and reloaded via gRPC instead of writing the old imagefile path.
      expect(modeReads).toBe(2);
      expect(reloads).toHaveLength(1);
      expect(reloads[0]!.clientId).toBe(1);
      expect(await Bun.file(cameraFeedPath(SERIAL, "back")).exists()).toBe(false);

      const engine2 = registry.get(SERIAL)!;
      const boot2ImagePath = engine2.getStoredImagePath()!;
      expect(await Bun.file(boot2ImagePath).exists()).toBe(true);
      registry.markUnimplemented(SERIAL);

      // Second external restart on the same port while offline -> Boot 3 in environment mode.
      currentInstanceId = `pid:3003:${avdDir}`;
      const png3 = solidPng(40, 30, [200, 40, 40]);
      const upload3 = await router.handleRequest(postImage("/api/camera/image?facing=back", png3));
      expect(upload3.status).toBe(200);
      expect(modeReads).toBe(3);
      expect(engine2.isDisposed()).toBe(true);
      expect(closedClients).toEqual([1]);
      expect(registry.isUnimplemented(SERIAL)).toBe(false);
      // Boot 2's saved image was hydrated from environment.ini and cleaned up after Boot 3's replacement reload returned.
      expect(await Bun.file(boot2ImagePath).exists()).toBe(false);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);
      expect(reloads).toHaveLength(2);
      expect(reloads[1]!.clientId).toBe(2);
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("upgrades fallback boot_id identity to pid_<PID>.ini on the same boot without disposing the engine, then avoids fallback calls", async () => {
    const identity = { primary: null as string | null, boot: "boot:aaa-111" };
    let fallbackCalls = 0;
    let modeReads = 0;
    const reloads: string[] = [];

    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: async () => {
        modeReads += 1;
        return { mode: "environment", authoritative: true };
      },
      readInstanceId: () => identity.primary,
      readFallbackInstanceId: async () => {
        fallbackCalls += 1;
        return identity.boot;
      },
      isVersionSupported: async () => true,
      openGrpcClient: async () => {
        // Simulates adb emu grpc creating pid_<PID>.ini on the same running emulator.
        identity.primary = "pid:4242:/avds/Pixel.avd";
        return {
          reloadEnvironment: async (config) => {
            reloads.push(config);
            return true;
          },
          close: () => {},
        };
      },
    });
    const router = createRouter(
      {},
      {
        ...routerDependencies(onlineState()),
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
      },
    );

    try {
      await Bun.write(cameraPlaceholderPath(SERIAL, root), placeholderCameraImage().png);

      // 1. First request before gRPC activation caches mode with fallback boot_id.
      const res1 = await router.handleRequest(
        postImage("/api/camera/image?facing=back", solidPng(16, 16, [1, 2, 3])),
      );
      expect(res1.status).toBe(200);
      const engine = registry.get(SERIAL)!;
      expect(engine).toBeDefined();
      expect(modeReads).toBe(1);
      // openGrpcClient now populated primary = "pid:4242:...".
      expect(identity.primary).toBe("pid:4242:/avds/Pixel.avd");

      // 2. Next request sees same boot_id and upgrades to primary without disposing the engine.
      const res2 = await router.handleRequest(
        postImage("/api/camera/image?facing=back", solidPng(20, 20, [4, 5, 6])),
      );
      expect(res2.status).toBe(200);
      expect(engine.isDisposed()).toBe(false);
      expect(registry.get(SERIAL)).toBe(engine);
      expect(modeReads).toBe(1);

      // 3. Subsequent requests use the local primary fast path with zero fallback adb calls.
      const fallbackBefore = fallbackCalls;
      expect((await router.handleRequest(get("/api/camera"))).status).toBe(200);
      expect((await router.handleRequest(get("/api/camera/image?facing=back"))).status).toBe(200);
      expect(fallbackCalls).toBe(fallbackBefore);
      expect(modeReads).toBe(1);

      // 4. External restart to a new emulator without gRPC yet invalidates via primary change.
      identity.primary = null;
      identity.boot = "boot:bbb-222";
      expect((await router.handleRequest(get("/api/camera"))).status).toBe(200);
      expect(engine.isDisposed()).toBe(true);
      expect(modeReads).toBe(2);
    } finally {
      await registry.disposeAll();
    }
  });

  test("same AVD restarting externally on the same port preserves its saved PNG for status and image reads", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-same-avd-restart-"));
    let currentInstanceId = `pid:1001:${avdDir}`;
    let avdPathCalls = 0;
    const fakeExec = (async (_cmd: string, args: string[]) => {
      if (args.join(" ") === `-s ${SERIAL} emu avd path`) {
        avdPathCalls += 1;
        return { status: 0, stdout: `${avdDir}\nOK\n`, stderr: "", error: null };
      }
      return { status: 1, stdout: "", stderr: "unexpected command", error: null };
    }) as typeof execText;

    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: (serial) => readCameraModeDetailed(serial, fakeExec),
      readInstanceId: () => currentInstanceId,
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          // Real emulator rewrites <avdDir>/environment.ini on every reloadEnvironment.
          await writeFile(join(avdDir, "environment.ini"), config, "utf8");
          return true;
        },
        close: () => {},
      }),
    });
    const router = createRouter(
      {},
      {
        ...routerDependencies(onlineState()),
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
      },
    );

    try {
      await writeFile(
        join(avdDir, "hardware-qemu.ini"),
        "hw.camera.back = environment\nhw.camera.front = environment\n",
        "utf8",
      );
      await prepareEnvironmentCameraLaunch(SERIAL, avdDir, registry);

      const uploadedPng = solidPng(40, 30, [15, 180, 90]);
      const uploadRes = await router.handleRequest(
        postImage("/api/camera/image?facing=back", uploadedPng),
      );
      expect(uploadRes.status).toBe(200);
      const oldEngine = registry.get(SERIAL)!;
      const uploadedPath = oldEngine.getStoredImagePath()!;
      expect(await Bun.file(uploadedPath).exists()).toBe(true);

      // Same AVD restarts externally on the same port with its saved environment.ini intact.
      currentInstanceId = `pid:2002:${avdDir}`;

      const status = await cameraStatus(await router.handleRequest(get("/api/camera")));
      expect(oldEngine.isDisposed()).toBe(true);
      expect(await Bun.file(uploadedPath).exists()).toBe(true);
      expect(feed(status, "back")).toMatchObject({
        present: true,
        placeholder: false,
        width: 40,
        height: 30,
        digest: digestOf(uploadedPng),
      });

      const imgRes = await router.handleRequest(get("/api/camera/image?facing=front"));
      expect(imgRes.status).toBe(200);
      expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(Uint8Array.from(uploadedPng));

      // AVD path was cached with the new instance identity: status + image read did not repeat adb.
      const callsAfterRestart = avdPathCalls;
      expect((await router.handleRequest(get("/api/camera"))).status).toBe(200);
      expect((await router.handleRequest(get("/api/camera/image?facing=back"))).status).toBe(200);
      expect(avdPathCalls).toBe(callsAfterRestart);

      // A subsequent replacement upload cleans up the recovered file after its reload returns.
      const replacementPng = solidPng(24, 24, [200, 40, 40]);
      expect(
        (await router.handleRequest(postImage("/api/camera/image?facing=back", replacementPng)))
          .status,
      ).toBe(200);
      expect(await Bun.file(uploadedPath).exists()).toBe(false);
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("different AVD inheriting the port after detach returns placeholder without returning or deleting the old AVD upload", async () => {
    const avdDirA = await mkdtemp(join(tmpdir(), "serve-emu-avd-a-"));
    const avdDirB = await mkdtemp(join(tmpdir(), "serve-emu-avd-b-"));
    let activeAvdDir = avdDirA;
    const fakeExec = (async (_cmd: string, args: string[]) => {
      if (args.join(" ") === `-s ${SERIAL} emu avd path`) {
        return { status: 0, stdout: `${activeAvdDir}\nOK\n`, stderr: "", error: null };
      }
      return { status: 1, stdout: "", stderr: "unexpected command", error: null };
    }) as typeof execText;

    const makeRegistry = () =>
      createCameraEngineRegistry({
        feedRoot: () => root,
        readModeDetailed: (serial) => readCameraModeDetailed(serial, fakeExec),
        isVersionSupported: async () => true,
        openGrpcClient: async () => ({
          reloadEnvironment: async (config) => {
            await writeFile(join(activeAvdDir, "environment.ini"), config, "utf8");
            return true;
          },
          close: () => {},
        }),
      });

    try {
      for (const dir of [avdDirA, avdDirB]) {
        await writeFile(
          join(dir, "hardware-qemu.ini"),
          "hw.camera.back = environment\nhw.camera.front = environment\n",
          "utf8",
        );
      }
      // Boot AVD B with placeholder first so its environment.ini points to placeholder.png.
      await prepareEnvironmentCameraLaunch(SERIAL, avdDirB);
      // Boot AVD A with placeholder and upload a custom PNG.
      await prepareEnvironmentCameraLaunch(SERIAL, avdDirA);

      const registry1 = makeRegistry();
      const router1 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry1,
        },
      );
      const avdAPng = solidPng(32, 24, [10, 40, 220]);
      expect(
        (await router1.handleRequest(postImage("/api/camera/image?facing=back", avdAPng))).status,
      ).toBe(200);
      const avdAImagePath = registry1.get(SERIAL)!.getStoredImagePath()!;
      expect(await Bun.file(avdAImagePath).exists()).toBe(true);

      // Detach serve-emu; AVD B now inherits port 5554 with its own environment.ini (placeholder).
      await router1.stopAll();
      activeAvdDir = avdDirB;

      const registry2 = makeRegistry();
      const router2 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry2,
        },
      );
      try {
        const status = await cameraStatus(await router2.handleRequest(get("/api/camera")));
        expect(feed(status, "back")).toMatchObject({
          present: true,
          placeholder: true,
          digest: placeholderCameraImage().digest,
        });

        const imgRes = await router2.handleRequest(get("/api/camera/image?facing=back"));
        expect(imgRes.status).toBe(200);
        expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(
          Uint8Array.from(placeholderCameraImage().png),
        );

        // Engine hydration on AVD B also sees no stored custom image.
        const engineB = registry2.getOrCreate(SERIAL);
        await expect(engineB.selectSource({ kind: "image" })).rejects.toMatchObject({
          code: "no-image",
        });

        // Old AVD A's uploaded file is still untouched while AVD A's environment.ini references it.
        expect(await Bun.file(avdAImagePath).exists()).toBe(true);
      } finally {
        await registry2.disposeAll();
      }
    } finally {
      await rm(avdDirA, { recursive: true, force: true });
      await rm(avdDirB, { recursive: true, force: true });
    }
  });

  test("reattaching to the original still-running emulator after a serve-emu restart recovers the upload from environment.ini", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-reattach-orig-"));
    const fakeExec = (async (_cmd: string, args: string[]) => {
      if (args.join(" ") === `-s ${SERIAL} emu avd path`) {
        return { status: 0, stdout: `${avdDir}\nOK\n`, stderr: "", error: null };
      }
      return { status: 1, stdout: "", stderr: "unexpected command", error: null };
    }) as typeof execText;

    const makeRegistry = () =>
      createCameraEngineRegistry({
        feedRoot: () => root,
        readModeDetailed: (serial) => readCameraModeDetailed(serial, fakeExec),
        isVersionSupported: async () => true,
        openGrpcClient: async () => ({
          reloadEnvironment: async (config) => {
            await writeFile(join(avdDir, "environment.ini"), config, "utf8");
            return true;
          },
          close: () => {},
        }),
      });

    try {
      await writeFile(
        join(avdDir, "hardware-qemu.ini"),
        "hw.camera.back = environment\nhw.camera.front = environment\n",
        "utf8",
      );
      await prepareEnvironmentCameraLaunch(SERIAL, avdDir);

      const registry1 = makeRegistry();
      const router1 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry1,
        },
      );
      const uploadedPng = solidPng(48, 36, [90, 20, 180]);
      expect(
        (await router1.handleRequest(postImage("/api/camera/image?facing=back", uploadedPng)))
          .status,
      ).toBe(200);
      await router1.stopAll();

      // Even if a newer file for the same serial prefix exists in root, recovery follows environment.ini.
      const decoyPath = join(root, `${SERIAL}-image-99-otheravd.png`);
      await Bun.write(decoyPath, solidPng(16, 16, [1, 1, 1]));

      const registry2 = makeRegistry();
      const router2 = createRouter(
        {},
        {
          ...routerDependencies(onlineState()),
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry2,
        },
      );
      try {
        const status = await cameraStatus(await router2.handleRequest(get("/api/camera")));
        expect(feed(status, "back")).toMatchObject({
          present: true,
          placeholder: false,
          width: 48,
          height: 36,
          digest: digestOf(uploadedPng),
        });
        const imgRes = await router2.handleRequest(get("/api/camera/image?facing=back"));
        expect(imgRes.status).toBe(200);
        expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(Uint8Array.from(uploadedPng));
      } finally {
        await registry2.disposeAll();
      }
    } finally {
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("unreadable AVD environment.ini on external instance change deletes nothing", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-unreadable-ini-"));
    let currentInstanceId = `pid:1001:${avdDir}`;
    let avdReadable = true;
    const fakeExec = (async (_cmd: string, args: string[]) => {
      if (args.join(" ") === `-s ${SERIAL} emu avd path`) {
        if (!avdReadable) {
          return { status: 1, stdout: "", stderr: "KO: unreachable", error: null };
        }
        return { status: 0, stdout: `${avdDir}\nOK\n`, stderr: "", error: null };
      }
      return { status: 1, stdout: "", stderr: "unexpected command", error: null };
    }) as typeof execText;

    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: (serial) => readCameraModeDetailed(serial, fakeExec),
      readInstanceId: () => currentInstanceId,
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          await writeFile(join(avdDir, "environment.ini"), config, "utf8");
          return true;
        },
        close: () => {},
      }),
    });
    const router = createRouter(
      {},
      {
        ...routerDependencies(onlineState()),
        readEmulatorVersion: async () => [37, 2, 13],
        cameraRegistry: registry,
      },
    );

    try {
      await writeFile(
        join(avdDir, "hardware-qemu.ini"),
        "hw.camera.back = environment\nhw.camera.front = environment\n",
        "utf8",
      );
      await prepareEnvironmentCameraLaunch(SERIAL, avdDir, registry);

      const uploadedPng = solidPng(28, 28, [220, 140, 10]);
      expect(
        (await router.handleRequest(postImage("/api/camera/image?facing=back", uploadedPng)))
          .status,
      ).toBe(200);
      const uploadedPath = registry.get(SERIAL)!.getStoredImagePath()!;
      expect(await Bun.file(uploadedPath).exists()).toBe(true);

      // External restart occurs, and the AVD directory / environment.ini cannot be read.
      avdReadable = false;
      currentInstanceId = `pid:2002:${avdDir}`;
      await rm(join(avdDir, "environment.ini"), { force: true });

      expect((await router.handleRequest(get("/api/camera"))).status).toBe(200);
      expect(await Bun.file(uploadedPath).exists()).toBe(true);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("syncInstance refuses unconfirmed fallback-to-primary upgrade, guards concurrent dispose+setMode, and invalidates setVersionSupported on restart", async () => {
    // 1. cached.primary === null, currentPrimary !== null, fallback === null -> must NOT inherit Boot 1's state.
    let primary: string | null = null;
    let fallback: string | null = "boot:1";
    let modeReads = 0;
    const registry1 = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: async () => {
        modeReads++;
        return { mode: modeReads === 1 ? "imagefile" : "environment", authoritative: true };
      },
      readInstanceId: () => primary,
      readFallbackInstanceId: async () => fallback,
    });
    try {
      expect(await registry1.readMode(SERIAL)).toBe("imagefile");
      expect(modeReads).toBe(1);

      // Boot 2 appears with primary PID, but fallback boot_id read transiently returns null.
      primary = "pid:2002:/avds/New.avd";
      fallback = null;
      expect(await registry1.readMode(SERIAL)).toBe("environment");
      expect(modeReads).toBe(2);
    } finally {
      await registry1.disposeAll();
    }

    // 2. syncInstance concurrent with dispose() + setMode() -> stale async fallback read must not wipe Boot 2!
    let releaseFallback!: (value: string | null) => void;
    let fallbackEntered!: () => void;
    const fallbackEnteredPromise = new Promise<void>((resolve) => {
      fallbackEntered = resolve;
    });
    let slowFallback = false;
    let boot2Primary: string | null = null;
    const registry2 = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: async () => ({ mode: "imagefile", authoritative: true }),
      readInstanceId: () => boot2Primary,
      readFallbackInstanceId: async () => {
        if (slowFallback) {
          fallbackEntered();
          return new Promise<string | null>((resolve) => {
            releaseFallback = resolve;
          });
        }
        return "boot:old";
      },
    });
    try {
      expect(await registry2.readMode(SERIAL)).toBe("imagefile");
      // Start a syncInstance that blocks in readFallbackInstanceId.
      slowFallback = true;
      const staleSync = registry2.syncInstance(SERIAL);
      await fallbackEnteredPromise;

      // Meanwhile Boot 1 is disposed and Boot 2 is registered with setMode.
      await registry2.dispose(SERIAL);
      boot2Primary = "pid:3003:/avds/Boot2.avd";
      registry2.setMode(SERIAL, "environment", boot2Primary);

      // Stale fallback finishes with a different boot_id -> must NOT wipe Boot 2's state!
      releaseFallback("boot:different");
      await staleSync;
      expect(await registry2.readMode(SERIAL)).toBe("environment");
    } finally {
      await registry2.disposeAll();
    }

    // 3. setVersionSupported without setMode still captures instance ID and invalidates on external restart.
    let instance3 = "pid:4001:/avds/Old.avd";
    const registry3 = createCameraEngineRegistry({
      feedRoot: () => root,
      readModeDetailed: async () => ({ mode: "imagefile", authoritative: true }),
      readInstanceId: () => instance3,
      readVersion: async () => [36, 1, 9],
    });
    try {
      registry3.setVersionSupported(SERIAL, true);
      expect(await registry3.isVersionSupported("imagefile", SERIAL)).toBe(true);

      // External restart -> syncInstance invalidates the old per-serial version override.
      instance3 = "pid:4002:/avds/New.avd";
      await registry3.syncInstance(SERIAL);
      expect(await registry3.isVersionSupported("imagefile", SERIAL)).toBe(false);
    } finally {
      await registry3.disposeAll();
    }
  });
});
