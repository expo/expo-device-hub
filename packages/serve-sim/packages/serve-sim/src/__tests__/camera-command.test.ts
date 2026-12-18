import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { camera } from "../camera-command";
import * as cameraHelper from "../capabilities/camera/helper";
import * as device from "../device";
import * as launchManager from "../capabilities/runtime/manager";
import * as statePaths from "../state-paths";
import {
  BOOTED_SIM_SHIM,
  NO_BOOTED_SIM_SHIM,
  UDID,
  installShims,
  useTempStateDir,
} from "./helpers";

class ExitError extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

let state: ReturnType<typeof useTempStateDir>;
let shims: ReturnType<typeof installShims>;
let scratch: string;
let stdout: string[];
let stderr: string[];
let exitSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
let errorSpy: ReturnType<typeof spyOn>;
let bootedSpy: ReturnType<typeof spyOn> | undefined;

// Bun 1.3.14 (the pinned version) does not pass a changed process.env.PATH to execSync,
// so the xcrun shim alone lets findBootedDevice see a real booted simulator. Stub it too.
function installDeviceShim(body: string) {
  shims?.restore();
  shims = installShims({ xcrun: body });
  bootedSpy?.mockRestore();
  bootedSpy = spyOn(device, "findBootedDevice").mockReturnValue(
    body === NO_BOOTED_SIM_SHIM ? null : UDID,
  );
}

async function runCamera(args: string[], quiet = false): Promise<number> {
  stdout = [];
  stderr = [];
  try {
    await camera(args, quiet);
    return 0;
  } catch (err) {
    if (err instanceof ExitError) return err.code;
    throw err;
  }
}

beforeEach(() => {
  state = useTempStateDir();
  scratch = mkdtempSync(join(tmpdir(), "serve-sim-camera-cmd-"));
  installDeviceShim(BOOTED_SIM_SHIM);
  stdout = [];
  stderr = [];
  exitSpy = spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
    throw new ExitError(typeof code === "number" ? code : 1);
  });
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(" "));
  });
  errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
  shims?.restore();
  bootedSpy?.mockRestore();
  bootedSpy = undefined;
  rmSync(scratch, { recursive: true, force: true });
  state.restore();
});

