import { describe, expect, test } from "bun:test";
import { ControlInputQueue } from "../src/control-input-queue.ts";
import { createApp, createRouter } from "../src/middleware.ts";
import { startServer } from "../src/server.ts";
import type { EmuSession, StartEmuSessionOptions } from "../src/stream-session.ts";
import { readNoOrientation } from "./fixtures/orientation.ts";

const serial = "emulator-5554";

async function start(
  entry: "middleware" | "standalone",
  open: (options: StartEmuSessionOptions) => Promise<EmuSession>,
) {
  const options = { serial, maxSize: 960, maxFps: 30, bitRate: 4_000_000 };
  if (entry === "middleware") {
    const router = createRouter(options, {
      listDevices: async () => [{ serial, state: "device" }],
      createApp: (opts) =>
        createApp(opts, { startSession: open, readOrientation: readNoOrientation }),
    });
    return { request: router.handleRequest, stop: router.stopAll };
  }
  const { server, stop } = await startServer(
    { ...options, port: 0 },
    { openSession: open, readOrientation: readNoOrientation },
  );
  return { request: (req: Request) => server.fetch(req), stop };
}

function request(path: string, method = "GET", data?: object) {
  return new Request(new URL(path, "http://localhost"), {
    method,
    headers: { "content-type": "application/json" },
    body: data && JSON.stringify(data),
  });
}

function sources() {
  const opens: StartEmuSessionOptions[] = [];
  const keys: string[] = [];
  async function open(options: StartEmuSessionOptions): Promise<EmuSession> {
    opens.push(options);
    if (options.bitRate === 2_000_000) throw new Error("encoder rejected bitrate");
    // The embedded provider opens under a supported selector. Its session reports
    // the actual capture and control transports, which can differ from those keys.
    const provider = options.mode === "scrcpy" ? "embedded" : "native";
    const control = new ControlInputQueue({
      dispatcher: {
        async dispatchGesture() {
          keys.push(provider);
        },
        async resetVideo() {},
      },
    });
    const ended = Promise.withResolvers<null>();
    return {
      serial,
      mode: "grpc-screenshot",
      inputSource: "grpc",
      meta: { deviceName: provider, codecId: "h264", width: 360, height: 640 },
      controls: control,
      onFatal: () => () => {},
      readFrame: () => ended.promise,
      async close() {
        control.close();
        ended.resolve(null);
      },
    };
  }
  return { opens, keys, open };
}

describe.each(["middleware", "standalone"] as const)("%s producer restart", (entry) => {
  test("reuses the producer's startup selection for every setting and its rollback", async () => {
    const { opens, keys, open } = sources();
    const app = await start(entry, open);
    const patch = (data: object) => app.request(request("/api/stream-settings", "PATCH", data));
    try {
      await app.request(request("/api/stream-mode"));
      for (const change of [{ maxDimension: 720 }, { h264Fps: 24 }, { h264Bitrate: 3_000_000 }]) {
        expect((await patch(change)).status).toBe(200);
        expect(opens.at(-1)).toMatchObject({ mode: "scrcpy", inputSource: "scrcpy" });
      }
      expect((await patch({ h264Bitrate: 2_000_000 })).status).toBe(500);
      expect(opens.map(({ mode, inputSource }) => [mode, inputSource])).toEqual(
        Array.from({ length: entry === "middleware" ? 6 : 5 }, () => ["scrcpy", "scrcpy"]),
      );
      const health = await app.request(request("/health"));
      expect(await health.json()).toMatchObject({
        device: "embedded",
        streamMode: "grpc-screenshot",
        inputSource: "grpc",
        encoderSettings: { maxDimension: 720, h264Fps: 24, h264Bitrate: 3_000_000 },
      });
      expect((await app.request(request("/api/key", "POST", { key: "back" }))).status).toBe(200);
      expect(keys).toEqual(["embedded"]);
    } finally {
      await app.stop();
    }
  });

  test("an explicit source switch becomes the selection for the next restart", async () => {
    const { opens, keys, open } = sources();
    let available = false;
    const app = await start(entry, async (options) => {
      if (options.mode === "grpc-screenshot" && !available) throw new Error("source unavailable");
      return open(options);
    });
    try {
      // The requested source has the same reported transports as the embedded provider.
      await app.request(request("/api/stream-mode"));
      const switchSource = () =>
        app.request(
          request("/api/stream-mode", "PUT", {
            mode: "grpc-screenshot",
            inputSource: "grpc",
          }),
        );
      expect((await switchSource()).status).toBe(503);
      expect((await app.request(request("/api/key", "POST", { key: "back" }))).status).toBe(200);
      expect(keys).toEqual(["embedded"]);

      available = true;
      expect((await switchSource()).status).toBe(200);
      expect(
        (await app.request(request("/api/stream-settings", "PATCH", { h264Fps: 24 }))).status,
      ).toBe(200);
      expect(opens.at(-1)).toMatchObject({
        mode: "grpc-screenshot",
        inputSource: "grpc",
        maxFps: 24,
      });
      expect((await app.request(request("/api/key", "POST", { key: "back" }))).status).toBe(200);
      expect(keys).toEqual(["embedded", "native"]);
    } finally {
      await app.stop();
    }
  });
});
