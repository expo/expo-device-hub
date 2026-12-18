import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertCameraImage,
  assertCameraSupported,
  cameraFeedPath,
  cameraFeedRoot,
  cameraLaunchArgs,
  cameraLaunchIsWired,
  clearCameraImage,
  createCameraEngineRegistry,
  handleCameraRequest,
  MAX_CAMERA_IMAGE_BYTES,
  parseCameraFacing,
  placeholderCameraImage,
  readCameraCapability,
  readCameraFeed,
  readCameraMode,
  readCameraModeDetailed,
  readCameraStatus,
  readCameraWiring,
  seedCameraFeeds,
  setCameraImage,
} from "../src/camera.ts";
import type { execText } from "../src/exec.ts";
import { headerOnlyPng, solidPng } from "./fixtures/png.ts";

async function stagingFiles(): Promise<string[]> {
  return (await readdir(cameraFeedRoot())).filter((name) => name.endsWith(".tmp"));
}

const unwired = async () => false;

type ConsoleReply = Awaited<ReturnType<typeof execText>>;

function consoleOk(stdout: string): ConsoleReply {
  return { status: 0, signal: null, stdout, stderr: "", timedOut: false, error: null };
}

const CONSOLE_FAILURE: ConsoleReply = {
  status: 1,
  signal: null,
  stdout: "",
  stderr: "error: could not connect",
  timedOut: false,
  error: null,
};

/** Answers `emu avd path` for one serial and refuses anything else. */
function fakeConsole(serial: string, reply: ConsoleReply) {
  const calls: string[] = [];
  const runExec = (async (command, args) => {
    const line = [command, ...(args as string[])].join(" ");
    calls.push(line);
    if (line !== `adb -s ${serial} emu avd path`) {
      throw new Error(`unexpected command: ${line}`);
    }
    return reply;
  }) as typeof execText;
  return { runExec, calls };
}

async function writeHardwareIni(dir: string, back: string, front: string): Promise<void> {
  await writeFile(
    join(dir, "hardware-qemu.ini"),
    [
      "# Android emulator hardware configuration",
      "",
      `hw.camera.back = ${back}`,
      "hw.camera.back.orientation = 90",
      `hw.camera.front = ${front}`,
      "hw.camera.front.orientation = 90",
      "hw.lcd.density = 440",
      "",
    ].join("\n"),
  );
}

let root: string;
let avdDir: string;
const previousRoot = process.env.SERVE_EMU_CAMERA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "serve-emu-camera-test-"));
  avdDir = await mkdtemp(join(tmpdir(), "serve-emu-camera-avd-"));
  process.env.SERVE_EMU_CAMERA_DIR = root;
});

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
  else process.env.SERVE_EMU_CAMERA_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
  await rm(avdDir, { recursive: true, force: true });
});

describe("camera feed paths", () => {
  test("derives one path per facing under the overridable root", () => {
    expect(cameraFeedRoot()).toBe(root);
    expect(cameraFeedPath("emulator-5554", "back")).toBe(join(root, "emulator-5554-back.png"));
    expect(cameraFeedPath("emulator-5554", "front")).toBe(join(root, "emulator-5554-front.png"));
  });

  test("keeps a hostile serial inside the feed directory", () => {
    expect(cameraFeedPath("../../etc/passwd", "back")).toBe(
      join(root, ".._.._etc_passwd-back.png"),
    );
  });

  test("emits the emulator flags that attach both feeds", () => {
    expect(cameraLaunchArgs("emulator-5554")).toEqual([
      "-camera-back",
      `imagefile:${join(root, "emulator-5554-back.png")}`,
      "-camera-front",
      `imagefile:${join(root, "emulator-5554-front.png")}`,
    ]);
  });
});

