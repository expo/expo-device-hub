#!/usr/bin/env node
import { isSimulatorUdid, type SimulatorBootIdentity } from "./capabilities/runtime/state";
import {
  checkResidentEgressBoot,
  egressGuardCapability,
  egressPolicyOverride,
  requiredEgressStartup,
} from "./egress";
import {
  prepareDeviceOnce,
  retireDevicesInBackground,
  startDeviceInProcess,
} from "./device-lifecycle";
import {
  RECORDING_FINALIZATION_WAIT_MS,
  RECORDING_RECONCILIATION_WAIT_MS,
} from "./recording-timeouts";
import { timeStartup } from "./startup-timing";
import { SingleDevicePolicy } from "./single-device";
import { captureRuntime } from "./capabilities/network-capture";
import { rebootedWithCaptureSince } from "./capabilities/network-capture";
import { Command, InvalidArgumentError } from "commander";
import { execFileSync, execSync, spawn as nodeSpawn, type ChildProcess } from "child_process";
import {
  existsSync,
  statSync,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { createHash, randomBytes } from "crypto";
import { networkInterfaces, tmpdir } from "os";
import { extname, join, resolve } from "path";
import WebSocket from "ws";
import { onCliInputReady } from "./socket/cli-input";
import { TouchGesture, sendTouchGestureToWs } from "./touch-gesture";
import {
  stateDir,
  stateFileForDevice,
  recordingShutdownFailureFile,
  listStateFiles,
  inProcessServeSimState,
  previewStartupPayload,
  writeServeSimState,
  clearServeSimState,
  serverBaseUrl,
  type ServeSimDeviceState,
  type StreamSettings,
  type WebRtcIceServer,
} from "./state";
import { ensureStateDir } from "./state-paths";
import { textToKeyEvents, UnsupportedCharacterError, sendKeyEventsToWs } from "./text-to-keys";
import { logBufferCache } from "./log-buffer";
import { foregroundTracker } from "./foreground-tracker";
import { crashRuntime } from "./crash/runtime";
import { dirnameOf, sleepSync, isPortFree, servePreview } from "./runtime";
import { isLoopbackHost } from "./middleware-utils";
import { runRecordingShutdown, runShutdownSteps } from "./shutdown-budget";
import { launchAppAsync } from "./launch-app";
import { validatedAdditionalDylibs } from "./capabilities/runtime/additional-dylibs";
import { simctl, BOOT_TIMEOUT_MS } from "./simctl";
import {
  assertKnownCapabilities,
  capabilitiesToApply,
  missingCapabilities,
  registerCapability,
} from "./capabilities";
import {
  applyDefaultCapabilities,
  armCapabilityLoader,
  CapabilityRollbackError,
  capabilityLoaderPath,
  devicesArmedHere,
  disarmStaleCapabilityLoader,
  releaseSessionSync,
  releaseSession,
  reserveDeviceSession,
  stopLaunchSession,
  waitForLaunchUpdates,
} from "./capabilities/runtime/manager";
import { LaunchStateLockTimeoutError, withLaunchStateLock } from "./capabilities/runtime/lock";
import { assertNoResidentEgress } from "./egress-resources";
import { parseCaptureFields } from "./capabilities/network-capture";
import { parseCaptureProxy } from "./capabilities/network-capture";
import { killOwnListeners } from "./ports";
import { bootDevice, findBootedDevice, resolveDevice, resolveDeviceMatches } from "./device";
import { openSimulatorHost } from "./simulator-host";
import { installAppInvocation, redactHostPaths, runInvocation } from "./host-actions-utils";
import { prepareAppInstall } from "./app-install-worker";
import { runStreamDebugLog, startStreamDebugLog } from "./stream-debug-log";
import { clipboardCapability } from "./capabilities/clipboard";
import { permissions } from "./permissions";
import { uiSettings } from "./ui-settings";
import { debugCli, debugHelper, debugState } from "./debug";
import type { EventLogEntry } from "./event-log";
import { formatEventLogLine } from "./event-log-format";
import {
  cameraStateDir as simcamStateDir,
  cameraHelperBundlesFile as helperBundlesFile,
  cameraHelperPidFile as helperPidFile,
  cameraHelperSocketFile as helperSocketFile,
  isCameraHelperAlive as isHelperAlive,
  readCameraStatus,
  stopCameraHelper,
  readInjectedCameraBundles as readInjectedBundles,
  sendCameraHelperCommand as sendHelperCommand,
} from "./camera-helper";
import { parseIceUrlList, streamHelperArgs, streamSettingsEqual } from "./stream-runtime-args";
import {
  MAX_MJPEG_STREAM_FPS,
  MAX_VIDEO_STREAM_FPS,
  normalizeStreamEncoderSettings,
} from "./stream-settings";
import { sessionConfigurationSchema } from "./session-configuration";
import { adoptSession, bootSession, sessionEnvironment, startSessionOwner } from "./session-owner";
import { parseHingeAngle } from "./hinge-angle";
import { CA_DEBUG_ALIASES, CA_DEBUG_FLAGS } from "./ca-debug";
import { readHingeStateFromWs, sendHingeAngleToWs } from "./hinge-command";
import {
  finishDeviceRecordingsForShutdown,
  getDeviceSession,
  startDeviceSession,
} from "./device-session";
import { recordingShutdownGraceMs, stopForStreamReplacement, stopProcess } from "./stop-process";
import { captureHarPaths, followCaptureHar } from "./capabilities/network-capture";

// Budget for capture teardown and capability disarming together.
const SHUTDOWN_TIMEOUT_MS = 20_000;
const RECORDING_SHUTDOWN_TIMEOUT_MS = 65_000;
const CAPTURE_SHUTDOWN_SHARE_MS = 12_000;

// `import.meta.dir` is Bun-only; resolve once via fileURLToPath so the bundled
// CLI works under plain `node` too.
const __dirname = dirnameOf(import.meta.url);

// Stamped in at build time (see build.ts), mirroring __PREVIEW_HTML_B64__. In
// the un-bundled dev run the define is absent, so fall back to reading the
// package.json that sits next to the source / dist bin.
declare const __SERVE_SIM_VERSION__: string | undefined;
function resolveVersion(): string {
  if (typeof __SERVE_SIM_VERSION__ === "string") return __SERVE_SIM_VERSION__;
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// Embed the Swift helper so `bun build --compile` produces a self-contained
// `serve-sim` binary. In dev / the un-compiled ESM bin the returned path is a
// real file on disk; inside a compiled binary it points at bun's virtual FS
// and we extract the bytes to a cached location on first use.

type ServerState = ServeSimDeviceState;
let replacementRecordingFailed = false;

async function replaceHelper(state: ServerState): Promise<void> {
  const result = await stopForStreamReplacement(state);
  if (result.forced) {
    console.error(
      `Previous serve-sim helper ${state.pid} required SIGKILL during stream-settings replacement.`,
    );
  }
  if (result.recordingError) {
    replacementRecordingFailed = true;
    process.exitCode = 1;
    console.error(
      `Recording finalization failed while replacing helper ${state.pid}: ${result.recordingError}. Starting the replacement helper.`,
    );
  }
}

type StreamRuntimeOptions = StreamSettings;
function readState(udid?: string): ServerState | null {
  if (udid) {
    return readStateFile(stateFileForDevice(udid));
  }
  // No udid: return the first live device state
  for (const file of listStateFiles()) {
    const state = readStateFile(file);
    if (state) return state;
  }
  return null;
}

/**
 * Snapshot simctl's boot state once per `readStateFile` batch. A full
 * `simctl list devices -j` is ~50ms; doing it per-state multiplied the cost
 * by the number of running helpers. We cache for 1 second so a flurry of
 * readStateFile() calls (e.g. readAllStates loop) shares one lookup.
 */
let bootedSnapshot: { at: number; booted: Set<string> | null } = { at: 0, booted: null };
function getBootedUdids(): Set<string> | null {
  const now = Date.now();
  if (bootedSnapshot.booted && now - bootedSnapshot.at < 1000) {
    return bootedSnapshot.booted;
  }
  try {
    const output = execSync("xcrun simctl list devices booted -j", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3_000,
    });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; state: string }>>;
    };
    const booted = new Set<string>();
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.state === "Booted") booted.add(device.udid);
      }
    }
    bootedSnapshot = { at: now, booted };
    return booted;
  } catch {
    // simctl lookup failed (Xcode offline, etc.) — we can't prove the device
    // is shutdown, so don't treat as stale. Returns null so caller skips the
    // booted check for this invocation.
    return null;
  }
}

function readDeviceState(deviceArg?: string): ServerState | null {
  if (!deviceArg) return readState();
  const direct = readState(deviceArg);
  if (direct) return direct;
  const states = resolveDeviceMatches(deviceArg)
    .map((udid) => readState(udid))
    .filter((state) => state !== null);
  if (states.length > 1) {
    console.error(
      `Ambiguous streaming device "${deviceArg}": ${states.map((state) => state.device).join(", ")}. Use --device <UDID> to select one.`,
    );
    process.exit(1);
  }
  return states[0] ?? null;
}

function readStateFile(file: string): ServerState | null {
  try {
    if (!existsSync(file)) {
      debugState("state file missing %s", file);
      return null;
    }
    const state = JSON.parse(readFileSync(file, "utf-8")) as ServerState;
    try {
      process.kill(state.pid, 0);
    } catch {
      // Helper process is gone — drop the file.
      debugState("helper pid %d dead, removing stale state %s", state.pid, file);
      unlinkSync(file);
      return null;
    }
    // The helper is alive, but the simulator it was bound to may have been
    // shut down (Simulator.app quit, machine slept, `simctl shutdown`, etc.).
    // When that happens the helper keeps accepting /stream.mjpeg connections
    // but never emits frames, so clients hang on "Connecting...". Detect and
    // recycle here so --detach / --list always return a working stream.
    const booted = getBootedUdids();
    if (booted && !booted.has(state.device)) {
      if (rebootedWithCaptureSince(state.device, bootedSnapshot.at)) {
        debugState("keeping state for capture reboot on device %s", state.device);
        return state;
      }
      if (state.pid === process.pid) {
        // The state belongs to *this* process (an in-process/preview server
        // recorded its own pid via inProcessServeSimState). Never SIGTERM
        // ourselves — that would take the whole server down. Just drop the
        // stale file; the live server reaps its own sessions on grid polls.
        debugState("dropping own stale state for non-booted device %s", state.device);
        try {
          unlinkSync(file);
        } catch {}
        return null;
      }
      debugState(
        "helper pid %d bound to non-booted device %s — killing stale helper",
        state.pid,
        state.device,
      );
      console.error(
        `[serve-sim] Helper pid ${state.pid} is bound to device ${state.device} which is no longer booted — killing stale helper.`,
      );
      try {
        process.kill(state.pid, "SIGTERM");
      } catch {}
      try {
        unlinkSync(file);
      } catch {}
      return null;
    }
    debugState("state ok pid=%d device=%s port=%d", state.pid, state.device, state.port);
    return state;
  } catch (err) {
    debugState("readStateFile threw for %s: %o", file, err);
    return null;
  }
}

function readAllStates(): ServerState[] {
  const states: ServerState[] = [];
  for (const file of listStateFiles()) {
    const state = readStateFile(file);
    if (state) states.push(state);
  }
  return states;
}

function writeState(state: ServerState) {
  writeServeSimState(state);
  debugState("wrote state pid=%d device=%s port=%d", state.pid, state.device, state.port);
}

// `ws` rather than the global WebSocket: the package supports Node 20, where the global is
// undefined, and a header keeps the token out of request URLs and proxy logs.
function openHelperSocket(state: ServerState): WebSocket {
  return new WebSocket(
    state.wsUrl,
    state.token ? { headers: { Authorization: `Bearer ${state.token}` } } : undefined,
  );
}

function helperMessage(opcode: number, payload?: unknown): Uint8Array {
  if (payload === undefined) return Uint8Array.of(opcode);
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const message = new Uint8Array(1 + json.length);
  message[0] = opcode;
  message.set(json, 1);
  return message;
}

function sendHelperMessage(state: ServerState, message: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = openHelperSocket(state);
    ws.binaryType = "arraybuffer";
    onCliInputReady(
      ws,
      state.inputAdmission === true,
      () => {
        ws.send(message);
        setTimeout(() => {
          ws.close();
          resolve();
        }, 50);
      },
      reject,
    );
    ws.onerror = () => {
      console.error("Failed to connect to serve-sim server at", state.wsUrl);
      reject(new Error("WebSocket connection failed"));
    };
  });
}

function clearState(udid?: string) {
  if (udid) {
    debugState("clearState device=%s", udid);
    try {
      unlinkSync(stateFileForDevice(udid));
    } catch {}
  } else {
    debugState("clearState (all)");
    for (const file of listStateFiles()) {
      try {
        unlinkSync(file);
      } catch {}
    }
  }
}

// ─── Device helpers ───

/**
 * Pick a sensible default device to boot when the user runs `serve-sim` with
 * no booted simulator. Prefers an available iPhone on the newest iOS runtime.
 */
