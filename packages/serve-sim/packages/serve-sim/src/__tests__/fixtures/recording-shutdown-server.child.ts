import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

// Exercise the real CLI, DeviceSession recording lifecycle, and state/report files.
// Only the host/native boundaries and the 65-second timer are controlled here.
const directory = process.env.SERVE_SIM_STATE_DIR!;
const device = "00000000-0000-0000-0000-000000000288";
const events = join(directory, "events.ndjson");
const output = join(directory, "recording.mp4");
const manifest = join(directory, "session.json");
const event = (name: string) =>
  appendFileSync(
    events,
    JSON.stringify({
      name,
      statePresent: existsSync(join(directory, `server-${device}.json`)),
      reportPresent: existsSync(join(directory, `recording-shutdown-failed-${process.pid}.json`)),
    }) + "\n",
  );
const completed = new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
const foregroundModule = await import("../../foreground-tracker");
const foregroundTracker = foregroundModule.createForegroundTrackerCache({
  frontmostApp: async () => null,
  restartDelayMs: 1,
  spawnLogStream: () => {
    event("foreground-start");
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { destroy() {} }),
      kill() {
        event("foreground-stop");
        child.emit("exit", 0);
        return true;
      },
    });
    return child as unknown as ChildProcess;
  },
});
foregroundTracker.subscribe(device);
mock.module("../../foreground-tracker", () => ({ ...foregroundModule, foregroundTracker }));

mock.module("child_process", () => ({
  ...childProcess,
  execSync: (command: string) => {
    if (command === "xcrun simctl list devices -j") {
      return JSON.stringify({ devices: { iOS: [{ udid: device, state: "Booted" }] } });
    }
    if (command === `xcrun simctl bootstatus ${device} -b`) return "";
    throw new Error(`Unexpected host command: ${command}`);
  },
  execFileSync: () => {
    throw new Error("Unexpected host executable");
  },
}));
const simctlModule = await import("../../simctl");
mock.module("../../simctl", () => ({
  ...simctlModule,
  simctl: async (args: string[]) => {
    if (args.join(" ") === `boot ${device}`)
      throw new Error("Unable to boot device in current state: Booted");
    if (args.join(" ") === "list devices -j")
      return JSON.stringify({ devices: { iOS: [{ udid: device, state: "Booted" }] } });
    if (args.join(" ") === `bootstatus ${device} -b`) return "";
    throw new Error(`Unexpected host command: ${args.join(" ")}`);
  },
}));
mock.module("../../capabilities/clipboard/session", () => ({
  createClipboardSession: () => ({
    initialize: async () => {},
    // The CLI releases the session itself, so its disposal must not release the reader first.
    dispose: async (options?: { release?: boolean }) => {
      event(options?.release === false ? "clipboard-dispose" : "clipboard-release");
      if (process.env.RECORDING_SHUTDOWN_DISPOSE_FAIL === "1") {
        throw new Error("clipboard disposal failed");
      }
      if (process.env.RECORDING_SHUTDOWN_PAUSE_DISPOSE === "1") {
        await new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
      }
    },
  }),
}));
const simulatorHost = await import("../../simulator-host");
mock.module("../../simulator-host", () => ({ ...simulatorHost, openSimulatorHost: () => {} }));
const native = await import("../../native");
mock.module("../../native", () => ({
  ...native,
  NativeHid: class {},
  NativeCapture: class {
    async startRecording() {
      writeFileSync(output, "unfinished");
    }
    async stopRecording() {
      event("writer-start");
      await completed;
      writeFileSync(output, "finished");
      event("writer-finish");
      if (process.env.RECORDING_SHUTDOWN_FAIL === "1")
        throw new Error("delayed native finish failed");
      writeFileSync(manifest, "{}");
      return manifest;
    }
  },
}));
const launchManager = await import("../../capabilities/runtime/manager");
let armed = false;
mock.module("../../capabilities/runtime/manager", () => ({
  ...launchManager,
  applyDefaultCapabilities: async (
    ...args: Parameters<typeof launchManager.applyDefaultCapabilities>
  ) => {
    if (args[3]?.armSession) armed = true;
    return [];
  },
  disarmStaleCapabilityLoader: async () => {},
  armCapabilityLoader: async () => {
    armed = true;
  },
  devicesArmedHere: () => (armed ? [device] : []),
  waitForLaunchUpdates: async () => {},
  releaseSession: async () => {
    event("device-disarm");
    if (process.env.RECORDING_SHUTDOWN_RELEASE_FAIL === "1") {
      throw new Error("device release failed");
    }
    armed = false;
  },
  releaseSessionSync: () => {
    event("device-disarm-sync");
    armed = false;
  },
}));
const { captureRuntime } = await import("../../capabilities/network-capture/runtime");
spyOn(captureRuntime, "disableAll").mockImplementation(async () => {
  event("capture-disable");
});
const { DeviceSession } = await import("../../device-session");
spyOn(DeviceSession.prototype, "start").mockImplementation(
  function (this: InstanceType<typeof DeviceSession>) {
    (this as any).phase = "running";
    return Promise.resolve();
  },
);
const setTimeoutOriginal = globalThis.setTimeout;
globalThis.setTimeout = ((callback: TimerHandler, ms?: number, ...args: unknown[]) =>
  setTimeoutOriginal(callback, ms === 65_000 ? 50 : ms, ...args)) as typeof setTimeout;

const portReservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const port = portReservation.port!;
await portReservation.stop(true);
process.argv = [process.execPath, "serve-sim", device, "--port", String(port), "--quiet"];
await import("../../index");