describe("camera input validation", () => {
  test("defaults to the back camera and rejects an unknown facing", () => {
    expect(parseCameraFacing(undefined)).toBe("back");
    expect(parseCameraFacing(null)).toBe("back");
    expect(parseCameraFacing("")).toBe("back");
    expect(parseCameraFacing("front")).toBe("front");
    expect(() => parseCameraFacing("selfie")).toThrow("facing must be one of");
  });

  test("reads the size out of a PNG header", () => {
    expect(assertCameraImage(placeholderCameraImage().png)).toEqual({
      width: 1280,
      height: 960,
    });
  });

  test("rejects a JPEG by naming the emulator's PNG-only constraint", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(32).fill(0)]);
    expect(() => assertCameraImage(jpeg)).toThrow("PNG only");
  });

  test("rejects a truncated PNG and an oversized body", () => {
    expect(() => assertCameraImage(placeholderCameraImage().png.subarray(0, 16))).toThrow(
      "must be a PNG",
    );
    expect(() => assertCameraImage(new Uint8Array(MAX_CAMERA_IMAGE_BYTES + 1))).toThrow("exceeds");
  });

  test("rejects a PNG the emulator could not decode", () => {
    expect(() => assertCameraImage(headerOnlyPng(4000, 3000, 4096))).toThrow("truncated");

    const real = solidPng(8, 8, [10, 20, 30]);
    expect(() => assertCameraImage(real.subarray(0, real.length - 20))).toThrow("truncated");

    const corruptIdat = Buffer.from(real);
    corruptIdat[corruptIdat.length - 20] ^= 0xff;
    expect(() => assertCameraImage(corruptIdat)).toThrow("corrupt IDAT chunk");

    const noImageData = Buffer.concat([real.subarray(0, 8 + 25), real.subarray(real.length - 12)]);
    expect(() => assertCameraImage(noImageData)).toThrow("no IDAT chunk");
  });

  test("accepts a decodable PNG built outside this module", () => {
    expect(assertCameraImage(solidPng(64, 48, [1, 2, 3]))).toEqual({
      width: 64,
      height: 48,
    });
  });

  test("rejects a PNG whose IHDR is missing or empty", () => {
    const renamed = Buffer.from(solidPng(8, 8, [0, 0, 0]));
    renamed.write("IDAT", 12, "ascii");
    expect(() => assertCameraImage(renamed)).toThrow("missing its IHDR header");

    const zeroed = Buffer.from(solidPng(8, 8, [0, 0, 0]));
    zeroed.writeUInt32BE(0, 16);
    expect(() => assertCameraImage(zeroed)).toThrow("zero dimensions");
  });

  test("refuses a physical device serial", () => {
    expect(() => assertCameraSupported("R3CN90ABCDE")).toThrow("Android Emulator serials only");
    expect(() => assertCameraSupported("emulator-5554")).not.toThrow();
  });
});

describe("camera feed writes", () => {
  test("reports an absent feed without inventing metadata", async () => {
    const feed = await readCameraFeed("emulator-5554", "back");
    expect(feed).toMatchObject({
      facing: "back",
      present: false,
      placeholder: false,
      width: null,
      digest: null,
      updatedAt: null,
    });
  });

  test("writes an image and reports its size and digest", async () => {
    const png = placeholderCameraImage().png;
    const feed = await setCameraImage("emulator-5554", "front", png);
    expect(feed).toMatchObject({
      facing: "front",
      present: true,
      placeholder: true,
      width: 1280,
      height: 960,
      bytes: png.byteLength,
      digest: placeholderCameraImage().digest,
    });
    expect(Uint8Array.from(await readFile(cameraFeedPath("emulator-5554", "front")))).toEqual(
      Uint8Array.from(png),
    );
  });

  test("leaves no staging file behind", async () => {
    await setCameraImage("emulator-5554", "back", placeholderCameraImage().png);
    expect(await stagingFiles()).toEqual([]);
  });

  test("concurrent writes to one facing publish one whole image, never a mixture", async () => {
    const variants = Array.from({ length: 8 }, (_, i) =>
      solidPng(120 + i * 40, 90 + i * 30, [i, 0x40 + i, 0x80 + i]),
    );
    await Promise.all(variants.map((png) => setCameraImage("emulator-5554", "back", png)));

    const published = await readFile(cameraFeedPath("emulator-5554", "back"));
    expect(variants.some((variant) => variant.equals(published))).toBe(true);
    expect(await stagingFiles()).toEqual([]);
  });

  test("marks a caller-supplied image as not the placeholder", async () => {
    const feed = await setCameraImage("emulator-5554", "back", solidPng(640, 480, [9, 9, 9]));
    expect(feed.placeholder).toBe(false);
    expect(feed.width).toBe(640);
  });

  test("rejects a non-PNG without touching a live feed", async () => {
    const png = placeholderCameraImage().png;
    await setCameraImage("emulator-5554", "back", png);
    await expect(
      setCameraImage("emulator-5554", "back", Buffer.from("not a png at all!!!!!!!!")),
    ).rejects.toThrow("PNG only");
    expect(Uint8Array.from(await readFile(cameraFeedPath("emulator-5554", "back")))).toEqual(
      Uint8Array.from(png),
    );
  });

  test("clear restores the placeholder", async () => {
    await setCameraImage("emulator-5554", "back", solidPng(640, 480, [9, 9, 9]));
    expect((await readCameraFeed("emulator-5554", "back")).placeholder).toBe(false);
    expect((await clearCameraImage("emulator-5554", "back")).placeholder).toBe(true);
  });
});

