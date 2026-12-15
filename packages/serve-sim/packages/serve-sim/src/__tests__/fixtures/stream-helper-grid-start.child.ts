import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "../../state";

// Runs the real CLI entry with in-memory devices, as a session or (with SERVE_SIM_STREAM_HELPER=1
// from the test) as a stream helper. The test then starts the second device from the grid.
const hostExecFileSync = childProcess.execFileSync;
const booted = process.env.GRID_START_FIXTURE_BOOTED!;
const fresh = process.env.GRID_START_FIXTURE_SHUTDOWN!;
const devices = new Map([
  [booted, "Booted"],
  [fresh, "Shutdown"],
]);
const environments = new Map<string, Record<string, string>>();
const assets = join(stateDir(), "grid-start-assets");
mkdirSync(assets, { recursive: true });
const loader = join(assets, "libServeSimCapabilityLoader.dylib");
writeFileSync(loader, "");
const micDylib = join(assets, "libSimMicInjector.dylib");
writeFileSync(micDylib, "");

const listing = () =>
  JSON.stringify({
    devices: {
      iOS: [...devices].map(([udid, state]) => ({ udid, state, name: udid })),
    },
  });

const nativeCommand = (args: string[]): string => {
  const [command, udid] = args;
  if (command === "list" && args[1] === "devices") return listing();
  if (!udid || !devices.has(udid)) throw new Error(`Unexpected native command: ${args.join(" ")}`);
  if (command === "boot") {
    devices.set(udid, "Booted");
    return "";
  }
  if (command === "bootstatus" && devices.get(udid) === "Booted") return "";
  if (command === "shutdown") {
    devices.set(udid, "Shutdown");
    environments.delete(udid);
    return "";
  }
  if (command === "spawn" && args[2] === "launchctl") {
    if (devices.get(udid) !== "Booted")
      throw new Error("Process spawn via launchd failed because device is not booted.");
    const [, , , action, name, value] = args;
    const environment = environments.get(udid) ?? {};
    environments.set(udid, environment);
    if (action === "getenv" && name) return environment[name] ?? "";
    if (action === "setenv" && name && value !== undefined) {
      environment[name] = value;
      return "";
    }
    if (action === "unsetenv" && name) {
      delete environment[name];
      return "";
    }
  }
  throw new Error(`Unexpected native command: ${args.join(" ")}`);
};

mock.module("child_process", () => ({
  ...childProcess,
  execSync: (command: string) => {
    if (/^xcrun simctl list devices(?: booted)? -j$/.test(command)) return listing();
    throw new Error(`Unexpected host command: ${command}`);
  },
  execFileSync: (command: string, args: string[], options: unknown) => {
    if (command === "/usr/sbin/sysctl" && args.join(" ") === "-n kern.bootsessionuuid")
      return hostExecFileSync(command, args, options as any);
    throw new Error(`Unexpected host executable: ${command}`);
  },
}));
const simctlModule = await import("../../simctl");
mock.module("../../simctl", () => ({
  ...simctlModule,
  simctl: async (args: string[]) => nativeCommand(args),
  simctlRaw: async (args: string[]) => nativeCommand(args),
  simctlSync: nativeCommand,
}));
const assetModule = await import("../../capabilities/runtime/assets");
mock.module("../../capabilities/runtime/assets", () => ({
  ...assetModule,
  capabilityLoaderPath: () => loader,
  capabilityLoaderDir: () => assets,
}));
const simulatorHost = await import("../../simulator-host");
mock.module("../../simulator-host", () => ({ ...simulatorHost, openSimulatorHost: () => {} }));
const native = await import("../../native");
mock.module("../../native", () => ({
  ...native,
  NativeHid: class {},
  NativeCapture: class {
    async updateStreamSettings() {}
    async stop() {}
  },
}));
const deviceSession = await import("../../device-session");
spyOn(deviceSession.DeviceSession.prototype, "start").mockImplementation(
  function (this: InstanceType<typeof deviceSession.DeviceSession>) {
    (this as any).phase = "running";
    return Promise.resolve();
  },
);
// The mic capability is the real one, with a stand-in for the host helper: the devices are not
// real, and a real helper would stay after this process.
const micRuntime = await import("../../capabilities/mic/runtime");
mock.module("../../capabilities/mic/runtime", () => ({
  ...micRuntime,
  micCapability: micRuntime.createMicCapability({
    locateDylib: () => micDylib,
    locateHelper: () => "/stub/serve-sim-mic-helper",
    assertLoaderBuilt: () => {},
    ensureHelper: async ({ udid }) => ({
      shmName: micRuntime.micShmNameForUdid(udid),
      spawnedPid: null,
    }),
    stopHelper: () => {},
  }),
  stopMicHelperDuringShutdown: () => {},
}));

const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = reservation.port!;
await reservation.stop(true);
process.argv = [
  process.execPath,
  "serve-sim",
  booted,
  "--port",
  String(port),
  "--host",
  "127.0.0.1",
  "--quiet",
  "--require-token",
  "--disable",
  "camera",
  "--disable",
  "clipboard",
];
await import("../../index");