function pickDefaultDevice(): { udid: string; name: string } | null {
  try {
    const output = execSync("xcrun simctl list devices -j", { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<
        string,
        Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>
      >;
    };
    const iosRuntimes = Object.keys(data.devices)
      .filter((k) => /SimRuntime\.iOS-/i.test(k))
      .sort((a, b) => {
        const va = (a.match(/iOS-(\d+)-(\d+)/) ?? []).slice(1).map(Number);
        const vb = (b.match(/iOS-(\d+)-(\d+)/) ?? []).slice(1).map(Number);
        return (vb[0] ?? 0) - (va[0] ?? 0) || (vb[1] ?? 0) - (va[1] ?? 0);
      });
    for (const runtime of iosRuntimes) {
      const devices = data.devices[runtime] ?? [];
      const iphone = devices.find((d) => d.isAvailable !== false && /^iPhone\b/i.test(d.name));
      if (iphone) return { udid: iphone.udid, name: iphone.name };
    }
  } catch {}
  return null;
}

const startupDeviceNames = new Map<string, string>();

function getDeviceName(udid: string): string | null {
  return readDeviceNamesByUdid().get(udid) ?? null;
}

function readDeviceNamesByUdid(): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const output = execSync("xcrun simctl list devices -j", { encoding: "utf-8" });
    const data = JSON.parse(output) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
    };
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        names.set(device.udid, device.name);
        startupDeviceNames.set(device.udid, device.name);
      }
    }
  } catch {}
  return names;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getLocalNetworkIP(): string | null {
  const interfaces = networkInterfaces();
  for (const ifaces of Object.values(interfaces)) {
    for (const iface of ifaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return null;
}

async function findAvailablePort(start: number): Promise<number> {
  const usedPorts = new Set(readAllStates().map((s) => s.port));
  for (let port = start; port < start + 100; port++) {
    if (usedPorts.has(port)) continue;
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No available port found in range ${start}-${start + 99}`);
}

async function ensureBooted(udid: string, openHost = true): Promise<void> {
  await bootDevice(udid);
  if (openHost) {
    try {
      openSimulatorHost(udid);
    } catch {}
  }
  // Only clean up a capability loader an earlier session left behind. Arming belongs to
  // launchApp and enableCapabilities: this runs in the stream helper too, and a
  // helper arming after its parent disarmed would leave the insert set.
  await timeStartup("stale-loader-cleanup", () => disarmStaleCapabilityLoader(udid), udid, {
    isSuccessful: (result) => result !== false,
  });
}

/**
 * Clears only the simulators this process armed. The insert and the config are
 * shared by every serve-sim on a device, so a session that armed nothing must
 * leave another session's capabilities alone. Runs at most once per device.
 */
function disarmDevicesArmedHere(): void {
  for (const udid of devicesArmedHere()) {
    try {
      releaseSessionSync(udid, process.pid, (capability) => {
        if (capability.name === "camera") stopCameraHelper(udid);
      });
    } catch (error) {
      console.error(
        `Could not clean up capabilities on ${udid}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

let sessionStopping = false;
let previewShutdownReady = false;
let releasingDevices: Promise<void> | undefined;

function disarmDevicesArmedHereAsync(): Promise<void> {
  return (releasingDevices ??= (async () => {
    await waitForLaunchUpdates();
    // Per device, like disarmDevicesArmedHere: one device that fails to release (shut down while
    // another session holds it) must not leave the devices after it armed.
    for (const udid of devicesArmedHere()) {
      try {
        await releaseSession(udid, process.pid, (capability) => {
          if (capability.name === "camera") stopCameraHelper(udid);
        });
      } catch (error) {
        console.error(
          `Could not clean up capabilities on ${udid}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  })());
}

// A stream helper outlives the session that spawned it, so it must not arm the
// device: arming after its parent disarmed would leave the insert set for good.
// Its preview middleware leaves the clipboard reader alone for the same reason.
const STREAM_HELPER_ENV = "SERVE_SIM_STREAM_HELPER";

// ─── Preview server lifecycle ───

/** Resolve the command to re-exec this CLI (compiled binary or `node …js`). */
function reExecArgs(extra: string[]): { command: string; args: string[] } {
  // Compiled standalone binary: argv[0] is the serve-sim binary itself.
  if (process.argv[0] && /(^|\/)serve-sim$/.test(process.argv[0])) {
    return { command: process.argv[0], args: extra };
  }
  // Running the JS bundle: `node /path/to/serve-sim.js`.
  return { command: process.argv[0]!, args: [process.argv[1]!, ...extra] };
}

/** Poll for the state file a re-exec'd preview server writes once it's serving. */
async function waitForStateFile(udid: string, timeoutMs = 150_000): Promise<ServerState | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = readState(udid);
    if (state) return state;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

/**
 * Start a preview server that streams `udid` in-process — it re-execs this CLI
 * in `serve` mode rather than spawning the old Swift helper. Detached + unref'd
 * for daemon mode (`--detach`); attached otherwise so the caller can monitor it.
 */
async function startHelper(
  udid: string,
  port: number,
  opts: { detach: boolean; stream?: StreamSettings },
): Promise<{ pid: number; child?: ChildProcess }> {
  debugHelper("startHelper udid=%s port=%d detach=%s", udid, port, opts.detach);

  const host = "127.0.0.1";
  ensureStateDir();
  killOwnListeners(port);
  clearState(udid); // don't read a stale state file from a previous run

  const logFile = join(stateDir(), `server-${udid}.log`);
  const logFd = openSync(logFile, "w");
  const { command, args } = reExecArgs(streamHelperArgs(udid, port, host, opts.stream));
  const child = nodeSpawn(command, args, {
    detached: opts.detach,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, [STREAM_HELPER_ENV]: "1" },
  });
  closeSync(logFd);
  if (opts.detach) child.unref();

  // The child boots the sim then writes its state once it's bound + serving.
  const state = await waitForStateFile(udid);
  if (!state) {
    if (child.pid) await stopProcess(child.pid, child);
    let log = "";
    try {
      log = readFileSync(logFile, "utf-8").trim();
    } catch {}
    console.error(log ? `Preview server failed:\n${log}` : "Preview server failed to start");
    process.exit(1);
  }
  return opts.detach ? { pid: state.pid } : { pid: state.pid, child };
}

// ─── Commands ───

/** Foreground follow mode (default). Stays attached, cleans up on Ctrl+C. */
async function follow(
  devices: string[],
  startPort: number,
  quiet: boolean,
  stream?: StreamSettings,
  replaceMismatchedStream = false,
) {
  debugCli("follow devices=%o startPort=%d", devices, startPort);
  const udids =
    devices.length > 0
      ? devices.map(resolveDevice)
      : (() => {
          const booted = findBootedDevice();
          if (booted) return [booted];
          const fallback = pickDefaultDevice();
          if (!fallback) {
            console.error("No device specified and no available iOS simulator found.");
            process.exit(1);
          }
          if (!quiet) {
            console.log(`No booted simulator — booting ${fallback.name}...`);
          }
          return [fallback.udid];
        })();

  const children = new Map<string, ChildProcess>();
  const states: ServerState[] = [];
  let port = startPort;

  for (const udid of udids) {
    // Return existing server if already running
    const existing = readState(udid);
    if (existing) {
      if (replaceMismatchedStream && !streamSettingsEqual(existing.streamSettings, stream)) {
        await replaceHelper(existing);
        clearState(udid);
      } else {
        if (!quiet) {
          const name = getDeviceName(udid) ?? udid;
          if (udids.length > 1) console.log(`\n==> ${name} (${udid}) <==`);
          console.log(`  Already running on port ${existing.port}`);
          console.log(`  Stream:    ${existing.streamUrl}`);
          console.log(`  WebSocket: ${existing.wsUrl}`);
        }
        states.push(existing);
        continue;
      }
    }

    port = await findAvailablePort(port);
    const { child } = await startHelper(udid, port, { detach: false, stream });

    if (child) {
      children.set(udid, child);
    }

    // The re-exec'd preview server wrote its own in-process state (same-origin
    // /helper URLs); reuse it rather than reconstructing helper-port URLs.
    const state = readState(udid) ?? inProcessServeSimState(udid, port, "/", "127.0.0.1");
    states.push(state);

    if (!quiet) {
      const name = getDeviceName(udid) ?? udid;
      if (udids.length > 1) console.log(`\n==> ${name} (${udid}) <==`);
      console.log(`  Stream:    ${state.streamUrl}`);
      console.log(`  WebSocket: ${state.wsUrl}`);
      console.log(`  Port:      ${port}`);
    }

    port++;
  }

  // Machine-readable JSON to stdout
  if (states.length === 1) {
    const s = states[0]!;
    console.log(
      JSON.stringify({
        url: s.url,
        streamUrl: s.streamUrl,
        wsUrl: s.wsUrl,
        port: s.port,
        device: s.device,
      }),
    );
  } else {
    console.log(
      JSON.stringify({
        devices: states.map((s) => ({
          url: s.url,
          streamUrl: s.streamUrl,
          wsUrl: s.wsUrl,
          port: s.port,
          device: s.device,
        })),
      }),
    );
  }

  // If no new children were spawned (all already running), exit
  if (children.size === 0) return;

  let shuttingDown = false;

  const cleanup = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    sessionStopping = true;
    if (!quiet) console.log("\nShutting down...");
    logBufferCache.stopAll();
    crashRuntime.stop();
    const stopped = await Promise.all(
      [...children].map(async ([udid, child]) => {
        const pid = child.pid;
        const state = states.find((current) => current.device === udid);
        const graceMs = state
          ? await recordingShutdownGraceMs(
              state.streamUrl.replace(/\/stream\.mjpeg$/, "/recording/video"),
              state.token,
            )
          : undefined;
        const result = pid
          ? await stopProcess(pid, child, graceMs)
          : { exitCode: null, signalCode: null, forced: false };
        clearState(udid);
        return result;
      }),
    );
    await disarmDevicesArmedHereAsync();
    children.clear();
    const childFailed = stopped.some(
      ({ exitCode: childCode, signalCode, forced }) =>
        forced || signalCode !== null || (childCode !== null && childCode !== 0),
    );
    process.exit(childFailed || replacementRecordingFailed ? 1 : exitCode);
  };

  // Monitor children — exit when all die (helper crashed / exited on its own)
  for (const [udid, child] of children) {
    child.on("exit", (code) => {
      debugHelper("child exit udid=%s pid=%d code=%s", udid, child.pid, code);
      if (shuttingDown) return;
      if (!quiet) console.error(`[${udid}] Helper exited (code ${code})`);
      clearState(udid);
      children.delete(udid);
      if (children.size === 0) cleanup(code ?? 1);
    });
  }

  // Clean shutdown on signal
  process.on("SIGINT", () => cleanup(0));
  process.on("SIGTERM", () => cleanup(0));
  process.on("SIGHUP", () => cleanup(0));

  // Last-resort synchronous cleanup if something else exits the process
  process.on("exit", () => {
    logBufferCache.stopAll();
    crashRuntime.stop();
    for (const [udid, child] of children) {
      try {
        if (child.pid) process.kill(child.pid, "SIGTERM");
      } catch {}
      try {
        clearState(udid);
      } catch {}
    }
  });

  // Block forever
  await new Promise(() => {});
}

/** Detach mode (--detach). Spawns helpers and returns their states. */
async function detach(
  devices: string[],
  startPort: number,
  stream?: StreamSettings,
  replaceMismatchedStream = false,
): Promise<ServerState[]> {
  debugCli("detach devices=%o startPort=%d", devices, startPort);
  const udids =
    devices.length > 0
      ? devices.map(resolveDevice)
      : (() => {
          const booted = findBootedDevice();
          if (booted) return [booted];
          const fallback = pickDefaultDevice();
          if (!fallback) {
            console.error("No device specified and no available iOS simulator found.");
            process.exit(1);
          }
          return [fallback.udid];
        })();

  const states: ServerState[] = [];
  let port = startPort;

  for (const udid of udids) {
    const existing = readState(udid);
    if (existing) {
      if (replaceMismatchedStream && !streamSettingsEqual(existing.streamSettings, stream)) {
        await replaceHelper(existing);
        clearState(udid);
      } else {
        states.push(existing);
        continue;
      }
    }

    port = await findAvailablePort(port);
    await startHelper(udid, port, { detach: true, stream });

    // Reuse the detached server's own in-process state (same-origin /helper URLs).
    states.push(readState(udid) ?? inProcessServeSimState(udid, port, "/", "127.0.0.1"));

    port++;
  }

  return states;
}

function printStatesJSON(states: ServerState[]) {
  if (states.length === 1) {
    const s = states[0]!;
    console.log(
      JSON.stringify({
        url: s.url,
        streamUrl: s.streamUrl,
        wsUrl: s.wsUrl,
        port: s.port,
        device: s.device,
      }),
    );
  } else {
    console.log(
      JSON.stringify({
        devices: states.map((s) => ({
          url: s.url,
          streamUrl: s.streamUrl,
          wsUrl: s.wsUrl,
          port: s.port,
          device: s.device,
        })),
      }),
    );
  }
}

/** List running streams (--list). */
function listStreams(deviceArg?: string) {
  if (deviceArg) {
    const udid = resolveDevice(deviceArg);
    const state = readState(udid);
    if (!state) {
      console.log(JSON.stringify({ running: false, device: udid }));
    } else {
      console.log(
        JSON.stringify({
          running: true,
          url: state.url,
          streamUrl: state.streamUrl,
          wsUrl: state.wsUrl,
          port: state.port,
          device: state.device,
          pid: state.pid,
        }),
      );
    }
    return;
  }

  const states = readAllStates();
  if (states.length === 0) {
    console.log(JSON.stringify({ running: false }));
  } else if (states.length === 1) {
    const s = states[0]!;
    console.log(
      JSON.stringify({
        running: true,
        url: s.url,
        streamUrl: s.streamUrl,
        wsUrl: s.wsUrl,
        port: s.port,
        device: s.device,
        pid: s.pid,
      }),
    );
  } else {
    console.log(
      JSON.stringify({
        running: true,
        streams: states.map((s) => ({
          url: s.url,
          streamUrl: s.streamUrl,
          wsUrl: s.wsUrl,
          port: s.port,
          device: s.device,
          pid: s.pid,
        })),
      }),
    );
  }
}

/** Kill running streams (--kill). */
async function killStreams(deviceArg?: string): Promise<void> {
  const udid = deviceArg ? resolveDevice(deviceArg) : undefined;
  const state = udid ? readState(udid) : null;
  const states = udid ? (state ? [state] : []) : readAllStates();
  for (const current of states) {
    await stopLaunchSession(current.device, current.pid, (capability) => {
      if (capability.name === "camera") stopCameraHelper(current.device);
    });
    clearServeSimState(current.device, current.pid);
  }
  console.log(
    JSON.stringify(
      udid
        ? { disconnected: true, device: udid }
        : { disconnected: true, devices: states.map((current) => current.device) },
    ),
  );
}

async function eventLog(deviceArg?: string, opts: { json?: boolean; limit?: string } = {}) {
  const udid = deviceArg ? resolveDevice(deviceArg) : undefined;
  const state = readState(udid);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  const url = new URL("/api/event-log", state.url);
  if (udid) url.searchParams.set("device", state.device);
  const limit = parseEventLogLimit(opts.limit);
  if (limit != null) url.searchParams.set("limit", String(limit));

  let payload: { events: EventLogEntry[] };
  try {
    const res = await fetch(url, {
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    payload = (await res.json()) as { events: EventLogEntry[] };
  } catch (err) {
    console.error(`Failed to read event log: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (payload.events.length === 0) {
    console.log("No events.");
    return;
  }
  const deviceLabels = deviceLabelsForEvents(payload.events);
  for (const entry of payload.events) {
    console.log(
      formatEventLogLine(entry, {
        deviceLabel: entry.device ? deviceLabels.get(entry.device) : null,
      }),
    );
  }
}

function parseEventLogLimit(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error("event-log --limit must be a positive number");
    process.exit(1);
  }
  return Math.floor(limit);
}

function deviceLabelsForEvents(events: EventLogEntry[]): Map<string, string> {
  const devices = [
    ...new Set(events.map((event) => event.device).filter((device): device is string => !!device)),
  ];
  const names = new Map<string, string>();
  const deviceNames = readDeviceNamesByUdid();
  for (const device of devices) {
    names.set(device, deviceNames.get(device) ?? device.slice(0, 8));
  }

  const counts = new Map<string, number>();
  for (const name of names.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const labels = new Map<string, string>();
  for (const [device, name] of names) {
    labels.set(device, counts.get(name)! > 1 ? `${name} (${device.slice(0, 8)})` : name);
  }
  return labels;
}

async function gesture(jsonStr: string, deviceArg?: string) {
  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  let touch: { type: string; x: number; y: number };
  try {
    touch = JSON.parse(jsonStr);
  } catch {
    console.error("Invalid JSON:", jsonStr);
    process.exit(1);
  }

  if (Array.isArray(touch)) {
    const result = TouchGesture.safeParse(touch);
    if (!result.success) {
      console.error(`Invalid gesture: ${result.error.issues[0]?.message}`);
      process.exit(1);
    }
    return sendTouchGestureToWs(state, result.data);
  }

  return sendHelperMessage(state, helperMessage(0x03, touch));
}

async function tap(xArg: string, yArg: string, deviceArg?: string) {
  const x = Number(xArg);
  const y = Number(yArg);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    console.error("Usage: serve-sim tap <x> <y> [-d udid]");
    console.error("  x, y are normalized 0..1 of the simulator screen");
    console.error("  Example: serve-sim tap 0.5 0.9   # near bottom-center");
    process.exit(1);
  }
  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }
  return sendTouchGestureToWs(state, [
    { type: "begin", x, y },
    { type: "end", x, y, delayMs: 40 },
  ]);
}

async function typeText(
  positional: string[],
  opts: { device?: string; stdin?: boolean; file?: string },
) {
  const deviceArg = opts.device;
  const useStdin = opts.stdin ?? false;
  const inputFile = opts.file;

  const sourceCount = [positional.length > 0, useStdin, inputFile != null].filter(Boolean).length;
  if (sourceCount === 0 || sourceCount > 1) {
    console.error("Usage: serve-sim type <text> [-d udid]");
    console.error("       serve-sim type --stdin [-d udid]");
    console.error("       serve-sim type --file <path> [-d udid]");
    console.error("");
    console.error("Only US-keyboard ASCII characters are supported (A-Z, a-z, 0-9,");
    console.error("space, newline, tab, and standard punctuation).");
    process.exit(1);
  }

  let text: string;
  if (useStdin) {
    text = readFileSync(0, "utf8");
  } else if (inputFile) {
    try {
      text = readFileSync(inputFile, "utf8");
    } catch (err) {
      console.error(`Failed to read file '${inputFile}': ${(err as Error).message}`);
      process.exit(1);
    }
  } else {
    text = positional.join(" ");
  }

  let events;
  try {
    events = textToKeyEvents(text);
  } catch (err) {
    if (err instanceof UnsupportedCharacterError) {
      console.error(err.message);
      console.error("Supported: A-Z, a-z, 0-9, space, newline, tab, and standard punctuation.");
      process.exit(1);
    }
    throw err;
  }

  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  await sendKeyEventsToWs(state.wsUrl, events, { token: state.token });
}

async function hinge(angle: number | undefined, deviceArg?: string) {
  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }
  try {
    if (angle === undefined) {
      console.log(
        JSON.stringify({
          device: state.device,
          ...(await readHingeStateFromWs(state.wsUrl, { token: state.token })),
        }),
      );
      return;
    }
    await sendHingeAngleToWs(state.wsUrl, angle, { token: state.token });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  console.log(JSON.stringify({ device: state.device, hingeAngle: angle }));
}

async function rotate(orientation: string, deviceArg?: string) {
  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  const valid = new Set(["portrait", "portrait_upside_down", "landscape_left", "landscape_right"]);
  if (!orientation || !valid.has(orientation)) {
    console.error(`Usage: serve-sim rotate <${[...valid].join("|")}> [-d udid]`);
    process.exit(1);
  }

  return sendHelperMessage(state, helperMessage(0x07, { orientation }));
}

// HID (page, usage) codes for hardware buttons not backed by a named idb event
// source, mirroring DeviceKit chrome.json's per-input `usagePage`/`usage`. The
// helper injects these through IndigoHIDMessageForHIDArbitrary.
const HID_BUTTON_CODES: Record<string, { page: number; usage: number }> = {
  power: { page: 12, usage: 48 },
  "volume-up": { page: 12, usage: 233 },
  "volume-down": { page: 12, usage: 234 },
  action: { page: 11, usage: 45 },
  "side-button": { page: 12, usage: 149 },
  "digital-crown": { page: 12, usage: 64 },
  "left-side-button": { page: 65281, usage: 512 },
};

async function button(buttonName = "home", deviceArg?: string) {
  const state = readDeviceState(deviceArg);
  if (!state) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  const hid = HID_BUTTON_CODES[buttonName];
  const payload = hid ? { button: buttonName, ...hid } : { button: buttonName };

  return sendHelperMessage(state, helperMessage(0x04, payload));
}

// Send a CoreAnimation debug option toggle to the helper, which invokes
// -[SimDevice setCADebugOption:enabled:] (CoreSimulator private category).
// The known option strings are the ones Simulator.app uses: see Protocol.swift.
async function caDebug(option: string, stateRaw: string, deviceArg?: string) {
  const stateArg = (stateRaw ?? "").toLowerCase();
  const enabled = stateArg === "on" || stateArg === "1" || stateArg === "true";
  const resolved = option ? (CA_DEBUG_ALIASES[option] ?? option) : undefined;
  if (!resolved || !["on", "off", "1", "0", "true", "false"].includes(stateArg)) {
    console.error(
      `Usage: serve-sim ca-debug <option> <on|off> [-d udid]\n  option shortcuts: ${Object.keys(CA_DEBUG_ALIASES).join(", ")}`,
    );
    process.exit(1);
  }

  const stateFile = readDeviceState(deviceArg);
  if (!stateFile) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }

  return sendHelperMessage(stateFile, helperMessage(0x08, { option: resolved, enabled }));
}

// Ask the helper to invoke -[SimDevice simulateMemoryWarning].
async function memoryWarning(deviceArg?: string) {
  const stateFile = readDeviceState(deviceArg);
  if (!stateFile) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }
  return sendHelperMessage(stateFile, helperMessage(0x09));
}

async function softwareKeyboard(deviceArg?: string) {
  const stateFile = readDeviceState(deviceArg);
  if (!stateFile) {
    console.error("No serve-sim server running. Run `serve-sim` first.");
    process.exit(1);
  }
  return sendHelperMessage(stateFile, helperMessage(0x0c));
}

// ─── Camera injection ───

/**
 * Resolve the path to the SimCameraInjector dylib. The dev/source layout
 * places it under packages/serve-sim/dist/simcam/; the published npm tarball
 * ships the same file at <package>/dist/simcam/.
 */
function locateCameraDylib(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simcam", "libSimCameraInjector.dylib"),
    join(__dirname, "simcam", "libSimCameraInjector.dylib"),
    join(__dirname, "..", "Sources", "SimCameraInjector", "build", "libSimCameraInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

function buildCameraDylib(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimCameraInjector", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraInjector source not found — this build of serve-sim does not " +
        "include camera support sources. Reinstall from a recent release.",
    );
  }
  console.error("[serve-sim] building libSimCameraInjector.dylib (one-time)…");
  execSync(`bash "${buildScript}"`, { stdio: "inherit" });
  const out = locateCameraDylib();
  if (!out) throw new Error("Build succeeded but dylib not found.");
  return out;
}

function locateCameraHelper(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simcam", "serve-sim-camera-helper"),
    join(__dirname, "simcam", "serve-sim-camera-helper"),
  ];
  for (const p of candidates) if (existsSync(p)) return resolve(p);
  return null;
}

function buildCameraHelper(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimCameraHelper", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraHelper source not found — webcam support requires building " +
        "from a checkout that includes Sources/SimCameraHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-camera-helper (one-time)…");
  execSync(`bash "${buildScript}"`, { stdio: "inherit" });
  const out = locateCameraHelper();
  if (!out) throw new Error("Build succeeded but helper binary not found.");
  return out;
}

function shmNameForUdid(udid: string): string {
  // POSIX shm names on macOS have a 31-char limit. Hash the UDID short.
  const short = createHash("sha1").update(udid).digest("hex").slice(0, 8);
  return `/serve-sim-cam-${short}`;
}

function recordInjectedBundle(udid: string, bundleId: string, helperPid: number): void {
  const existing = readInjectedBundles(udid);
  const bundleIds = existing.includes(bundleId) ? existing : [...existing, bundleId];
  const next = { helperPid, bundleIds };
  ensureStateDir();
  mkdirSync(simcamStateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(helperBundlesFile(udid), JSON.stringify(next));
}

function clearInjectedBundles(udid: string): void {
  try {
    unlinkSync(helperBundlesFile(udid));
  } catch {}
}

function spawnCameraHelper(args: {
  udid: string;
  helperBin: string;
  shmName: string;
  socketPath: string;
  source: CamSourceKind;
  arg?: string;
  width?: number;
  height?: number;
}): number {
  const camDir = simcamStateDir();
  ensureStateDir();
  mkdirSync(camDir, { recursive: true, mode: 0o700 });
  const logPath = join(camDir, `${args.udid}.log`);
  const out = openSync(logPath, "a");
  const argv = ["--shm", args.shmName, "--socket", args.socketPath, "--source", args.source];
  if (args.arg) argv.push("--arg", args.arg);
  if (args.width) argv.push("--width", String(args.width));
  if (args.height) argv.push("--height", String(args.height));
  const child = nodeSpawn(args.helperBin, argv, {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  closeSync(out);
  if (!child.pid) throw new Error("failed to spawn camera helper");
  writeFileSync(helperPidFile(args.udid), String(child.pid));
  clearInjectedBundles(args.udid);
  // Wait briefly until the helper has populated the shm header AND the
  // control socket is listening (proves it's healthy and ready for switch).
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (!isProcessAlive(child.pid)) {
      throw new Error(`camera helper exited early — see log at ${logPath}`);
    }
    if (existsSync(args.socketPath)) break;
    sleepSync(50);
  }
  return child.pid;
}

type CamSourceKind = "placeholder" | "webcam" | "image" | "video";

interface ResolvedSource {
  kind: CamSourceKind;
  arg?: string;
}

// Tell image/video apart from a path. We sniff the file's magic bytes
// rather than trusting the extension because:
//   1) the file may have arrived via the in-page drop zone, where it
//      lands at /tmp/<uuid> with no meaningful suffix; and
//   2) callers pass real-world paths like .heic / .mov / .gif that
//      shouldn't need a separate flag in the CLI surface.
const VIDEO_EXTS = new Set([
  "mp4",
  "m4v",
  "mov",
  "qt",
  "avi",
  "mkv",
  "webm",
  "mpg",
  "mpeg",
  "3gp",
  "3g2",
  "ts",
  "wmv",
]);
const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "heic",
  "heif",
  "webp",
  "bmp",
  "tif",
  "tiff",
]);

function detectMediaKind(filePath: string): "image" | "video" | null {
  const ext = filePath.toLowerCase().split(".").pop() ?? "";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";

  // Magic-byte sniff — covers files renamed without an extension, plus
  // common containers we didn't enumerate above. Read a 16-byte header.
  let header: Buffer;
  try {
    const fd = openSync(filePath, "r");
    header = Buffer.alloc(16);
    readSync(fd, header, 0, header.length, 0);
    closeSync(fd);
  } catch {
    return null;
  }

  // ISO base media: bytes 4..8 are an "ftyp" box. Catches mp4/mov/m4v/3gp.
  if (header.length >= 8 && header.slice(4, 8).toString("ascii") === "ftyp") {
    return "video";
  }
  // RIFF (WebP / AVI). WEBP / AVI distinguishes via bytes 8..12.
  if (header.slice(0, 4).toString("ascii") === "RIFF" && header.length >= 12) {
    const tag = header.slice(8, 12).toString("ascii");
    if (tag === "AVI ") return "video";
    if (tag === "WEBP") return "image";
  }
  // Matroska / WebM EBML.
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return "video";
  }
  // PNG.
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return "image";
  }
  // JPEG.
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image";
  // GIF.
  if (header.slice(0, 6).toString("ascii").startsWith("GIF8")) return "image";
  // BMP.
  if (header[0] === 0x42 && header[1] === 0x4d) return "image";
  return null;
}

function resolveSourceArg(opts: { file?: string; webcam?: string | true }): ResolvedSource {
  if (opts.file) {
    const abs = resolve(opts.file);
    const kind = detectMediaKind(abs);
    if (!kind) {
      throw new Error(`Could not detect image/video type for: ${abs}`);
    }
    return { kind, arg: abs };
  }
  if (opts.webcam) {
    return { kind: "webcam", arg: typeof opts.webcam === "string" ? opts.webcam : undefined };
  }
  return { kind: "placeholder" };
}

async function ensureHelperWithSource(opts: {
  udid: string;
  source: ResolvedSource;
  forceBuild: boolean;
  helperBin?: string;
}): Promise<{ helperPid: number | null; shmName: string; relaunched: boolean }> {
  const shmName = shmNameForUdid(opts.udid);
  const sockPath = helperSocketFile(opts.udid);
  if (isHelperAlive(opts.udid)) {
    // Hot-swap source via control socket — no relaunch needed.
    const reply = await sendHelperCommand(opts.udid, {
      action: "switch",
      source: opts.source.kind,
      arg: opts.source.arg,
    });
    if (!reply.ok) throw new Error(reply.error || "helper rejected switch");
    return {
      helperPid: Number(readFileSync(helperPidFile(opts.udid), "utf-8").trim()),
      shmName,
      relaunched: false,
    };
  }
  // Need to start a fresh helper. Pre-emptively reap any stale state.
  stopCameraHelper(opts.udid);
  const helper =
    opts.helperBin || (!opts.forceBuild && locateCameraHelper()) || buildCameraHelper();
  const pid = spawnCameraHelper({
    udid: opts.udid,
    helperBin: helper,
    shmName,
    socketPath: sockPath,
    source: opts.source.kind,
    arg: opts.source.arg,
  });
  return { helperPid: pid, shmName, relaunched: true };
}

/**
 * `serve-sim camera <bundle-id> [-d udid] [source-options] [--build]`
 *
 * Launches a simulator app with SimCameraInjector loaded via
 * DYLD_INSERT_LIBRARIES. The host-side helper streams BGRA frames into a
 * POSIX shared-memory region the dylib mmaps; this function picks the source
 * (placeholder / webcam / image), spawns or reuses the helper, and then
 * launches the app. If the helper is already running, source changes are
 * hot-swapped through its control socket without relaunching the app.
 */
async function camera(args: string[], quiet = false) {
  let deviceArg: string | undefined;
  let filePath: string | undefined;
  let webcam: string | true | undefined;
  let stopWebcam = false;
  let listWebcams = false;
  let forceBuild = false;
  let mirror: "auto" | "on" | "off" = "auto";
  const filtered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--device" || a === "-d") {
      deviceArg = args[++i];
      continue;
    }
    if (a === "--file" || a === "-f" || a === "--image" || a === "-i" || a === "--video") {
      // --image / --video are kept as silent aliases so existing scripts
      // and the in-page client can land on `--file` without a flag day.
      filePath = args[++i];
      continue;
    }
    if (a === "--webcam") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        webcam = next;
        i++;
      } else {
        webcam = true;
      }
      continue;
    }
    if (a === "--list-webcams") {
      listWebcams = true;
      continue;
    }
    if (a === "--stop-webcam") {
      stopWebcam = true;
      continue;
    }
    if (a === "--build") {
      forceBuild = true;
      continue;
    }
    if (a === "--quiet" || a === "-q") {
      quiet = true;
      continue;
    }
    if (a === "--mirror") {
      const next = args[i + 1];
      if (next === "on" || next === "off" || next === "auto") {
        mirror = next;
        i++;
      } else {
        mirror = "on";
      }
      continue;
    }
    if (a === "--no-mirror") {
      mirror = "off";
      continue;
    }
    if (a === "--help" || a === "-h") {
      console.log(`Usage: serve-sim camera <bundle-id> [-d udid] [source-options] [--build]
       serve-sim camera switch <placeholder|webcam|file> [arg] [-d udid]
       serve-sim camera mirror <auto|on|off> [-d udid]
       serve-sim camera --list-webcams
       serve-sim camera --stop-webcam [-d udid]

Launches the simulator app with a synthetic camera feed injected. The
host helper streams BGRA frames (default: an animated placeholder) into
shared memory; the dylib swizzles AVFoundation so the app reads them.

If the helper is already running for the device, source flags hot-swap
the feed without relaunching the app.

Source options (pick one; default is placeholder):
  -f, --file <path>          Image or video file (kind auto-detected)
      --webcam [name]        Live host webcam (default: built-in front camera)

Other:
  -d, --device <udid|name>   Target a specific simulator (default: booted)
      --mirror [on|off|auto] Override preview mirroring (default: auto =
                             front mirrored, back not). Data-output buffers
                             are never auto-mirrored, matching AVF defaults.
      --no-mirror            Shortcut for --mirror off
      --build                Rebuild dylib + helper from source
      --list-webcams         List host camera devices (with --webcam values)
      --stop-webcam          Stop the running camera helper for the device
  -q, --quiet                JSON-only output

Examples:
  serve-sim camera com.acme.MyApp                            # placeholder feed
  serve-sim camera com.acme.MyApp --webcam                   # default webcam
  serve-sim camera com.acme.MyApp --webcam "MacBook Pro Camera"
  serve-sim camera com.acme.MyApp --file ~/Pictures/face.png # static image
  serve-sim camera com.acme.MyApp --file ~/Movies/loop.mp4   # looping video
  serve-sim camera switch webcam                             # hot-swap to webcam
  serve-sim camera switch placeholder                        # back to placeholder
  serve-sim camera switch ~/Movies/loop.mp4                  # hot-swap to file
  serve-sim camera --list-webcams
  serve-sim camera --stop-webcam`);
      return;
    }
    filtered.push(a!);
  }

  if (listWebcams) {
    const helper = locateCameraHelper() ?? buildCameraHelper();
    execSync(`"${helper}" --list`, { stdio: "inherit" });
    return;
  }

  if (stopWebcam) {
    const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
    if (!udid) {
      console.error("No booted simulator.");
      process.exit(1);
    }
    const injectedBundles = readInjectedBundles(udid);
    const terminated: string[] = [];
    for (const b of injectedBundles) {
      try {
        execFileSync("xcrun", ["simctl", "terminate", udid, b], { stdio: "ignore" });
        terminated.push(b);
      } catch {}
    }
    stopCameraHelper(udid);
    if (quiet) console.log(JSON.stringify({ udid, stopped: true, terminated }));
    else {
      console.log(`Stopped camera helper for ${udid}`);
      if (terminated.length > 0) console.log(`Terminated injected apps: ${terminated.join(", ")}`);
    }
    return;
  }

  // `serve-sim camera mirror <auto|on|off> [-d udid]`
  // Hot-swap the preview-layer mirror mode without touching the app.
  if (filtered[0] === "mirror") {
    const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
    if (!udid) {
      console.error("No booted simulator.");
      process.exit(1);
    }
    const mode = filtered[1];
    if (mode !== "auto" && mode !== "on" && mode !== "off") {
      console.error("Usage: serve-sim camera mirror <auto|on|off> [-d udid]");
      process.exit(1);
    }
    if (!isHelperAlive(udid)) {
      console.error(
        "camera helper not running for this device — run `serve-sim camera <bundle-id>` first.",
      );
      process.exit(1);
    }
    try {
      const reply = await sendHelperCommand(udid, { action: "setMirror", mode });
      if (!reply.ok) {
        console.error(`mirror failed: ${reply.error ?? "?"}`);
        process.exit(1);
      }
      if (quiet) console.log(JSON.stringify({ udid, mirror: mode, ok: true }));
      else console.log(`📷 Mirror → ${mode} on ${udid}`);
    } catch (e: any) {
      console.error(`mirror failed: ${e?.message ?? e}`);
      process.exit(1);
    }
    return;
  }

  // `serve-sim camera switch <source> [arg] [-d udid]`
  // Hot-swap the helper's source without touching the simulator app.
  if (filtered[0] === "switch") {
    const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
    if (!udid) {
      console.error("No booted simulator.");
      process.exit(1);
    }
    let wanted = filtered[1];
    let arg: string | undefined = filtered[2];
    // `camera switch /path/to/clip.mov` — sniff the file and pick the kind.
    if (
      wanted &&
      wanted !== "placeholder" &&
      wanted !== "webcam" &&
      wanted !== "image" &&
      wanted !== "video" &&
      wanted !== "file"
    ) {
      const candidate = resolve(wanted);
      if (existsSync(candidate)) {
        arg = candidate;
        wanted = "file";
      }
    }
    if (wanted === "file") {
      if (!arg) {
        console.error("camera switch file <path>");
        process.exit(1);
      }
      arg = resolve(arg);
      const detected = detectMediaKind(arg);
      if (!detected) {
        console.error(`Could not detect image/video type for: ${arg}`);
        process.exit(1);
      }
      wanted = detected;
    }
    if (
      !wanted ||
      (wanted !== "placeholder" && wanted !== "webcam" && wanted !== "image" && wanted !== "video")
    ) {
      console.error("Usage: serve-sim camera switch <placeholder|webcam|file> [arg] [-d udid]");
      process.exit(1);
    }
    if ((wanted === "image" || wanted === "video") && arg) arg = resolve(arg);
    if (!isHelperAlive(udid)) {
      console.error(
        "camera helper not running for this device — run `serve-sim camera <bundle-id>` first.",
      );
      process.exit(1);
    }
    try {
      const reply = await sendHelperCommand(udid, { action: "switch", source: wanted, arg });
      if (!reply.ok) {
        console.error(`switch failed: ${reply.error ?? "?"}`);
        process.exit(1);
      }
      if (quiet) console.log(JSON.stringify({ udid, ...reply }));
      else
        console.log(`📷 Switched ${udid} → ${reply.source}${reply.arg ? ` (${reply.arg})` : ""}`);
    } catch (e: any) {
      console.error(`switch failed: ${e?.message ?? e}`);
      process.exit(1);
    }
    return;
  }

  // `serve-sim camera status [-d udid]` — JSON probe for scripts and humans.
  // The preview UI reads the same shared implementation through middleware.
  if (filtered[0] === "status") {
    const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
    if (!udid) {
      console.log(JSON.stringify({ alive: false, error: "no booted simulator" }));
      return;
    }
    console.log(JSON.stringify(await readCameraStatus(udid)));
    return;
  }

  const bundleId = filtered[0];
  if (!bundleId) {
    console.error("Usage: serve-sim camera <bundle-id> [--image <path>] [-d udid]");
    process.exit(1);
  }

  let callerDylibs: string[];
  try {
    callerDylibs = validatedAdditionalDylibs();
  } catch (error) {
    printStartupError(startupErrorMessage(error), quiet);
    process.exit(1);
  }

  const udid = deviceArg ? resolveDevice(deviceArg) : findBootedDevice();
  if (!udid) {
    console.error("No booted simulator. Boot one or pass -d <udid|name>.");
    process.exit(1);
  }

  try {
    ensureStateDir();
    assertNoResidentEgress(udid, "Camera app launch");
    let dylib = forceBuild ? null : locateCameraDylib();
    if (!dylib) {
      try {
        dylib = buildCameraDylib();
      } catch (e: any) {
        console.error(`Failed to obtain camera dylib: ${e?.message ?? e}`);
        process.exit(1);
      }
    }
    if (filePath && webcam) {
      console.error("Pick one source: --file or --webcam, not both.");
      process.exit(1);
    }

    if (filePath) {
      filePath = resolve(filePath);
      if (!existsSync(filePath)) {
        console.error(`File not found: ${filePath}`);
        process.exit(1);
      }
    }

    // Default source is the animated placeholder. The helper always runs so
    // the dylib reads from a single shm wire format regardless of source.
    let source: ResolvedSource;
    try {
      source = resolveSourceArg({ file: filePath, webcam });
    } catch (e: any) {
      console.error(e?.message ?? String(e));
      process.exit(1);
    }
    const helperBin = isHelperAlive(udid)
      ? undefined
      : (!forceBuild && locateCameraHelper()) || buildCameraHelper();

    return await withLaunchStateLock(udid, async () => {
      assertNoResidentEgress(udid, "Camera app launch");
      const helperRes = await ensureHelperWithSource({ udid, source, forceBuild, helperBin });
      const shmName = helperRes.shmName;
      const helperPid = helperRes.helperPid;

      // Mirror lives in the shm header so it can hot-swap. Push every time —
      // the dylib watches the byte each frame and re-applies the layer
      // transform when it differs from the last seen value.
      if (mirror !== "auto" || !helperRes.relaunched) {
        try {
          await sendHelperCommand(udid, { action: "setMirror", mode: mirror });
        } catch {} // non-fatal; dylib falls back to env or default
      }

      // Always (re)launch the named bundle with the dylib. The helper feeds a
      // single shm region keyed by udid, so multiple apps on the same simulator
      // can attach to the same camera stream — but each one has to be launched
      // with DYLD_INSERT_LIBRARIES, which means a terminate+relaunch every time
      // we want to bring a new app into the set. Source-only hot-swaps go
      // through `camera switch`, not this path.
      try {
        execFileSync("xcrun", ["simctl", "privacy", udid, "grant", "camera", bundleId], {
          stdio: "ignore",
        });
      } catch {}
      try {
        execFileSync("xcrun", ["simctl", "terminate", udid, bundleId], { stdio: "ignore" });
      } catch {}

      const env = {
        ...process.env,
        SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: [...new Set([dylib, ...callerDylibs])].join(":"),
        SIMCTL_CHILD_SIMCAM_SHM_NAME: shmName,
        ...(mirror !== "auto" ? { SIMCTL_CHILD_SIMCAM_MIRROR_MODE: mirror } : {}),
      };

      let stdoutBuf = "";
      try {
        stdoutBuf = execFileSync("xcrun", ["simctl", "launch", udid, bundleId], {
          env,
          encoding: "utf-8",
        });
      } catch (e: any) {
        console.error(`simctl launch failed: ${e?.stderr ?? e?.message ?? e}`);
        process.exit(1);
      }

      const pidMatch = stdoutBuf.trim().match(/:\s*(\d+)\s*$/);
      const pid = pidMatch ? Number(pidMatch[1]) : null;

      if (helperPid) recordInjectedBundle(udid, bundleId, helperPid);

      const result = {
        udid,
        bundleId,
        pid,
        dylib,
        source: source.kind,
        arg: source.arg ?? null,
        shm: shmName,
        helperPid,
        mirror,
        hotSwapped: false,
        helperRelaunched: helperRes.relaunched,
      };
      if (quiet) {
        console.log(JSON.stringify(result));
      } else {
        const verb = helperRes.relaunched ? "Injected" : "Attached";
        console.log(`📷 ${verb} camera into ${bundleId} (pid ${pid ?? "?"}) on ${udid}`);
        console.log(`   source: ${source.kind}${source.arg ? ` (${source.arg})` : ""}`);
        if (helperPid) console.log(`   helper pid: ${helperPid}  (shm ${shmName})`);
        console.log(`   dylib: ${dylib}`);
      }
    });
  } catch (error) {
    printStartupError(startupErrorMessage(error), quiet);
    process.exit(1);
  }
}

