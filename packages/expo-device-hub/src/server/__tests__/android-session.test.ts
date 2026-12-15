import { afterEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createRouter,
} from "../../../../serve-emu/packages/serve-emu/src/middleware.ts";
import { ScreenRecording } from "../../../../serve-emu/packages/serve-emu/src/screen-recording.ts";
import {
  encodeAimVideoPackets,
  startAimProducer,
  startAimSessionWithoutDevice,
} from "../../../../serve-emu/packages/serve-emu/tests/fixtures/aim-producer.ts";
import { readNoOrientation } from "../../../../serve-emu/packages/serve-emu/tests/fixtures/orientation.ts";

import { AndroidSession } from "../android-session";
import type { StandaloneServeEmuOptions } from "../serve-emu-options";
import type { HubDevice } from "../devices";

const device: HubDevice = {
  id: "emulator-5554",
  name: "Pixel",
  version: "Android 16",
  platform: "android",
  booted: true,
  physical: false,
  supported: true,
  model: "pixel_9",
  deviceModel: null,
};
// Discovery lists an AIM guest as a physical device, with the adb serial of its forwarded port.
const aimDevice: HubDevice = {
  ...device,
  id: "127.0.0.1:5555",
  name: "Example device",
  physical: true,
  model: null,
};
const directories: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];

async function setup(
  devices: readonly HubDevice[] = [device],
  aimVideo?: StandaloneServeEmuOptions["aimVideo"],
) {
  const directory = await mkdtemp(join(tmpdir(), "android-session-test-"));
  directories.push(directory);
  const result = {
    udid: device.id,
    deviceName: device.name,
    runtimeDisplayName: device.version,
    directory: join(directory, "recording"),
  };
  const router = {
    startScreenRecording: mock(async () => {}),
    finishScreenRecording: mock(async () => result),
    stopAll: mock(async () => {}),
  };
  const session = new AndroidSession(
    router,
    async () => ({ devices: [...devices], error: null }),
    aimVideo,
  );
  return { directory, result, router, session };
}

/** A listening Unix socket, as the AIM compositor has at its video path. */
async function listenAt(socketPath: string) {
  const server = createServer((socket) => socket.destroy());
  server.listen(socketPath);
  await once(server, "listening");
  cleanups.push(() => new Promise((done) => server.close(done)));
}