describe("seedCameraFeeds", () => {
  test("gives every facing a parsable PNG", async () => {
    await seedCameraFeeds("emulator-5554");
    const status = await readCameraStatus("emulator-5554", unwired);
    expect(status.feeds.map((feed) => feed.facing)).toEqual(["back", "front"]);
    expect(status.feeds.every((feed) => feed.placeholder)).toBe(true);
  });

  test("replaces whatever an earlier run on this serial left behind", async () => {
    await setCameraImage("emulator-5554", "back", solidPng(640, 480, [7, 7, 7]));
    await seedCameraFeeds("emulator-5554");
    const feeds = await Promise.all(
      (["back", "front"] as const).map((facing) => readCameraFeed("emulator-5554", facing)),
    );
    expect(feeds.every((feed) => feed.placeholder)).toBe(true);
  });

  test("replaces a file the emulator could not parse", async () => {
    await Bun.write(cameraFeedPath("emulator-5554", "back"), "corrupt");
    await seedCameraFeeds("emulator-5554");
    expect((await readCameraFeed("emulator-5554", "back")).placeholder).toBe(true);
  });

  test("sweeps only this serial's leftover staging files", async () => {
    const ours = `${cameraFeedPath("emulator-5554", "back")}.abandoned.tmp`;
    const theirs = `${cameraFeedPath("emulator-5556", "back")}.abandoned.tmp`;
    await Bun.write(ours, "partial");
    await Bun.write(theirs, "partial");

    await seedCameraFeeds("emulator-5554");

    expect(await Bun.file(ours).exists()).toBe(false);
    expect(await Bun.file(theirs).exists()).toBe(true);
  });
});

describe("readCameraStatus", () => {
  test("reports support and the wiring the read yields", async () => {
    await expect(readCameraStatus("emulator-5554", unwired)).resolves.toMatchObject({
      serial: "emulator-5554",
      supported: true,
      wiredAtLaunch: false,
    });
    await expect(readCameraStatus("emulator-5554", async () => true)).resolves.toMatchObject({
      wiredAtLaunch: true,
    });
    await expect(readCameraStatus("R3CN90ABCDE", unwired)).resolves.toMatchObject({
      supported: false,
    });
  });

  test("reports a present file whose bytes are not a PNG", async () => {
    await writeFile(cameraFeedPath("emulator-5554", "back"), "still not a png");
    const [back] = (await readCameraStatus("emulator-5554", unwired)).feeds;
    expect(back).toMatchObject({ present: true, placeholder: false, width: null });
  });
});