// ─── Serve preview ───

/** Resolve which simulators to stream, without spawning anything. */
function resolveTargetDevices(devices: string[]): string[] {
  if (devices.length > 0) return devices.map(resolveDevice);
  const existing = readAllStates();
  if (existing.length > 0) return [existing[0]!.device];
  const booted = findBootedDevice();
  if (booted) return [booted];
  const fallback = pickDefaultDevice();
  if (!fallback) {
    throw new Error("No device specified and no available iOS simulator found.");
  }
  return [fallback.udid];
}

// One per process: the starter remembers the devices whose capture start failed here, so the
// preview's second call does not repeat a failed start (see createCaptureStarter).
let captureStarter:
  | ReturnType<(typeof import("./capabilities/network-capture"))["createCaptureStarter"]>
  | undefined;

/**
 * Whether startup can publish the default capabilities and arm the loader in one step: no
 * overrides, and the loader and every default capability dylib already built. Building a dylib on
 * demand must not delay arming.
 */
// @ref LLP 0011#startup-order — plain previews publish defaults and idle-session ownership together.
function canPublishDefaultsWithLoader(overrides: { enable: string[]; disable: string[] }): boolean {
  if (overrides.enable.length > 0 || overrides.disable.length > 0) return false;
  if (!existsSync(capabilityLoaderPath())) return false;
  return capabilitiesToApply(overrides).every((definition) => definition.prebuiltDylib?.() != null);
}

