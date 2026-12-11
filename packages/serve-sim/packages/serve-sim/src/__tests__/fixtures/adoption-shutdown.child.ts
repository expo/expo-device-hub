import { expect, mock, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { useTempStateDir } from "../helpers";
import { cameraHelperPidFile } from "../../capabilities/camera/helper";
import {
  micHelperPidFile,
  micHelperSocketFile,
  micShmNameForUdid,
} from "../../capabilities/mic/helper";
import { hasProcessExited } from "../../process-utils";
import * as commands from "../../simctl";

const captureModule = await import("../../capabilities/network-capture");

let calls: string[] = [];
let stopped = false;
let bootstatusFails = false;
let stop: () => Promise<void> = async () => {};
mock.module("../../simctl", () => ({
  ...commands,
  simctlSync: (args: string[]) => {
    calls.push(args.join(" "));
    return "";
  },
  simctl: async (args: string[]) => {
    calls.push(args.join(" "));
    if (args.join(" ") === "boot owned") return "";
    if (args.join(" ") === "bootstatus owned -b") {
      if (bootstatusFails) throw new Error("bootstatus failed");
      return "";
    }
    if (args.join(" ") === "list devices -j")
      return JSON.stringify({
        devices: { iOS: [{ udid: "owned", state: stopped ? "Shutdown" : "Booted" }] },
      });
    if (args.join(" ") === "shutdown owned") return await stop();
    if (stopped && args[0] === "spawn" && args[1] === "owned" && args[2] === "launchctl") {
      throw new Error("Unable to perform operation because device is not booted");
    }
    throw new Error(`Unexpected native command: ${args.join(" ")}`);
  },
}));
const { devicesArmedHere, releaseSession, reserveDeviceSession } =
  await import("../../capabilities/runtime/manager");
const { stopCameraHelperDuringShutdown } = await import("../../capabilities/camera");
const { stopMicHelperDuringShutdown } = await import("../../capabilities/mic");
// A stand-in for the mic helper of "owned": `sh` under the helper's name, with the ring argument
// that identifies the device.
const micHelperArgs = (script: string) => [
  "-c",
  script,
  "serve-sim-mic-helper",
  "--shm",
  micShmNameForUdid("owned"),
];

async function fixture(run: (dir: string) => Promise<void>) {
  const state = useTempStateDir();
  calls = [];
  stopped = false;
  bootstatusFails = false;
  retire = async () => {};
  stop = async () => {
    stopped = true;
  };
  writeFileSync(
    join(state.dir, "launch-owned.json"),
    JSON.stringify({
      sessionPids: [process.pid],
      launchArgs: [],
      capabilities: {
        clipboard: {
          name: "clipboard",
          dylib: "/owned/clipboard.dylib",
          scope: "allApps",
          ownerPid: process.pid,
        },
      },
    }),
  );
  writeFileSync(join(state.dir, "capabilities-owned.conf"), "original capability config");
  writeFileSync(join(state.dir, "capability-inserts-owned.json"), '["/owned/clipboard.dylib"]');
  try {
    await run(state.dir);
  } finally {
    state.restore();
  }
}

test("adoption release waits for native shutdown and confirms the stopped device", async () => {
  await fixture(async (dir) => {
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    stop = async () => {
      entered();
      await gate;
      stopped = true;
    };
    let complete = false;
    const release = releaseSession("owned", process.pid, () => {}, { shutdown: true }).then(() => {
      complete = true;
    });
    await entering;
    try {
      expect(complete).toBe(false);
      expect(existsSync(join(dir, "launch-owned.json"))).toBe(true);
      expect(readFileSync(join(dir, "capabilities-owned.conf"), "utf8")).toBe(
        "original capability config",
      );
      expect(calls).toEqual(["shutdown owned"]);
    } finally {
      finish();
      await release;
    }
    expect(existsSync(join(dir, "launch-owned.json"))).toBe(false);
    expect(existsSync(join(dir, "capabilities-owned.conf"))).toBe(false);
    expect(readFileSync(join(dir, "capability-inserts-owned.json"), "utf8")).toBe("[]");
    expect(calls).toEqual(["shutdown owned", "list devices -j"]);
  });
});

test("adoption refuses successful shutdown commands that leave the device booted", async () => {
  await fixture(async (dir) => {
    const before = [
      "launch-owned.json",
      "capabilities-owned.conf",
      "capability-inserts-owned.json",
    ].map((name) => readFileSync(join(dir, name), "utf8"));
    stop = async () => {};
    await expect(
      releaseSession("owned", process.pid, () => {}, { shutdown: true }),
    ).rejects.toThrow("did not shut down");
    expect(
      ["launch-owned.json", "capabilities-owned.conf", "capability-inserts-owned.json"].map(
        (name) => readFileSync(join(dir, name), "utf8"),
      ),
    ).toEqual(before);
    expect(calls).toEqual(["shutdown owned", "list devices -j"]);
  });
});

test("adoption propagates a native shutdown failure", async () => {
  await fixture(async (dir) => {
    const before = [
      "launch-owned.json",
      "capabilities-owned.conf",
      "capability-inserts-owned.json",
    ].map((name) => readFileSync(join(dir, name), "utf8"));
    stop = async () => {
      throw new Error("shutdown rejected");
    };
    await expect(
      releaseSession("owned", process.pid, () => {}, { shutdown: true }),
    ).rejects.toThrow("shutdown rejected");
    expect(
      ["launch-owned.json", "capabilities-owned.conf", "capability-inserts-owned.json"].map(
        (name) => readFileSync(join(dir, name), "utf8"),
      ),
    ).toEqual(before);
    expect(calls).toEqual(["shutdown owned"]);
  });
});

test.each([
  "foreign session",
  "persistent capability",
  "malformed ownership",
  "foreign preview",
  "foreign reservation",
  "malformed reservation",
])("adoption preserves %s without native changes", async (kind) => {
  await fixture(async (dir) => {
    const launch = join(dir, "launch-owned.json");
    if (kind === "foreign session")
      writeFileSync(launch, JSON.stringify({ sessionPids: [process.ppid], capabilities: {} }));
    if (kind === "persistent capability")
      writeFileSync(launch, JSON.stringify({ capabilities: { camera: { ownerPid: null } } }));
    if (kind === "malformed ownership")
      writeFileSync(launch, JSON.stringify({ sessionPids: "invalid" }));
    if (kind === "foreign preview")
      writeFileSync(join(dir, "server-owned.json"), JSON.stringify({ pid: process.ppid }));
    if (kind === "foreign reservation")
      writeFileSync(launch, JSON.stringify({ exclusivePid: process.ppid }));
    if (kind === "malformed reservation")
      writeFileSync(launch, JSON.stringify({ exclusivePid: "invalid" }));
    const before = readFileSync(launch, "utf8");
    await expect(reserveDeviceSession("owned")).rejects.toThrow();
    await expect(
      releaseSession("owned", process.pid, () => {}, { shutdown: true }),
    ).rejects.toThrow();
    expect(readFileSync(launch, "utf8")).toBe(before);
    expect(calls).toEqual([]);
  });
});

let retire: () => Promise<void> = async () => {};
const cleanupOrder: string[] = [];
mock.module("../../device-session", () => ({
  retireDeviceSession: async () => {
    await retire();
    cleanupOrder.push("native");
  },
}));
mock.module("../../capabilities/network-capture", () => ({
  ...captureModule,
  captureRuntime: {
    disableForDevice: async () => {
      cleanupOrder.push("capture");
    },
  },
}));
const { startDeviceInProcess, stopDeviceInProcess, retireDevicesInBackground } =
  await import("../../device-lifecycle");
const { gridDeviceState, writeServeSimState } = await import("../../state");

test("warm reservation survives unpublication and rejects competing preview publication", async () => {
  await fixture(async (dir) => {
    const preview = { ...gridDeviceState("owned", 3240, "/"), pid: process.ppid };
    // Ordinary sessions can still use a separate streaming helper.
    writeServeSimState(preview);
    writeFileSync(join(dir, "server-owned.json"), JSON.stringify({ pid: process.pid }));
    await reserveDeviceSession("owned");
    await startDeviceInProcess("owned", 3240, "/", undefined, undefined, undefined, {
      requireReady: true,
    });
    const retirement = retireDevicesInBackground(["owned"], process.pid, new Set(["OWNED"]));
    expect(existsSync(join(dir, "server-owned.json"))).toBe(false);
    expect(() => writeServeSimState(preview)).toThrow("another session still owns it");
    expect(await retirement).toEqual([]);
    expect(existsSync(join(dir, "launch-owned.json"))).toBe(false);
    writeServeSimState(preview);
  });
});

test("shared UI/adoption stop joins pending native consumers before shutdown", async () => {
  await fixture(async () => {
    cleanupOrder.length = 0;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    retire = () => gate;
    let complete = false;
    const stopping = stopDeviceInProcess("owned", process.pid).then(() => {
      complete = true;
    });
    await Promise.resolve();
    expect(complete).toBe(false);
    expect(calls).toEqual([]);
    finish();
    await stopping;
    expect(cleanupOrder).toEqual(["native", "capture"]);
    expect(calls).toEqual(["shutdown owned", "list devices -j"]);
  });
});

test("warm retirement sends no signal when the camera pid file names another process", async () => {
  await fixture(async (dir) => {
    // SIGTERM ends this shell, and `ps -o comm=` reports a name that is not the helper's.
    const bin = join(mkdtempSync(join(tmpdir(), "adoption-shutdown-")), "unrelated-process");
    symlinkSync("/bin/sh", bin);
    const other = spawn(bin, ["-c", "echo ready; while :; do sleep 0.1; done"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise((resolve) => other.stdout!.once("data", resolve));
    try {
      const launch = join(dir, "launch-owned.json");
      const state = JSON.parse(readFileSync(launch, "utf8"));
      state.capabilities.camera = {
        name: "camera",
        dylib: "/owned/camera.dylib",
        scope: "allApps",
        ownerPid: process.pid,
      };
      writeFileSync(launch, JSON.stringify(state));
      mkdirSync(dirname(cameraHelperPidFile("owned")), { recursive: true });
      writeFileSync(cameraHelperPidFile("owned"), String(other.pid));
      await stopDeviceInProcess("owned", process.pid);
      expect(hasProcessExited(other.pid!)).toBe(false);
      expect(existsSync(cameraHelperPidFile("owned"))).toBe(false);
    } finally {
      other.kill("SIGKILL");
      rmSync(dirname(bin), { recursive: true, force: true });
    }
  });
});

test("warm retirement sends no signal when the mic pid file names another process", async () => {
  await fixture(async (dir) => {
    const bin = join(mkdtempSync(join(tmpdir(), "adoption-shutdown-mic-")), "unrelated-process");
    symlinkSync("/bin/sh", bin);
    const other = spawn(bin, ["-c", "echo ready; while :; do sleep 0.1; done"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise((resolve) => other.stdout!.once("data", resolve));
    try {
      const launch = join(dir, "launch-owned.json");
      const state = JSON.parse(readFileSync(launch, "utf8"));
      state.capabilities.mic = {
        name: "mic",
        dylib: "/owned/mic.dylib",
        scope: "userApps",
        ownerPid: process.pid,
      };
      writeFileSync(launch, JSON.stringify(state));
      mkdirSync(dirname(micHelperPidFile("owned")), { recursive: true });
      writeFileSync(micHelperPidFile("owned"), String(other.pid));
      writeFileSync(micHelperSocketFile("owned"), "");
      await stopDeviceInProcess("owned", process.pid);
      expect(hasProcessExited(other.pid!)).toBe(false);
      expect(existsSync(micHelperPidFile("owned"))).toBe(false);
      // The socket path can belong to a live helper of another serve-sim, so it stays.
      expect(existsSync(micHelperSocketFile("owned"))).toBe(true);
    } finally {
      other.kill("SIGKILL");
      rmSync(dirname(bin), { recursive: true, force: true });
      rmSync(micHelperSocketFile("owned"), { force: true });
    }
  });
});

test("grid shutdown keeps standalone mic and camera feeds and their helpers", async () => {
  await fixture(async (dir) => {
    const micDir = mkdtempSync(join(tmpdir(), "grid-shutdown-mic-"));
    const micBin = join(micDir, "serve-sim-mic-helper");
    symlinkSync("/bin/sh", micBin);
    const micHelper = spawn(micBin, micHelperArgs("echo ready; while :; do sleep 0.1; done"), {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const camDir = mkdtempSync(join(tmpdir(), "grid-shutdown-cam-"));
    const camBin = join(camDir, "serve-sim-camera-helper");
    symlinkSync("/bin/sh", camBin);
    const camHelper = spawn(camBin, ["-c", "echo ready; while :; do sleep 0.1; done"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await Promise.all([
      new Promise((resolve) => micHelper.stdout!.once("data", resolve)),
      new Promise((resolve) => camHelper.stdout!.once("data", resolve)),
    ]);
    try {
      const launch = join(dir, "launch-owned.json");
      writeFileSync(
        launch,
        JSON.stringify({
          launchArgs: [],
          capabilities: {
            camera: {
              name: "camera",
              dylib: "/owned/camera.dylib",
              scope: "allApps",
              ownerPids: [],
            },
            mic: {
              name: "mic",
              dylib: "/owned/mic.dylib",
              scope: "userApps",
              ownerPids: [],
            },
          },
        }),
      );
      mkdirSync(dirname(micHelperPidFile("owned")), { recursive: true });
      writeFileSync(micHelperPidFile("owned"), String(micHelper.pid));
      mkdirSync(dirname(cameraHelperPidFile("owned")), { recursive: true });
      writeFileSync(cameraHelperPidFile("owned"), String(camHelper.pid));

      await stopDeviceInProcess("owned");

      expect(stopped).toBe(true);
      // Standalone records and their helpers survive a grid stop, so the next grid start has the
      // feeds that the user configured.
      expect(hasProcessExited(micHelper.pid!)).toBe(false);
      expect(existsSync(micHelperPidFile("owned"))).toBe(true);
      expect(hasProcessExited(camHelper.pid!)).toBe(false);
      expect(existsSync(cameraHelperPidFile("owned"))).toBe(true);
      const remaining = JSON.parse(readFileSync(launch, "utf8")) as {
        capabilities: Record<string, unknown>;
      };
      expect(Object.keys(remaining.capabilities)).toEqual(["camera", "mic"]);
      // launchd's environment ended with the device.
      expect(existsSync(join(dir, "capabilities-owned.conf"))).toBe(false);
      expect(readFileSync(join(dir, "capability-inserts-owned.json"), "utf8")).toBe("[]");
      expect(devicesArmedHere()).not.toContain("owned");
    } finally {
      micHelper.kill("SIGKILL");
      camHelper.kill("SIGKILL");
      rmSync(micDir, { recursive: true, force: true });
      rmSync(camDir, { recursive: true, force: true });
    }
  });
});

test("grid shutdown keeps session-owned mic and camera in armedHere so preview teardown stops their helpers", async () => {
  await fixture(async (dir) => {
    const micDir = mkdtempSync(join(tmpdir(), "grid-session-mic-"));
    const micBin = join(micDir, "serve-sim-mic-helper");
    symlinkSync("/bin/sh", micBin);
    const micHelper = spawn(micBin, micHelperArgs("echo ready; while :; do sleep 0.1; done"), {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const camDir = mkdtempSync(join(tmpdir(), "grid-session-cam-"));
    const camBin = join(camDir, "serve-sim-camera-helper");
    symlinkSync("/bin/sh", camBin);
    const camHelper = spawn(camBin, ["-c", "echo ready; while :; do sleep 0.1; done"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await Promise.all([
      new Promise((resolve) => micHelper.stdout!.once("data", resolve)),
      new Promise((resolve) => camHelper.stdout!.once("data", resolve)),
    ]);
    try {
      await reserveDeviceSession("owned");
      const launch = join(dir, "launch-owned.json");
      writeFileSync(
        launch,
        JSON.stringify({
          sessionPids: [process.pid],
          launchArgs: [],
          capabilities: {
            camera: {
              name: "camera",
              dylib: "/owned/camera.dylib",
              scope: "allApps",
              ownerPids: [process.pid],
            },
            mic: {
              name: "mic",
              dylib: "/owned/mic.dylib",
              scope: "userApps",
              ownerPids: [process.pid],
            },
          },
        }),
      );
      mkdirSync(dirname(micHelperPidFile("owned")), { recursive: true });
      writeFileSync(micHelperPidFile("owned"), String(micHelper.pid));
      mkdirSync(dirname(cameraHelperPidFile("owned")), { recursive: true });
      writeFileSync(cameraHelperPidFile("owned"), String(camHelper.pid));

      await stopDeviceInProcess("owned");

      // The session still owns both records, so a grid start can use them again.
      expect(hasProcessExited(micHelper.pid!)).toBe(false);
      expect(hasProcessExited(camHelper.pid!)).toBe(false);
      const kept = JSON.parse(readFileSync(launch, "utf8")) as {
        sessionPids: number[];
        capabilities: Record<string, { ownerPids: number[] }>;
      };
      expect(kept.sessionPids).toEqual([process.pid]);
      expect(kept.capabilities.mic?.ownerPids).toEqual([process.pid]);
      expect(kept.capabilities.camera?.ownerPids).toEqual([process.pid]);
      // Teardown must still visit this device to release them.
      expect(devicesArmedHere()).toContain("owned");

      for (const udid of devicesArmedHere()) {
        await releaseSession(udid, process.pid, (capability) => {
          if (capability.name === "camera") stopCameraHelperDuringShutdown(udid);
          if (capability.name === "mic") stopMicHelperDuringShutdown(udid);
        });
      }
      expect(hasProcessExited(camHelper.pid!)).toBe(true);
      expect(existsSync(cameraHelperPidFile("owned"))).toBe(false);
      expect(hasProcessExited(micHelper.pid!)).toBe(true);
      expect(existsSync(micHelperPidFile("owned"))).toBe(false);
      expect(existsSync(launch)).toBe(false);
      expect(devicesArmedHere()).not.toContain("owned");
    } finally {
      micHelper.kill("SIGKILL");
      camHelper.kill("SIGKILL");
      rmSync(micDir, { recursive: true, force: true });
      rmSync(camDir, { recursive: true, force: true });
    }
  });
});

test("shared stop preserves discovery and refuses shutdown after consumer cleanup fails", async () => {
  await fixture(async (dir) => {
    const discovery = join(dir, "server-owned.json");
    writeFileSync(discovery, JSON.stringify({ pid: process.pid }));
    retire = async () => {
      throw new Error("native cleanup failed");
    };
    await expect(stopDeviceInProcess("owned", process.pid)).rejects.toThrow(
      "native cleanup failed",
    );
    expect(existsSync(discovery)).toBe(true);
    expect(calls).toEqual([]);
  });
});

const { resolveDeviceMatches } = await import("../../device");
test("startup normalizes UDIDs before ownership and discovery publication", () => {
  expect(resolveDeviceMatches("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")).toEqual([
    "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
  ]);
});

test("grid shutdown still stops a Simulator served by a separate helper", async () => {
  await fixture(async (dir) => {
    const discovery = join(dir, "server-owned.json");
    writeFileSync(discovery, JSON.stringify({ pid: process.ppid }));
    await stopDeviceInProcess("owned");
    expect(stopped).toBe(true);
    expect(calls).toEqual(["shutdown owned", "list devices -j"]);
    expect(existsSync(discovery)).toBe(true);
  });
});

test("UI startup recovers failed bootstatus when device readback is Booted", async () => {
  await fixture(async (dir) => {
    bootstatusFails = true;
    let configured = false;
    await startDeviceInProcess("owned", 3240, "/", undefined, "token", async () => {
      configured = true;
    });
    expect(configured).toBe(true);
    expect(existsSync(join(dir, "server-owned.json"))).toBe(true);
  });
});

test("adoption refuses failed bootstatus even when device state is Booted", async () => {
  await fixture(async (dir) => {
    bootstatusFails = true;
    let configured = false;
    await expect(
      startDeviceInProcess(
        "owned",
        3240,
        "/",
        undefined,
        "token",
        async () => {
          configured = true;
        },
        { requireReady: true },
      ),
    ).rejects.toThrow("bootstatus failed");
    expect(configured).toBe(false);
    expect(existsSync(join(dir, "server-owned.json"))).toBe(false);
  });
});

test("UI startup rejects failed bootstatus when readback is not Booted", async () => {
  await fixture(async (dir) => {
    bootstatusFails = true;
    stopped = true;
    await expect(startDeviceInProcess("owned", 3240, "/")).rejects.toThrow("bootstatus failed");
    expect(existsSync(join(dir, "server-owned.json"))).toBe(false);
  });
});

test("grid shutdown preserves network capture when the Simulator refuses shutdown", async () => {
  await fixture(async () => {
    cleanupOrder.length = 0;
    stop = async () => {
      throw new Error("shutdown refused");
    };
    await expect(stopDeviceInProcess("owned")).rejects.toThrow("shutdown refused");
    expect(cleanupOrder).toEqual(["native"]);
    expect(calls).toEqual(["shutdown owned"]);
  });
});
