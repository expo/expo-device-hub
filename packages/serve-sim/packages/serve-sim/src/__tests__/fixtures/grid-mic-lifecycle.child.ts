import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as sessions from "../../device-session";
import * as commands from "../../simctl";
import { useTempStateDir } from "../helpers";

// The grid stops and starts a Simulator through the middleware routes. This fixture keeps the
// device and launchd's environment in memory: a shutdown ends the environment, as on a device.
const UDID = "5A1F0C2E-7B3D-4E6A-9C8B-0D1E2F3A4B5C";
const INSERT = "DYLD_INSERT_LIBRARIES";
let deviceState: "Booted" | "Shutdown" = "Booted";
const launchd = new Map<string, string>();
// How many of the next changes to launchd's insert variable fail, as when launchd refuses them.
let refusedInsertChanges = 0;

mock.module("../../device-session", () => ({
  ...sessions,
  retireDeviceSession: async () => {},
}));
function native(args: string[]): string {
  const line = args.join(" ");
  if (line === "list devices -j") {
    return JSON.stringify({
      devices: { "iOS-27-0": [{ udid: UDID, name: "iPhone", state: deviceState }] },
    });
  }
  if (args[1] !== UDID) throw new Error(`Unexpected device in native command: ${line}`);
  if (args[0] === "shutdown") {
    deviceState = "Shutdown";
    launchd.clear();
    return "";
  }
  if (args[0] === "boot") {
    deviceState = "Booted";
    return "";
  }
  if (args[0] === "bootstatus") return "";
  if (args[0] === "spawn" && args[2] === "launchctl") {
    if (deviceState !== "Booted") throw new Error(`Device is not booted: ${line}`);
    if (args[3] === "getenv") return launchd.get(args[4]!) ?? "";
    if (args[4] === INSERT && refusedInsertChanges > 0) {
      refusedInsertChanges--;
      throw new Error(`launchd refused: ${line}`);
    }
    if (args[3] === "setenv") {
      launchd.set(args[4]!, args[5]!);
      return "";
    }
    if (args[3] === "unsetenv") {
      launchd.delete(args[4]!);
      return "";
    }
  }
  throw new Error(`Unexpected native command: ${line}`);
}
mock.module("../../simctl", () => ({
  ...commands,
  simctl: async (args: string[]) => native(args),
  simctlSync: (args: string[]) => native(args),
}));

const {
  applyDefaultCapabilities,
  capabilityLoaderPath,
  devicesArmedHere,
  releaseSession,
  withAppLaunchState,
} = await import("../../capabilities/runtime/manager");
const { clearRegisteredCapabilities, registerCapability } =
  await import("../../capabilities/runtime/registry");
const { readLaunchState } = await import("../../capabilities/runtime/state");
const { createMicCapability, enableMic, micShmNameForUdid } =
  await import("../../capabilities/mic/runtime");
const { simMiddleware } = await import("../../middleware");

const TOKEN = "grid-mic-test-token";
let state: ReturnType<typeof useTempStateDir>;
let micDylib: string;
let stoppedHelpers: string[];
let ensuredSources: (string | null)[];
let micDeps: NonNullable<Parameters<typeof createMicCapability>[0]>;
let middleware: ReturnType<typeof simMiddleware> | undefined;

beforeEach(() => {
  state = useTempStateDir();
  deviceState = "Booted";
  launchd.clear();
  refusedInsertChanges = 0;
  micDylib = join(state.dir, "libSimMicInjector.dylib");
  writeFileSync(micDylib, "");
  stoppedHelpers = [];
  ensuredSources = [];
  // The helper is a stand-in: one helper runs for the device, and every enable reuses it.
  micDeps = {
    locateDylib: () => micDylib,
    locateHelper: () => "/stub/serve-sim-mic-helper",
    ensureHelper: async ({ udid, source }) => {
      ensuredSources.push(source?.kind ?? null);
      return {
        shmName: micShmNameForUdid(udid),
        spawnedPid: null,
        ...(source?.kind === "stream" ? { streamSelection: "0123456789abcdef-1" } : {}),
      };
    },
    stopHelper: (udid) => void stoppedHelpers.push(udid),
  };
  clearRegisteredCapabilities();
  registerCapability(createMicCapability(micDeps));
});

afterEach(async () => {
  refusedInsertChanges = 0;
  await middleware?.dispose?.();
  middleware = undefined;
  for (const udid of devicesArmedHere()) await releaseSession(udid, process.pid, () => {});
  clearRegisteredCapabilities();
  state.restore();
});

