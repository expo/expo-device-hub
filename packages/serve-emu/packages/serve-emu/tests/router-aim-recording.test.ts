import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createApp, createRouter, type AppOptions } from "../src/middleware.ts";
import {
  AIM_FIXTURE_SIZE,
  encodeAimVideoPackets,
  startAimProducer,
  startAimSessionWithoutDevice,
} from "./fixtures/aim-producer.ts";
import { readNoOrientation } from "./fixtures/orientation.ts";

const AIM_SERIAL = "127.0.0.1:5555";
const OTHER_SERIAL = "example-device";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "aim-rec-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, "video");
  const producer = await startAimProducer(socketPath, encodeAimVideoPackets());
  cleanups.push(() => producer.close());
  const created: AppOptions[] = [];
  const control = new EventEmitter();
  let time = 0n;
  const router = createRouter(
    {
      streamMode: "aim",
      aimVideo: { serial: AIM_SERIAL, socketPath },
      maxSize: 960,
      maxFps: 60,
      bitRate: 6_000_000,
    },
    {
      listDevices: async () => [
        { serial: AIM_SERIAL, state: "device" },
        { serial: OTHER_SERIAL, state: "device" },
      ],
      createApp: (options) => {
        created.push(options);
        return createApp(options, {
          readOrientation: readNoOrientation,
          startSession: (options) => startAimSessionWithoutDevice(options, control),
        });
      },
    },
  );
  cleanups.push(() => router.stopAll());
  return {
    root,
    control,
    producer,
    created,
    router,
    recording: (udid: string) => ({
      directory: join(root, "session"),
      udid,
      deviceName: "Example device",
      runtimeDisplayName: "Android 16",
      clock: { monotonicUs: () => time, epochMs: () => 1_800_000_000_000 },
    }),
    advance(us: bigint) {
      time += us;
    },
  };
}

async function waitForFrames(recorder: NonNullable<AppOptions["screenRecording"]>, frames: number) {
  for (let tries = 0; tries < 200; tries++) {
    const status = recorder.snapshot();
    if (status.status === "recording" && status.frames === frames) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(recorder.snapshot()).toMatchObject({ status: "recording", frames });
}

const probe = (entries: string, file: string) =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", entries, "-of", "csv=p=0", file], {
    encoding: "utf8",
  }).trim();

describe.skipIf(process.platform === "win32" || !Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "recording of the AIM compositor video",
  () => {
    test("records the bound serial without a viewer; a screen that stays the same extends the last frame", async () => {
      const { root, producer, created, router, recording, advance } = await setup();
      await router.startScreenRecording(recording(AIM_SERIAL));

      // The recording, not a viewer, started the capture, on the socket bound to this serial.
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ serial: AIM_SERIAL, streamMode: "aim" });
      expect(producer.subscriptions.map((bytes) => bytes.toString("hex"))).toEqual([
        "41494d5600000001000003c00000003c005b8d80",
      ]);
      const recorder = created[0]!.screenRecording!;
      expect(recorder.independent).toBe(false);
      // The producer sent two seconds of video and then nothing, as for a screen that stays the same.
      await waitForFrames(recorder, 20);

      advance(6_000_000n);
      const result = await router.finishScreenRecording();
      const directory = join(root, "session");
      expect(result).toMatchObject({ udid: AIM_SERIAL, directory });
      expect(JSON.parse(await readFile(join(directory, "session.json"), "utf8"))).toMatchObject({
        status: "complete",
        recording: "recording.mp4",
        frames: 20,
      });
      const mp4 = join(directory, "recording.mp4");
      expect(probe("stream=codec_name,width,height", mp4)).toBe(
        `h264,${AIM_FIXTURE_SIZE.width},${AIM_FIXTURE_SIZE.height}`,
      );
      // The host clock's first timestamp becomes time zero, and the last frame lasts until the stop.
      const packetTimes = probe("packet=pts_time", mp4).split("\n").map(Number);
      expect(packetTimes).toHaveLength(20);
      expect(packetTimes[0]).toBe(0);
      expect(packetTimes[19]).toBeCloseTo(1.9, 3);
      expect(Number(probe("format=duration", mp4))).toBe(6);
      // Every frame decodes, so the file plays.
      expect(
        execFileSync("ffmpeg", ["-v", "error", "-i", mp4, "-f", "framecrc", "-"], {
          encoding: "utf8",
        })
          .split("\n")
          .filter((line) => /^0,/.test(line)),
      ).toHaveLength(20);
    });

    test("a clean control EOF after startup keeps recording moving video without a viewer", async () => {
      const { root, control, producer, created, router, recording, advance } = await setup();
      await router.startScreenRecording(recording(AIM_SERIAL));
      const recorder = created[0]!.screenRecording!;
      await waitForFrames(recorder, 20);
      advance(2_000_000n);

      control.emit("end");
      control.emit("close", false);
      producer.send(encodeAimVideoPackets({ firstPtsUs: 86_402_000_000n }));
      await waitForFrames(recorder, 40);
      advance(2_000_000n);
      await router.finishScreenRecording();

      expect(producer.subscriptions).toHaveLength(1);
      const mp4 = join(root, "session", "recording.mp4");
      const times = probe("packet=pts_time", mp4).split("\n").map(Number);
      expect(times).toHaveLength(40);
      expect(times[39]).toBeCloseTo(3.9, 3);
    });

    test("never takes the AIM socket for another serial", async () => {
      const { producer, created, router, recording } = await setup();
      // The fixture's session refuses a serial without the binding, as `startEmuSession` does.
      await expect(router.startScreenRecording(recording(OTHER_SERIAL))).rejects.toThrow(
        `no AIM video socket is bound to ${OTHER_SERIAL}`,
      );
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ serial: OTHER_SERIAL, streamMode: "scrcpy" });
      expect(producer.subscriptions).toEqual([]);
    });
  },
);
