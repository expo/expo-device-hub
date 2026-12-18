import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlInputQueue } from "../src/control-input-queue.ts";
import {
  CameraEngineError,
  cameraFeedPath,
  cameraPlaceholderPath,
  createCameraEngineRegistry,
  placeholderCameraImage,
  prepareEnvironmentCameraLaunch,
  readCameraFeed,
} from "../src/camera.ts";
import { solidPng } from "./fixtures/png.ts";
import { MicInjectors, type MicInjector } from "../src/mic-injector.ts";
import { startServer, type ServerDependencies } from "../src/server.ts";
import { parseCameraStatusResponse } from "../src/shared/api-contracts.ts";
import type { EmuSession } from "../src/stream-session.ts";

const SERIAL = "emulator-5554";

function fakeSession(serial: string): EmuSession {
  let resolveEnd: (value: null) => void = () => {};
  const end = new Promise<null>((resolve) => {
    resolveEnd = resolve;
  });
  const controls = new ControlInputQueue({ writer: { async write() {} } });
  return {
    mode: "scrcpy",
    inputSource: "scrcpy",
    serial,
    meta: { deviceName: serial, codecId: "h264", width: 720, height: 1280 },
    controls,
    readFrame: () => end,
    onFatal: () => () => {},
    async close() {
      controls.close();
      resolveEnd(null);
    },
  };
}

type CapturedServer = { options: Record<string, unknown> | null };

function capturingServe(captured: CapturedServer): typeof Bun.serve {
  return ((options: Record<string, unknown>) => {
    captured.options = options;
    return { port: 3300, stop() {} };
  }) as unknown as typeof Bun.serve;
}

function request(captured: CapturedServer, path: string, init?: RequestInit): Promise<Response> {
  const fetch = captured.options?.fetch as
    | ((request: Request, server: unknown) => Promise<Response>)
    | undefined;
  if (!fetch) throw new Error("server fetch handler was not captured");
  return fetch(new Request(`http://127.0.0.1:3300${path}`, init), {
    upgrade: () => false,
  });
}

function postImage(captured: CapturedServer, body: BodyInit, query = ""): Promise<Response> {
  return request(captured, `/api/camera/image${query}`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body,
  });
}

function reattachedLaunch() {
  return {
    serial: "emulator-5558",
    proc: null,
    ownsProcess: false,
    cameraFeed: false,
    stop: () => {},
  };
}

async function readWired(captured: CapturedServer): Promise<boolean> {
  return parseCameraStatusResponse(await (await request(captured, "/api/camera")).json()).camera
    .wiredAtLaunch;
}

async function withServer(
  run: (captured: CapturedServer) => Promise<void>,
  extra: ServerDependencies = {},
): Promise<void> {
  const captured: CapturedServer = { options: null };
  const started = await startServer(
    { serial: SERIAL, port: 3300 },
    {
      openSession: async (options) => fakeSession(options.serial),
      serve: capturingServe(captured),
      readCameraWiring: async () => false,
      readEmulatorVersion: async () => null,
      ...extra,
    },
  );
  try {
    await run(captured);
  } finally {
    await started.stop();
  }
}

let root: string;
const previousRoot = process.env.SERVE_EMU_CAMERA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "serve-emu-server-camera-"));
  process.env.SERVE_EMU_CAMERA_DIR = root;
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
  else process.env.SERVE_EMU_CAMERA_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
});