describe("readCameraWiring", () => {
  const serial = "emulator-5554";

  test("reads serve-emu's feeds off the running emulator's effective config", async () => {
    const { runExec, calls } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    await writeHardwareIni(
      avdDir,
      `imagefile:${cameraFeedPath(serial, "back")}`,
      `imagefile:${cameraFeedPath(serial, "front")}`,
    );

    expect(await readCameraWiring(serial, runExec)).toBe(true);
    expect(calls).toEqual([`adb -s ${serial} emu avd path`]);
    await expect(
      readCameraStatus(serial, (target) => readCameraWiring(target, runExec)),
    ).resolves.toMatchObject({ wiredAtLaunch: true });
  });

  test("reports unwired when the config names another camera source", async () => {
    const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    await writeHardwareIni(avdDir, "emulated", "none");
    expect(await readCameraWiring(serial, runExec)).toBe(false);
  });

  test("reports unwired when the emulator console does not answer", async () => {
    const { runExec } = fakeConsole(serial, CONSOLE_FAILURE);
    await writeHardwareIni(
      avdDir,
      `imagefile:${cameraFeedPath(serial, "back")}`,
      `imagefile:${cameraFeedPath(serial, "front")}`,
    );
    expect(await readCameraWiring(serial, runExec)).toBe(false);
  });

  test("reports unwired when only one facing carries a feed", async () => {
    const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    await writeHardwareIni(avdDir, `imagefile:${cameraFeedPath(serial, "back")}`, "none");
    expect(await readCameraWiring(serial, runExec)).toBe(false);
  });

  test("reports unwired when the AVD directory holds no hardware config", async () => {
    const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    expect(await readCameraWiring(serial, runExec)).toBe(false);
  });

  test("never opens a console for a physical serial", async () => {
    const { runExec, calls } = fakeConsole("R3CN90ABCDE", consoleOk(`${avdDir}\nOK\n`));
    expect(await readCameraWiring("R3CN90ABCDE", runExec)).toBe(false);
    expect(calls).toEqual([]);
  });

  test("resolves relative imagefile paths only against a verified emulator working directory", async () => {
    const previous = process.env.SERVE_EMU_CAMERA_DIR;
    process.env.SERVE_EMU_CAMERA_DIR = "relative-camera-feeds";
    try {
      const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
      await writeHardwareIni(
        avdDir,
        `imagefile:relative-camera-feeds/${serial}-back.png`,
        `imagefile:relative-camera-feeds/${serial}-front.png`,
      );

      // Same verified working directory -> wired (and queried once across both facings).
      let cwdReads = 0;
      const sameCwd = () => {
        cwdReads += 1;
        return process.cwd();
      };
      expect(await readCameraWiring(serial, runExec, sameCwd)).toBe(true);
      expect(cwdReads).toBe(1);
      await expect(
        cameraLaunchIsWired({ serial, cameraFeed: false }, (target) =>
          readCameraWiring(target, runExec, () => process.cwd()),
        ),
      ).resolves.toBe(true);

      // Distinct emulator working directory with the same relative SERVE_EMU_CAMERA_DIR -> unwired.
      const distinctCwd = join(avdDir, "other-launch-dir");
      expect(await readCameraWiring(serial, runExec, () => distinctCwd)).toBe(false);

      // Unverifiable emulator working directory -> unwired (fail closed).
      expect(await readCameraWiring(serial, runExec, () => null)).toBe(false);
      expect(await readCameraWiring(serial, runExec)).toBe(false);

      // Absolute configured paths match without consulting emulator working directory.
      await writeHardwareIni(
        avdDir,
        `imagefile:${cameraFeedPath(serial, "back")}`,
        `imagefile:${cameraFeedPath(serial, "front")}`,
      );
      let absCwdReads = 0;
      expect(
        await readCameraWiring(serial, runExec, () => {
          absCwdReads += 1;
          return null;
        }),
      ).toBe(true);
      expect(absCwdReads).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.SERVE_EMU_CAMERA_DIR;
      else process.env.SERVE_EMU_CAMERA_DIR = previous;
    }
  });
});

describe("handleCameraRequest error statuses", () => {
  const serial = "emulator-5554";

  async function postBody(bytes: Uint8Array): Promise<Response> {
    const request = new Request("http://host.test/api/camera/image?facing=back", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: Uint8Array.from(bytes),
    });
    const response = await handleCameraRequest(request, new URL(request.url), {
      serial,
      readWiring: unwired,
    });
    if (!response) throw new Error("the camera handler did not answer");
    return response;
  }

  test("reports a feed directory it cannot write as a server failure", async () => {
    await chmod(root, 0o500);
    try {
      const response = await postBody(solidPng(16, 16, [1, 2, 3]));
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: expect.stringContaining("EACCES"),
      });
    } finally {
      await chmod(root, 0o700);
    }
  });

  test("still reports a body the emulator cannot load as bad input", async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(64).fill(0)]);
    const response = await postBody(jpeg);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("PNG only"),
    });
  });
});

describe("cameraLaunchIsWired", () => {
  const serial = "emulator-5554";

  test("trusts a launch that attached the feeds itself", async () => {
    let reads = 0;
    const wired = await cameraLaunchIsWired({ serial, cameraFeed: true }, async () => {
      reads += 1;
      return false;
    });
    expect(wired).toBe(true);
    expect(reads).toBe(0);
  });

  test("asks the running emulator when the launch only reattached", async () => {
    await expect(
      cameraLaunchIsWired({ serial, cameraFeed: false }, async () => true),
    ).resolves.toBe(true);
    await expect(cameraLaunchIsWired({ serial, cameraFeed: false }, unwired)).resolves.toBe(false);
  });
});