function aimRecordingSession(socketPath: string) {
  const aimVideo = { serial: aimDevice.id, socketPath };
  const router = createRouter(
    { streamMode: "aim", aimVideo },
    {
      listDevices: async () => [{ serial: aimDevice.id, state: "device" }],
      createApp: (options) =>
        createApp(options, {
          readOrientation: readNoOrientation,
          startSession: startAimSessionWithoutDevice,
        }),
    },
  );
  const session = new AndroidSession(
    router,
    async () => ({ devices: [aimDevice], error: null }),
    aimVideo,
  );
  cleanups.push(() => session.shutdown());
  return { session, router };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Android session ownership", () => {
  test("publishes a recording finalized after an unexpected capture interruption", async () => {
    const { directory, result, router, session } = await setup();
    let time = 10_000_000n;
    const recorder = await ScreenRecording.create({
      ...result,
      clock: { monotonicUs: () => time, epochMs: () => 1_800_000_000_000 },
      createWriter: async ({ path }) => {
        await writeFile(path, "captured-footage");
        return { add: async () => {}, finish: async () => {}, cancel: async () => {} };
      },
    });
    router.finishScreenRecording.mockImplementation(() => recorder.finish());
    await session.startRecording(directory);
    recorder.accept(
      {
        type: "frame",
        pts: time,
        data: Buffer.from(
          "000000016742c01fd9005005bb0110000003001000000303c0f18324800000000168cb83cb200000000165888421",
          "hex",
        ),
        isKey: true,
        isConfig: false,
      },
      { width: 1280, height: 720 },
      "capture-recording",
    );
    await recorder.ready;
    time += 1_000_000n;
    await recorder.endWithCaptureInterruption();
    expect(await session.finishRecording()).toEqual({ recorded: true });
    expect(JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"))).toEqual([
      result,
    ]);
    expect(
      JSON.parse(await readFile(join(result.directory, "session.json"), "utf8")),
    ).toMatchObject({
      status: "complete",
      stopReason: "capture-interrupted",
      recording: "recording.mp4",
      frames: 1,
    });
    expect(await readFile(join(result.directory, "recording.mp4"), "utf8")).toBe(
      "captured-footage",
    );
    await session.shutdown();
    expect(router.finishScreenRecording).toHaveBeenCalledTimes(1);
  });

  test("publishes once before stopping capture; repeated finish and shutdown share tasks", async () => {
    const { directory, result, router, session } = await setup();
    await session.startRecording(directory);
    expect(JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"))).toEqual([]);
    router.stopAll.mockImplementation(async () => {
      expect(JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"))).toEqual([
        result,
      ]);
    });
    const finishing = session.finishRecording();
    expect(session.finishRecording()).toBe(finishing);
    const shutdown = session.shutdown();
    expect(session.shutdown()).toBe(shutdown);
    expect(await finishing).toEqual({ recorded: true });
    await shutdown;
    expect(router.finishScreenRecording).toHaveBeenCalledTimes(1);
    expect(router.stopAll).toHaveBeenCalledTimes(1);
    await expect(session.startRecording(directory)).rejects.toThrow("must start once");
  });

  test("passes the limits and the recording's encode settings to the router", async () => {
    const { directory, router, session } = await setup();
    await session.startRecording(directory, {
      maxDurationMs: 1_000,
      encoding: { maxSize: 1280, fps: 30, bitRate: 4_000_000 },
    });
    expect(router.startScreenRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        maxDurationMs: 1_000,
        encoding: { maxSize: 1280, fps: 30, bitRate: 4_000_000 },
        udid: device.id,
      }),
    );
  });

  test("shutdown waits for recording startup before publishing", async () => {
    const { directory, router, session } = await setup();
    const ready = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    router.startScreenRecording.mockImplementation(async () => {
      started.resolve();
      await ready.promise;
    });
    const starting = session.startRecording(directory);
    await started.promise;
    const shutdown = session.shutdown();
    expect(router.finishScreenRecording).not.toHaveBeenCalled();
    expect(router.stopAll).not.toHaveBeenCalled();
    ready.resolve();
    await Promise.all([starting, shutdown]);
    expect(router.finishScreenRecording).toHaveBeenCalledTimes(1);
    expect(router.stopAll).toHaveBeenCalledTimes(1);
  });

  test("failed startup still stops the router and never publishes a stale result", async () => {
    const { directory, router, session } = await setup();
    await writeFile(join(directory, "recordings.json"), '["previous-session"]');
    await expect(session.startRecording(directory)).rejects.toThrow("EEXIST");
    await expect(session.shutdown()).rejects.toThrow("EEXIST");
    expect(router.startScreenRecording).not.toHaveBeenCalled();
    expect(router.stopAll).toHaveBeenCalledTimes(1);
    expect(await readFile(join(directory, "recordings.json"), "utf8")).toBe('["previous-session"]');
  });

  test("finalization failure still stops capture exactly once", async () => {
    const { directory, router, session } = await setup();
    await session.startRecording(directory);
    router.finishScreenRecording.mockRejectedValue(new Error("mux failure"));
    await expect(session.shutdown()).rejects.toThrow("mux failure");
    await expect(session.shutdown()).rejects.toThrow("mux failure");
    expect(router.stopAll).toHaveBeenCalledTimes(1);
    expect(await readFile(join(directory, "recordings.json"), "utf8")).toBe("[]");
  });

  test.each([
    { devices: [] },
    { devices: [device, { ...device, id: "emulator-5556" }] },
    { devices: [{ ...device, physical: true }] },
  ])("starts without recording for unsupported device counts: %j", async ({ devices }) => {
    const { directory, router, session } = await setup(devices);
    const start = await session.startRecording(directory);
    expect(start).toEqual({
      started: false,
      reason: expect.stringContaining("exactly one booted emulator"),
    });
    expect(router.startScreenRecording).not.toHaveBeenCalled();
    expect(await readFile(join(directory, "recordings.json"), "utf8")).toBe("[]");
    expect(await session.finishRecording()).toEqual({
      recorded: false,
      reason: expect.stringContaining("exactly one booted emulator"),
    });
    await session.shutdown();
    expect(router.finishScreenRecording).not.toHaveBeenCalled();
    expect(router.stopAll).toHaveBeenCalledTimes(1);
    expect(await readFile(join(directory, "recordings.json"), "utf8")).toBe("[]");
  });

  test("a loopback serial alone does not qualify a physical device for recording", async () => {
    const unbound = await setup([aimDevice]);
    expect(await unbound.session.startRecording(unbound.directory)).toEqual({
      started: false,
      reason: expect.stringContaining("exactly one booted emulator; found 0"),
    });
    expect(unbound.router.startScreenRecording).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === "win32")(
    "records the bound AIM device that discovery lists as physical",
    async () => {
      const socketDirectory = await mkdtemp(join(tmpdir(), "aim-"));
      directories.push(socketDirectory);
      const socketPath = join(socketDirectory, "video");
      await listenAt(socketPath);
      const { directory, result, router, session } = await setup([aimDevice], {
        serial: aimDevice.id,
        socketPath,
      });
      expect(await session.startRecording(directory)).toEqual({ started: true });
      // The router streams the compositor socket only for this exact serial.
      expect(router.startScreenRecording).toHaveBeenCalledWith(
        expect.objectContaining({
          udid: aimDevice.id,
          deviceName: aimDevice.name,
          runtimeDisplayName: aimDevice.version,
        }),
      );
      expect(await session.finishRecording()).toEqual({ recorded: true });
      expect(JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"))).toEqual([
        result,
      ]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a refused AIM subscription leaves the Hub running and the recording list empty",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "aim-"));
      directories.push(root);
      const socketPath = join(root, "video");
      await listenAt(socketPath);
      const { session, router } = aimRecordingSession(socketPath);
      const reason = expect.stringContaining("AIM recording could not start");
      expect(await session.startRecording(root)).toEqual({ started: false, reason });
      expect(await session.finishRecording()).toEqual({ recorded: false, reason });
      expect(await readFile(join(root, "recordings.json"), "utf8")).toBe("[]");
      expect(await router.resolveSerial(aimDevice.id)).toBe(aimDevice.id);
    },
  );

  test("normal emulator recording errors still reject startup", async () => {
    const { directory, router, session } = await setup();
    router.startScreenRecording.mockRejectedValue(new Error("capture failed"));
    await expect(session.startRecording(directory)).rejects.toThrow("capture failed");
  });

  const aimSkips: {
    name: string;
    devices: HubDevice[];
    socket: "listening" | "missing" | "file";
    reason: string;
  }[] = [
    { name: "no device", devices: [], socket: "listening", reason: "found 0" },
    {
      name: "the AIM device is not booted",
      devices: [{ ...aimDevice, booted: false }],
      socket: "listening",
      reason: "found 0",
    },
    {
      name: "a phone with another serial",
      devices: [{ ...aimDevice, id: "example-device" }],
      socket: "listening",
      reason: "found 0",
    },
    {
      name: "the AIM device and a booted emulator",
      devices: [aimDevice, device],
      socket: "listening",
      reason: "found 2",
    },
    {
      name: "the AIM serial listed twice",
      devices: [aimDevice, aimDevice],
      socket: "listening",
      reason: "found 2",
    },
    {
      name: "only an emulator with another serial",
      devices: [device],
      socket: "listening",
      reason: "another serial",
    },
    {
      name: "the video socket is missing",
      devices: [aimDevice],
      socket: "missing",
      reason: "AIM video socket",
    },
    {
      name: "the video path is a regular file",
      devices: [aimDevice],
      socket: "file",
      reason: "AIM video socket",
    },
  ];
  test.skipIf(process.platform === "win32").each(aimSkips)(
    "with an AIM binding, starts without recording: $name",
    async ({ devices, socket, reason }) => {
      const socketDirectory = await mkdtemp(join(tmpdir(), "aim-"));
      directories.push(socketDirectory);
      const socketPath = join(socketDirectory, "video");
      if (socket === "listening") await listenAt(socketPath);
      if (socket === "file") await writeFile(socketPath, "");
      const { directory, router, session } = await setup(devices, {
        serial: aimDevice.id,
        socketPath,
      });
      expect(await session.startRecording(directory)).toEqual({
        started: false,
        reason: expect.stringContaining(reason),
      });
      expect(router.startScreenRecording).not.toHaveBeenCalled();
      expect(await session.finishRecording()).toEqual({
        recorded: false,
        reason: expect.stringContaining(reason),
      });
      await session.shutdown();
      expect(router.finishScreenRecording).not.toHaveBeenCalled();
      expect(router.stopAll).toHaveBeenCalledTimes(1);
      expect(await readFile(join(directory, "recordings.json"), "utf8")).toBe("[]");
    },
  );

  // The serve-emu router, its AIM subscription and the MP4 writer are the production code. Only
  // the producer socket and the scrcpy control transport are test doubles.
  test.skipIf(process.platform === "win32" || !Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "publishes a playable recording of the AIM device without a viewer",
    async () => {
      const socketDirectory = await mkdtemp(join(tmpdir(), "aim-"));
      const directory = await mkdtemp(join(tmpdir(), "android-session-test-"));
      directories.push(socketDirectory, directory);
      const socketPath = join(socketDirectory, "video");
      const producer = await startAimProducer(socketPath, encodeAimVideoPackets());
      cleanups.push(() => producer.close());
      const { session, router } = aimRecordingSession(socketPath);

      expect(await session.startRecording(directory)).toEqual({ started: true });
      expect(producer.subscriptions).toHaveLength(1);
      expect(JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"))).toEqual([]);
      // The producer sends 20 frames and then nothing, as for a screen that stays the same.
      const status = async () =>
        (
          (await (
            await router.handleRequest(new Request(`http://hub.test/api?device=${aimDevice.id}`))
          ).json()) as { screenRecording: { status: string; frames?: number } | null }
        ).screenRecording;
      for (let tries = 0; tries < 200 && (await status())?.frames !== 20; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await status()).toMatchObject({ status: "recording", frames: 20 });

      expect(await session.finishRecording()).toEqual({ recorded: true });
      const recordings = JSON.parse(await readFile(join(directory, "recordings.json"), "utf8"));
      expect(recordings).toEqual([
        expect.objectContaining({
          udid: aimDevice.id,
          deviceName: aimDevice.name,
          runtimeDisplayName: aimDevice.version,
        }),
      ]);
      const recorded: string = recordings[0].directory;
      expect(recorded.startsWith(`${directory}/`)).toBe(true);
      expect(JSON.parse(await readFile(join(recorded, "session.json"), "utf8"))).toMatchObject({
        status: "complete",
        recording: "recording.mp4",
        frames: 20,
      });
      const mp4 = join(recorded, "recording.mp4");
      expect(
        execFileSync(
          "ffprobe",
          ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", mp4],
          { encoding: "utf8" },
        ).trim(),
      ).toBe("h264,128,96");
      // Every frame decodes, so the file plays.
      expect(
        execFileSync("ffmpeg", ["-v", "error", "-i", mp4, "-f", "framecrc", "-"], {
          encoding: "utf8",
        })
          .split("\n")
          .filter((line) => /^0,/.test(line)),
      ).toHaveLength(20);
    },
  );

  test("a host without recording can shut down but cannot start recording afterward", async () => {
    const { directory, session } = await setup();
    expect(await session.finishRecording()).toEqual({
      recorded: false,
      reason: "Android recording was not requested.",
    });
    await session.shutdown();
    await expect(session.startRecording(directory)).rejects.toThrow("must start once");
  });
});