describe("standalone server camera image API", () => {
  test("reports an unwired launch but still names the flags that would wire it", async () => {
    await withServer(async (captured) => {
      const status = parseCameraStatusResponse(
        await (await request(captured, "/api/camera")).json(),
      ).camera;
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
      expect(status.feeds.map((feed) => feed.present)).toEqual([false, false]);
    });
  });

  test("reports the wiring the running emulator's config yields", async () => {
    await withServer(
      async (captured) => {
        expect(await readWired(captured)).toBe(true);
      },
      { readCameraWiring: async () => true },
    );
    await withServer(async (captured) => {
      expect(await readWired(captured)).toBe(false);
    });
  });

  test("POST writes the PNG to the requested facing and DELETE restores the placeholder", async () => {
    await withServer(async (captured) => {
      const png = solidPng(640, 480, [3, 4, 5]);

      const posted = parseCameraStatusResponse(
        await (await postImage(captured, Uint8Array.from(png), "?facing=front")).json(),
      ).camera;
      expect(posted.feeds.find((feed) => feed.facing === "front")).toMatchObject({
        present: true,
        placeholder: false,
        width: 640,
        height: 480,
      });
      expect(posted.feeds.find((feed) => feed.facing === "back")?.present).toBe(false);

      const cleared = parseCameraStatusResponse(
        await (
          await request(captured, "/api/camera/image?facing=front", {
            method: "DELETE",
          })
        ).json(),
      ).camera;
      expect(cleared.feeds.find((feed) => feed.facing === "front")).toMatchObject({
        placeholder: true,
        width: 1280,
      });
    });
  });

  test("rejects a non-PNG body and leaves the live feed alone", async () => {
    await withServer(async (captured) => {
      const png = placeholderCameraImage().png;
      expect((await postImage(captured, Uint8Array.from(png))).status).toBe(200);

      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]);
      const response = await postImage(captured, Uint8Array.from(jpeg));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("PNG only");
      expect((await readCameraFeed(SERIAL, "back")).digest).toBe(placeholderCameraImage().digest);
    });
  });

  test("refuses a non-boolean camera flag instead of quietly disabling it", async () => {
    let launched = false;
    await withServer(
      async (captured) => {
        const response = await request(captured, "/api/avds/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ avd: "Pixel_8", camera: "true", select: false }),
        });
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("camera must be a boolean");
        expect(launched).toBe(false);
      },
      {
        listDevices: async () => [{ serial: SERIAL, state: "device" }],
        startEmulator: async () => {
          launched = true;
          return {
            serial: "emulator-5558",
            proc: null,
            ownsProcess: true,
            cameraFeed: false,
            stop: () => {},
          };
        },
      },
    );
  });

  test("refuses a camera launch that reused an unwired running AVD", async () => {
    await withServer(
      async (captured) => {
        const response = await request(captured, "/api/avds/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ avd: "AlreadyUp", camera: true, select: false }),
        });
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("already running");
      },
      {
        listDevices: async () => [{ serial: SERIAL, state: "device" }],
        startEmulator: async () => reattachedLaunch(),
      },
    );
  });

  test("accepts a camera launch that reused an already wired running AVD", async () => {
    await withServer(
      async (captured) => {
        const response = await request(captured, "/api/avds/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ avd: "AlreadyUp", camera: true, select: false }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          ok: true,
          serial: "emulator-5558",
          avd: "AlreadyUp",
        });
      },
      {
        listDevices: async () => [{ serial: SERIAL, state: "device" }],
        startEmulator: async () => reattachedLaunch(),
        readCameraWiring: async () => true,
      },
    );
  });

  test("reports a feed directory it cannot write as a server failure", async () => {
    await withServer(async (captured) => {
      await chmod(root, 0o500);
      try {
        const response = await postImage(captured, Uint8Array.from(solidPng(16, 16, [7, 7, 7])));
        expect(response.status).toBe(500);
        expect((await response.json()).error).toContain("EACCES");
      } finally {
        await chmod(root, 0o700);
      }
    });
  });

  test("rejects a body the emulator could not decode", async () => {
    await withServer(async (captured) => {
      const real = solidPng(32, 24, [5, 5, 5]);
      expect((await postImage(captured, Uint8Array.from(real))).status).toBe(200);

      const truncated = Uint8Array.from(real.subarray(0, real.length - 20));
      const response = await postImage(captured, truncated);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("truncated");
      expect((await readCameraFeed(SERIAL, "back")).bytes).toBe(real.byteLength);
    });
  });

  test("serves the stored PNG back and rejects an unknown facing or method", async () => {
    await withServer(async (captured) => {
      const missing = await request(captured, "/api/camera/image?facing=front");
      expect(missing.status).toBe(404);

      const png = solidPng(48, 36, [9, 8, 7]);
      expect((await postImage(captured, Uint8Array.from(png), "?facing=front")).status).toBe(200);

      const served = await request(captured, "/api/camera/image?facing=front");
      expect(served.status).toBe(200);
      expect(served.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(Uint8Array.from(png));

      const bad = await postImage(
        captured,
        Uint8Array.from(placeholderCameraImage().png),
        "?facing=selfie",
      );
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toContain("facing must be one of");

      expect((await request(captured, "/api/camera", { method: "POST" })).status).toBe(405);
      expect((await request(captured, "/api/camera/image", { method: "PUT" })).status).toBe(405);
    });
  });

  test("preserves CameraEngineError HTTP status and code in standalone server errorResponse", async () => {
    await withServer(
      async (captured) => {
        const res = await request(captured, "/api/camera");
        expect(res.status).toBe(502);
        expect(await res.json()).toEqual({
          ok: false,
          code: "reload-failed",
          error: "emulator refused reload",
        });
      },
      {
        readCameraWiring: async () => {
          throw new CameraEngineError("reload-failed", "emulator refused reload");
        },
      },
    );
  });

  test("POST /api/avds/start disposes stale engine and UNIMPLEMENTED flag on serial reuse after crash", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-server-restart-avd-"));
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });
    try {
      await withServer(
        async (captured) => {
          const customPng = solidPng(24, 18, [11, 22, 33]);
          expect((await postImage(captured, Uint8Array.from(customPng))).status).toBe(200);
          const oldEngine = registry.get(SERIAL)!;
          expect(oldEngine).toBeDefined();
          registry.markUnimplemented(SERIAL);

          const restartRes = await request(captured, "/api/avds/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ avd: "Pixel_8", camera: true, select: false }),
          });
          expect(restartRes.status).toBe(200);
          expect(oldEngine.isDisposed()).toBe(true);
          expect(registry.get(SERIAL)).toBeUndefined();
          expect(registry.isUnimplemented(SERIAL)).toBe(false);
          expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

          const imgRes = await request(captured, "/api/camera/image?facing=back");
          expect(imgRes.status).toBe(200);
          expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(
            Uint8Array.from(placeholderCameraImage().png),
          );
        },
        {
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry,
          startEmulator: async ({ camera }) => {
            if (camera) {
              await prepareEnvironmentCameraLaunch(SERIAL, avdDir);
            }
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
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("server shutdown closes runtime camera resources without deleting active files and reattach recovers the upload", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-server-shutdown-avd-"));
    let grpcClosed = 0;
    const reloads: string[] = [];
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
      const customPng = solidPng(40, 30, [55, 66, 77]);
      const registry1 = makeRegistry();
      let uploadedPath = "";
      let engine1: ReturnType<typeof registry1.get>;

      // Server 1 attaches to running emulator, uploads a PNG, and shuts down.
      await withServer(
        async (captured) => {
          const postRes = await postImage(captured, Uint8Array.from(customPng));
          expect(postRes.status).toBe(200);
          engine1 = registry1.get(SERIAL);
          expect(engine1).toBeDefined();
          uploadedPath = engine1!.getStoredImagePath()!;
          expect(await Bun.file(uploadedPath).exists()).toBe(true);
        },
        {
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry1,
        },
      );

      // Shutdown closed runtime resources (engine + gRPC client) but preserved the running emulator's files.
      expect(engine1!.isDisposed()).toBe(true);
      expect(grpcClosed).toBe(1);
      expect(await Bun.file(uploadedPath).exists()).toBe(true);
      expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

      // Server 2 reattaches to the same running emulator and recovers the upload.
      const registry2 = makeRegistry();
      try {
        await withServer(
          async (captured) => {
            const status = parseCameraStatusResponse(
              await (await request(captured, "/api/camera")).json(),
            ).camera;
            expect(status.feeds.find((feed) => feed.facing === "back")).toMatchObject({
              present: true,
              placeholder: false,
              width: 40,
              height: 30,
            });
            const imgRes = await request(captured, "/api/camera/image?facing=back");
            expect(imgRes.status).toBe(200);
            expect(new Uint8Array(await imgRes.arrayBuffer())).toEqual(Uint8Array.from(customPng));

            // DELETE on the reattached server reloads back to placeholder and removes the recovered PNG.
            const delRes = await request(captured, "/api/camera/image?facing=back", {
              method: "DELETE",
            });
            expect(delRes.status).toBe(200);
            expect(reloads.at(-1)).toContain(cameraPlaceholderPath(SERIAL, root));
            expect(await Bun.file(uploadedPath).exists()).toBe(false);
          },
          {
            readCameraMode: async () => "environment",
            readEmulatorVersion: async () => [37, 2, 13],
            cameraRegistry: registry2,
          },
        );
      } finally {
        await registry2.disposeAll();
      }
    } finally {
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("POST and DELETE /api/camera/image reject superseded sessions when a device switch happens during an uncached mode lookup", async () => {
    const OTHER_SERIAL = "emulator-5556";

    // Test both imagefile and environment modes for both POST and DELETE.
    for (const mode of ["imagefile", "environment"] as const) {
      const initialPng = solidPng(24, 24, [1, 2, 3]);
      const replacementPng = solidPng(32, 32, [9, 8, 7]);

      // --- DELETE with delayed uncached lookup ---
      {
        let releaseLookup!: () => void;
        let lookupStarted!: () => void;
        const lookupStartedPromise = new Promise<void>((resolve) => {
          lookupStarted = resolve;
        });
        const reloads: string[] = [];
        const registry = createCameraEngineRegistry({
          feedRoot: () => root,
          readModeDetailed: async () => {
            lookupStarted();
            await new Promise<void>((resolve) => {
              releaseLookup = resolve;
            });
            return { mode, authoritative: true };
          },
          isVersionSupported: async () => true,
          openGrpcClient: async () => ({
            reloadEnvironment: async (config) => {
              reloads.push(config);
              return true;
            },
            close: () => {},
          }),
        });

        let seededPath: string;
        if (mode === "imagefile") {
          await Bun.write(cameraFeedPath(SERIAL, "back"), initialPng);
          seededPath = cameraFeedPath(SERIAL, "back");
        } else {
          await Bun.write(cameraPlaceholderPath(SERIAL, root), placeholderCameraImage().png);
          seededPath = join(root, `${SERIAL}-image-1-seeded01.png`);
          await Bun.write(seededPath, initialPng);
        }

        try {
          await withServer(
            async (captured) => {
              const deletePromise = request(captured, "/api/camera/image?facing=back", {
                method: "DELETE",
              });
              await lookupStartedPromise;

              const switchRes = await request(captured, "/api/devices/select", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ serial: OTHER_SERIAL }),
              });
              expect(switchRes.status).toBe(200);

              releaseLookup();
              const deleteRes = await deletePromise;
              expect(deleteRes.status).toBe(409);
              expect(await deleteRes.json()).toMatchObject({ ok: false, code: "session_changed" });
              expect(reloads).toEqual([]);
              expect(new Uint8Array(await Bun.file(seededPath).arrayBuffer())).toEqual(
                Uint8Array.from(initialPng),
              );
            },
            {
              listDevices: async () => [
                { serial: SERIAL, state: "device" },
                { serial: OTHER_SERIAL, state: "device" },
              ],
              readEmulatorVersion: async () => [37, 2, 13],
              cameraRegistry: registry,
            },
          );
        } finally {
          await registry.disposeAll();
          await rm(cameraFeedPath(SERIAL, "back"), { force: true });
          await rm(seededPath, { force: true });
        }
      }

      // --- POST with delayed uncached lookup ---
      {
        let releaseLookup!: () => void;
        let lookupStarted!: () => void;
        const lookupStartedPromise = new Promise<void>((resolve) => {
          lookupStarted = resolve;
        });
        const reloads: string[] = [];
        const registry = createCameraEngineRegistry({
          feedRoot: () => root,
          readModeDetailed: async () => {
            lookupStarted();
            await new Promise<void>((resolve) => {
              releaseLookup = resolve;
            });
            return { mode, authoritative: true };
          },
          isVersionSupported: async () => true,
          openGrpcClient: async () => ({
            reloadEnvironment: async (config) => {
              reloads.push(config);
              return true;
            },
            close: () => {},
          }),
        });

        let seededPath: string;
        if (mode === "imagefile") {
          await Bun.write(cameraFeedPath(SERIAL, "back"), initialPng);
          seededPath = cameraFeedPath(SERIAL, "back");
        } else {
          await Bun.write(cameraPlaceholderPath(SERIAL, root), placeholderCameraImage().png);
          seededPath = join(root, `${SERIAL}-image-1-seeded02.png`);
          await Bun.write(seededPath, initialPng);
        }

        try {
          await withServer(
            async (captured) => {
              const postPromise = postImage(captured, Uint8Array.from(replacementPng));
              await lookupStartedPromise;

              const switchRes = await request(captured, "/api/devices/select", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ serial: OTHER_SERIAL }),
              });
              expect(switchRes.status).toBe(200);

              releaseLookup();
              const postRes = await postPromise;
              expect(postRes.status).toBe(409);
              expect(await postRes.json()).toMatchObject({ ok: false, code: "session_changed" });
              expect(reloads).toEqual([]);
              expect(new Uint8Array(await Bun.file(seededPath).arrayBuffer())).toEqual(
                Uint8Array.from(initialPng),
              );
            },
            {
              listDevices: async () => [
                { serial: SERIAL, state: "device" },
                { serial: OTHER_SERIAL, state: "device" },
              ],
              readEmulatorVersion: async () => [37, 2, 13],
              cameraRegistry: registry,
            },
          );
        } finally {
          await registry.disposeAll();
          await rm(cameraFeedPath(SERIAL, "back"), { force: true });
          await rm(seededPath, { force: true });
        }
      }
    }
  });

  test("queued environment-mode POST and DELETE reject at the commit point if the session switches while waiting", async () => {
    const OTHER_SERIAL = "emulator-5556";
    const firstPng = solidPng(20, 20, [10, 20, 30]);
    const queuedPng = solidPng(36, 36, [90, 80, 70]);

    let firstReloadStarted!: () => void;
    const firstReloadStartedPromise = new Promise<void>((resolve) => {
      firstReloadStarted = resolve;
    });
    let releaseFirstReload!: () => void;
    const reloads: string[] = [];
    let readModeCalls = 0;
    let resolveThirdReadMode!: () => void;
    const thirdReadModePromise = new Promise<void>((resolve) => {
      resolveThirdReadMode = resolve;
    });

    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          reloads.push(config);
          if (reloads.length === 1) {
            firstReloadStarted();
            await new Promise<void>((resolve) => {
              releaseFirstReload = resolve;
            });
          }
          return true;
        },
        close: () => {},
      }),
    });

    try {
      await Bun.write(cameraPlaceholderPath(SERIAL, root), placeholderCameraImage().png);
      await withServer(
        async (captured) => {
          // 1. Start an in-flight POST that blocks on gRPC reload.
          const firstPost = postImage(captured, Uint8Array.from(firstPng));
          await firstReloadStartedPromise;

          // 2. Queue both a POST and a DELETE behind it on the same session.
          const queuedPost = postImage(captured, Uint8Array.from(queuedPng));
          const queuedDelete = request(captured, "/api/camera/image?facing=back", {
            method: "DELETE",
          });
          // Wait deterministically for both queued requests to pass mode lookup and enter the queue.
          await thirdReadModePromise;
          await new Promise((resolve) => setImmediate(resolve));

          // 3. Switch sessions while both queued mutations are waiting behind the in-flight reload.
          const switchRes = await request(captured, "/api/devices/select", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ serial: OTHER_SERIAL }),
          });
          expect(switchRes.status).toBe(200);

          // 4. Release the first reload. The queued POST and DELETE must fail at their commit point.
          releaseFirstReload();
          const [res1, res2, res3] = await Promise.all([firstPost, queuedPost, queuedDelete]);
          expect(res1.status).toBe(200);
          expect(res2.status).toBe(409);
          expect(await res2.json()).toMatchObject({ ok: false, code: "session_changed" });
          expect(res3.status).toBe(409);
          expect(await res3.json()).toMatchObject({ ok: false, code: "session_changed" });

          // Only the first reload ever ran, and no orphan image from the rejected queued POST remains.
          expect(reloads).toHaveLength(1);
          const remainingImages = (await readdir(root)).filter((name) =>
            name.startsWith(`${SERIAL}-image-`),
          );
          expect(remainingImages).toHaveLength(1);
          expect(
            new Uint8Array(await Bun.file(join(root, remainingImages[0]!)).arrayBuffer()),
          ).toEqual(Uint8Array.from(firstPng));
        },
        {
          listDevices: async () => [
            { serial: SERIAL, state: "device" },
            { serial: OTHER_SERIAL, state: "device" },
          ],
          readCameraMode: async () => {
            readModeCalls += 1;
            if (readModeCalls === 3) {
              queueMicrotask(() => resolveThirdReadMode());
            }
            return "environment";
          },
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry,
        },
      );
    } finally {
      await registry.disposeAll();
    }
  });

  test("POST /api/avds/start disposes owned launch camera files on switchSession failure, POST /api/avds/stop preserves files if killEmulator rejects, and startup failure disposes cameraRegistry", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-server-abort-avd-"));
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });
    try {
      // 1. Owned launch aborted when switchSession fails -> placeholder file is cleaned up and registry cleared.
      let stopCalled = 0;
      await withServer(
        async (captured) => {
          const res = await request(captured, "/api/avds/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ avd: "Pixel_8", camera: true, select: true }),
          });
          expect(res.status).toBe(400);
          expect(stopCalled).toBe(1);
          expect(registry.hasState("emulator-5558")).toBe(false);
          expect(await Bun.file(cameraPlaceholderPath("emulator-5558", root)).exists()).toBe(false);

          // 2. POST /api/avds/stop preserves files if killEmulator rejects.
          const uploaded = await postImage(captured, Uint8Array.from(solidPng(16, 16, [1, 2, 3])));
          expect(uploaded.status).toBe(200);
          const storedPath = registry.get(SERIAL)!.getStoredImagePath()!;
          expect(await Bun.file(storedPath).exists()).toBe(true);

          const stopRes = await request(captured, "/api/avds/stop", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ serial: SERIAL }),
          });
          expect(stopRes.status).toBe(400);
          expect(await Bun.file(storedPath).exists()).toBe(true);
        },
        {
          listDevices: async () => [{ serial: SERIAL, state: "device" }],
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry,
          openSession: async (options) => {
            if (options.serial === "emulator-5558") throw new Error("session open failed");
            return fakeSession(options.serial);
          },
          startEmulator: async ({ camera }) => {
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

      // 3. Startup failure disposes cameraRegistry.
      const startupRegistry = createCameraEngineRegistry({
        feedRoot: () => root,
        readMode: async () => "environment",
      });
      startupRegistry.setMode(SERIAL, "environment");
      await expect(
        startServer(
          { serial: SERIAL, port: 3300 },
          {
            openSession: async (options) => fakeSession(options.serial),
            serve: (() => {
              throw new Error("EADDRINUSE");
            }) as unknown as typeof Bun.serve,
            cameraRegistry: startupRegistry,
          },
        ),
      ).rejects.toThrow("EADDRINUSE");
      expect(startupRegistry.hasState(SERIAL)).toBe(false);
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });

  test("POST /api/avds/stop disposes camera files without waiting for slow microphone teardown and preserves a replacement start's placeholder", async () => {
    const avdDir = await mkdtemp(join(tmpdir(), "serve-emu-server-stop-race-avd-"));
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

    try {
      await withServer(
        async (captured) => {
          expect(
            (await postImage(captured, Uint8Array.from(solidPng(16, 16, [4, 5, 6])))).status,
          ).toBe(200);
          const oldEngine = registry.get(SERIAL)!;
          expect(oldEngine).toBeDefined();

          const stopPromise = request(captured, "/api/avds/stop", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ serial: SERIAL }),
          });
          await micDisposeEnteredPromise;

          const startRes = await request(captured, "/api/avds/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ avd: "Pixel_8", camera: true, select: false }),
          });
          expect(startRes.status).toBe(200);
          expect(oldEngine.isDisposed()).toBe(true);
          expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);

          releaseMicDispose();
          expect((await stopPromise).status).toBe(200);
          expect(await Bun.file(cameraPlaceholderPath(SERIAL, root)).exists()).toBe(true);
        },
        {
          listDevices: async () => [{ serial: SERIAL, state: "device" }],
          readCameraMode: async () => "environment",
          readEmulatorVersion: async () => [37, 2, 13],
          cameraRegistry: registry,
          micInjectors,
          stopEmulator: async () => {},
          startEmulator: async ({ camera }) => {
            if (camera) {
              await prepareEnvironmentCameraLaunch(SERIAL, avdDir, registry);
            }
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
    } finally {
      await registry.disposeAll();
      await rm(avdDir, { recursive: true, force: true });
    }
  });
});
