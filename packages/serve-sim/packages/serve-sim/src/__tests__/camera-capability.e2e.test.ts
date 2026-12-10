import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { readCameraStatus } from "../capabilities/camera/helper";
import { cameraCapability, shmNameForUdid } from "../capabilities/camera";
import {
  applyDefaultCapabilities,
  clearLaunchState,
  armCapabilityLoader,
  isCapabilityEnabled,
  releaseCapabilityOwnership,
  removeCapabilityLoaderSync,
} from "../capabilities/runtime/manager";
import { clearRegisteredCapabilities, registerCapability } from "../capabilities";
import {
  writeCameraFrame,
  closeCameraFrameStreams,
  claimCameraFrameStream,
} from "../capabilities/camera/frames";
import { e2eDevice, readInsert, requireE2E } from "./e2e-preconditions";
import { useTempStateDir, writeBmp } from "./helpers";

const PKG_DIR = join(import.meta.dir, "../..");
const CLI = join(PKG_DIR, "dist/serve-sim.js");
const FIXTURE = join(PKG_DIR, "dist/capability-loader/ServeSimLaunchFixture.app");
const HELPER = join(PKG_DIR, "dist/simcam/serve-sim-camera-helper");
const APP = "dev.expo.serve-sim.launch-fixture";
const SECOND_APP = "dev.expo.serve-sim.camera-second";
// The fixture opens a camera session only when asked, as an app with a camera screen does.
const CAMERA = "-ServeSimFixtureCamera";
const udid = e2eDevice();
const ready = udid !== null && existsSync(CLI) && existsSync(FIXTURE);
const scratch = mkdtempSync(join(tmpdir(), "serve-sim-camera-lifecycle-"));
// The loader env and the helper's shm name are still per simulator: pin a free device.
const stateDir = useTempStateDir();
requireE2E("camera lifecycle", ready);