/** Why capture is refused on this host, or null: a public preview without the token gate. */
function publicCaptureRefusal(host: string, requireToken: boolean): string | null {
  return !isLoopbackHost(host) && !requireToken
    ? `Network capture needs --require-token when the preview is reachable beyond loopback (--host ${host}). ` +
        "Without it, anyone who can load the preview could read captured traffic. Restart serve-sim with --require-token."
    : null;
}

async function startNetworkCapture(
  udids: string[],
  fields: string[] | undefined,
  quiet: boolean,
  verifyBoot?: (udid: string) => Promise<unknown>,
): Promise<void> {
  const capture = await import("./capabilities/network-capture");
  if (verifyBoot) for (const udid of udids) await verifyBoot(udid);
  if (sessionStopping) return;
  capture.captureRuntime.setFields(capture.resolveCaptureFields(fields));
  captureStarter ??= capture.createCaptureStarter();
  await captureStarter(udids, (udid) => ({
    shouldStop: () => sessionStopping,
    onStarted: (meta) => {
      if (quiet) return;
      console.log(
        `Network capture on for ${udid} via ${meta.proxyAddress}. HTTP(S) from third-party apps on ` +
          "this device is recorded from now on (Apple system apps like Safari are left unproxied; " +
          "apps already running may keep existing sessions); " +
          "HTTPS is decrypted, so certificate-pinned apps will refuse to connect.",
      );
      const artifacts = capture.captureRuntime.artifactPathsFor(udid);
      if (artifacts) {
        console.log(
          `Capture artifacts (live session; removed on exit): ${artifacts.networkCapturePath}, ${artifacts.harPath}`,
        );
      }
    },
    onFailed: (reason) => console.error(`Network capture could not start for ${udid}. ${reason}`),
  }));
}

// An aggregate such as CapabilityRollbackError names only the outcome; its causes say which
// simctl calls failed, so print them too.
function startupErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error instanceof AggregateError)) return error.message;
  const causes = [
    ...new Set(error.errors.map((cause) => startupErrorMessage(cause).trim())),
  ].filter((cause) => cause && !error.message.includes(cause));
  return causes.length > 0 ? `${error.message} Causes: ${causes.join("; ")}` : error.message;
}

function printStartupError(message: string, quiet: boolean): void {
  if (quiet) console.log(JSON.stringify({ error: message }));
  else console.error(message);
}