describe("readCameraMode and readCameraCapability", () => {
  const serial = "emulator-5554";

  test("detects environment mode only when both facings are environment and environment.ini has version = 1", async () => {
    const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    await writeHardwareIni(avdDir, "environment", "environment");

    // Missing environment.ini -> null (unwired)
    expect(await readCameraMode(serial, runExec)).toBeNull();
    expect(await readCameraWiring(serial, runExec)).toBe(false);

    // Wrong version -> null
    await writeFile(join(avdDir, "environment.ini"), "version = 2\n");
    expect(await readCameraMode(serial, runExec)).toBeNull();

    // Commented out version -> null
    await writeFile(join(avdDir, "environment.ini"), "# version = 1\n");
    expect(await readCameraMode(serial, runExec)).toBeNull();

    // Valid environment.ini -> "environment"
    await writeFile(join(avdDir, "environment.ini"), "version = 1\nscene.mode = color:#000000\n");
    expect(await readCameraMode(serial, runExec)).toBe("environment");
    expect(await readCameraWiring(serial, runExec)).toBe(true);
  });

  test("detects imagefile mode and returns null for mixed facings or other modes", async () => {
    const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
    await writeHardwareIni(
      avdDir,
      `imagefile:${cameraFeedPath(serial, "back")}`,
      `imagefile:${cameraFeedPath(serial, "front")}`,
    );
    expect(await readCameraMode(serial, runExec)).toBe("imagefile");

    // Mixed environment + imagefile -> null
    await writeFile(join(avdDir, "environment.ini"), "version = 1\n");
    await writeHardwareIni(avdDir, "environment", `imagefile:${cameraFeedPath(serial, "front")}`);
    expect(await readCameraMode(serial, runExec)).toBeNull();

    // Mixed environment + none -> null
    await writeHardwareIni(avdDir, "environment", "none");
    expect(await readCameraMode(serial, runExec)).toBeNull();

    // Non-emulator -> null without invoking adb
    const { runExec: physicalExec, calls } = fakeConsole(
      "R3CN90ABCDE",
      consoleOk(`${avdDir}\nOK\n`),
    );
    expect(await readCameraMode("R3CN90ABCDE", physicalExec)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("computes liveSupported, emulatorRestartRequired, and launchArgs per mode and emulator version", async () => {
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => null,
    });
    try {
      // Modern emulator launched in environment mode
      expect(
        await readCameraCapability(serial, {
          readMode: async () => "environment",
          readVersion: async () => [37, 2, 13],
          registry,
        }),
      ).toEqual({
        serial,
        supported: true,
        mode: "environment",
        wiredAtLaunch: true,
        liveSupported: true,
        emulatorRestartRequired: false,
        launchArgs: ["-camera-back", "environment", "-camera-front", "environment"],
      });

      // Modern emulator launched with old imagefile flags -> restart required
      expect(
        await readCameraCapability(serial, {
          readMode: async () => "imagefile",
          readVersion: async () => [36, 6, 11],
          registry,
        }),
      ).toMatchObject({
        mode: "imagefile",
        wiredAtLaunch: true,
        liveSupported: true,
        emulatorRestartRequired: true,
        launchArgs: ["-camera-back", "environment", "-camera-front", "environment"],
      });

      // Modern emulator launched without camera flags -> restart required
      expect(
        await readCameraCapability(serial, {
          readMode: async () => null,
          readVersion: async () => [37, 0, 0],
          registry,
        }),
      ).toMatchObject({
        mode: null,
        wiredAtLaunch: false,
        liveSupported: true,
        emulatorRestartRequired: true,
      });

      // Old emulator (< 36.6.11) -> liveSupported false, no restart prompt, imagefile launchArgs
      expect(
        await readCameraCapability(serial, {
          readMode: async () => "imagefile",
          readVersion: async () => [36, 6, 10],
          registry,
        }),
      ).toEqual({
        serial,
        supported: true,
        mode: "imagefile",
        wiredAtLaunch: true,
        liveSupported: false,
        emulatorRestartRequired: false,
        launchArgs: cameraLaunchArgs(serial, "imagefile"),
      });

      // Unreadable version in non-environment mode -> liveSupported false
      expect(
        await readCameraCapability(serial, {
          readMode: async () => null,
          readVersion: async () => null,
          registry,
        }),
      ).toMatchObject({
        liveSupported: false,
        emulatorRestartRequired: false,
      });

      // Physical device -> all unsupported
      expect(
        await readCameraCapability("R3CN90ABCDE", {
          readMode: async () => "environment",
          readVersion: async () => [37, 2, 13],
          registry,
        }),
      ).toMatchObject({
        supported: false,
        mode: null,
        wiredAtLaunch: false,
        liveSupported: false,
        emulatorRestartRequired: false,
      });
    } finally {
      await registry.disposeAll();
    }
  });

  test("readCameraStatus derives launchArgs from liveSupported rather than the running mode", async () => {
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => null,
    });
    try {
      // Unwired emulator on >= 36.6.11 -> environment launchArgs so clients show the restart flags.
      const unwiredModern = await readCameraStatus(serial, unwired, {
        readMode: async () => null,
        readVersion: async () => [37, 2, 13],
        registry,
      });
      expect(unwiredModern.wiredAtLaunch).toBe(false);
      expect(unwiredModern.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);

      // Legacy imagefile-wired emulator on >= 36.6.11 -> environment launchArgs.
      const imagefileModern = await readCameraStatus(serial, unwired, {
        readMode: async () => "imagefile",
        readVersion: async () => [36, 6, 11],
        registry,
      });
      expect(imagefileModern.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);

      // Old emulator (< 36.6.11) -> imagefile launchArgs.
      const oldEmu = await readCameraStatus(serial, unwired, {
        readMode: async () => "imagefile",
        readVersion: async () => [36, 6, 10],
        registry,
      });
      expect(oldEmu.launchArgs).toEqual(cameraLaunchArgs(serial, "imagefile"));

      // UNIMPLEMENTED observed on serial -> imagefile launchArgs.
      registry.markUnimplemented(serial);
      const downgraded = await readCameraStatus(serial, unwired, {
        readMode: async () => "environment",
        readVersion: async () => [37, 2, 13],
        registry,
      });
      expect(downgraded.launchArgs).toEqual(cameraLaunchArgs(serial, "imagefile"));
    } finally {
      await registry.disposeAll();
    }
  });

  test("caches camera mode per serial until disposal so GET /api/camera/image does not re-query adb or fall back on console hiccup", async () => {
    let consoleAvailable = true;
    let modeReads = 0;
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => {
        modeReads += 1;
        return consoleAvailable ? "environment" : null;
      },
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async () => true,
        close: () => {},
      }),
    });

    // Put a different PNG at the old per-facing imagefile path to prove GET never falls back to it.
    const stalePerFacing = solidPng(16, 16, [255, 0, 255]);
    const envImage = solidPng(32, 24, [10, 200, 10]);
    await setCameraImage(serial, "back", stalePerFacing, { mode: "imagefile" });

    try {
      const postReq = new Request("http://host.test/api/camera/image?facing=back", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: Uint8Array.from(envImage),
      });
      const postRes = await handleCameraRequest(postReq, new URL(postReq.url), {
        serial,
        registry,
      });
      expect(postRes?.status).toBe(200);
      expect(modeReads).toBe(1);

      // Simulate emulator console failing on subsequent GET requests.
      consoleAvailable = false;
      for (let i = 0; i < 3; i++) {
        const getReq = new Request("http://host.test/api/camera/image?facing=front");
        const getRes = await handleCameraRequest(getReq, new URL(getReq.url), {
          serial,
          registry,
        });
        expect(getRes?.status).toBe(200);
        expect(new Uint8Array(await getRes!.arrayBuffer())).toEqual(Uint8Array.from(envImage));
      }
      expect(modeReads).toBe(1);

      // Disposal clears the cached mode so the next request re-reads.
      await registry.dispose(serial);
      const afterDisposeReq = new Request("http://host.test/api/camera/image?facing=back");
      const afterDisposeRes = await handleCameraRequest(
        afterDisposeReq,
        new URL(afterDisposeReq.url),
        { serial, registry },
      );
      expect(afterDisposeRes?.status).toBe(200);
      expect(modeReads).toBe(2);
    } finally {
      await registry.disposeAll();
    }
  });

  test("handleCameraRequest ignores default readCameraWiring and routes environment-mode requests through the registry", async () => {
    const reloads: string[] = [];
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "environment",
      isVersionSupported: async () => true,
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          reloads.push(config);
          return true;
        },
        close: () => {},
      }),
    });

    const envImage = solidPng(32, 24, [15, 180, 90]);
    try {
      const postReq = new Request("http://host.test/api/camera/image?facing=back", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: Uint8Array.from(envImage),
      });
      const postRes = await handleCameraRequest(postReq, new URL(postReq.url), {
        serial,
        readWiring: readCameraWiring,
        registry,
      });
      expect(postRes?.status).toBe(200);
      expect(reloads).toHaveLength(1);
      expect(await Bun.file(cameraFeedPath(serial, "back")).exists()).toBe(false);

      const getFront = await handleCameraRequest(
        new Request("http://host.test/api/camera/image?facing=front"),
        new URL("http://host.test/api/camera/image?facing=front"),
        { serial, readWiring: readCameraWiring, registry },
      );
      expect(getFront?.status).toBe(200);
      expect(new Uint8Array(await getFront!.arrayBuffer())).toEqual(Uint8Array.from(envImage));

      const delRes = await handleCameraRequest(
        new Request("http://host.test/api/camera/image?facing=back", { method: "DELETE" }),
        new URL("http://host.test/api/camera/image?facing=back"),
        { serial, readWiring: readCameraWiring, registry },
      );
      expect(delRes?.status).toBe(200);
      expect(reloads).toHaveLength(2);
      expect(reloads[1]).toContain("placeholder.png");
    } finally {
      await registry.disposeAll();
    }
  });

  test("observed environment mode authorizes live capability, status, and reloads even when default emulator binary is < 36.6.11", async () => {
    const reloads: string[] = [];
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async (target) => (target === serial ? "environment" : "imagefile"),
      readVersion: async () => [36, 1, 9],
      openGrpcClient: async () => ({
        reloadEnvironment: async (config) => {
          reloads.push(config);
          return true;
        },
        close: () => {},
      }),
    });

    try {
      const cap = await readCameraCapability(serial, { registry });
      expect(cap.liveSupported).toBe(true);
      expect(cap.emulatorRestartRequired).toBe(false);
      expect(cap.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);

      const status = await readCameraStatus(serial, readCameraWiring, {
        readVersion: async () => [36, 1, 9],
        registry,
      });
      expect(status.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);

      const feed = await setCameraImage(serial, "back", solidPng(24, 18, [10, 20, 30]), {
        mode: "environment",
        registry,
      });
      expect(feed.placeholder).toBe(false);
      expect(reloads).toHaveLength(1);

      // A non-environment serial still reflects the old default binary.
      const legacyCap = await readCameraCapability("emulator-5590", { registry });
      expect(legacyCap.liveSupported).toBe(false);
      expect(legacyCap.launchArgs).toEqual(cameraLaunchArgs("emulator-5590", "imagefile"));

      // UNIMPLEMENTED from the running emulator still downgrades liveSupported to false.
      registry.markUnimplemented(serial);
      const downgraded = await readCameraCapability(serial, { registry });
      expect(downgraded.liveSupported).toBe(false);
      expect(downgraded.launchArgs).toEqual(cameraLaunchArgs(serial, "imagefile"));
    } finally {
      await registry.disposeAll();
    }
  });

  test("per-serial versionSupportOverrides win over options.readVersion, physical serials short-circuit readCameraStatus, and non-ENOENT environment.ini errors are non-authoritative", async () => {
    let fallbackReads = 0;
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => "imagefile",
      readVersion: async () => [36, 1, 9],
    });
    try {
      // Explicit per-serial override says true even though options.readVersion returns old 36.1.9.
      registry.setVersionSupported(serial, true);
      const cap = await readCameraCapability(serial, {
        registry,
        readVersion: async () => {
          fallbackReads++;
          return [36, 1, 9];
        },
      });
      expect(cap.liveSupported).toBe(true);
      expect(cap.emulatorRestartRequired).toBe(true);
      expect(fallbackReads).toBe(0);

      const status = await readCameraStatus(serial, readCameraWiring, {
        registry,
        readVersion: async () => {
          fallbackReads++;
          return [36, 1, 9];
        },
      });
      expect(status.launchArgs).toEqual([
        "-camera-back",
        "environment",
        "-camera-front",
        "environment",
      ]);
      expect(fallbackReads).toBe(0);

      // Physical device serial short-circuits without touching registry state or disk.
      const physicalSerial = "R3CN90ABCDE";
      const physicalStatus = await readCameraStatus(physicalSerial, readCameraWiring, { registry });
      expect(physicalStatus.supported).toBe(false);
      expect(physicalStatus.wiredAtLaunch).toBe(false);
      expect(physicalStatus.feeds.every((f) => !f.present)).toBe(true);
      expect(registry.hasState(physicalSerial)).toBe(false);
    } finally {
      await registry.disposeAll();
    }

    // Non-ENOENT error (EACCES) reading environment.ini must return authoritative: false.
    await writeHardwareIni(avdDir, "environment", "environment");
    const envIniPath = join(avdDir, "environment.ini");
    await writeFile(envIniPath, "version = 1\n");
    await chmod(envIniPath, 0o000);
    try {
      const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
      const detail = await readCameraModeDetailed(serial, runExec);
      expect(detail.mode).toBeNull();
      expect(detail.authoritative).toBe(false);
    } finally {
      await chmod(envIniPath, 0o600);
    }

    // Empty / whitespace-only environment.ini is treated as non-authoritative, while non-empty wrong version is authoritative.
    await writeFile(envIniPath, "   \n");
    {
      const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
      const emptyDetail = await readCameraModeDetailed(serial, runExec);
      expect(emptyDetail.mode).toBeNull();
      expect(emptyDetail.authoritative).toBe(false);
    }
    await writeFile(envIniPath, "version = 2\n");
    {
      const { runExec } = fakeConsole(serial, consoleOk(`${avdDir}\nOK\n`));
      const badVersionDetail = await readCameraModeDetailed(serial, runExec);
      expect(badVersionDetail.mode).toBeNull();
      expect(badVersionDetail.authoritative).toBe(true);
    }
  });

  test("short-circuits physical serials in registry.readMode and GET /api/camera/image, bypasses cache on overrideReader, and ignores stale engine onUnimplemented", async () => {
    let readerCalls = 0;
    const registry = createCameraEngineRegistry({
      feedRoot: () => root,
      readMode: async () => {
        readerCalls += 1;
        return "imagefile";
      },
      readVersion: async () => [37, 2, 13],
    });
    try {
      // Physical serials short-circuit registry.readMode without invoking readers or caching state.
      expect(await registry.readMode("R3CN90ABCDE")).toBeNull();
      expect(readerCalls).toBe(0);
      expect(registry.hasState("R3CN90ABCDE")).toBe(false);

      // Physical serial GET /api/camera/image short-circuits with 404 without invoking readMode.
      let handleReadModeCalls = 0;
      const physRes = await handleCameraRequest(
        new Request("http://localhost/api/camera/image"),
        new URL("http://localhost/api/camera/image"),
        {
          serial: "R3CN90ABCDE",
          registry,
          readMode: async () => {
            handleReadModeCalls += 1;
            return "environment";
          },
        },
      );
      expect(physRes?.status).toBe(404);
      expect(handleReadModeCalls).toBe(0);

      // overrideReader bypasses #modeCache (neither reads stale cache nor writes into cache).
      registry.setMode(serial, "imagefile");
      expect(await registry.readMode(serial, async () => "environment")).toBe("environment");
      expect(await registry.readMode(serial)).toBe("imagefile");

      // Stale/replaced engine's onUnimplemented must not poison the registry for a newer engine.
      const trigger: { fire: (() => void) | null } = { fire: null };
      const { EmulatorGrpcError } = await import("../src/emulator-grpc.ts");
      const oldEngine = registry.getOrCreate(serial, {
        readMode: async () => "environment",
        openGrpcClient: async () => ({
          reloadEnvironment: () =>
            new Promise<boolean>((_res, rej) => {
              trigger.fire = () =>
                rej(new EmulatorGrpcError("reloadEnvironment", "12", "unimplemented"));
            }),
          close: () => {},
        }),
      });
      await oldEngine.start("sock-1");
      const oldUpload = oldEngine.setStillImage(solidPng(4, 4, [1, 2, 3])).catch(() => null);
      await new Promise((r) => setImmediate(r));
      await registry.dispose(serial);
      const newEngine = registry.getOrCreate(serial, {
        readMode: async () => "environment",
        openGrpcClient: async () => ({ reloadEnvironment: async () => true, close: () => {} }),
      });
      expect(newEngine).not.toBe(oldEngine);
      trigger.fire?.();
      await oldUpload;
      expect(registry.isUnimplemented(serial)).toBe(false);

      // readCameraStatus retries once when the stored image path rotates concurrently mid-read.
      const png1 = solidPng(8, 8, [10, 20, 30]);
      const png2 = solidPng(8, 8, [40, 50, 60]);
      const first = await newEngine.setStillImage(png1);
      const second = await newEngine.setStillImage(png2);
      const origResolve = registry.resolveStoredOrPlaceholderPath.bind(registry);
      let resolveCount = 0;
      registry.resolveStoredOrPlaceholderPath = async () => {
        resolveCount += 1;
        return resolveCount === 1 ? first.path : second.path;
      };
      const status = await readCameraStatus(serial, readCameraWiring, {
        registry,
        readMode: async () => "environment",
      });
      registry.resolveStoredOrPlaceholderPath = origResolve;
      expect(resolveCount).toBe(2);
      expect(status.feeds[0]?.present).toBe(true);
      expect(status.feeds[0]?.path).toBe(second.path);

      // readCameraImage retries once when a concurrently rotated environment-mode image path disappears.
      const retryRegistry = createCameraEngineRegistry({
        feedRoot: () => root,
        readMode: async () => "environment",
      });
      let imgResolveCount = 0;
      retryRegistry.resolveStoredOrPlaceholderPath = async () => {
        imgResolveCount += 1;
        return imgResolveCount === 1 ? first.path : second.path;
      };
      try {
        const imgRes = await handleCameraRequest(
          new Request("http://localhost/api/camera/image?facing=back"),
          new URL("http://localhost/api/camera/image?facing=back"),
          { serial, registry: retryRegistry, readMode: async () => "environment" },
        );
        expect(imgRes?.status).toBe(200);
        expect(imgResolveCount).toBe(2);
        expect(new Uint8Array(await imgRes!.arrayBuffer())).toEqual(Uint8Array.from(png2));
      } finally {
        await retryRegistry.disposeAll();
      }
    } finally {
      await registry.disposeAll();
    }
  });
});
