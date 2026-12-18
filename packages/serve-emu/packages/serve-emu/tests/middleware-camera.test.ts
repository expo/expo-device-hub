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
} from "../src/camera.ts";
import type { RunningAvd } from "../src/emulator.ts";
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

      // 3. /api/avds/stop does NOT delete feed files if killEmulator rejects.
      const uploadRes = await router.handleRequest(
        postImage("/api/camera/image?facing=back", solidPng(16, 16, [4, 5, 6])),
      );
      expect(uploadRes.status).toBe(200);
      const storedPath = registry.get(SERIAL)!.getStoredImagePath()!;
      expect(await Bun.file(storedPath).exists()).toBe(true);

      const stopRes = await router.handleRequest(post("/api/avds/stop", { serial: SERIAL }));
      expect(stopRes.status).toBe(400);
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
    const registry2 = createCameraEngineRegistry({ feedRoot: () => root });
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
});