describe("camera CLI argument validation", () => {
  test("--help prints usage and exits 0", async () => {
    expect(await runCamera(["--help"])).toBe(0);
    expect(stdout.join("\n")).toContain("Usage: serve-sim camera enable");
  });

  test("--restart is rejected", async () => {
    expect(await runCamera(["enable", "--restart"])).toBe(1);
    expect(stderr.join("\n")).toContain("Camera controls no longer restart apps");
  });

  test("rejects unknown subcommands, bare filenames, and extra positionals", async () => {
    expect(await runCamera(["enabel"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown camera command 'enabel'");

    expect(await runCamera(["red.png"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown camera command 'red.png'");

    expect(await runCamera(["enable", "extra"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown camera command");
  });

  test("a legacy bundle id with --webcam fails and does not enable the camera", async () => {
    for (const quiet of [false, true]) {
      expect(await runCamera(["com.example.app", "--webcam"], quiet)).toBe(1);
      const err = stderr.join("\n");
      expect(err).toContain("device-wide");
      expect(err).toContain("serve-sim camera enable --webcam [-d udid]");
      expect(stdout).toEqual([]);
    }
  });

  test("a legacy bundle id without --webcam notes on stderr that it is ignored", async () => {
    // The unit run registers no capabilities, so the enable fails right after the notice.
    for (const quiet of [false, true]) {
      expect(await runCamera(["com.example.app"], quiet)).toBe(1);
      const err = stderr.join("\n");
      expect(err).toContain("Ignoring bundle id 'com.example.app'");
      expect(err).toContain("all apps");
      expect(err).toContain("Unknown capability 'camera'");
      expect(stdout).toEqual([]);
    }
  });

  test("rejects more than one camera source", async () => {
    const img = join(scratch, "red.png");
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    for (const args of [
      ["enable", "--file", img, "--webcam"],
      ["enable", "--stream", "--file", img],
      ["enable", "--webcam", "--stream"],
    ]) {
      expect(await runCamera(args)).toBe(1);
      expect(stderr).toEqual(["Choose one camera source: --file, --webcam, or --stream."]);
    }
  });

  test("enable --stream configures the stream source", async () => {
    const enable = spyOn(launchManager, "setCapabilityEnabled").mockResolvedValue(undefined);
    const mirror = spyOn(cameraHelper, "sendCameraHelperCommand").mockResolvedValue({ ok: true });
    try {
      expect(await runCamera(["enable", "--stream"], true)).toBe(0);
      expect(enable).toHaveBeenCalledTimes(1);
      expect(enable.mock.calls[0]![0]).toBe(UDID);
      expect(enable.mock.calls[0]![1]).toBe("camera");
      expect(enable.mock.calls[0]![2]).toMatchObject({
        enabled: true,
        relaunch: false,
        options: { kind: "stream", mirror: "auto" },
      });
      expect(enable.mock.calls[0]![2].options).not.toHaveProperty("arg");
      expect(JSON.parse(stdout.at(-1)!)).toMatchObject({
        udid: UDID,
        enabled: true,
        source: "stream",
        arg: null,
      });
    } finally {
      enable.mockRestore();
      mirror.mockRestore();
    }
  });

  test("rejects missing --file path and unrecognized media", async () => {
    expect(await runCamera(["enable", "--file", join(scratch, "missing.png")])).toBe(1);
    expect(stderr.join("\n")).toContain("File not found:");

    const txt = join(scratch, "notes");
    writeFileSync(txt, "not an image");
    expect(await runCamera(["enable", "--file", txt])).toBe(1);
    expect(stderr.join("\n")).toContain("Could not detect image/video type for:");
  });

  test("camera mirror validates mode and requires a running helper", async () => {
    expect(await runCamera(["mirror"])).toBe(1);
    expect(stderr.join("\n")).toContain("Usage: serve-sim camera mirror <auto|on|off>");

    expect(await runCamera(["mirror", "bogus"])).toBe(1);
    expect(stderr.join("\n")).toContain("Usage: serve-sim camera mirror <auto|on|off>");

    for (const mode of ["auto", "on", "off"]) {
      expect(await runCamera(["mirror", mode])).toBe(1);
      expect(stderr.join("\n")).toContain("camera helper not running for this device");
    }
  });

  test("camera switch validates source arguments and requires a running helper", async () => {
    expect(await runCamera(["switch"])).toBe(1);
    expect(stderr.join("\n")).toContain("Usage: serve-sim camera switch");

    expect(await runCamera(["switch", "bogus"])).toBe(1);
    expect(stderr.join("\n")).toContain("Usage: serve-sim camera switch");

    expect(await runCamera(["switch", "file"])).toBe(1);
    expect(stderr.join("\n")).toContain("camera switch file <path>");

    const unknown = join(scratch, "unknown-media");
    writeFileSync(unknown, "not media");
    expect(await runCamera(["switch", "file", unknown])).toBe(1);
    expect(stderr.join("\n")).toContain("Could not detect image/video type for:");

    expect(await runCamera(["switch", "placeholder"])).toBe(1);
    expect(stderr.join("\n")).toContain("camera helper not running for this device");
  });

  test("handles no booted simulator across disable, mirror, switch, enable, and status", async () => {
    installDeviceShim(NO_BOOTED_SIM_SHIM);

    expect(await runCamera(["status"])).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual({ alive: false, error: "no booted simulator" });

    for (const args of [["disable"], ["mirror", "auto"], ["switch", "placeholder"], ["enable"]]) {
      expect(await runCamera(args)).toBe(1);
      expect(stderr.join("\n")).toContain("No booted simulator");
    }
  });

  test("explains hosted-VM webcam unavailability when helper reports no matching camera", async () => {
    const aliveSpy = spyOn(cameraHelper, "isCameraHelperAlive").mockReturnValue(true);
    const sendSpy = spyOn(cameraHelper, "sendCameraHelperCommand").mockResolvedValue({
      ok: false,
      error: "no matching camera",
    });
    const enableSpy = spyOn(launchManager, "setCapabilityEnabled").mockRejectedValue(
      new Error("camera source webcam failed: no matching camera"),
    );
    try {
      expect(await runCamera(["switch", "webcam"])).toBe(1);
      expect(stderr.join("\n")).toContain("no matching camera");
      expect(stderr.join("\n")).toContain("physical camera");

      expect(await runCamera(["enable", "--webcam"])).toBe(1);
      expect(stderr.join("\n")).toContain("no matching camera");
      expect(stderr.join("\n")).toContain("physical camera");
    } finally {
      aliveSpy.mockRestore();
      sendSpy.mockRestore();
      enableSpy.mockRestore();
    }
  });

  test("prints a JSON error on stdout for state-dir failures with --quiet", async () => {
    const stateSpy = spyOn(statePaths, "ensureStateDir").mockImplementation(() => {
      throw new Error("state dir /Users/someone/private-state is not writable");
    });
    try {
      expect(await runCamera(["enable"], true)).toBe(1);
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout[0]!)).toEqual({
        error: "state dir /Users/someone/private-state is not writable",
      });
    } finally {
      stateSpy.mockRestore();
    }
  });
});
