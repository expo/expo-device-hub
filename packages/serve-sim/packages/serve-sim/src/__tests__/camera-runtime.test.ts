import { expect, test } from "bun:test";
import { execFileSync, spawn } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { cameraHelperPidFile, cameraHelperSocketFile } from "../capabilities/camera/helper";
import type { CameraHelperReply } from "../capabilities/camera/helper";
import {
  type CameraRuntimeDeps,
  createCameraCapability,
  stopExistingHelper,
} from "../capabilities/camera/runtime";
import { hasProcessExited } from "../process-utils";
import { useTempStateDir } from "./helpers";

const udid = randomUUID().toUpperCase();
const IGNORE_TERM = 'trap "" TERM; echo ready; while :; do sleep 0.1; done';

/** Starts a shell that ignores SIGTERM. `ps -o comm=` reports `name`, as for the helper binary. */
async function startStubbornProcess(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "camera-runtime-"));
  const bin = join(dir, name);
  symlinkSync("/bin/sh", bin);
  const child = spawn(bin, ["-c", IGNORE_TERM], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  return {
    pid: child.pid!,
    stop() {
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeHelperFiles(pid: number) {
  mkdirSync(dirname(cameraHelperPidFile(udid)), { recursive: true });
  writeFileSync(cameraHelperPidFile(udid), String(pid));
  writeFileSync(cameraHelperSocketFile(udid), "");
}

test("a helper that ignores SIGTERM is killed and its files are removed", async () => {
  const state = useTempStateDir();
  const helper = await startStubbornProcess("serve-sim-camera-helper");
  try {
    writeHelperFiles(helper.pid);
    stopExistingHelper(udid);
    expect(hasProcessExited(helper.pid)).toBe(true);
    expect(existsSync(cameraHelperPidFile(udid))).toBe(false);
    expect(existsSync(cameraHelperSocketFile(udid))).toBe(false);
  } finally {
    helper.stop();
    state.restore();
  }
}, 10_000);

test("a pid file that names another process removes the files and sends no signal", async () => {
  const state = useTempStateDir();
  const other = await startStubbornProcess("unrelated-process");
  try {
    writeHelperFiles(other.pid);
    stopExistingHelper(udid);
    expect(hasProcessExited(other.pid)).toBe(false);
    expect(existsSync(cameraHelperPidFile(udid))).toBe(false);
    expect(existsSync(cameraHelperSocketFile(udid))).toBe(false);
  } finally {
    other.stop();
    state.restore();
  }
}, 10_000);

/** Reads process names with `ps`, and fails from lookup number `failFrom` on. */
function failProcessNameLookups(failFrom: number) {
  let lookups = 0;
  return (pid: number) => {
    if (++lookups >= failFrom) throw new Error("ps failed");
    return execFileSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], {
      encoding: "utf-8",
    }).trim();
  };
}

for (const [when, failFrom] of [
  ["before SIGTERM", 1],
  ["before SIGKILL", 2],
] as const) {
  test(`a failed process-name lookup ${when} keeps the helper's files and throws`, async () => {
    const state = useTempStateDir();
    const helper = await startStubbornProcess("serve-sim-camera-helper");
    try {
      writeHelperFiles(helper.pid);
      expect(() => stopExistingHelper(udid, failProcessNameLookups(failFrom))).toThrow(
        /Could not check whether pid/,
      );
      expect(hasProcessExited(helper.pid)).toBe(false);
      expect(existsSync(cameraHelperPidFile(udid))).toBe(true);
      expect(existsSync(cameraHelperSocketFile(udid))).toBe(true);
    } finally {
      helper.stop();
      state.restore();
    }
  }, 10_000);
}

/** Stub host: a helper is alive when `alivePid` is set, and spawning one sets it. */
function stubCamera(opts: {
  alivePid?: number | null;
  status?: CameraHelperReply;
  spawnedStatus?: CameraHelperReply | Error;
  /** The spawned helper refuses this many status connections, as between its bind and listen. */
  refusedStatusReads?: number;
  loader?: boolean;
  /** Error a helper started by this stub returns for every switch. */
  rejectSwitch?: string;
}) {
  let refused = opts.refusedStatusReads ?? 0;
  let alivePid = opts.alivePid ?? null;
  let nextPid = 5000;
  const calls = {
    spawned: [] as { pid: number; source: string; arg?: string }[],
    stopped: [] as (number | null)[],
    builds: 0,
    commands: [] as object[],
  };
  const deps: Partial<CameraRuntimeDeps> = {
    locateDylib: () => "/stub/libSimCameraInjector.dylib",
    buildDylib: () => "/stub/libSimCameraInjector.dylib",
    locateHelper: () => "/stub/serve-sim-camera-helper",
    buildHelper: () => {
      calls.builds++;
      return "/stub/serve-sim-camera-helper";
    },
    assertLoaderBuilt: () => {
      if (opts.loader === false) throw new Error("Capability loader not built");
    },
    isHelperAlive: () => alivePid !== null,
    readHelperPid: () => alivePid,
    sendHelperCommand: async (_udid, command) => {
      calls.commands.push(command);
      const action = (command as { action: string }).action;
      if (action === "switch" && opts.rejectSwitch && alivePid !== opts.alivePid) {
        return { ok: false, error: opts.rejectSwitch };
      }
      if (action !== "status") return { ok: true };
      if (calls.spawned.length > 0 && refused > 0) {
        refused--;
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      }
      // A helper this test spawned reports its own first source.
      if (calls.spawned.length > 0 && opts.spawnedStatus) {
        if (opts.spawnedStatus instanceof Error) throw opts.spawnedStatus;
        return opts.spawnedStatus;
      }
      return (
        opts.status ?? {
          ok: true,
          protocol: 3,
          helperRevision: 1,
          source: "placeholder",
          mirror: "unset",
        }
      );
    },
    spawnHelper: (args) => {
      alivePid = nextPid++;
      calls.spawned.push({ pid: alivePid, source: args.source, arg: args.arg });
      return alivePid;
    },
    stopHelper: () => {
      calls.stopped.push(alivePid);
      alivePid = null;
    },
    helperStartTimeoutMs: 300,
  };
  return { capability: createCameraCapability(deps), calls };
}

const enableImage = {
  udid,
  bundleId: null,
  enabled: true,
  options: { kind: "image", arg: "/stub/red.png" },
};

test("a missing capability loader fails enable before a helper starts", async () => {
  const { capability, calls } = stubCamera({ loader: false });
  await expect(capability.setEnabled(enableImage)).rejects.toThrow("Capability loader not built");
  expect(calls.spawned).toEqual([]);
});

test("rollback stops the helper that enable started", async () => {
  const { capability, calls } = stubCamera({});
  const prepared = await capability.setEnabled(enableImage);
  expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
  calls.stopped.length = 0;
  await prepared!.rollback!(new Error("publication failed"));
  expect(calls.stopped).toEqual([5000]);
});

test("rollback leaves a helper that was already running", async () => {
  const { capability, calls } = stubCamera({ alivePid: 4000 });
  const prepared = await capability.setEnabled(enableImage);
  expect(calls.spawned).toEqual([]);
  await prepared!.rollback?.(new Error("publication failed"));
  expect(calls.stopped).toEqual([]);
});

test("a running helper without the current protocol is replaced with its feed", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, source: "image", arg: "/stub/blue.png", mirror: "on" },
  });
  const prepared = await capability.setEnabled({ ...enableImage, options: {} });
  expect(calls.stopped).toEqual([4000]);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "image", arg: "/stub/blue.png" }]);
  expect(calls.commands).toContainEqual({ action: "setMirror", mode: "on" });
  expect(calls.commands.some((c) => (c as { action: string }).action === "switch")).toBe(false);
  // The replacement belongs to this enable, so a failed publication stops it.
  calls.stopped.length = 0;
  await prepared!.rollback!(new Error("publication failed"));
  expect(calls.stopped).toEqual([5000]);
});