async function gridRequest(
  action: "shutdown" | "start",
): Promise<{ status: number | undefined; body: unknown }> {
  const response = await middleware!(
    new Request(`http://localhost/.sim/grid/api/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ udid: UDID }),
    }),
  );
  return { status: response?.status, body: await response?.json() };
}

async function grid(action: "shutdown" | "start"): Promise<void> {
  expect(await gridRequest(action)).toEqual({ status: 200, body: { ok: true } });
}

const inserted = () => (launchd.get(INSERT) ?? "").split(":").filter(Boolean);

function sessionMiddleware(startupCapabilities?: { enable: string[]; disable: string[] }) {
  // Clipboard is unmanaged, so each launchd change in this fixture comes from the mic path.
  return simMiddleware({
    execToken: TOKEN,
    requirePreviewToken: true,
    clipboard: "unmanaged",
    startupCapabilities,
  });
}

test("grid stop, start, launch and enable keep the mic injector in DYLD_INSERT_LIBRARIES", async () => {
  // Session start arms the default mic.
  expect(await applyDefaultCapabilities(UDID, null, {}, { armSession: true })).toEqual(["mic"]);
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);
  middleware = sessionMiddleware({ enable: [], disable: [] });

  await grid("shutdown");
  expect(deviceState).toBe("Shutdown");
  // The session still owns the record, and its helper still runs.
  expect(readLaunchState(UDID)?.capabilities.mic).toMatchObject({
    name: "mic",
    dylib: micDylib,
    loadPhase: "startup",
    ownerPids: [process.pid],
  });
  expect(readLaunchState(UDID)?.sessionPids).toEqual([process.pid]);
  expect(stoppedHelpers).toEqual([]);
  expect(devicesArmedHere()).toContain(UDID);
  expect(inserted()).toEqual([]);

  await grid("start");
  expect(deviceState).toBe("Booted");
  // Armed before any launch: an app that the user opens on the device loads the injector too.
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);
  expect(ensuredSources).toEqual([null, null]);
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([process.pid]);

  let insertedAtLaunch: string[] | undefined;
  await withAppLaunchState(UDID, { bundleId: "com.example.app", launchArgs: [] }, async () => {
    insertedAtLaunch = inserted();
  });
  expect(insertedAtLaunch).toEqual([capabilityLoaderPath(), micDylib]);

  // A later enable, as from the CLI, changes the source and keeps the startup image.
  const enabled = await enableMic(UDID, { source: { kind: "stream" }, ownerPid: null }, micDeps);
  expect(enabled).toEqual({
    shmName: micShmNameForUdid(UDID),
    spawnedPid: null,
    streamSelection: "0123456789abcdef-1",
  });
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);
  expect(readFileSync(launchd.get("SERVE_SIM_CAPABILITIES_CONFIG")!, "utf8")).toContain(
    micShmNameForUdid(UDID),
  );
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([process.pid]);
  expect(stoppedHelpers).toEqual([]);

  // Session teardown releases the record, and that stops the helper.
  for (const udid of devicesArmedHere()) {
    await releaseSession(udid, process.pid, (capability) => {
      if (capability.name === "mic") stoppedHelpers.push(udid);
    });
  }
  expect(stoppedHelpers).toEqual([UDID]);
  expect(readLaunchState(UDID)).toBeNull();
});

test("a standalone mic record stays through a grid stop and applies again at grid start", async () => {
  await enableMic(UDID, { source: { kind: "silence" }, ownerPid: null }, micDeps);
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([]);
  middleware = sessionMiddleware({ enable: [], disable: [] });

  await grid("shutdown");
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([]);
  expect(stoppedHelpers).toEqual([]);

  await grid("start");
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);
  // The record keeps no owner, so it still outlives this session.
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([]);
});

test("grid start arms a device that this session did not start before", async () => {
  deviceState = "Shutdown";
  middleware = sessionMiddleware({ enable: [], disable: [] });
  await grid("start");
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);
  expect(readLaunchState(UDID)?.capabilities.mic?.ownerPids).toEqual([process.pid]);
  expect(devicesArmedHere()).toContain(UDID);
});

test("grid start arms no mic for --disable mic, and none without session overrides", async () => {
  deviceState = "Shutdown";
  middleware = sessionMiddleware({ enable: [], disable: ["mic"] });
  await grid("start");
  expect(inserted()).toEqual([]);
  expect(readLaunchState(UDID)).toBeNull();
  await middleware.dispose?.();

  // An embedded server and a stream helper give no overrides, so a grid start arms nothing.
  deviceState = "Shutdown";
  middleware = sessionMiddleware(undefined);
  await grid("start");
  expect(inserted()).toEqual([]);
  expect(readLaunchState(UDID)).toBeNull();
  expect(ensuredSources).toEqual([]);
});

test("grid start arms only the mic, and no other default capability", async () => {
  // A second default capability, as the camera or the clipboard is in the CLI. A session arms
  // such a capability once, at session start.
  const prepared: string[] = [];
  const otherDylib = join(state.dir, "libOther.dylib");
  writeFileSync(otherDylib, "");
  registerCapability({
    name: "other",
    defaultEnabled: true,
    scope: "userApps",
    loadPhase: "startup",
    setEnabled: async ({ enabled }) => {
      if (enabled) prepared.push("other");
      return enabled ? { dylib: otherDylib } : null;
    },
  });

  deviceState = "Shutdown";
  middleware = sessionMiddleware({ enable: [], disable: [] });
  await grid("start");
  expect(ensuredSources).toEqual([null]);
  expect(prepared).toEqual([]);
  expect(Object.keys(readLaunchState(UDID)?.capabilities ?? {})).toEqual(["mic"]);
  expect(inserted()).toEqual([capabilityLoaderPath(), micDylib]);

  // The same call without the limit, as at session start, does prepare it.
  expect(await applyDefaultCapabilities(UDID, null, {}, { armSession: true })).toEqual([
    "mic",
    "other",
  ]);
  expect(prepared).toEqual(["other"]);
});

test("grid start fails with status 500 when a failed arming cannot be taken back", async () => {
  deviceState = "Shutdown";
  middleware = sessionMiddleware({ enable: [], disable: [] });

  // launchd refuses the insert once: the publication fails and is withdrawn. The device starts
  // without the mic, and the start succeeds.
  refusedInsertChanges = 1;
  await grid("start");
  expect(inserted()).toEqual([]);
  expect(readLaunchState(UDID)).toBeNull();
  expect(refusedInsertChanges).toBe(0);

  // launchd refuses every change: the launch environment cannot be restored either. It is then
  // unknown, so the start must not report success.
  await grid("shutdown");
  refusedInsertChanges = Number.POSITIVE_INFINITY;
  const failed = await gridRequest("start");
  expect(failed).toEqual({
    status: 500,
    body: {
      ok: false,
      error: `Could not restore capability launch state on ${UDID}. Retry cleanup before launching apps.`,
    },
  });
});