// `env` reaches a launched app: simctl passes each SIMCTL_CHILD_ variable without its prefix.
function simctl(args: string[], env: Record<string, string> = {}): string {
  return execFileSync("xcrun", ["simctl", ...args], {
    env: { ...process.env, ...env },
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
}
function cli(args: string[]): string {
  // Bun's execFileSync ignores later process.env changes.
  return execFileSync("node", [CLI, "camera", ...args, "-d", udid!, "--quiet"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env: process.env,
  });
}
// get_app_container blocks for ~0.5s, and waitFor calls lines() twice per poll.
const containers = new Map<string, string>();
function lines(app: string, kind: string): string[] {
  let container = containers.get(app);
  if (!container) {
    container = simctl(["get_app_container", udid!, app, "data"]).trim();
    containers.set(app, container);
  }
  const path = join(container, "Documents/launches.tsv");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((line) => line.startsWith(`${kind}\t`));
}
async function waitFor(check: () => boolean, failureDetails?: () => string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check() && Date.now() < deadline) await Bun.sleep(100);
  const passed = check();
  expect(passed, passed ? undefined : failureDetails?.()).toBe(true);
}
function springboardPid(): string {
  const entry = simctl(["spawn", udid!, "launchctl", "list"])
    .split("\n")
    .find((line) => line.endsWith("\tcom.apple.SpringBoard"));
  const pid = entry?.split("\t")[0] ?? "";
  expect(pid).toMatch(/^\d+$/);
  return pid;
}
function image(name: string, red: number, blue: number, width = 4, height = 4): string {
  return writeBmp(join(scratch, name), width, height, () => [red, 0, blue]);
}
const red = image("red.bmp", 255, 0);
const blue = image("blue.bmp", 0, 255);
const landscapeRed = image("landscape-red.bmp", 255, 0, 16, 9);
// Red, green / blue, white quadrants, so a frame shows which way it is turned.
const quad = writeBmp(join(scratch, "quadrants.bmp"), 64, 64, (x, y) =>
  y < 32 ? (x < 32 ? [255, 0, 0] : [0, 255, 0]) : x < 32 ? [0, 0, 255] : [255, 255, 255],
);
// The same quadrants in a 16:9 source, so a portrait frame must crop it to fill.
const wideQuad = writeBmp(join(scratch, "wide-quadrants.bmp"), 64, 36, (x, y) =>
  y < 18 ? (x < 32 ? [255, 0, 0] : [0, 255, 0]) : x < 32 ? [0, 0, 255] : [255, 255, 255],
);
// Quadrant colors (top-left, top-right, bottom-left, bottom-right) after a clockwise turn.
const TURNED: Record<number, string> = {
  0: "R,G,B,W",
  90: "B,R,W,G",
  180: "W,B,G,R",
  270: "G,W,R,B",
};

beforeAll(async () => {
  if (!ready) return;
  cli(["disable"]);
  removeCapabilityLoaderSync(udid!);
  clearLaunchState(udid!);
  const second = join(scratch, "Second.app");
  cpSync(FIXTURE, second, { recursive: true });
  execFileSync("plutil", [
    "-replace",
    "CFBundleIdentifier",
    "-string",
    SECOND_APP,
    join(second, "Info.plist"),
  ]);
  execFileSync("codesign", ["--force", "--sign", "-", second], { stdio: "ignore" });
  for (const [app, bundle] of [
    [APP, FIXTURE],
    [SECOND_APP, second],
  ]) {
    try {
      simctl(["uninstall", udid!, app!]);
    } catch {}
    simctl(["install", udid!, bundle!]);
  }
  await armCapabilityLoader(udid!);
}, 120_000);

afterAll(() => {
  try {
    if (ready) {
      try {
        cli(["disable"]);
      } finally {
        removeCapabilityLoaderSync(udid!);
        clearLaunchState(udid!);
      }
      for (const app of [APP, SECOND_APP]) {
        try {
          simctl(["uninstall", udid!, app]);
        } catch {}
      }
      expect(readInsert(udid!)).toBe("");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    stateDir.restore();
  }
}, 120_000);

describe.skipIf(!ready)("device-wide camera lifecycle", () => {
  test("enable from the home screen leaves SpringBoard and permissions alone", async () => {
    const pid = springboardPid();
    cli(["enable", "--file", red]);
    await Bun.sleep(1000);
    expect(springboardPid()).toBe(pid);
    expect(isCapabilityEnabled(udid!, "camera")).toBe(true);
    cli(["disable"]);
    expect(readInsert(udid!)).toContain("libServeSimCapabilityLoader.dylib");
  }, 30_000);

  test("discovery keeps the cameras through disable and enable, and honors filters", async () => {
    type Device = { id: string | null; type: string | null; position: number; video: boolean };
    type Snapshot = { connected: boolean } & Record<string, Device[] | Device | boolean | null>;
    const wide = "AVCaptureDeviceTypeBuiltInWideAngleCamera";
    const snapshots = () =>
      lines(APP, "discovery")
        .slice(before)
        .map((line) => JSON.parse(line.split("\t")[2]!) as Snapshot);
    cli(["disable"]);
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    const before = lines(APP, "discovery").length;
    try {
      simctl(["launch", udid!, APP, "-ServeSimFixtureCameraDiscovery"]);
      await waitFor(() => snapshots().length > 0);
      // No session armed the camera before this launch, so the app starts with the stock simulator's devices.
      const native = snapshots().at(-1)!;
      expect(native.connected).toBe(false);
      const starts = lines(APP, "start");
      cli(["enable", "--file", red]);
      await waitFor(() => snapshots().at(-1)?.connected === true);
      const present = snapshots().at(-1)!;
      for (const name of [
        "external",
        "triple",
        "audio",
        "microphone",
        "defaultExternal",
        "defaultTriple",
        "defaultAudio",
      ]) {
        expect(present[name]).toEqual(native[name]);
      }
      for (const [name, positions] of [
        ["mixed", [1, 2]],
        ["copied", [1, 2]],
        ["front", [2]],
        ["back", [1]],
      ] as const) {
        const original = native[name] as Device[];
        const devices = present[name] as Device[];
        for (const device of original) expect(devices).toContainEqual(device);
        const added = devices.filter((device) => !original.some(({ id }) => device.id === id));
        expect(added.map(({ position }) => position).sort()).toEqual([...positions]);
        for (const device of added) expect(device).toMatchObject({ type: wide, video: true });
      }
      expect(present.defaultBack).toMatchObject({ type: wide, position: 1, video: true });
      expect(present.defaultFront).toMatchObject({ type: wide, position: 2, video: true });
      expect(lines(APP, "discovery-retained").at(-1)).toEndWith("\tconnected");
      // A phone's cameras stay listed while no feed is available.
      const count = snapshots().length;
      cli(["disable"]);
      await Bun.sleep(1000);
      expect(snapshots().length).toBe(count);
      cli(["enable", "--file", blue]);
      await Bun.sleep(1000);
      expect(snapshots().at(-1)).toEqual(present);
      expect(lines(APP, "start")).toEqual(starts);
    } finally {
      cli(["disable"]);
      try {
        simctl(["terminate", udid!, APP]);
      } catch {}
    }
  }, 90_000);

  test("a session arms the camera, so an app that opens it at launch follows a later enable", async () => {
    cli(["disable"]);
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    registerCapability(cameraCapability);
    try {
      expect(await applyDefaultCapabilities(udid!, null)).toContain("camera");
      const frames = lines(APP, "frame").length;
      simctl(["launch", udid!, APP, CAMERA]);
      // The placeholder feed reaches the camera the app opened at launch.
      await waitFor(() => lines(APP, "frame").length > frames);
      expect(lines(APP, "camera").at(-1)).toEndWith("Simulated Camera Back (serve-sim)");
      const starts = lines(APP, "start");
      const red0 = lines(APP, "frame").length;
      cli(["enable", "--file", red]);
      await waitFor(
        () => lines(APP, "frame").length > red0 && lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );
      // The session keeps the camera, so disable only stops the feed.
      const interrupted = lines(APP, "interrupted").length;
      cli(["disable"]);
      expect(isCapabilityEnabled(udid!, "camera")).toBe(true);
      await waitFor(() => lines(APP, "interrupted").length > interrupted);
      const blue0 = lines(APP, "frame").length;
      cli(["enable", "--file", blue]);
      await waitFor(
        () => lines(APP, "frame").length > blue0 && lines(APP, "frame").at(-1)!.endsWith("0,0,255"),
      );
      expect(lines(APP, "start")).toEqual(starts);
    } finally {
      await releaseCapabilityOwnership(udid!, "camera", process.pid);
      clearRegisteredCapabilities();
      cli(["disable"]);
      try {
        simctl(["terminate", udid!, APP]);
      } catch {}
    }
  }, 90_000);

  test("two running apps keep their cameras through disable and follow a new image without relaunching", async () => {
    for (const app of [APP, SECOND_APP]) {
      simctl(["launch", udid!, app, CAMERA]);
      await waitFor(() => lines(app, "camera").some((line) => line.endsWith("no device")));
    }
    const starts = [APP, SECOND_APP].map((app) => lines(app, "start"));
    const permissions = [APP, SECOND_APP].map((app) => lines(app, "permission")[0]!.split("\t")[2]);
    const springboard = springboardPid();
    const ended = [APP, SECOND_APP].map((app) => lines(app, "interruption-ended").length);
    for (const [source, expected] of [
      [red, "255,0,0"],
      [blue, "0,0,255"],
      [red, "255,0,0"],
    ]) {
      const before = [APP, SECOND_APP].map((app) => lines(app, "frame").length);
      cli(["enable", "--file", source!]);
      for (const [i, app] of [APP, SECOND_APP].entries()) {
        simctl(["launch", udid!, app, CAMERA]);
        await waitFor(
          () =>
            lines(app, "frame").length > before[i]! &&
            lines(app, "frame").at(-1)!.endsWith(expected!),
        );
        expect(lines(app, "frame").at(-1)).toEndWith(expected!);
        expect(lines(app, "start")).toEqual(starts[i]!);
      }
      const interrupted = [APP, SECOND_APP].map((app) => lines(app, "interrupted").length);
      cli(["disable"]);
      for (const [i, app] of [APP, SECOND_APP].entries()) {
        simctl(["launch", udid!, app, CAMERA]);
        await waitFor(() => lines(app, "interrupted").length > interrupted[i]!);
        // Reason 3 is AVCaptureSessionInterruptionReasonVideoDeviceInUseByAnotherClient.
        expect(lines(app, "interrupted").at(-1)).toEndWith(
          `reason=3 running=1 interrupted=1 connected=1 legacy=1 fakes=2 permission=${permissions[i]}`,
        );
        expect(lines(app, "disconnected")).toEqual([]);
        expect(lines(app, "start")).toEqual(starts[i]!);
        const samples = lines(app, "sample").length;
        await Bun.sleep(400);
        expect(lines(app, "sample").length).toBe(samples);
      }
      expect(springboardPid()).toBe(springboard);
      expect(readInsert(udid!)).toContain("libServeSimCapabilityLoader.dylib");
    }
    // The second and third enables end the interruptions that the first two disables started.
    for (const [i, app] of [APP, SECOND_APP].entries()) {
      expect(lines(app, "interruption-ended").length).toBe(ended[i]! + 2);
    }
  }, 180_000);
  test("a session started before the fake camera connects announces one start and one stop once it joins", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["disable"]);
    const started = lines(APP, "native-first-started").length;
    const before = lines(APP, "native-first").length;
    simctl(["launch", udid!, APP, "-ServeSimFixtureNativeFirst"]);
    await waitFor(() => lines(APP, "native-first-started").length > started);
    cli(["enable", "--file", red]);
    await waitFor(() => lines(APP, "native-first").length > before);
    expect(lines(APP, "native-first").at(-1)).toEndWith(
      "via=connect starts=1 stops=1 kvo=2 running=0",
    );
    cli(["disable"]);
  }, 60_000);
  test("an app leaves a helper that died unreaped and follows its replacement", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    const enabled = cli(["enable", "--file", red]).match(/helper pid: (\d+)|"helperPid":(\d+)/);
    expect(enabled).not.toBeNull();
    simctl(["launch", udid!, APP, CAMERA]);
    await waitFor(() => lines(APP, "frame").at(-1)?.endsWith("255,0,0") ?? false);
    const first = Number(enabled![1] ?? enabled![2]);
    process.kill(first, "SIGTERM");
    // A helper that exits after its replacement starts unlinks the replacement's shm name.
    await waitFor(() => {
      try {
        process.kill(first, 0);
        return false;
      } catch {
        return true;
      }
    });
    // sleep never reaps, so the helper it inherits stays a zombie after it dies.
    const parent = spawn(
      "/bin/sh",
      [
        "-c",
        '"$0" --shm "$1" --socket "$2" --source image --arg "$3" >/dev/null 2>&1 & echo $!; exec sleep 120',
        HELPER,
        shmNameForUdid(udid!),
        join(scratch, "unreaped.sock"),
        blue,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let pid = 0;
    try {
      pid = Number(
        await new Promise<string>((resolve) =>
          parent.stdout!.once("data", (d) => resolve(String(d).split("\n")[0]!)),
        ),
      );
      await waitFor(() => lines(APP, "frame").at(-1)!.endsWith("0,0,255"));
      const interrupted = lines(APP, "interrupted").length;
      process.kill(pid, "SIGKILL");
      await waitFor(() => lines(APP, "interrupted").length > interrupted);
      cli(["enable", "--file", red]);
      await waitFor(() => lines(APP, "frame").at(-1)!.endsWith("255,0,0"));
    } finally {
      // SIGKILL, so a helper left running by a failed run cannot unlink another helper's shm.
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      parent.kill();
      cli(["disable"]);
    }
  }, 90_000);
  test("an output added before the camera connects gets frames and interruptions once the camera joins", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["disable"]);
    try {
      const started = lines(APP, "native-first-started").length;
      const frames = lines(APP, "frame").length;
      simctl(["launch", udid!, APP, "-ServeSimFixtureNativeFirst", "-ServeSimFixtureEarlyOutput"]);
      await waitFor(() => lines(APP, "native-first-started").length > started);
      cli(["enable", "--file", red]);
      await waitFor(
        () =>
          lines(APP, "frame").length > frames && lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );
      // The session never called startRunning after the camera joined, but it still hears the feed stop.
      const interrupted = lines(APP, "native-first-interrupted").length;
      cli(["disable"]);
      await waitFor(() => lines(APP, "native-first-interrupted").length > interrupted);
      // Reason 3 is AVCaptureSessionInterruptionReasonVideoDeviceInUseByAnotherClient.
      expect(lines(APP, "native-first-interrupted").at(-1)).toEndWith(
        "reason=3 running=1 interrupted=1",
      );
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a preview layer moved off the camera session stops showing its frames", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "preview-contents").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureMovePreview"]);
      await waitFor(() => lines(APP, "preview-contents").length > before);
      expect(lines(APP, "preview-contents").at(-1)).toEndWith("\tnil");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("samples queued before a session stops are not delivered after it", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "stop-drained").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureStopWithQueuedSamples"]);
      await waitFor(() => lines(APP, "stop-drained").length > before);
      expect(lines(APP, "stop-drained").at(-1)).toEndWith("\t0");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a session without an input does not get fake motion", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "motion-available").length;
      simctl(["launch", udid!, APP, "-ServeSimFixtureOutputOnly"]);
      await waitFor(() => lines(APP, "motion-available").length > before);
      expect(lines(APP, "motion-available").at(-1)).toEndWith("\tinjected=1 available=0");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("adding a real audio input to a fake camera session does not crash", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const beforeMic = lines(APP, "mic-input").length;
      const beforeFrames = lines(APP, "frame").length;
      // Without a grant, iOS shows a microphone prompt that outlives the app and the suite,
      // and later suites on this simulator can no longer make their app key.
      simctl(["privacy", udid!, "grant", "microphone", APP]);
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureAddMicInput"]);
      await waitFor(
        () =>
          lines(APP, "mic-input").length > beforeMic &&
          lines(APP, "frame").length > beforeFrames &&
          lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a session enabling the camera without a source keeps the current feed", async () => {
    try {
      cli(["enable", "--file", red]);
      await cameraCapability.setEnabled({
        udid: udid!,
        bundleId: null,
        options: {},
        enabled: true,
      });
      expect((await readCameraStatus(udid!)).source).toBe("image");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a session enabling the camera without a source after a failed switch keeps the restored feed", async () => {
    try {
      cli(["enable", "--file", red]);
      expect(() => cli(["switch", "webcam", "serve-sim-missing-camera"])).toThrow();
      expect((await readCameraStatus(udid!)).source).toBe("image");
      await cameraCapability.setEnabled({
        udid: udid!,
        bundleId: null,
        options: {},
        enabled: true,
      });
      expect((await readCameraStatus(udid!)).source).toBe("image");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("enabling an audio-only video on a fresh helper fails with the source error", async () => {
    cli(["disable"]);
    const wav = join(scratch, "silence.wav");
    const audioOnly = join(scratch, "audio-only.mp4");
    // 0.1 s of 16-bit mono silence, converted to an MP4 with only an AAC track.
    const pcm = Buffer.alloc(1600);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(8000, 24);
    header.writeUInt32LE(16000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    writeFileSync(wav, Buffer.concat([header, pcm]));
    execFileSync("afconvert", ["-f", "mp4f", "-d", "aac", wav, audioOnly]);
    type Failure = { status?: number; stdout?: string; stderr?: string };
    const failure = ((): Failure | null => {
      try {
        cli(["enable", "--file", audioOnly]);
        return null;
      } catch (error) {
        return error as Failure;
      }
    })();
    try {
      expect(failure?.status).toBe(1);
      expect(String(failure?.stderr)).toContain("no video track");
      // --quiet keeps stdout free of a result that names the failed source.
      expect(String(failure?.stdout ?? "")).toBe("");
      expect((await readCameraStatus(udid!)).alive).toBe(false);
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a legacy bundle-id argument enables the camera", () => {
    try {
      cli(["dev.example.legacy", "--file", red]);
      expect(isCapabilityEnabled(udid!, "camera")).toBe(true);
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a legacy bundle-id argument with --webcam fails and enables nothing", () => {
    cli(["disable"]);
    expect(() => cli(["dev.example.legacy", "--webcam"])).toThrow();
    expect(isCapabilityEnabled(udid!, "camera")).toBe(false);
  }, 60_000);
  test("an unknown word or a bare file name does not enable the camera", () => {
    cli(["disable"]);
    expect(() => cli(["enabel", "--file", red])).toThrow();
    expect(() => cli(["red.png"])).toThrow();
    expect(isCapabilityEnabled(udid!, "camera")).toBe(false);
  }, 60_000);
  test("the preview fits the frame the way the app's videoGravity asks", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "gravity").length;
      const pixels = lines(APP, "preview-pixels").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureGravityAspect"]);
      await waitFor(() => lines(APP, "gravity").length > before);
      expect(lines(APP, "gravity").at(-1)).toEndWith("\tresizeAspect");
      // The frame is wider than the portrait layer, so an aspect fit leaves the top empty.
      await waitFor(() => lines(APP, "preview-pixels").length > pixels);
      expect(lines(APP, "preview-pixels").at(-1)).toEndWith("\tcenter=255,0,0,255 top=0,0,0,0");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("the preview follows a videoGravity change after the camera connects", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "gravity").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureGravityChange"]);
      await waitFor(() => lines(APP, "gravity").length > before + 1);
      expect(lines(APP, "gravity").at(-1)).toEndWith("\tresize");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a landscape image fills the portrait frame with no padding", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", landscapeRed]);
    try {
      const before = lines(APP, "fit").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureLandscapeFit"]);
      await waitFor(() => lines(APP, "fit").length > before);
      expect(lines(APP, "size").at(-1)).toEndWith("\t720x1280");
      expect(lines(APP, "frame").at(-1)).toEndWith("\t255,0,0");
      expect(lines(APP, "edge").at(-1)).toEndWith("\t255,0,0,255");
      expect(lines(APP, "fit").at(-1)).toEndWith("\t255,0,0,255|255,0,0,255");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("each connection gets the frame turned from the upright pose by its angle", async () => {
    cli(["enable", "--file", quad]);
    try {
      for (const [angle, expected] of [
        [undefined, "720x1280 R,G,B,W"],
        [0, `1280x720 ${TURNED[270]}`],
        [180, `1280x720 ${TURNED[90]}`],
        [270, `720x1280 ${TURNED[180]}`],
      ] as const) {
        try {
          simctl(["terminate", udid!, APP]);
        } catch {}
        const before = lines(APP, "quad").length;
        const args = angle === undefined ? [] : ["-ServeSimFixtureAngle", String(angle)];
        simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureQuad", ...args]);
        await waitFor(() => lines(APP, "quad").length > before);
        expect(lines(APP, "quad").at(-1)).toEndWith(`\t${expected}`);
      }
    } finally {
      cli(["disable"]);
    }
  }, 90_000);
  test("rotating the simulator turns the scene in a running app's frames", async () => {
    const { NativeHid, Orientation } = await import("../native");
    const hid = new NativeHid(udid!);
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", quad]);
    try {
      const quads = () => lines(APP, "quad").map((line) => line.split("\t")[2]);
      const before = quads().length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureQuad"]);
      await waitFor(() => quads().slice(before).includes("720x1280 R,G,B,W"));
      // serve-sim's landscapeRight is UIDeviceOrientationLandscapeLeft, home on the right: the 0 degree
      // pose, so the portrait connection is a quarter turn clockwise past it.
      for (const [pose, turn] of [
        [Orientation.landscapeRight, 90],
        [Orientation.portraitUpsideDown, 180],
        [Orientation.landscapeLeft, 270],
      ] as const) {
        expect(await hid.orientation(pose)).toBe(true);
        await waitFor(() => quads().at(-1) === `720x1280 ${TURNED[turn]}`);
      }
      expect(await hid.orientation(Orientation.portrait)).toBe(true);
      await waitFor(() => quads().at(-1) === "720x1280 R,G,B,W");
    } finally {
      await hid.orientation(Orientation.portrait);
      cli(["disable"]);
    }
  }, 90_000);
  test("the preview follows its own connection angle", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", quad]);
    try {
      const before = lines(APP, "preview-quad").length;
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureGravityAspect",
        "-ServeSimFixturePreviewAngle",
        "0",
      ]);
      await waitFor(() => lines(APP, "preview-quad").length > before);
      expect(lines(APP, "preview-quad").at(-1)).toEndWith(`\t1280x720 ${TURNED[270]}`);
      expect(lines(APP, "preview-connection").at(-1)).toEndWith("\tlayer");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("AVCaptureDeviceRotationCoordinator reports portrait 90° and keeps the preview upright", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", quad]);
    try {
      const beforeCoord = lines(APP, "rotation-coord").length;
      const beforePreview = lines(APP, "preview-quad").length;
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureGravityAspect",
        "-ServeSimFixtureRotationCoordinator",
      ]);
      await waitFor(
        () =>
          lines(APP, "rotation-coord").length > beforeCoord &&
          lines(APP, "preview-quad").length > beforePreview,
      );
      expect(lines(APP, "rotation-coord").at(-1)).toEndWith("\tpreview=90 capture=90");
      expect(lines(APP, "preview-quad").at(-1)).toEndWith("\t720x1280 R,G,B,W");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a photo follows its connection angle", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", quad]);
    try {
      const before = lines(APP, "photo").length;
      const quads = lines(APP, "photo-quad").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixturePhoto", "-ServeSimFixtureAngle", "0"]);
      await waitFor(() => lines(APP, "photo-quad").length > quads);
      expect(
        lines(APP, "photo")
          .slice(before)
          .find((line) => line.includes("\tprocessed ")),
      ).toEndWith("\tprocessed 1280x720");
      expect(lines(APP, "photo-raw").at(-1)).toEndWith("\t1280x720");
      expect(lines(APP, "photo-quad").at(-1)).toEndWith(`\t${TURNED[270]}`);
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("a movie stores sensor pixels and a track transform for its connection angle", async () => {
    cli(["enable", "--file", quad]);
    try {
      // The mirrored front camera shows the frame at its angle, flipped left to right.
      for (const [angle, front, shown] of [
        [90, false, "720x1280 R,G,B,W"],
        [0, false, `1280x720 ${TURNED[270]}`],
        [90, true, "720x1280 G,R,W,B"],
      ] as const) {
        cli(["mirror", front ? "on" : "auto"]);
        try {
          simctl(["terminate", udid!, APP]);
        } catch {}
        const before = {
          movie: lines(APP, "movie").length,
          quad: lines(APP, "movie-quad").length,
        };
        simctl([
          "launch",
          udid!,
          APP,
          CAMERA,
          "-ServeSimFixtureMovie",
          "-ServeSimFixtureAngle",
          String(angle),
          ...(front ? ["-ServeSimFixtureCameraFront"] : []),
        ]);
        await waitFor(() =>
          lines(APP, "movie")
            .slice(before.movie)
            .some((line) => line.includes("\tfinished ")),
        );
        expect(lines(APP, "movie").slice(before.movie)).toEqual([
          expect.stringMatching(/\trecording=1$/),
          expect.stringMatching(/\tstarted$/),
          expect.stringMatching(/\tfinished ok=1 error=0$/),
        ]);
        await waitFor(() => lines(APP, "movie-quad").length > before.quad);
        // Like a phone, the track keeps the sensor's landscape pixels and its transform turns them.
        expect(lines(APP, "movie-raw").at(-1)).toEndWith("\t1280x720");
        expect(lines(APP, "movie-duration").at(-1)).toEndWith("\tlong");
        expect(lines(APP, "movie-quad").at(-1)).toEndWith(`\t${shown}`);
      }
    } finally {
      cli(["mirror", "auto"]);
      cli(["disable"]);
    }
  }, 90_000);
  // A paused recording still ends when the session stops or the feed goes away, as on a phone.
  for (const [mode, interrupt] of [
    ["pause", "the feed is disabled"],
    ["pause-stop", "the session stops"],
  ] as const) {
    test(`a paused movie finishes with an interruption when ${interrupt}`, async () => {
      try {
        simctl(["terminate", udid!, APP]);
      } catch {}
      cli(["enable", "--file", red]);
      const before = { movie: lines(APP, "movie").length, raw: lines(APP, "movie-raw").length };
      try {
        simctl([
          "launch",
          udid!,
          APP,
          CAMERA,
          "-ServeSimFixtureMovie",
          "-ServeSimFixtureMovieMode",
          mode,
        ]);
        await waitFor(() =>
          lines(APP, "movie")
            .slice(before.movie)
            .some((line) => line.endsWith("\tpaused")),
        );
        if (mode === "pause") cli(["disable"]);
        await waitFor(() =>
          lines(APP, "movie")
            .slice(before.movie)
            .some((line) => line.includes("\tfinished ")),
        );
      } finally {
        cli(["disable"]);
      }
      expect(lines(APP, "movie").slice(before.movie)).toEqual([
        expect.stringMatching(/\trecording=1$/),
        expect.stringMatching(/\tstarted$/),
        expect.stringMatching(/\tpaused$/),
        expect.stringMatching(/\tfinished ok=1 error=-11818$/),
      ]);
      await waitFor(() => lines(APP, "movie-raw").length > before.raw);
      expect(lines(APP, "movie-raw").at(-1)).toEndWith("\t1280x720");
    }, 60_000);
  }
  test("a movie finishes when the app releases its session without stopping the recording", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    const before = { movie: lines(APP, "movie").length, raw: lines(APP, "movie-raw").length };
    try {
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureMovie",
        "-ServeSimFixtureMovieMode",
        "release",
      ]);
      await waitFor(() =>
        lines(APP, "movie")
          .slice(before.movie)
          .some((line) => line.includes("\tfinished ")),
      );
      expect(lines(APP, "movie").slice(before.movie)).toEqual([
        expect.stringMatching(/\trecording=1$/),
        expect.stringMatching(/\tstarted$/),
        expect.stringMatching(/\treleased$/),
        expect.stringMatching(/\tfinished ok=1 error=-11818$/),
      ]);
      await waitFor(() => lines(APP, "movie-raw").length > before.raw);
      expect(lines(APP, "movie-raw").at(-1)).toEndWith("\t1280x720");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  // Launches the fixture with a movie mode and waits until `done` holds for the records since then.
  // Returns a reader for the details of one kind of record since the launch.
  async function recordMovie(
    mode: string,
    done: (since: (kind: string) => string[]) => boolean,
    extra: string[] = [],
    source = red,
    env: Record<string, string> = {},
  ) {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", source]);
    const kinds = [
      "movie",
      "movie-raw",
      "movie-size",
      "movie-switch",
      "movie-frames",
      "movie-previous",
    ];
    const before = new Map(kinds.map((kind) => [kind, lines(APP, kind).length]));
    const since = (kind: string) =>
      lines(APP, kind)
        .slice(before.get(kind))
        .map((line) => line.split("\t")[2]!);
    try {
      simctl(
        [
          "launch",
          udid!,
          APP,
          CAMERA,
          "-ServeSimFixtureMovie",
          ...(mode ? ["-ServeSimFixtureMovieMode", mode] : []),
          ...extra,
        ],
        env,
      );
      await waitFor(
        () => done(since),
        () =>
          JSON.stringify({
            mode,
            events: Object.fromEntries(kinds.map((kind) => [kind, since(kind)])),
          }),
      );
    } finally {
      cli(["disable"]);
    }
    return since;
  }
  test("a recording to a new URL finishes the current movie and records the next one", async () => {
    const since = await recordMovie("switch", (s) => s("movie-raw").length === 2);
    const movie = since("movie");
    // AVFoundation finishes the first file before it starts the second, but the two recordings
    // report on their own queues.
    expect(movie.slice(0, 2)).toEqual(["recording=1", "A started"]);
    expect(movie.slice(2, 4).sort()).toEqual(["A finished ok=1 error=0", "B started"]);
    expect(movie.slice(4)).toEqual(["B finished ok=1 error=0"]);
    expect(since("movie-switch")).toEqual([
      expect.stringMatching(/^recording=1 url=new duration=0\.0 /),
    ]);
    expect(since("movie-raw").sort()).toEqual(["A 1280x720", "B 1280x720"]);
    // The first file is a complete movie before the second recording starts.
    expect(since("movie-previous")).toEqual(["closed"]);
  }, 60_000);
  test("a recording to a new URL starts only after the current file is closed", async () => {
    // Holds each file open for a second before the writer closes it, as a slow close would.
    const since = await recordMovie("switch", (s) => s("movie-raw").length === 2, [], red, {
      SIMCTL_CHILD_SIMCAM_TEST_MOVIE_FINISH_DELAY_MS: "1000",
    });
    expect(since("movie-previous")).toEqual(["closed"]);
    expect(since("movie-raw").sort()).toEqual(["A 1280x720", "B 1280x720"]);
  }, 60_000);
  for (const [mode, target] of [
    ["switch-same", "the URL already in use"],
    ["switch-existing", "a file that exists"],
  ] as const) {
    test(`a recording to ${target} fails and the current movie still finishes`, async () => {
      const since = await recordMovie(
        mode,
        (s) => s("movie-raw").length === 1 && s("movie").some((l) => l.startsWith("B finished")),
      );
      const movie = since("movie");
      expect(movie.slice(0, 2)).toEqual(["recording=1", "A started"]);
      expect(movie.slice(2).sort()).toEqual([
        "A finished ok=1 error=0",
        "B finished ok=0 error=-11823",
      ]);
      expect(since("movie-raw")).toEqual(["A 1280x720"]);
    }, 60_000);
  }
  test("a movie finishes with an interruption when the app removes its camera input", async () => {
    // Without a grant, iOS shows a microphone prompt that outlives the app and the suite.
    simctl(["privacy", udid!, "grant", "microphone", APP]);
    const since = await recordMovie(
      "remove-camera",
      (s) => s("movie-raw").length === 1 || s("movie").some((l) => l.includes("ok=0")),
      ["-ServeSimFixtureAddMicInput"],
    );
    // The session keeps running for the microphone, but the movie has no camera.
    expect(since("movie")).toEqual([
      "recording=1",
      "started",
      "removed camera inputs=1 running=1",
      "finished ok=1 error=-11818",
    ]);
    expect(since("movie-raw")).toEqual(["1280x720"]);
  }, 60_000);
  test("a movie keeps recording when the app swaps cameras in one configuration", async () => {
    // The fixture waits half a second between the remove and the add, then records 1.5 s more.
    const since = await recordMovie(
      "swap-camera",
      (s) => s("movie-frames").length === 1 || s("movie").some((l) => l.includes("ok=0")),
    );
    expect(since("movie")).toEqual([
      "recording=1",
      "started",
      // 2 == AVCaptureDevicePositionFront
      "swapped camera pos=2 inputs=1 running=1",
      "finished ok=1 error=0",
    ]);
    // The movie covers the time after the swap, not only the half second before it.
    const seconds = Number(since("movie-frames")[0]!.split(" ")[1]);
    expect(seconds).toBeGreaterThan(1.5);
  }, 60_000);
  test("a movie output added before the camera records the simulated camera", async () => {
    simctl(["privacy", udid!, "grant", "microphone", APP]);
    const before = lines(APP, "mic-input").length;
    // The fixture stops the recording after one second.
    const since = await recordMovie(
      "",
      (s) => s("movie-raw").length === 1 || s("movie").some((l) => l.includes("ok=0")),
      ["-ServeSimFixtureMovieCameraLast"],
    );
    expect(lines(APP, "mic-input").slice(before).at(-1)).toEndWith("\tadded");
    expect(since("movie")).toEqual(["recording=1", "started", "finished ok=1 error=0"]);
    expect(since("movie-raw")).toEqual(["1280x720"]);
  }, 60_000);
  test("a movie larger than its file size cap does not report success", async () => {
    // Noise does not compress, so the writer buffers a lot of data between two size checks.
    const noise = writeBmp(join(scratch, "noise.bmp"), 1280, 720, () => [
      Math.floor(Math.random() * 256),
      Math.floor(Math.random() * 256),
      Math.floor(Math.random() * 256),
    ]);
    const cap = 1_000_000;
    const since = await recordMovie(
      "cap",
      (s) => s("movie-size").length === 1,
      ["-ServeSimFixtureMovieMaxSize", String(cap)],
      noise,
    );
    const size = Number(since("movie-size")[0]);
    const [finished] = since("movie").filter((line) => line.startsWith("finished "));
    expect(finished).toMatch(/ error=-11811$/);
    // expo-camera resolves the recording on the success flag, so a file over the cap is a failure.
    if (size > cap) expect(finished).toBe("finished ok=0 error=-11811");
    else expect(finished).toBe("finished ok=1 error=-11811");
  }, 60_000);
  test("a still image switched during a recording reaches both the preview and the movie", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    const before = {
      movie: lines(APP, "movie").length,
      end: lines(APP, "movie-end").length,
      preview: lines(APP, "preview-pixels").length,
    };
    try {
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureMovie",
        "-ServeSimFixtureMovieMode",
        "hold",
      ]);
      await waitFor(() =>
        lines(APP, "movie")
          .slice(before.movie)
          .some((line) => line.endsWith("\tstarted")),
      );
      await Bun.sleep(500);
      // The helper publishes a still image once, so the recording must not take that frame from
      // the preview.
      cli(["switch", "file", blue]);
      await Bun.sleep(1500);
      simctl(["spawn", udid!, "notifyutil", "-p", "dev.expo.serve-sim.fixture.stop-movie"]);
      await waitFor(() => lines(APP, "movie-end").length > before.end);
    } finally {
      cli(["disable"]);
    }
    expect(lines(APP, "movie").slice(before.movie).at(-1)).toMatch(/\tfinished ok=1 error=0$/);
    expect(lines(APP, "preview-pixels").slice(before.preview).at(-1)).toMatch(
      /\tcenter=0,0,255,255 /,
    );
    expect(lines(APP, "frame").at(-1)).toEndWith("\t0,0,255");
    expect(lines(APP, "movie-quad").at(-1)).toEndWith(" R,R,R,R");
    expect(lines(APP, "movie-end").at(-1)).toEndWith("\tB,B,B,B");
  }, 60_000);
  test("a landscape source fills the preview and the photo the same way in each pose", async () => {
    const { NativeHid, Orientation } = await import("../native");
    const hid = new NativeHid(udid!);
    cli(["enable", "--file", wideQuad]);
    try {
      // The fixture's interface is portrait only, like many camera apps. Its outputs use the
      // coordinator's capture angle, so a capture is upright in every pose. The preview follows
      // the interface, so with the device on its side it turns with the device, as on a phone.
      for (const [pose, angle, expected] of [
        [Orientation.portrait, 90, { size: "720x1280", box: "0,1279,0,719", preview: "R,G,B,W" }],
        [
          Orientation.landscapeRight,
          0,
          { size: "1280x720", box: "0,719,0,1279", preview: TURNED[90] },
        ],
      ] as const) {
        expect(await hid.orientation(pose)).toBe(true);
        try {
          simctl(["terminate", udid!, APP]);
        } catch {}
        const before = {
          box: lines(APP, "box").length,
          quad: lines(APP, "quad").length,
          preview: lines(APP, "preview-quad").length,
          photo: lines(APP, "photo-quad").length,
          edge: lines(APP, "photo-edge").length,
        };
        simctl([
          "launch",
          udid!,
          APP,
          CAMERA,
          "-ServeSimFixtureQuad",
          "-ServeSimFixturePhoto",
          "-ServeSimFixtureGravityAspect",
          "-ServeSimFixtureRotationCoordinator",
          "-ServeSimFixtureAngle",
          String(angle),
        ]);
        await waitFor(
          () =>
            lines(APP, "box").length > before.box &&
            lines(APP, "quad").length > before.quad &&
            lines(APP, "preview-quad").length > before.preview &&
            lines(APP, "photo-quad").length > before.photo &&
            lines(APP, "photo-edge").length > before.edge,
        );
        // No black bars: the source fills the frame edge to edge.
        expect(lines(APP, "box").at(-1)).toEndWith(`\t${expected.size} ${expected.box}`);
        expect(lines(APP, "quad").at(-1)).toEndWith(`\t${expected.size} R,G,B,W`);
        // Like a phone sensor, the photo stores landscape pixels and its orientation tag turns them.
        expect(lines(APP, "photo-raw").at(-1)).toEndWith("\t1280x720");
        expect(lines(APP, "photo-quad").at(-1)).toEndWith("\tR,G,B,W");
        expect(lines(APP, "photo-edge").at(-1)).toEndWith(`\t${expected.size} R,R`);
        // The preview shows the same crop as the capture, a portrait frame turned with the device.
        expect(lines(APP, "preview-quad").at(-1)).toEndWith(`\t720x1280 ${expected.preview}`);
      }
    } finally {
      await hid.orientation(Orientation.portrait);
      cli(["disable"]);
    }
  }, 90_000);
  test("a mirrored front photo stores unmirrored landscape pixels and a mirrored orientation tag", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", quad]);
    cli(["mirror", "on"]);
    try {
      for (const angle of [90, 0]) {
        try {
          simctl(["terminate", udid!, APP]);
        } catch {}
        const before = {
          raw: lines(APP, "photo-raw").length,
          quad: lines(APP, "photo-quad").length,
        };
        simctl([
          "launch",
          udid!,
          APP,
          CAMERA,
          "-ServeSimFixtureCameraFront",
          "-ServeSimFixturePhoto",
          "-ServeSimFixtureAngle",
          String(angle),
        ]);
        await waitFor(
          () =>
            lines(APP, "photo-raw").length > before.raw &&
            lines(APP, "photo-quad").length > before.quad,
        );
        expect(lines(APP, "photo-raw").at(-1)).toEndWith("\t1280x720");
        // Shown, the photo is the frame at its angle, flipped left to right.
        const turned = angle === 90 ? "R,G,B,W" : TURNED[270]!;
        const [a, b, c, d] = turned.split(",");
        expect(lines(APP, "photo-quad").at(-1)).toEndWith(`\t${b},${a},${d},${c}`);
      }
    } finally {
      cli(["mirror", "auto"]);
      cli(["disable"]);
    }
  }, 90_000);
  test("webcam frames of changing sizes fill the frame on the GPU", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    const enabled = cli(["enable", "--file", red]).match(/helper pid: (\d+)|"helperPid":(\d+)/);
    expect(enabled).not.toBeNull();
    const first = Number(enabled![1] ?? enabled![2]);
    process.kill(first, "SIGTERM");
    await waitFor(() => {
      try {
        process.kill(first, 0);
        return false;
      } catch {
        return true;
      }
    });
    // The synthetic source feeds generated frames through the webcam's scaler.
    const synthetic = spawn(
      HELPER,
      [
        "--shm",
        shmNameForUdid(udid!),
        "--socket",
        join(scratch, "synthetic.sock"),
        "--source",
        "synthetic",
        "--arg",
        "1280x720,480x640",
      ],
      { stdio: "ignore" },
    );
    try {
      const before = lines(APP, "box").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureQuad"]);
      const spans = () =>
        lines(APP, "box")
          .slice(before)
          .map((line) => line.split("\t")[2]!.split(" ")[1]!.split(",").map(Number));
      // Each size shows for half a second, so two seconds of frames include both.
      // A no-signal frame before the first source frame has no lit span.
      const lit = () => spans().filter((span) => span[0]! >= 0);
      await waitFor(() => lit().length > 0);
      await Bun.sleep(2_000);
      // 16:9 and 3:4 both crop to fill the portrait frame.
      expect(lit()).toEqual(lit().map(() => [0, 1279, 0, 719]));
      expect(lines(APP, "quad").at(-1)).toEndWith("\t720x1280 R,G,B,W");
    } finally {
      synthetic.kill("SIGKILL");
      cli(["disable"]);
    }
  }, 90_000);
  for (const keepsLate of [false, true]) {
    test(`a slow video data delegate does not starve the preview or other outputs (alwaysDiscardsLateVideoFrames=${!keepsLate})`, async () => {
      try {
        simctl(["terminate", udid!, APP]);
      } catch {}
      const enabled = cli(["enable", "--file", red]).match(/helper pid: (\d+)|"helperPid":(\d+)/);
      expect(enabled).not.toBeNull();
      const first = Number(enabled![1] ?? enabled![2]);
      process.kill(first, "SIGTERM");
      await waitFor(() => {
        try {
          process.kill(first, 0);
          return false;
        } catch {
          return true;
        }
      });
      // The synthetic source publishes a new frame every tick, so each tick takes a new buffer
      // from the injector's frame pool. A still image would reuse one buffer.
      const synthetic = spawn(
        HELPER,
        [
          "--shm",
          shmNameForUdid(udid!),
          "--socket",
          join(scratch, `slow-${keepsLate}.sock`),
          "--source",
          "synthetic",
          "--arg",
          "1280x720",
        ],
        { stdio: "ignore" },
      );
      // Counts for the last three seconds of one launch. The first seconds include launch and
      // the queue filling up.
      const measure = async (delayMs: number) => {
        try {
          simctl(["terminate", udid!, APP]);
        } catch {}
        const before = lines(APP, "rate").length;
        const args = [
          CAMERA,
          "-ServeSimFixtureSlowOutput",
          "-ServeSimFixtureSlowDelayMs",
          String(delayMs),
        ];
        if (keepsLate) args.push("-ServeSimFixtureSlowKeepsLate");
        simctl(["launch", udid!, APP, ...args]);
        const rates = () =>
          lines(APP, "rate")
            .slice(before)
            .map((line) =>
              Object.fromEntries(
                line
                  .split("\t")[2]!
                  .split(" ")
                  .map((pair) => pair.split("=") as [string, string])
                  .map(([key, value]) => [key, Number(value)]),
              ),
            );
        await waitFor(() => rates().length >= 6);
        const last = rates().slice(-3);
        const total = (key: string) => last.reduce((sum, rate) => sum + rate[key]!, 0);
        return { samples: total("samples"), preview: total("preview"), slow: total("slow") };
      };
      try {
        // The same outputs with a delegate that does not sleep give this host's rates. A CI
        // simulator can deliver far fewer than the feed's 30 fps.
        const fast = await measure(0);
        const slow = await measure(200);
        // Queued deliveries to the slow output that each held a pool buffer used to cut the
        // preview and the main output to the slow output's 5 fps, a sixth of a 30 fps host.
        expect(slow.samples).toBeGreaterThanOrEqual(fast.samples * 0.6);
        expect(slow.preview).toBeGreaterThanOrEqual(fast.preview * 0.6);
        // The slow output still gets frames as fast as it can take them.
        expect(slow.slow).toBeGreaterThanOrEqual(9);
      } finally {
        synthetic.kill("SIGKILL");
        cli(["disable"]);
      }
    }, 90_000);
  }
  // The movie writer takes its buffers from the same frame pool as the video data outputs at the
  // same angle, so a slow delegate that held pool buffers used to cost the movie frames too.
  test("a slow video data delegate does not cost a movie recording frames", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    const enabled = cli(["enable", "--file", red]).match(/helper pid: (\d+)|"helperPid":(\d+)/);
    expect(enabled).not.toBeNull();
    const first = Number(enabled![1] ?? enabled![2]);
    process.kill(first, "SIGTERM");
    await waitFor(() => {
      try {
        process.kill(first, 0);
        return false;
      } catch {
        return true;
      }
    });
    // The synthetic source publishes a new 30 fps frame every tick, so the writer renders each one.
    const synthetic = spawn(
      HELPER,
      [
        "--shm",
        shmNameForUdid(udid!),
        "--socket",
        join(scratch, "slow-movie.sock"),
        "--source",
        "synthetic",
        "--arg",
        "1280x720",
      ],
      { stdio: "ignore" },
    );
    try {
      const before = lines(APP, "movie-frames").length;
      const rates = lines(APP, "rate").length;
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureSlowOutput",
        "-ServeSimFixtureMovie",
        "-ServeSimFixtureMovieMode",
        "hold",
        "-ServeSimFixtureAngle",
        "0",
      ]);
      // Record through the seconds where the slow output's queue used to fill the pool.
      await waitFor(() => lines(APP, "rate").length >= rates + 4);
      simctl(["spawn", udid!, "notifyutil", "-p", "dev.expo.serve-sim.fixture.stop-movie"]);
      await waitFor(() => lines(APP, "movie-frames").length > before);
      const [frames, seconds] = lines(APP, "movie-frames")
        .at(-1)!
        .split("\t")[2]!
        .split(" ")
        .map(Number);
      expect(seconds!).toBeGreaterThan(2);
      // The feed runs at 30 fps. A starved pool held the movie near the slow output's 5 fps.
      expect(frames! / seconds!).toBeGreaterThanOrEqual(20);
    } finally {
      synthetic.kill("SIGKILL");
      cli(["disable"]);
    }
  }, 90_000);
  test("sample timestamps keep increasing after the app returns from the background", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "pts").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixturePts"]);
      const samples = () => lines(APP, "pts").slice(before);
      await waitFor(() => samples().length >= 5);
      const pid = samples()[0]!.split("\t")[1];
      // Another app in front sends the fixture to the background with its session still running.
      simctl(["launch", udid!, "com.apple.Preferences"]);
      // A still image keeps samples coming at 5 fps, so a quiet second means the pump stopped.
      let backgrounded = samples().length;
      for (let quiet = false; !quiet; ) {
        await Bun.sleep(1_000);
        const count = samples().length;
        quiet = count === backgrounded;
        backgrounded = count;
      }
      // Launching a running app brings the same process back to the foreground.
      simctl(["launch", udid!, APP]);
      await waitFor(() => samples().length >= backgrounded + 5);
      const times = samples().map((line) => {
        const [, linePid, detail] = line.split("\t");
        expect(linePid).toBe(pid);
        const [value, timescale] = detail!.split("/").map(Number);
        return value! / timescale!;
      });
      for (let i = 1; i < times.length; i++) expect(times[i]!).toBeGreaterThan(times[i - 1]!);
    } finally {
      cli(["disable"]);
    }
  }, 60_000);
  test("webcam frames of each size keep their quadrants in a landscape frame", async () => {
    const { NativeHid, Orientation } = await import("../native");
    const hid = new NativeHid(udid!);
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    const enabled = cli(["enable", "--file", red]).match(/helper pid: (\d+)|"helperPid":(\d+)/);
    expect(enabled).not.toBeNull();
    const first = Number(enabled![1] ?? enabled![2]);
    process.kill(first, "SIGTERM");
    await waitFor(() => {
      try {
        process.kill(first, 0);
        return false;
      } catch {
        return true;
      }
    });
    // Each size is letterboxed off the canvas origin. With the device on its side, a landscape
    // crop keeps the whole 16:9 source and the middle of the 3:4 one, so a misplaced image shows
    // the wrong quadrants. A portrait crop can hide the error.
    expect(await hid.orientation(Orientation.landscapeRight)).toBe(true);
    const synthetic = spawn(
      HELPER,
      [
        "--shm",
        shmNameForUdid(udid!),
        "--socket",
        join(scratch, "synthetic-landscape.sock"),
        "--source",
        "synthetic",
        "--arg",
        "1280x720,480x640",
      ],
      { stdio: "ignore" },
    );
    try {
      const before = lines(APP, "quad").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureQuad", "-ServeSimFixtureAngle", "0"]);
      // A no-signal frame before the first source frame is black.
      const lit = () =>
        lines(APP, "quad")
          .slice(before)
          .map((line) => line.split("\t")[2]!)
          .filter((quad) => !quad.endsWith("K,K,K,K"));
      await waitFor(() => lit().length > 0);
      // Each size shows for half a second, so two seconds of frames include both.
      await Bun.sleep(2_000);
      expect(lit()).toEqual(["1280x720 R,G,B,W"]);
    } finally {
      synthetic.kill("SIGKILL");
      await hid.orientation(Orientation.portrait);
      cli(["disable"]);
    }
  }, 90_000);

  test("queued cached frames do not arrive after the feed stops", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    const suspended = lines(APP, "queue-suspended").length;
    const drained = lines(APP, "queue-drained").length;
    const samples = lines(APP, "queued-sample").length;
    simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureQueuedFrames"]);
    await waitFor(() => lines(APP, "queue-suspended").length > suspended);
    cli(["disable"]);
    await waitFor(() => lines(APP, "queue-drained").length > drained);
    expect(lines(APP, "queued-sample").length).toBe(samples);
  }, 60_000);
  test("a photo is delivered with a feed and reports an interruption after disable", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    const before = lines(APP, "photo").length;
    const steps = () =>
      lines(APP, "photo")
        .slice(before)
        .map((line) => line.split("\t")[2]);
    try {
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixturePhoto"]);
      await waitFor(() => steps().length >= 3);
      const [captured, processed, finished] = steps();
      expect([captured, finished]).toEqual(["captured", "finished error=0"]);
      expect(processed).toMatch(/^processed \d+x\d+$/);
      expect(processed).not.toBe("processed 1x1");
    } finally {
      cli(["disable"]);
    }
    await waitFor(() => steps().length >= 6);
    expect(steps().slice(3)).toEqual([
      "captured",
      "processed error=-11818",
      "finished error=-11818",
    ]);
  }, 60_000);

  test("a retained fake device still creates an AVCaptureDeviceInput after disable", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const before = lines(APP, "interrupted-input").length;
      const framesBefore = lines(APP, "frame").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureRetainedInputAfterInterruption"]);
      await waitFor(
        () =>
          lines(APP, "frame").length > framesBefore &&
          lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );
      cli(["disable"]);
      await waitFor(() => lines(APP, "interrupted-input").length > before);
      expect(lines(APP, "interrupted-input").at(-1)).toEndWith("\tinput=1 code=0");
    } finally {
      cli(["disable"]);
    }
  }, 60_000);

  test("camera switch hot-swaps the feed without disconnecting or restarting the app", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const framesBefore = lines(APP, "frame").length;
      simctl(["launch", udid!, APP, CAMERA]);
      await waitFor(
        () =>
          lines(APP, "frame").length > framesBefore &&
          lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );
      const starts = lines(APP, "start");
      const disconnectedCount = lines(APP, "disconnected").length;
      const connectedCount = lines(APP, "connected").length;
      const interruptedCount = lines(APP, "interrupted").length;

      const beforeBlue = lines(APP, "frame").length;
      cli(["switch", "file", blue]);
      await waitFor(
        () =>
          lines(APP, "frame").length > beforeBlue &&
          lines(APP, "frame").at(-1)!.endsWith("0,0,255"),
      );

      const beforeRed = lines(APP, "frame").length;
      cli(["switch", "file", red]);
      await waitFor(
        () =>
          lines(APP, "frame").length > beforeRed && lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );

      expect(lines(APP, "disconnected").length).toBe(disconnectedCount);
      expect(lines(APP, "connected").length).toBe(connectedCount);
      expect(lines(APP, "interrupted").length).toBe(interruptedCount);
      expect(lines(APP, "start")).toEqual(starts);
    } finally {
      cli(["disable"]);
    }
  }, 60_000);

  test("an active preview layer clears its contents on disable and resumes frames on enable", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const stateBefore = lines(APP, "preview-state").length;
      const framesBefore = lines(APP, "frame").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureKeepPreview"]);
      await waitFor(
        () =>
          lines(APP, "preview-state").length > stateBefore &&
          lines(APP, "preview-state").at(-1)!.endsWith("\tset") &&
          lines(APP, "frame").length > framesBefore &&
          lines(APP, "frame").at(-1)!.endsWith("255,0,0"),
      );

      const beforeDisable = lines(APP, "preview-state").length;
      cli(["disable"]);
      await waitFor(
        () =>
          lines(APP, "preview-state").length > beforeDisable &&
          lines(APP, "preview-state").at(-1)!.endsWith("\tnil"),
      );

      const beforeReconnect = lines(APP, "preview-state").length;
      const framesBeforeReconnect = lines(APP, "frame").length;
      cli(["enable", "--file", blue]);
      await waitFor(
        () =>
          lines(APP, "preview-state").length > beforeReconnect &&
          lines(APP, "preview-state").at(-1)!.endsWith("\tset") &&
          lines(APP, "frame").length > framesBeforeReconnect &&
          lines(APP, "frame").at(-1)!.endsWith("0,0,255"),
      );
    } finally {
      cli(["disable"]);
    }
  }, 60_000);

  test("camera mirror updates preview mirroring live for back and front cameras", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red, "--mirror", "auto"]);
    try {
      // Back camera under auto: not mirrored (0), then on (1), off (0), on (1), auto (0).
      let before = lines(APP, "mirror-state").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureMirrorWatch"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=0"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "on"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=1"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "off"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=0"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "on"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=1"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "auto"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=0"),
      );

      // Front camera under auto: mirrored (1), then off (0), then auto (1).
      simctl(["terminate", udid!, APP]);
      before = lines(APP, "mirror-state").length;
      simctl([
        "launch",
        udid!,
        APP,
        CAMERA,
        "-ServeSimFixtureCameraFront",
        "-ServeSimFixtureMirrorWatch",
      ]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=1"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "off"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=0"),
      );

      before = lines(APP, "mirror-state").length;
      cli(["mirror", "auto"]);
      await waitFor(
        () =>
          lines(APP, "mirror-state").length > before &&
          lines(APP, "mirror-state").at(-1)!.endsWith("\tmirrored=1"),
      );
    } finally {
      cli(["disable"]);
    }
  }, 90_000);

  test("switching a running session from back to front camera keeps delivering frames", async () => {
    try {
      simctl(["terminate", udid!, APP]);
    } catch {}
    cli(["enable", "--file", red]);
    try {
      const switchedBefore = lines(APP, "switched-input").length;
      simctl(["launch", udid!, APP, CAMERA, "-ServeSimFixtureSwitchToFront"]);
      await waitFor(() => lines(APP, "switched-input").length > switchedBefore);
      // 2 == AVCaptureDevicePositionFront
      expect(lines(APP, "switched-input").at(-1)).toEndWith("\tpos=2 count=1");

      const framesBeforeBlue = lines(APP, "frame").length;
      cli(["switch", "file", blue]);
      await waitFor(
        () =>
          lines(APP, "frame").length > framesBeforeBlue &&
          lines(APP, "frame").at(-1)!.endsWith("0,0,255"),
      );
    } finally {
      cli(["disable"]);
    }
  }, 60_000);

  test("browser frame transport interrupts and resumes the running app", async () => {
    cli(["disable"]);
    const pid = simctl(["launch", udid!, APP, CAMERA]).trim().split(": ").at(-1);
    await waitFor(() => lines(APP, "start").some((line) => line.startsWith(`start\t${pid}\t`)));
    const starts = lines(APP, "start");
    for (const [source, expected] of [
      [red, "255,0,0"],
      [blue, "0,0,255"],
    ]) {
      cli(["enable", "--stream"]);
      expect((await readCameraStatus(udid!)).connected).toBe(false);
      const owner = Symbol("browser-frame-test");
      claimCameraFrameStream(udid!, owner);
      const before = lines(APP, "frame").length;
      const frame = readFileSync(source!);
      const timer = setInterval(() => writeCameraFrame(udid!, frame, owner), 50);
      let interrupted = lines(APP, "interrupted").length;
      try {
        await waitFor(
          () =>
            lines(APP, "frame").length > before && lines(APP, "frame").at(-1)!.endsWith(expected!),
        );
        interrupted = lines(APP, "interrupted").length;
      } finally {
        clearInterval(timer);
        closeCameraFrameStreams(owner);
      }
      await waitFor(() => lines(APP, "interrupted").length > interrupted);
      expect((await readCameraStatus(udid!)).connected).toBe(false);
      expect(lines(APP, "start")).toEqual(starts);
    }
    cli(["disable"]);
  }, 60_000);
});