test("a running helper with the current protocol but no helper revision is replaced with its feed", async () => {
  // A helper from an earlier release reports the same shm protocol but rejects the stream source.
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, protocol: 3, source: "image", arg: "/stub/blue.png", mirror: "on" },
  });
  await capability.setEnabled({ ...enableImage, options: {} });
  expect(calls.stopped).toEqual([4000]);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "image", arg: "/stub/blue.png" }]);
  expect(calls.commands).toContainEqual({ action: "setMirror", mode: "on" });
  expect(calls.commands.some((c) => (c as { action: string }).action === "switch")).toBe(false);
});

test("a replaced helper that rejects the requested source fails enable and keeps the old feed", async () => {
  // For example --webcam on a host with no usable webcam: the outdated helper served an image.
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, protocol: 3, source: "image", arg: "/stub/blue.png", mirror: "on" },
    rejectSwitch: "no usable webcam",
  });
  await expect(
    capability.setEnabled({ ...enableImage, options: { kind: "webcam" } }),
  ).rejects.toThrow("no usable webcam");
  expect(calls.stopped).toEqual([4000]);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "image", arg: "/stub/blue.png" }]);
  expect(calls.commands).toContainEqual({ action: "setMirror", mode: "on" });
  expect(calls.commands).toContainEqual({ action: "switch", source: "webcam", arg: undefined });
});