async function serve(
  servePort: number,
  ownedDevices: string[],
  portExplicit: boolean,
  host: string,
  options: {
    stream?: StreamRuntimeOptions;
    networkCaptureFields?: string[];
    corsOrigins?: string[];
    frameAncestors?: string[];
    shareUrl?: string;
    disableShare?: boolean;
    allowAnyHostWhenInsecure?: boolean;
    debugStreamPath?: string;
    requireToken?: boolean;
    orphan?: boolean;
    residentBoots?: Readonly<Record<string, SimulatorBootIdentity>>;
    warmDevices?: string[];
    /** Devices that startup already booted and armed with their default capabilities. */
    preparedDevices?: string[];
    capabilities?: { enable: string[]; disable: string[] };
    quiet?: boolean;
    singleDevice?: string;
    networkCapture?: boolean;
    networkCaptureProxy?: string;
    clipboard?: boolean | "unmanaged";
  } = {},
) {
  const quiet = !!options.quiet;
  const failStartup = (message: string): never => {
    printStartupError(message, quiet);
    process.exit(1);
  };
  const targetDevice = ownedDevices[0];
  const warmupCancellation = new AbortController();
  let warmupTask = Promise.resolve();
  let backgroundFailure: unknown;
  const backgroundCancellation = new AbortController();
  // Booted, loader armed and default capabilities applied by this process. Adoption hands these
  // over as they are; a stop or a failed preparation removes the device.
  const preparedDevices = new Set(
    (options.preparedDevices ?? []).map((udid) => udid.toUpperCase()),
  );
  let otherDevicesRetirement = Promise.resolve();
  let claimed = false;
  const residentBoots = { ...options.residentBoots };
  const prepareDevice = (udid: string, signal?: AbortSignal) =>
    prepareDeviceOnce(udid, preparedDevices, async () => {
      signal?.throwIfAborted();
      if (sessionStopping) throw new Error("Session is stopping");
      await reserveDeviceSession(udid, signal);
      if (!ownedDevices.includes(udid)) ownedDevices.push(udid);
      await startDeviceInProcess(
        udid,
        boundPort,
        "/",
        options.stream,
        previewToken,
        async () => {
          await disarmStaleCapabilityLoader(udid);
          signal?.throwIfAborted();
          await armCapabilityLoader(udid);
          signal?.throwIfAborted();
          const overrides = options.capabilities ?? { enable: [], disable: [] };
          const applied = await applyDefaultCapabilities(udid, null, overrides);
          const missing = missingCapabilities(overrides, applied);
          if (missing.length)
            throw new Error(
              `Could not prepare requested capabilities on ${udid}: ${missing.join(", ")}`,
            );
        },
        { signal, requireReady: true },
      );
    });
  const verifyResidentBoots = async () => {
    if (sessionStopping) throw new Error("Session is stopping");
    for (const [udid, boot] of Object.entries(residentBoots))
      await checkResidentEgressBoot(udid, boot);
    if (sessionStopping) throw new Error("Session is stopping");
  };
  try {
    await verifyResidentBoots();
  } catch (error) {
    return failStartup(startupErrorMessage(error));
  }

  const capture = await timeStartup(
    "capture-module",
    () => import("./capabilities/network-capture"),
  );
  // The panel can turn capture on too, so a public preview without the token gate refuses it there
  // as well as for --network-capture.
  capture.captureRuntime.refuseCapture(publicCaptureRefusal(host, !!options.requireToken));
  try {
    await startNetworkCapture(
      options.networkCapture ? ownedDevices : [],
      options.networkCaptureFields,
      quiet,
      async (udid) => {
        if (residentBoots[udid]) await checkResidentEgressBoot(udid, residentBoots[udid]);
      },
    );
  } catch (error) {
    return failStartup(startupErrorMessage(error));
  }
  if (sessionStopping) return;

  const { simMiddleware } = await timeStartup("preview-module", () => import("./middleware"));
  if (sessionStopping) return;
  // Standalone serve-sim owns its HTTP server and wires WebSocket upgrades, so
  // it can route helper/DevTools sockets through the single preview port.
  // Minted here, not in the middleware, because the operator has to be told what it is.
  const requirePreviewToken = !!options.requireToken;
  const previewToken = randomBytes(32).toString("base64url");
  let boundPort = servePort;
  let middleware: ReturnType<typeof simMiddleware>;
  try {
    middleware = await timeStartup("preview-middleware", () =>
      simMiddleware({
        basePath: "/",
        configureResources: async (configuration, signal, verifyBoot) => {
          signal?.throwIfAborted();
          // Owned devices are uppercase UDIDs; the request may use any case.
          const selectedDevice = (configuration.device ?? targetDevice)?.toUpperCase();
          if (!selectedDevice) throw new Error("Adoption requires a Simulator UDID");
          // Only an extra warm device's own warmup must finish before its adoption; warmup of the
          // other devices drains before they shut down.
          if (selectedDevice !== targetDevice?.toUpperCase()) await warmupTask;
          signal?.throwIfAborted();
          if (backgroundFailure) throw backgroundFailure;
          // A device this process already prepared is served as it is.
          await prepareDevice(selectedDevice, signal);
          if (verifyBoot) await verifyBoot();
          signal?.throwIfAborted();
          if (sessionStopping) throw new Error("Session is stopping");
          // An active capture keeps its old upstream; stop it before applying the job proxy.
          await Promise.all(
            ownedDevices.map((udid) => capture.captureRuntime.disableForDevice(udid)),
          );
          capture.captureRuntime.setUpstream(parseCaptureProxy(configuration.networkCaptureProxy));
          captureStarter = undefined;
          await startNetworkCapture(
            configuration.networkCapture ? [selectedDevice] : [],
            configuration.networkCaptureFields,
            quiet,
            verifyBoot,
          );
          if (verifyBoot) await verifyBoot();
          if (sessionStopping) throw new Error("Session is stopping");
          if (
            configuration.networkCapture &&
            capture.captureRuntime.metaFor(selectedDevice).attachment !== "capturing"
          ) {
            throw new Error("Network capture could not be configured");
          }
          if (backgroundFailure) throw backgroundFailure;
          if (configuration.screenshotsDirectory) {
            process.env.EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY = configuration.screenshotsDirectory;
          } else {
            delete process.env.EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY;
          }
          signal?.throwIfAborted();
          // The job sees only its device and does not wait for the others to shut down. The
          // session stop drains this retirement.
          otherDevicesRetirement = retireDevicesInBackground(
            ownedDevices.filter((udid) => udid.toUpperCase() !== selectedDevice),
            process.pid,
            preparedDevices,
            warmupTask,
          ).then((failures) => {
            // Adoption does not wait for this; the session stop reports it in its exit code.
            if (failures.length > 0) {
              backgroundFailure ??= new AggregateError(
                failures,
                "Unused Simulators did not shut down",
              );
            }
          });
          writeState({
            ...inProcessServeSimState(selectedDevice, boundPort, "/", host, configuration.stream),
            token: previewToken,
          });
        },
        device: targetDevice,
        prepareForAdoption: options.orphan,
        singleDevice: options.singleDevice,
        streamSettings: options.stream,
        proxyHelpers: true,
        corsOrigins: options.corsOrigins ?? [],
        frameAncestors: options.frameAncestors ?? [],
        shareUrl: options.shareUrl,
        disableShare: options.disableShare,
        allowAnyHostWhenInsecure: options.allowAnyHostWhenInsecure ?? false,
        networkCapture: !!options.networkCapture,
        networkCaptureProxy: options.networkCaptureProxy,
        clipboard: options.clipboard,
        loopbackOnly: isLoopbackHost(host),
        execToken: previewToken,
        requirePreviewToken,
      }),
    );
  } catch (error) {
    return failStartup(error instanceof Error ? error.message : String(error));
  }

  // Try requested port; if busy and the user didn't pin it, scan forward.
  const maxScan = portExplicit ? 1 : 50;
  let lastErr: unknown;
  let bound = false;
  let previewServer: Awaited<ReturnType<typeof bindPreviewServer>> | undefined;
  for (let i = 0; i < maxScan; i++) {
    const p = servePort + i;
    try {
      previewServer = await timeStartup("http-listener", () =>
        bindPreviewServer(p, middleware, host),
      );
      if (sessionStopping) return;
      boundPort = p;
      bound = true;
      break;
    } catch (err: any) {
      lastErr = err;
      if (err?.code !== "EADDRINUSE") break;
    }
  }
  if (!bound) {
    if ((lastErr as any)?.code === "EADDRINUSE") {
      failStartup(
        portExplicit
          ? `Port ${servePort} is already in use. Pass a different --port or stop the other process.`
          : `No available port found in range ${servePort}-${servePort + maxScan - 1}.`,
      );
    } else {
      failStartup(`Failed to start preview server: ${(lastErr as any)?.message ?? lastErr}`);
    }
  }

  const disposeSessionResources = () =>
    runShutdownSteps({
      stopCapture: () => capture.captureRuntime.disableAll(),
      disarm: async () => {
        try {
          await middleware.dispose();
        } finally {
          await disarmDevicesArmedHereAsync();
        }
      },
      totalMs: SHUTDOWN_TIMEOUT_MS,
      captureShareMs: CAPTURE_SHUTDOWN_SHARE_MS,
    });

  let owner: Awaited<ReturnType<typeof startSessionOwner>> | undefined;
  const failPreviewStartup = async (error: unknown): Promise<never> => {
    sessionStopping = true;
    const failures: unknown[] = [error];
    try {
      await owner?.close();
    } catch (cleanup) {
      failures.push(cleanup);
    }
    try {
      previewServer?.stop();
    } catch (cleanup) {
      failures.push(cleanup);
    }
    try {
      await disposeSessionResources();
    } catch (cleanup) {
      failures.push(cleanup);
    }
    for (const udid of ownedDevices) {
      try {
        clearServeSimState(udid, process.pid);
      } catch (cleanup) {
        failures.push(cleanup);
      }
    }
    return failStartup(
      startupErrorMessage(
        failures.length === 1
          ? error
          : new AggregateError(failures, "Preview startup and cleanup failed"),
      ),
    );
  };
  try {
    await verifyResidentBoots();
    // @ref LLP 0011#prepared-process-adoption — only an explicit orphan offers ownership.
    if (options.orphan) {
      const startupBoot = bootSession();
      const startupEnvironment = sessionEnvironment();
      owner = await startSessionOwner(
        targetDevice!,
        () => ({
          version: resolveVersion(),
          pid: process.pid,
          device: targetDevice!,
          bootSession: startupBoot,
          host,
          port: boundPort,
          stateDirectory: resolve(stateDir()),
          temporaryDirectory: resolve(tmpdir()),
          environment: startupEnvironment,
        }),
        (configuration, signal, verifyBoot) =>
          middleware.configureSession(
            configuration,
            AbortSignal.any([signal, backgroundCancellation.signal]),
            verifyBoot,
          ),
        () => {
          claimed = true;
          warmupCancellation.abort();
        },
      );
    }
    // Record only after the same resident boot survives preview and ownership setup.
    await timeStartup("state-publication", async () => {
      await verifyResidentBoots();
      for (const udid of ownedDevices) {
        const state = inProcessServeSimState(udid, boundPort, "/", host, options.stream);
        // Capture CLI commands read this token. A public host without --require-token refuses capture,
        // so the token is written only where something can use it.
        const tokenNeeded = requirePreviewToken || isLoopbackHost(host);
        writeState(tokenNeeded ? { ...state, token: previewToken } : state);
      }
    });
  } catch (error) {
    return failPreviewStartup(error);
  }
  // @ref LLP 0011#startup-order — start capture now rather than on the first /readyz, which
  // still waits for this same start before it reports ready, and reports a session that fails.
  for (const udid of ownedDevices) {
    try {
      getDeviceSession(udid, options.stream);
    } catch {}
  }
  const clearAll = () => {
    owner?.close();
    for (const udid of ownedDevices) {
      try {
        clearServeSimState(udid, process.pid);
      } catch {}
    }
    disarmDevicesArmedHere();
  };
  process.on("exit", () => {
    // This process owns the device tails and the crash watcher; `follow` never mounts them.
    try {
      foregroundTracker.stopAll();
    } catch {}
    try {
      logBufferCache.stopAll();
    } catch {}
    try {
      crashRuntime.stop();
    } catch {}
    clearAll();
  });

  if (options.debugStreamPath) {
    const logger = startStreamDebugLog({
      path: options.debugStreamPath,
      statsUrl: (device) =>
        `http://127.0.0.1:${boundPort}/helper/${encodeURIComponent(device)}/webrtc/stats`,
      authToken: requirePreviewToken ? previewToken : undefined,
    });
    runStreamDebugLog(ownedDevices, logger);
    if (!quiet) console.log(`  - Stream debug: recording to ${options.debugStreamPath}`);
  }

  try {
    await verifyResidentBoots();
  } catch (error) {
    return failPreviewStartup(error);
  }
  const exposedToLan = !isLoopbackHost(host);
  const networkIP = getLocalNetworkIP();
  const tokenQuery = requirePreviewToken ? `/?token=${previewToken}` : "";
  if (quiet) {
    const states = ownedDevices.map((udid) =>
      inProcessServeSimState(udid, boundPort, "/", host, options.stream),
    );
    console.log(
      JSON.stringify(previewStartupPayload(states, requirePreviewToken ? previewToken : undefined)),
    );
  } else {
    console.log("");
    console.log(`  - Local:   http://localhost:${boundPort}${tokenQuery}`);
    if (exposedToLan && networkIP) {
      console.log(`  - Network: http://${networkIP}:${boundPort}${tokenQuery}`);
      console.log("");
      console.log(
        requirePreviewToken
          ? "  This server is listening on the network. The links above carry a token because anyone who " +
              "has it can read captured traffic and run commands on this machine."
          : "  This server is listening on the network with no token required. Anyone who can reach it can " +
              "read captured traffic and run commands on this machine. Pass --require-token to gate it.",
      );
    } else if (networkIP) {
      console.log(
        `  - Network: \x1b[2muse --host 0.0.0.0 to expose on http://${networkIP}:${boundPort}\x1b[0m`,
      );
    } else {
      console.log("  - Network: \x1b[2muse --host 0.0.0.0 to expose on the LAN\x1b[0m");
    }
    console.log("");
  }

  // Default readiness is already published. Extra devices warm in this same process
  // without delaying its first job, and a claim prevents any later warmup from starting.
  warmupTask = (async () => {
    for (const udid of options.warmDevices ?? []) {
      if (warmupCancellation.signal.aborted || sessionStopping) break;
      try {
        await prepareDevice(udid, warmupCancellation.signal);
        warmupCancellation.signal.throwIfAborted();
        await startDeviceSession(udid, options.stream, warmupCancellation.signal);
        warmupCancellation.signal.throwIfAborted();
        writeState({
          ...inProcessServeSimState(udid, boundPort, "/", host, options.stream),
          token: previewToken,
        });
      } catch (error) {
        if (error instanceof AggregateError) {
          backgroundFailure ??= error;
          console.error(`Warm Simulator cleanup failed: ${startupErrorMessage(error)}`);
          // After a claim the job may already use its device. serve-sim then exits non-zero at
          // stop; the launcher's stop confirms the shutdown of every device itself.
          if (!claimed) {
            backgroundCancellation.abort(error);
            process.kill(process.pid, "SIGTERM");
          }
        } else if (!warmupCancellation.signal.aborted && !sessionStopping) {
          console.error(`Could not warm Simulator ${udid}: ${startupErrorMessage(error)}`);
        }
      }
    }
  })();

  let shuttingDown = false;
  // Capture and capability teardown share one shutdown budget, but capture gets only part of it:
  // a stalled capture step must not use up the time disarming the devices needs.
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    sessionStopping = true;
    backgroundCancellation.abort(new Error("Session is stopping"));
    const ownerStopping = owner?.close();
    warmupCancellation.abort();
    await Promise.allSettled([ownerStopping, warmupTask]);
    foregroundTracker.stopAll();
    const recordingErrors: string[] = [];
    await runRecordingShutdown({
      finishRecordings: () =>
        finishDeviceRecordingsForShutdown((error) => recordingErrors.push(String(error))),
      timeoutMs: RECORDING_SHUTDOWN_TIMEOUT_MS,
      onTimeout: () => {
        const error =
          `Recording shutdown exceeded ${RECORDING_SHUTDOWN_TIMEOUT_MS / 1000} seconds. ` +
          `PID ${process.pid} and its state remain alive to preserve the output; ` +
          "shutdown will finish when recording finalization completes.";
        recordingErrors.push(error);
        console.error(error);
      },
      completeShutdown: async (recordingsFinished) => {
        // Recordings finish first; the other devices' shutdowns may still be running.
        await otherDevicesRetirement;
        const cleanupConfirmed = recordingsFinished && !backgroundFailure;
        if (!cleanupConfirmed) {
          try {
            ensureStateDir();
            writeFileSync(
              recordingShutdownFailureFile(process.pid),
              JSON.stringify({
                pid: process.pid,
                errors: recordingErrors,
              }),
              { mode: 0o600 },
            );
          } catch (error) {
            console.error(`Could not report recording shutdown failure: ${String(error)}`);
          }
        }
        await disposeSessionResources();
        clearAll();
        process.exit(cleanupConfirmed ? 0 : 1);
      },
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
  previewShutdownReady = true;
  await new Promise(() => {});
}

function bindPreviewServer(
  port: number,
  middleware: ReturnType<typeof import("./middleware").simMiddleware>,
  host: string,
) {
  return servePreview({ port, middleware, host });
}

// ─── Main ───

function parseNumberInRange(
  value: string,
  option: string,
  min: number,
  max: number,
  integer = false,
): number {
  const parsed = Number(value);
  if (
    !Number.isFinite(parsed) ||
    (integer && !Number.isInteger(parsed)) ||
    parsed < min ||
    parsed > max
  ) {
    const kind = integer ? "integer" : "number";
    throw new InvalidArgumentError(`${option} must be a ${kind} from ${min} to ${max}.`);
  }
  return parsed;
}

function parseShareUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {}
  throw new InvalidArgumentError("--share-url must be an http(s) URL.");
}

const program = new Command();
program.hook("preAction", (_command, actionCommand) => {
  if ((program.opts().adopt || program.opts().orphan) && actionCommand !== program) {
    throw new InvalidArgumentError("--adopt/--orphan cannot be used with a subcommand.");
  }
});

program
  .command("_prepare-app-install <source> <directory>", { hidden: true })
  .action(async (source: string, directory: string) => {
    try {
      console.log(JSON.stringify(await prepareAppInstall(source, directory)));
    } catch (error) {
      console.error(redactHostPaths(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
  });

program
  .name("serve-sim")
  .description("Stream iOS Simulator to the browser")
  .version(resolveVersion(), "-v, --version", "Output the serve-sim version")
  .helpOption("-h, --help", "Show this help")
  .option(
    "--egress-guard-support",
    "Report the resident egress CLI contract without starting a session",
  )
  // The default command: start the preview server (or stream / list / kill).
  .argument("[devices...]", "Simulator(s) to target (udid or name; default: booted)")
  .option("-p, --port <port>", "Starting port (preview default: 3200; helper default: 3100)", (v) =>
    parseInt(v, 10),
  )
  .option(
    "--host <addr>",
    "Interface to bind the preview server to. Use 0.0.0.0 to expose on the " +
      "LAN — only on trusted networks: the preview exposes a token-gated " +
      "shell-exec route.",
    "127.0.0.1",
  )
  .option(
    "--require-token",
    "Require the session token to open the preview or call /api, and print it in the startup link. Use " +
      "it whenever the server is reachable from the network: the same token gates the route that runs " +
      "shell commands.",
  )
  .option(
    "--single-device <udid>",
    "Lock the preview and controls to one simulator; hide the device sidebar",
  )
  .option("--detach", "Spawn helper and exit (daemon mode)")
  .option("--orphan", "Start a server that a local --adopt command can claim once")
  .option("--adopt", "Apply these options to an existing compatible orphan server; never start one")
  .option("--recording-output <directory>", "Start server-owned video recording during adoption")
  .option("--recording-id <id>", "Job recording ID for adoption")
  .option("-q, --quiet", "Suppress human-readable output, JSON only")
  .option("--no-preview", "Skip the web preview server; stream in foreground only")
  .option(
    "--network-capture-field <field>",
    "What network capture may keep, beyond method/URL/status/timing/size: header, query, request-body, " +
      "response-body. Repeatable or comma-separated. Default: none of them, because each can carry " +
      "credentials; header values are redacted by name.",
    (value: string, prev: string[]) => {
      // Rejected here, like --codec, so a typo fails at the flag instead of silently capturing less.
      try {
        parseCaptureFields([value]);
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
      return [...prev, value];
    },
    [] as string[],
  )
  .option(
    "--network-capture",
    "Default network capture on for the devices this process serves, including ones already booted; the UI reboot toggle overrides it per device. " +
      "Covers third-party apps launched after capture starts, including their startup requests; capture starts " +
      "once the device has booted, so apps that launch during boot are missed until relaunched. " +
      "Apple system apps (e.g. Safari) are left unproxied. " +
      "HTTPS is decrypted for the whole boot session and certificate-pinned apps will refuse to connect. " +
      "Requires mitmproxy. Relaunch apps after enabling so they pick up the proxy.",
  )
  .option(
    "--network-capture-proxy <url>",
    "Forward captured traffic through one HTTP proxy (http://[user:password@]host:port), or none for direct. Defaults to direct.",
  )
  .option("--transport <http|webrtc>", "Stream transport", "http")
  .option(
    "--install-app-path <path>",
    "Install this .app after boot, before any requested app launch.",
  )
  .option(
    "--launch-app-identifier <id>",
    "Bundle identifier of the app to launch once the simulator boots",
  )
  .option(
    "--launch-arg <arg>",
    "Argument passed to the app when it launches. Repeat for multiple arguments.",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option(
    "--enable <capability>",
    "Turn on a capability. egressGuard enrolls one Simulator in block mode until shutdown. Repeat for multiple.",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option(
    "--disable <capability>",
    "Turn off a capability. egressGuard enrolls one Simulator in pass-through mode until shutdown. Repeat for multiple.",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option("--open-url <url>", "URL to open in the app after it launches", (value) => {
    if (!URL.canParse(value)) {
      throw new InvalidArgumentError(
        `Invalid URL '${value}'. Pass a full URL, such as exp://127.0.0.1:8081.`,
      );
    }
    return value;
  })
  .option(
    "--codec <codec>",
    "Stream codec for the preview UI: 'auto', 'h264', or 'mjpeg'. Use --transport webrtc for WebRTC.",
    (value) => {
      const v = value.toLowerCase();
      const allowed = ["auto", "h264", "mjpeg"];
      if (!allowed.includes(v)) {
        throw new InvalidArgumentError(
          `Unsupported codec '${value}'. Supported: ${allowed.join(", ")}.`,
        );
      }
      return v;
    },
  )
  .option(
    "--webrtc-codec <vp8|vp9|h264>",
    "WebRTC video codec",
    (value) => {
      const codec = value.toLowerCase();
      if (codec !== "vp8" && codec !== "vp9" && codec !== "h264") {
        throw new InvalidArgumentError(
          `Unsupported WebRTC codec '${value}'. Supported: vp8, vp9, h264.`,
        );
      }
      return codec;
    },
    "h264",
  )
  .option("--stun-url <url[,url...]>", "STUN URL(s) for WebRTC ICE", (value) => {
    try {
      return parseIceUrlList(value, "stun");
    } catch (error) {
      throw new InvalidArgumentError((error as Error).message);
    }
  })
  .option("--turn-url <url[,url...]>", "TURN URL(s) for WebRTC ICE", (value) => {
    try {
      return parseIceUrlList(value, "turn");
    } catch (error) {
      throw new InvalidArgumentError((error as Error).message);
    }
  })
  .option("--turn-username <username>", "TURN username")
  .option("--turn-credential <credential>", "TURN credential")
  .option("--mjpeg-fps <fps>", `MJPEG frame rate (1-${MAX_MJPEG_STREAM_FPS})`, (value) =>
    parseNumberInRange(value, "--mjpeg-fps", 1, MAX_MJPEG_STREAM_FPS, true),
  )
  .option("--mjpeg-quality <quality>", "MJPEG quality (0.05-1)", (value) =>
    parseNumberInRange(value, "--mjpeg-quality", 0.05, 1),
  )
  .option(
    "--max-dimension <pixels>",
    "Maximum captured width or height; 0 keeps native resolution (0-4096)",
    (value) => parseNumberInRange(value, "--max-dimension", 0, 4096, true),
  )
  .option(
    "--video-bitrate <bits-per-second>",
    "H.264/WebRTC target bitrate (100000-50000000)",
    (value) => parseNumberInRange(value, "--video-bitrate", 100_000, 50_000_000, true),
  )
  .option("--video-fps <fps>", `H.264/WebRTC frame rate (1-${MAX_VIDEO_STREAM_FPS})`, (value) =>
    parseNumberInRange(value, "--video-fps", 1, MAX_VIDEO_STREAM_FPS, true),
  )
  .option(
    "--debug-stream <path>",
    "Record sender-side stream statistics once a second to an NDJSON file. Needs the preview " +
      "server and --transport webrtc.",
  )
  .option(
    "--frame-ancestor <origin>",
    "Allow this origin to embed the preview in a frame (repeatable). Accepts a subdomain " +
      "wildcard, e.g. https://*.expo.dev. Only applies with --require-token; an ungated " +
      "preview sends no frame policy.",
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--share-url <url>",
    "URL the Share button copies, instead of this preview's address.",
    parseShareUrl,
  )
  .option("--disable-share", "Hide the Share button in the preview UI.")
  .option(
    "--cors-origin <origin>",
    "Allow this origin to read the preview cross-origin and open its control socket " +
      "(repeatable). Accepts a subdomain wildcard, e.g. https://*.expo.dev. Loopback origins " +
      "can always read, but open the control socket only when named.",
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option(
    "--allow-any-host-when-insecure",
    "Without --require-token, answer for any host name, not only localhost and IP addresses " +
      "(a .local name, a tunnel). Insecure: a DNS rebinding page could then read the session token.",
  )
  .option("-l, --list [device]", "List running streams")
  .option("-k, --kill [device]", "Kill running stream(s)")
  .addHelpText(
    "after",
    `
Examples:
  serve-sim                              Open simulator preview at localhost:3200
  serve-sim -p 8080                      Preview on a custom port
  serve-sim --transport webrtc           Stream over WebRTC
  serve-sim --codec mjpeg                Force MJPEG (e.g. on VMs without H.264 encode)
  serve-sim --no-preview                 Auto-detect booted sim, stream in foreground
  serve-sim --no-preview "iPhone 16 Pro" Stream a specific device (no preview)
  serve-sim --detach                     Start streaming in background (daemon)
  serve-sim --list                       Show all running streams
  serve-sim --kill                       Stop all streams
  serve-sim --launch-app-identifier host.exp.Exponent
                                         Launch an installed app, then start the stream`,
  )
  .action(async (devices: string[], opts) => {
    if (opts.egressGuardSupport) {
      console.log("resident-egress-v1");
      return;
    }
    if (opts.singleDevice !== undefined) {
      try {
        const policy = new SingleDevicePolicy(opts.singleDevice);
        if (devices.length > 1) throw new Error("--single-device accepts only one startup target.");
        for (const device of devices) policy.resolveTarget(device);
        if (
          opts.detach ||
          opts.orphan ||
          opts.preview === false ||
          opts.list !== undefined ||
          opts.kill !== undefined
        ) {
          throw new Error(
            "--single-device requires the preview server; drop --detach/--orphan/--no-preview/--list/--kill.",
          );
        }
        opts.singleDevice = policy.device;
        devices = [policy.device];
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    }
    if (
      opts.orphan &&
      (opts.adopt ||
        opts.list !== undefined ||
        opts.kill !== undefined ||
        opts.detach ||
        opts.preview === false ||
        devices.length < 1 ||
        new Set(devices.map((device) => device.toUpperCase())).size !== devices.length ||
        !opts.requireToken ||
        !isLoopbackHost(opts.host) ||
        opts.transport !== "webrtc")
    ) {
      printStartupError(
        "--orphan requires at least one device, a loopback preview, --require-token and --transport webrtc; cannot combine with --adopt, --list, --kill or --detach",
        !!opts.quiet,
      );
      process.exit(1);
    }
    if (opts.adopt) {
      try {
        const unsupported = [
          "list",
          "kill",
          "detach",
          "preview",
          "installAppPath",
          "launchAppIdentifier",
          "launchArg",
          "openUrl",
          ...((opts.enable ?? []).some((name: string) => name !== "egressGuard") ? ["enable"] : []),
          ...((opts.disable ?? []).some((name: string) => name !== "egressGuard")
            ? ["disable"]
            : []),
          "debugStream",
          "allowAnyHostWhenInsecure",
        ].filter((name) => program.getOptionValueSource(name) === "cli");
        if (unsupported.length)
          throw new Error(
            `--adopt cannot change startup-only options: ${unsupported.join(", ")}; use a cold start`,
          );
        if (devices.length !== 1 || !opts.requireToken || opts.transport !== "webrtc") {
          throw new Error(
            "--adopt requires one exact UDID, --require-token and --transport webrtc",
          );
        }
        if (
          process.env.SERVE_SIM_ADDITIONAL_DYLIBS ||
          process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES
        ) {
          throw new Error("--adopt cannot change boot-time dylibs; use a cold start");
        }
      } catch (error) {
        printStartupError(error instanceof Error ? error.message : String(error), !!opts.quiet);
        process.exit(1);
      }
    }
    if (opts.list !== undefined) {
      listStreams(typeof opts.list === "string" ? opts.list : undefined);
      return;
    }
    if (opts.kill !== undefined) {
      await killStreams(typeof opts.kill === "string" ? opts.kill : undefined);
      return;
    }
    try {
      validatedAdditionalDylibs();
    } catch (error) {
      printStartupError(startupErrorMessage(error), !!opts.quiet);
      process.exit(1);
    }
    try {
      const upstream = parseCaptureProxy(opts.networkCaptureProxy);
      if (upstream !== null && (opts.detach || opts.preview === false)) {
        throw new Error(
          "--network-capture-proxy needs the preview server, so drop --detach/--no-preview. " +
            "Their stream helpers would capture without it.",
        );
      }
      if (!opts.adopt) captureRuntime.setUpstream(upstream);
    } catch (error) {
      printStartupError(startupErrorMessage(error), !!opts.quiet);
      process.exit(1);
    }
    if (opts.transport !== "http" && opts.transport !== "webrtc") {
      console.error("--transport must be one of: http, webrtc.");
      process.exit(1);
    }
    const wasProvided = (name: string) => program.getOptionValueSource(name) === "cli";
    const webRtcOptionProvided = [
      "webrtcCodec",
      "stunUrl",
      "turnUrl",
      "turnUsername",
      "turnCredential",
    ].some(wasProvided);
    if (opts.transport === "http" && webRtcOptionProvided) {
      console.error("WebRTC options require --transport webrtc.");
      process.exit(1);
    }
    if (opts.transport === "webrtc" && wasProvided("codec")) {
      console.error(
        "--codec configures HTTP streaming; use --webrtc-codec with --transport webrtc.",
      );
      process.exit(1);
    }
    if ((opts.turnUsername === undefined) !== (opts.turnCredential === undefined)) {
      console.error("--turn-username and --turn-credential must be provided together.");
      process.exit(1);
    }
    if ((opts.turnUsername !== undefined || opts.turnCredential !== undefined) && !opts.turnUrl) {
      console.error("--turn-username and --turn-credential require --turn-url.");
      process.exit(1);
    }
    const stunUrls: string[] = opts.stunUrl ?? [];
    const webrtcIceServers: WebRtcIceServer[] = [];
    if (stunUrls.length) webrtcIceServers.push({ urls: stunUrls });
    if (opts.turnUrl) {
      webrtcIceServers.push({
        urls: opts.turnUrl,
        username: opts.turnUsername,
        credential: opts.turnCredential,
      });
    }
    const encoderOptionNames = [
      "mjpegFps",
      "mjpegQuality",
      "maxDimension",
      "videoBitrate",
      "videoFps",
    ];
    const encoderOptions = {
      ...(wasProvided("mjpegFps") ? { mjpegFps: opts.mjpegFps } : {}),
      ...(wasProvided("mjpegQuality") ? { mjpegQuality: opts.mjpegQuality } : {}),
      ...(wasProvided("maxDimension") ? { maxDimension: opts.maxDimension } : {}),
      ...(wasProvided("videoBitrate") ? { h264Bitrate: opts.videoBitrate } : {}),
      ...(wasProvided("videoFps") ? { h264Fps: opts.videoFps } : {}),
    };
    const stream: StreamRuntimeOptions =
      opts.transport === "webrtc"
        ? {
            transport: "webrtc",
            codec: opts.webrtcCodec,
            ...(webrtcIceServers.length ? { iceServers: webrtcIceServers } : {}),
            ...encoderOptions,
          }
        : {
            transport: "http",
            codec: opts.codec,
            ...encoderOptions,
          };
    const bundleId =
      typeof opts.launchAppIdentifier === "string" ? opts.launchAppIdentifier.trim() : "";
    if (opts.launchAppIdentifier !== undefined && !bundleId) {
      console.error(
        "--launch-app-identifier needs an app bundle identifier, such as host.exp.Exponent.",
      );
      process.exit(1);
    }
    const installAppPath =
      opts.installAppPath === undefined ? undefined : resolve(opts.installAppPath);
    if (installAppPath) {
      try {
        if (extname(installAppPath) !== ".app" || !statSync(installAppPath).isDirectory()) {
          throw new Error("expected a .app directory");
        }
      } catch {
        printStartupError(
          `--install-app-path needs an existing .app directory: ${installAppPath}`,
          !!opts.quiet,
        );
        process.exit(1);
      }
      const info = await runInvocation({
        file: "plutil",
        args: [
          "-extract",
          "CFBundleIdentifier",
          "raw",
          "-expect",
          "string",
          "-o",
          "-",
          join(installAppPath, "Info.plist"),
        ],
      });
      if (info.exitCode !== 0 || !info.stdout.trim()) {
        printStartupError(
          `Could not read CFBundleIdentifier from ${installAppPath}/Info.plist: ${info.stderr.trim() || "expected a non-empty string"}`,
          !!opts.quiet,
        );
        process.exit(1);
      }
    }
    const launchArgs: string[] = opts.launchArg ?? [];
    const openUrl: string | undefined = opts.openUrl;
    if (!bundleId && (launchArgs.length > 0 || openUrl)) {
      console.error(
        "--launch-arg and --open-url apply to an app launch. Pass --launch-app-identifier with the app to launch.",
      );
      process.exit(1);
    }
    const requestedCapabilities: { enable: string[]; disable: string[] } = {
      enable: (opts.enable as string[] | undefined) ?? [],
      disable: (opts.disable as string[] | undefined) ?? [],
    };
    const capabilities = {
      enable: requestedCapabilities.enable.filter((name) => name !== "egressGuard"),
      disable: requestedCapabilities.disable.filter((name) => name !== "egressGuard"),
    };
    let egressPolicy: ReturnType<typeof egressPolicyOverride>;
    try {
      assertKnownCapabilities([...requestedCapabilities.enable, ...requestedCapabilities.disable]);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    try {
      egressPolicy = egressPolicyOverride(requestedCapabilities);
    } catch (error) {
      printStartupError(startupErrorMessage(error), !!opts.quiet);
      process.exit(1);
    }
    const isStreamHelper = process.env[STREAM_HELPER_ENV] === "1";
    if (isStreamHelper && egressPolicy !== undefined) {
      printStartupError(
        "Stream helpers cannot request egress policy; use the owning startup or adoption command.",
        !!opts.quiet,
      );
      process.exit(1);
    }

    if (egressPolicy !== undefined && (devices.length !== 1 || !isSimulatorUdid(devices[0]!))) {
      printStartupError("Resident egress requires one exact Simulator UDID", !!opts.quiet);
      process.exit(1);
    }

    const startPort: number | undefined = opts.port;
    const streamOptionsProvided =
      wasProvided("transport") ||
      wasProvided("codec") ||
      webRtcOptionProvided ||
      encoderOptionNames.some(wasProvided);
    const debugStreamPath = opts.debugStream?.trim();
    if (opts.debugStream !== undefined) {
      // Every run mode that would record nothing useful, rather than accepting the flag and
      // writing empty samples for the whole session.
      const unusable = !debugStreamPath
        ? "--debug-stream needs a file path, for example --debug-stream ./stream.ndjson"
        : opts.detach || opts.preview === false
          ? "--debug-stream needs the preview server, so drop --detach/--no-preview."
          : stream.transport !== "webrtc"
            ? "--debug-stream records sender statistics, which only exist on --transport webrtc."
            : null;
      if (unusable !== null) {
        console.error(unusable);
        process.exit(1);
      }
    }
    if (opts.networkCapture && (opts.detach || opts.preview === false)) {
      console.error(
        "--network-capture needs the preview server, so drop --detach/--no-preview. The proxy and its " +
          "recordings live in that process; these modes exit and would leave nothing capturing.",
      );
      process.exit(1);
    }
    const captureFlag = opts.networkCapture
      ? "--network-capture"
      : capabilities.enable.includes("networkCapture") &&
          !capabilities.disable.includes("networkCapture")
        ? "--enable networkCapture"
        : null;
    if (captureFlag && !opts.requireToken && !isLoopbackHost(opts.host)) {
      console.error(
        `${captureFlag} on --host ${opts.host} needs --require-token. Without it the preview page, ` +
          "open to anyone who can reach it, carries the session token, and that token also reads the " +
          "captured traffic.",
      );
      process.exit(1);
    }
    if (opts.requireToken && (opts.detach || opts.preview === false)) {
      console.error(
        "--require-token needs the preview server, so drop --detach/--no-preview. It gates the " +
          "network-exposed preview; those modes bind loopback only, where the token does nothing.",
      );
      process.exit(1);
    }
    if (opts.detach) {
      const unsupported = [
        ...(installAppPath ? ["--install-app-path"] : []),
        ...(bundleId ? ["--launch-app-identifier"] : []),
        ...(launchArgs.length > 0 ? ["--launch-arg"] : []),
        ...(openUrl ? ["--open-url"] : []),
        ...(requestedCapabilities.enable.length > 0 ? ["--enable"] : []),
        ...(requestedCapabilities.disable.length > 0 ? ["--disable"] : []),
      ];
      if (unsupported.length > 0) {
        console.error(
          `${unsupported.join(", ")} ${unsupported.length === 1 ? "needs" : "need"} the foreground ` +
            "session, so drop --detach. A detached helper only streams: it does not arm the " +
            "capability loader or launch an app.",
        );
        process.exit(1);
      }
    }
    if (!opts.adopt && (opts.recordingOutput || opts.recordingId)) {
      printStartupError("--recording-output/--recording-id require --adopt", !!opts.quiet);
      process.exit(1);
    }
    if (opts.adopt) {
      try {
        if (!!opts.recordingOutput !== !!opts.recordingId)
          throw new Error("Pass both --recording-output and --recording-id");
        const configuration = sessionConfigurationSchema.parse({
          singleDevice: opts.singleDevice,
          stream: { ...stream, ...normalizeStreamEncoderSettings(stream) },
          corsOrigins: opts.corsOrigin,
          frameAncestors: opts.frameAncestor,
          shareUrl: opts.shareUrl,
          disableShare: !!opts.disableShare,
          screenshotsDirectory: process.env.EXPO_DEVICE_HUB_SCREENSHOT_DIRECTORY,
          videoRecording: opts.recordingOutput
            ? { output: resolve(opts.recordingOutput), recordingId: opts.recordingId }
            : undefined,
          egressPolicy,
          networkCapture: !!opts.networkCapture,
          networkCaptureFields: parseCaptureFields(opts.networkCaptureField),
          networkCaptureProxy: opts.networkCaptureProxy,
        });
        const adopted = await adoptSession(
          devices[0]!,
          resolveVersion(),
          opts.host,
          opts.port,
          configuration,
        );
        console.log(JSON.stringify(adopted));
      } catch (error) {
        printStartupError(error instanceof Error ? error.message : String(error), !!opts.quiet);
        process.exitCode = 1;
      }
      return;
    }
    let targets = devices;
    const residentBoots: Record<string, SimulatorBootIdentity> = {};
    let warmDevices: string[] = [];
    const defaultsInitialized = new Set<string>();
    // A preview with no app startup or capture; those keep arming and defaults separate.
    const plainPreview =
      !isStreamHelper &&
      opts.preview !== false &&
      !opts.networkCapture &&
      !installAppPath &&
      !bundleId;
    const combineInitialDefaults = plainPreview && canPublishDefaultsWithLoader(capabilities);
    let captureStopping: Promise<void> | null = null;
    const stopNetworkCapture = (): Promise<void> => {
      captureStopping ??= (async () => {
        const capture = await import("./capabilities/network-capture");
        await capture.captureRuntime.disableAll();
      })();
      return captureStopping;
    };
    // @ref LLP 0011#startup-order — boot and requested app startup precede preview readiness.
    if (!opts.detach) {
      try {
        process.stderr.write(
          `[startup] ${JSON.stringify({ phase: "cli", version: program.version() })}\n`,
        );
        targets = await timeStartup("device-resolution", () => resolveTargetDevices(devices));
        if (egressPolicy !== undefined) targets = targets.map((udid) => udid.toUpperCase());
        if (opts.orphan) {
          targets = [...new Set(targets)];
          if (targets.length > 1 && (installAppPath || bundleId))
            throw new Error(
              "Multiple orphan devices cannot be combined with app startup flags; start the app after adoption.",
            );
          warmDevices = targets.slice(1);
          targets = targets.slice(0, 1);
        }
        // The capability loader is armed for the whole session, not when a capability
        // turns on: an app only carries it if it was inserted at launch, so
        // arming late means the app it was armed for cannot receive anything
        // until it restarts. It loads nothing on its own, so an app that never
        // gets a capability pays a libSystem-only dylib and nothing else.
        {
          process.on("exit", () => {
            disarmDevicesArmedHere();
          });
          for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
            process.on(signal, async () => {
              sessionStopping = true;
              // The in-process server must finish recordings before capture/capability teardown.
              if (opts.preview !== false && previewShutdownReady) return;
              // A failed capture teardown must not keep the devices armed.
              try {
                await stopNetworkCapture();
              } catch (error) {
                console.error(
                  `Network capture teardown failed: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
              await disarmDevicesArmedHereAsync();
              if (opts.preview === false && process.listenerCount(signal) > 1) return;
              process.exit(0);
            });
          }
        }
        // @ref LLP 0011#resident-egress-startup — explicit egress cannot use best-effort capability preparation
        for (const udid of targets) {
          const observed = isStreamHelper ? await checkResidentEgressBoot(udid) : null;
          const handled = isStreamHelper
            ? observed
            : await requiredEgressStartup(udid, egressPolicy, () => {
                if (sessionStopping) throw new Error("Session is stopping");
              });
          if (observed) {
            await simctl(["bootstatus", udid], BOOT_TIMEOUT_MS);
            await checkResidentEgressBoot(udid, observed);
          }
          if (handled) residentBoots[udid] = handled;
          if (!handled) await ensureBooted(udid);
          if (sessionStopping) return;
        }
        if (!isStreamHelper) {
          for (const udid of targets) {
            const boot = residentBoots[udid];
            if (boot) await checkResidentEgressBoot(udid, boot);
            if (sessionStopping) return;
            if (combineInitialDefaults) {
              try {
                await timeStartup(
                  "loader-and-defaults",
                  () => applyDefaultCapabilities(udid, null, capabilities, { armSession: true }),
                  udid,
                );
                defaultsInitialized.add(udid);
              } catch (error) {
                if (sessionStopping) return;
                if (
                  error instanceof CapabilityRollbackError ||
                  error instanceof LaunchStateLockTimeoutError
                )
                  throw error;
                console.error(
                  `Could not initialize default capabilities with the loader on ${udid}; ` +
                    `retrying separately: ${error instanceof Error ? error.message : String(error)}`,
                );
                if (boot) await checkResidentEgressBoot(udid, boot);
                if (sessionStopping) return;
                await timeStartup("loader-arming", () => armCapabilityLoader(udid), udid);
              }
            } else {
              await timeStartup("loader-arming", () => armCapabilityLoader(udid), udid);
            }
            if (sessionStopping) return;
          }
        }
        // Set before any capability is applied: `--enable networkCapture` starts capture here, before
        // serve() runs. The flag check above already refuses it; this keeps the runtime in step.
        (await import("./capabilities/network-capture")).captureRuntime.refuseCapture(
          publicCaptureRefusal(opts.host, !!opts.requireToken),
        );
        await startNetworkCapture(
          opts.networkCapture ? targets : [],
          opts.networkCaptureField,
          !!opts.quiet,
          async (udid) => {
            if (residentBoots[udid]) await checkResidentEgressBoot(udid, residentBoots[udid]);
          },
        );
        if (sessionStopping) return;
        for (const udid of isStreamHelper ? [] : targets) {
          if (sessionStopping) return;
          const residentBoot = residentBoots[udid];
          if (installAppPath) {
            if (residentBoot) await checkResidentEgressBoot(udid, residentBoot);
            if (sessionStopping) return;
            const result = await timeStartup(
              "app-install",
              () => runInvocation(installAppInvocation(udid, installAppPath)),
              udid,
              {
                deviceName: startupDeviceNames.get(udid),
                isSuccessful: (result) => result.exitCode === 0,
              },
            );
            if (result.exitCode !== 0) {
              throw new Error(
                `Could not install ${installAppPath} on ${udid}: ${result.stderr.trim() || `simctl exited ${result.exitCode}`}`,
              );
            }
            if (sessionStopping) return;
          }
          if (bundleId) {
            await timeStartup(
              "app-launch",
              () =>
                launchAppAsync(udid, { bundleId, launchArgs, openUrl, capabilities, residentBoot }),
              udid,
              { deviceName: startupDeviceNames.get(udid) },
            );
          } else if (!defaultsInitialized.has(udid)) {
            if (residentBoot) await checkResidentEgressBoot(udid, residentBoot);
            if (sessionStopping) return;
            const applied = await timeStartup(
              "default-capabilities",
              () => applyDefaultCapabilities(udid, null, capabilities),
              udid,
            );
            const missing = missingCapabilities(capabilities, applied);
            if (missing.length > 0) {
              // The catch below prints this, stops capture, and disarms what this session armed.
              throw new Error(
                `Requested ${missing.join(", ")} but ${missing.length === 1 ? "it" : "they"} ` +
                  `did not apply on ${udid}. See the message above for why.`,
              );
            }
          }
        }
      } catch (error) {
        if (sessionStopping) return;
        printStartupError(startupErrorMessage(error), !!opts.quiet);
        sessionStopping = true;
        try {
          await stopNetworkCapture();
        } finally {
          await disarmDevicesArmedHereAsync();
        }
        process.exit(1);
      }
    }
    if (sessionStopping) return;
    if (opts.detach) {
      const states = await detach(targets, startPort ?? 3100, stream, streamOptionsProvided);
      printStatesJSON(states);
    } else if (opts.preview === false) {
      await follow(targets, startPort ?? 3100, !!opts.quiet, stream, streamOptionsProvided);
    } else {
      await serve(startPort ?? 3200, targets, startPort !== undefined, opts.host, {
        stream,
        preparedDevices: isStreamHelper ? [] : targets,
        corsOrigins: opts.corsOrigin,
        frameAncestors: opts.frameAncestor,
        shareUrl: opts.shareUrl,
        disableShare: !!opts.disableShare,
        allowAnyHostWhenInsecure: !!opts.allowAnyHostWhenInsecure,
        debugStreamPath,
        singleDevice: opts.singleDevice,
        requireToken: !!opts.requireToken,
        orphan: !!opts.orphan,
        warmDevices,
        capabilities,
        quiet: !!opts.quiet,
        networkCapture: !!opts.networkCapture,
        networkCaptureProxy: opts.networkCaptureProxy,
        residentBoots,
        clipboard: isStreamHelper ? "unmanaged" : !capabilities.disable.includes("clipboard"),
        networkCaptureFields: opts.networkCaptureField,
      });
    }
  });

const deviceOpt = ["-d, --device <udid>", "Target a specific simulator (udid or name)"] as const;

async function waitForRecordingManifest(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return existsSync(path);
}

async function waitForServerExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  return false;
}

async function recordVideo(udid: string, output: string): Promise<void> {
  const state = readState(udid);
  if (!state)
    throw new Error(
      `No running serve-sim session found for ${udid}; start serve-sim for this device and retry.`,
    );
  const url = state.streamUrl.replace(/\/stream\.mjpeg$/, "/recording/video");
  const outputDirectory = resolve(output);
  const manifestPath = join(outputDirectory, "session.json");
  if (existsSync(manifestPath)) {
    throw new Error(
      `Recording manifest already exists at ${manifestPath}; choose an empty output directory.`,
    );
  }
  const recordingId = randomBytes(16).toString("hex");
  const headers: Record<string, string> = { "x-recording-id": recordingId };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let resolveStop: () => void = () => {};
  const stopping = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  let stopRequested = false;
  let recordingStarted = false;
  const startAbort = new AbortController();
  const onSignal = () => {
    stopRequested = true;
    if (!recordingStarted) startAbort.abort();
    resolveStop();
  };
  const keepAlive = setInterval(() => {}, 60_000);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let heartbeatInFlight = false;
  const heartbeatAbort = new AbortController();
  let recordingStopStarted = false;
  let rejectLease: (error: Error) => void = () => {};
  const lostLease = new Promise<never>((_, reject) => {
    rejectLease = reject;
  });
  void lostLease.catch(() => {});
  let finished = false;
  let startupCancellationDelivered = false;
  let recordingFinalized = false;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    try {
      const start = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ start: true, output: outputDirectory, recordingId }),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), startAbort.signal]),
      });
      if (!start.ok) {
        throw new Error(`Recording start failed (${start.status}): ${await start.text()}`);
      }
    } catch (error) {
      if (!stopRequested) throw error;
      const cancelled = await fetch(url, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(120_000),
      });
      startupCancellationDelivered = true;
      if (cancelled.status === 200) {
        const result = (await cancelled.json()) as { manifest?: string };
        if (
          result.manifest === manifestPath &&
          (await waitForRecordingManifest(manifestPath, 120_000))
        ) {
          finished = true;
          console.log(manifestPath);
          return;
        }
      }
      throw new Error(`Recording start was interrupted before a video was saved: ${String(error)}`);
    }
    recordingStarted = true;
    console.error("serve-sim:recording-started");
    heartbeat = setInterval(() => {
      if (recordingStopStarted || heartbeatInFlight) return;
      heartbeatInFlight = true;
      // @ref LLP 0001#recording-stall-recovery — a transient control timeout does not prove ownership was lost.
      void fetch(url, {
        method: "PUT",
        headers,
        signal: AbortSignal.any([AbortSignal.timeout(120_000), heartbeatAbort.signal]),
      })
        .then(async (response) => {
          if (
            !response.ok &&
            response.status < 500 &&
            response.status !== 408 &&
            response.status !== 429 &&
            !recordingStopStarted
          ) {
            // The status establishes loss of ownership even if its body stalls or fails.
            rejectLease(new Error(`Recording lease was lost (${response.status})`));
          }
          await response.body?.cancel();
        })
        .catch(async (error) => {
          if (!recordingStopStarted && (await waitForServerExit(state.pid, 0))) {
            rejectLease(error instanceof Error ? error : new Error(String(error)));
          }
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, 5_000);
    let leaseError: unknown;
    try {
      await Promise.race([stopping, lostLease]);
    } catch (error) {
      leaseError = error;
    }
    recordingStopStarted = true;
    heartbeatAbort.abort();
    clearInterval(heartbeat);
    heartbeat = undefined;
    let stopError: unknown;
    let stopRequestAmbiguous = false;
    try {
      let stop: Response;
      try {
        stop = await fetch(url, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (error) {
        // The server may finish after a transport error or timeout.
        stopRequestAmbiguous = true;
        throw error;
      }
      if (!stop.ok) throw new Error(`Recording stop failed (${stop.status}): ${await stop.text()}`);
      const result = (await stop.json()) as { manifest?: string };
      if (result.manifest !== manifestPath) {
        throw new Error("Recording stop returned an unexpected manifest path");
      }
      recordingFinalized = true;
      if (leaseError) {
        stopError = leaseError;
        stopRequestAmbiguous = true;
      }
    } catch (error) {
      stopError = error;
    }
    if (stopError && !stopRequestAmbiguous) throw stopError;
    const manifestWaitMs = stopRequestAmbiguous
      ? RECORDING_RECONCILIATION_WAIT_MS
      : RECORDING_FINALIZATION_WAIT_MS;
    if (!(await waitForRecordingManifest(manifestPath, manifestWaitMs))) {
      throw (
        stopError ??
        new Error(
          "Recording stopped without a session.json manifest; inspect the serve-sim session log and retry.",
        )
      );
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      status?: string;
      error?: string;
    };
    if (manifest.status === "failed") {
      recordingFinalized = true;
      throw new Error(
        `Recording finalized a partial MP4: ${manifest.error ?? "native recording failed"}. Saved manifest: ${manifestPath}`,
      );
    }
    if (stopError && !stopRequested && !(await waitForServerExit(state.pid, 5_000))) {
      if (!stopRequested) {
        throw new Error(
          `Recording ended before a stop was requested: ${String(stopError)}. A partial video is available at ${manifestPath}.`,
        );
      }
    }
    finished = true;
    console.log(manifestPath);
  } finally {
    recordingStopStarted = true;
    heartbeatAbort.abort();
    if (heartbeat) clearInterval(heartbeat);
    if (!finished && !startupCancellationDelivered && !recordingFinalized) {
      try {
        await fetch(url, { method: "DELETE", headers, signal: AbortSignal.timeout(10_000) });
      } catch {}
    }
    clearInterval(keepAlive);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

program
  .command("record-video")
  .description("Record native-size hardware H.264 simulator video until SIGINT")
  .requiredOption("--udid <udid>", "Simulator UDID")
  .requiredOption("--output <dir>", "Output directory")
  .action(async (opts: { udid: string; output: string }) => recordVideo(opts.udid, opts.output));

program
  .command("gesture")
  .description("Send a touch event or a complete begin/move/end event array")
  .argument("<json>", 'Gesture JSON, e.g. \'{"type":"begin","x":0.5,"y":0.5}\'')
  .option(...deviceOpt)
  .action((json: string, opts) => gesture(json, opts.device));

program
  .command("tap")
  .description("Tap at normalized 0..1 coords")
  .argument("<x>", "X coord, normalized 0..1")
  .argument("<y>", "Y coord, normalized 0..1")
  .option(...deviceOpt)
  .action((x: string, y: string, opts) => tap(x, y, opts.device));

program
  .command("button")
  .description("Send a hardware button press")
  .argument("[name]", "Button name", "home")
  .option(...deviceOpt)
  .action((name: string, opts) => button(name, opts.device));

program
  .command("type")
  .description("Type text (US keyboard only)")
  .argument("[text...]", "Text to type")
  .option(...deviceOpt)
  .option("--stdin", "Read text from stdin")
  .option("--file <path>", "Read text from a file")
  .action((text: string[], opts) =>
    typeText(text, { device: opts.device, stdin: opts.stdin, file: opts.file }),
  );

program
  .command("rotate")
  .description(
    "Set device orientation " + "(portrait|portrait_upside_down|landscape_left|landscape_right)",
  )
  .argument("<orientation>")
  .option(...deviceOpt)
  .action((orientation: string, opts) => rotate(orientation, opts.device));

program
  .command("hinge")
  .description(
    "Set or read a foldable simulator's hinge angle (0° folded, 90° half folded, 180° unfolded)",
  )
  .argument("[position]", "fold|half|unfold or an angle from 0 to 180 degrees", (value: string) => {
    const angle = parseHingeAngle(value);
    if (angle === undefined)
      throw new InvalidArgumentError("Expected fold, half, unfold, or an angle from 0 to 180");
    return angle;
  })
  .option(...deviceOpt)
  .action((angle: number | undefined, opts) => hinge(angle, opts.device));

program
  .command("ca-debug")
  .description(
    `Toggle a CoreAnimation debug render flag (${Object.keys(CA_DEBUG_FLAGS).join("|")})`,
  )
  .argument("<option>")
  .argument("<state>", "on|off")
  .option(...deviceOpt)
  .action((option: string, state: string, opts) => caDebug(option, state, opts.device));

program
  .command("memory-warning")
  .description("Simulate a memory warning on the device")
  .option(...deviceOpt)
  .action((opts) => memoryWarning(opts.device));

program
  .command("software-keyboard")
  .description("Show or hide the on-screen keyboard")
  .option(...deviceOpt)
  .action((opts) => softwareKeyboard(opts.device));

program
  .command("event-log")
  .description("Show recent simulator events")
  .option(...deviceOpt)
  .option("-j, --json", "Print JSON")
  .option("-n, --limit <count>", "Maximum number of events")
  .action((opts) => eventLog(opts.device, { json: opts.json, limit: opts.limit }));

// `camera` and `permissions` keep their own dedicated argument parsers (the
// camera verb has nested sub-verbs and source flags; permissions has a
// unit-tested parser module). Register them as passthrough commands so they
// still appear in `--help` and route to those parsers verbatim.
program
  .command("camera")
  .description("Inject a synthetic camera feed and launch an app (see `camera --help`)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => camera(args, !!program.opts().quiet));

program
  .command("permissions")
  .description("Manage app permissions (see `permissions` with no args for usage)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => permissions(args));

program
  .command("ui")
  .description("Get or set simulator-wide UI options (see `ui --help`)")
  .allowUnknownOption(true)
  .helpOption(false)
  .argument("[args...]")
  .action((args: string[]) => uiSettings(args));

registerCapability(egressGuardCapability);
registerCapability(clipboardCapability);
registerCapability(captureRuntime.capability);

{
  const capture = program.command("capture").description("Network capture helpers");
  capture
    .command("har")
    .description("Follow the capture stream; write a HAR and its event log")
    .requiredOption("-o, --out <path>", "HAR file to keep rewriting")
    .option(
      "--events <path>",
      "NDJSON event log (default: <name>.network-capture.json beside the HAR)",
    )
    .option(...deviceOpt)
    .option(
      "--flush-ms <ms>",
      "How often to rewrite the HAR, in milliseconds (250-3600000)",
      (value) => parseNumberInRange(value, "--flush-ms", 250, 3_600_000, true),
      5000,
    )
    .option("--force", "Replace a recording that already holds requests at --out")
    .action(
      async (opts: {
        out: string;
        events?: string;
        device?: string;
        flushMs: number;
        force?: boolean;
      }) => {
        const udid = opts.device ? resolveDevice(opts.device) : undefined;
        const state = readState(udid);
        if (!state) {
          console.error("No serve-sim server running. Run `serve-sim --network-capture` first.");
          process.exit(1);
        }
        if (!state.token) {
          // Written only under --require-token or on loopback; a public host without the gate refuses capture.
          console.error(
            "This serve-sim session recorded no access token, so the capture routes cannot be reached. " +
              "Restart serve-sim on localhost, or with --require-token.",
          );
          process.exit(1);
        }
        const outPath = resolve(opts.out);
        const eventsPath = opts.events ? resolve(opts.events) : undefined;
        const ac = new AbortController();
        const stop = () => ac.abort();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        console.error(
          `Recording capture for ${state.device} → ${outPath} (+ ${eventsPath ?? captureHarPaths(outPath).eventsPath}) (Ctrl-C to stop)`,
        );
        let began = false;
        try {
          const result = await followCaptureHar({
            onBegin: () => {
              began = true;
            },
            onPause: (reason) =>
              console.error(
                `${reason}\nStill recording to ${outPath}; requests are appended when capture is on again (Ctrl-C to stop).`,
              ),
            onResume: () => console.error("Capture is on again; recording continues."),
            replace: !!opts.force,
            baseUrl: serverBaseUrl(state),
            device: state.device,
            outPath,
            eventsPath,
            flushIntervalMs: opts.flushMs,
            signal: ac.signal,
            version: resolveVersion(),
            token: state.token,
          });
          console.error(
            `The capture stream closed before you stopped the recording, so later requests are not in the HAR. ` +
              `serve-sim stopped or the connection dropped. To keep recording, run \`serve-sim capture har\` ` +
              `again with a new --out path. ` +
              `Wrote ${result.size} entries to ${outPath}.`,
          );
          process.exit(1);
        } catch (err) {
          if ((err as { name?: string })?.name === "AbortError") {
            // Stopped before the stream showed capture on: nothing was recorded, and --out is untouched.
            console.error(
              began
                ? `Stopped. HAR at ${outPath}`
                : `Stopped before recording began; ${outPath} was not written.`,
            );
            return;
          }
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      },
    );
}

await program.parseAsync(process.argv);