test("a replaced helper switches to the requested source after it starts with the old feed", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, protocol: 3, source: "image", arg: "/stub/blue.png", mirror: "on" },
  });
  const prepared = await capability.setEnabled(enableImage);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "image", arg: "/stub/blue.png" }]);
  expect(calls.commands).toContainEqual({
    action: "switch",
    source: "image",
    arg: "/stub/red.png",
  });
  // The replacement belongs to this enable, so a failed publication stops it.
  calls.stopped.length = 0;
  await prepared!.rollback!(new Error("publication failed"));
  expect(calls.stopped).toEqual([5000]);
});

test("a replaced helper that already runs the requested source gets no switch", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, protocol: 3, source: "image", arg: "/stub/red.png" },
  });
  await capability.setEnabled(enableImage);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "image", arg: "/stub/red.png" }]);
  expect(calls.commands.some((c) => (c as { action: string }).action === "switch")).toBe(false);
});

test("a running helper with the current protocol and helper revision is reused", async () => {
  const { capability, calls } = stubCamera({ alivePid: 4000 });
  await capability.setEnabled({ ...enableImage, options: {} });
  expect(calls.stopped).toEqual([]);
  expect(calls.spawned).toEqual([]);
});

test("--build rebuilds and replaces a running helper", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, protocol: 3, source: "webcam", mirror: "auto" },
  });
  await capability.setEnabled({ ...enableImage, options: { forceBuild: "1" } });
  expect(calls.builds).toBe(1);
  expect(calls.stopped).toEqual([4000]);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "webcam", arg: undefined }]);
});

const failedFirstSource: CameraHelperReply = {
  ok: true,
  protocol: 3,
  source: "placeholder",
  mirror: "unset",
  initialError: "video has no video track",
};

test("enable fails and stops the new helper when the requested source fails to start", async () => {
  const { capability, calls } = stubCamera({ spawnedStatus: failedFirstSource });
  await expect(
    capability.setEnabled({ ...enableImage, options: { kind: "video", arg: "/stub/audio.mp4" } }),
  ).rejects.toThrow("camera source video failed: video has no video track");
  expect(calls.spawned.map((s) => s.pid)).toEqual([5000]);
  // The first stop runs before the spawn and finds no helper.
  expect(calls.stopped).toEqual([null, 5000]);
});

test("a feed carried over from an old helper that fails to start leaves the placeholder", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, source: "video", arg: "/stub/gone.mp4", mirror: "unset" },
    spawnedStatus: failedFirstSource,
  });
  const prepared = await capability.setEnabled({ ...enableImage, options: {} });
  expect(prepared).not.toBeNull();
  expect(calls.stopped).toEqual([4000]);
  expect(calls.spawned).toEqual([{ pid: 5000, source: "video", arg: "/stub/gone.mp4" }]);
});

test("enable fails when it asks an old helper's replacement for that helper's failing feed", async () => {
  const { capability, calls } = stubCamera({
    alivePid: 4000,
    status: { ok: true, source: "video", arg: "/stub/gone.mp4", mirror: "unset" },
    spawnedStatus: failedFirstSource,
  });
  await expect(
    capability.setEnabled({ ...enableImage, options: { kind: "video", arg: "/stub/gone.mp4" } }),
  ).rejects.toThrow("camera source video failed: video has no video track");
  expect(calls.spawned).toEqual([{ pid: 5000, source: "video", arg: "/stub/gone.mp4" }]);
  expect(calls.stopped).toEqual([4000, 5000]);
});

test("enable fails and stops the new helper when it does not report its source", async () => {
  const { capability, calls } = stubCamera({ spawnedStatus: new Error("helper timeout") });
  await expect(capability.setEnabled(enableImage)).rejects.toThrow(
    "camera helper did not report its source: helper timeout",
  );
  // The first stop runs before the spawn and finds no helper.
  expect(calls.stopped).toEqual([null, 5000]);
});

test("enable waits for a new helper that refuses its first status connections", async () => {
  const { capability, calls } = stubCamera({ refusedStatusReads: 2 });
  const prepared = await capability.setEnabled(enableImage);
  expect(prepared).not.toBeNull();
  // The first stop runs before the spawn and finds no helper.
  expect(calls.stopped).toEqual([null]);
  expect(calls.commands.filter((c) => (c as { action: string }).action === "status")).toHaveLength(
    3,
  );
});

test("enable fails and stops a new helper that refuses status connections until the deadline", async () => {
  const { capability, calls } = stubCamera({ refusedStatusReads: Number.POSITIVE_INFINITY });
  await expect(capability.setEnabled(enableImage)).rejects.toThrow(
    "camera helper did not report its source: connect ECONNREFUSED",
  );
  expect(calls.stopped).toEqual([null, 5000]);
});
