import { execFileSync, spawn as nodeSpawn } from "child_process";
import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { basename, join, resolve } from "path";
import { dirnameOf, sleepSync } from "./runtime";
import { debugCamera } from "./debug";
import { hasProcessExited, isProcessAlive } from "./process-utils";
import { ensureStateDir } from "./state-paths";
import type { CapabilityDefinition } from "./capabilities";
import type { CamSourceKind, ResolvedSource } from "./camera-media";
import { assertCapabilityLoaderBuilt } from "./capabilities/runtime/config";
import {
  type CameraHelperReply,
  cameraStateDir as simcamStateDir,
  cameraHelperBundlesFile as helperBundlesFile,
  cameraHelperPidFile as helperPidFile,
  cameraHelperSocketFile as helperSocketFile,
  isCameraHelperAlive as isHelperAlive,
  readCameraHelperPid,
  sendCameraHelperCommand as sendHelperCommand,
} from "./camera-helper";

const __dirname = dirnameOf(import.meta.url);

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
  execFileSync("bash", [buildScript], { stdio: "inherit" });
  const out = locateCameraDylib();
  if (!out) throw new Error("Build succeeded but dylib not found.");
  return out;
}

export function locateCameraHelper(): string | null {
  const candidates = [
    join(__dirname, "..", "dist", "simcam", "serve-sim-camera-helper"),
    join(__dirname, "simcam", "serve-sim-camera-helper"),
  ];
  for (const p of candidates) if (existsSync(p)) return resolve(p);
  return null;
}

export function buildCameraHelper(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimCameraHelper", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraHelper source not found — webcam support requires building " +
        "from a checkout that includes Sources/SimCameraHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-camera-helper (one-time)…");
  execFileSync("bash", [buildScript], { stdio: "inherit" });
  const out = locateCameraHelper();
  if (!out) throw new Error("Build succeeded but helper binary not found.");
  return out;
}

export function shmNameForUdid(udid: string): string {
  // POSIX shm names on macOS have a 31-char limit. Hash the UDID short.
  const short = createHash("sha1").update(udid).digest("hex").slice(0, 8);
  return `/serve-sim-cam-${short}`;
}

function clearInjectedBundles(udid: string): void {
  try {
    unlinkSync(helperBundlesFile(udid));
  } catch {}
}

function waitForExit(pid: number, budgetMs: number): boolean {
  const start = Date.now();
  // Each check forks ps.
  while (!hasProcessExited(pid) && Date.now() - start < budgetMs) sleepSync(100);
  return hasProcessExited(pid);
}

const CAMERA_HELPER_BINARY = "serve-sim-camera-helper";

/** Returns the command `pid` runs. Throws when the lookup fails. */
type ProcessNameReader = (pid: number) => string;

function readProcessName(pid: number): string {
  return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  }).trim();
}

/**
 * True when `pid` runs the camera helper binary. After a crash or a reboot, the
 * pid file can name a process that reused the PID, and it must not get a signal.
 * Throws when `ps` fails while the process lives: the PID may still be the helper,
 * and dropping its files would hide a helper that still holds the shm.
 */
function isCameraHelperProcess(pid: number, udid: string, readName: ProcessNameReader): boolean {
  try {
    return basename(readName(pid)) === CAMERA_HELPER_BINARY;
  } catch {
    if (!isProcessAlive(pid)) return false;
    throw new Error(
      `Could not check whether pid ${pid} on ${udid} is the camera helper, so it was not ` +
        `stopped. Check it with \`ps -p ${pid}\`, stop it if it is the helper, then retry.`,
    );
  }
}

/** Sends `signal` only while `pid` still runs the helper binary. */
function signalHelper(
  pid: number,
  udid: string,
  signal: NodeJS.Signals,
  readName: ProcessNameReader,
): boolean {
  if (!isCameraHelperProcess(pid, udid, readName)) return false;
  try {
    process.kill(pid, signal);
  } catch {}
  return true;
}

export function stopExistingHelper(udid: string, readName: ProcessNameReader = readProcessName) {
  const pf = helperPidFile(udid);
  if (!existsSync(pf)) return;
  const pid = readCameraHelperPid(udid);
  // A PID that another process reused is stale state: remove the files, send no signal.
  const start = Date.now();
  if (pid !== null && !hasProcessExited(pid) && signalHelper(pid, udid, "SIGTERM", readName)) {
    debugCamera("stopping helper pid=%d on %s with SIGTERM", pid, udid);
    // Give it a moment to clean up the shm region.
    if (!waitForExit(pid, 1500) && signalHelper(pid, udid, "SIGKILL", readName)) {
      debugCamera(
        "helper pid=%d on %s ignored SIGTERM after %dms; escalated to SIGKILL",
        pid,
        udid,
        Date.now() - start,
      );
      // Keep the pid file: dropping it would hide a helper that still holds the shm.
      if (!waitForExit(pid, 1500)) {
        throw new Error(
          `The camera helper (pid ${pid}) on ${udid} did not exit, so apps may still be ` +
            `receiving its frames. Stop it with \`kill -9 ${pid}\`, then retry.`,
        );
      }
    }
    debugCamera("helper pid=%d on %s exited in %dms", pid, udid, Date.now() - start);
  }
  try {
    unlinkSync(pf);
  } catch {}
  // A socket left by a killed helper would make the next start look instantly healthy.
  try {
    unlinkSync(helperSocketFile(udid));
  } catch {}
  clearInjectedBundles(udid);
}

/**
 * Stops the helper while a session releases the device. A helper that does not exit is
 * logged, not thrown, so the rest of the release still runs.
 */
export function stopCameraHelperDuringShutdown(udid: string): void {
  try {
    stopExistingHelper(udid);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

interface SpawnHelperArgs {
  udid: string;
  helperBin: string;
  shmName: string;
  socketPath: string;
  source: CamSourceKind;
  arg?: string;
  width?: number;
  height?: number;
}

/** Starts the helper and returns its PID once its control socket is listening. */
function spawnCameraHelper(args: SpawnHelperArgs): number {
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
    if (hasProcessExited(child.pid)) {
      debugCamera(
        "helper pid=%d on %s exited early after %dms",
        child.pid,
        args.udid,
        Date.now() - start,
      );
      throw new Error(`camera helper exited early — see log at ${logPath}`);
    }
    if (existsSync(args.socketPath)) {
      debugCamera(
        "helper pid=%d on %s ready in %dms (source=%s shm=%s)",
        child.pid,
        args.udid,
        Date.now() - start,
        args.source,
        args.shmName,
      );
      return child.pid;
    }
    sleepSync(50);
  }
  // Keep the socket error: it names the log.
  try {
    stopExistingHelper(args.udid);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
  throw new Error(
    `camera helper did not open its control socket within 3s — see log at ${logPath}`,
  );
}

/** Host operations the camera capability uses; tests replace them. */
export interface CameraRuntimeDeps {
  locateDylib(): string | null;
  buildDylib(): string;
  locateHelper(): string | null;
  buildHelper(): string;
  assertLoaderBuilt(udid: string): void;
  isHelperAlive(udid: string): boolean;
  readHelperPid(udid: string): number | null;
  sendHelperCommand(udid: string, command: object): Promise<CameraHelperReply>;
  spawnHelper(args: SpawnHelperArgs): number;
  stopHelper(udid: string): void;
  /** How long a new helper may refuse status connections before enable fails. */
  helperStartTimeoutMs: number;
}

const defaultDeps: CameraRuntimeDeps = {
  locateDylib: locateCameraDylib,
  buildDylib: buildCameraDylib,
  locateHelper: locateCameraHelper,
  buildHelper: buildCameraHelper,
  assertLoaderBuilt: (udid) => assertCapabilityLoaderBuilt(udid),
  isHelperAlive,
  readHelperPid: readCameraHelperPid,
  sendHelperCommand,
  spawnHelper: spawnCameraHelper,
  stopHelper: stopExistingHelper,
  helperStartTimeoutMs: 3000,
};

/** The shm header version, SIMCAM_SHM_VERSION in SimCamShared.h. The helper reports it as `protocol`. */
const CAMERA_HELPER_PROTOCOL = 3;
/**
 * SIMCAM_HELPER_REVISION in SimCameraHelper/main.m, reported as `helperRevision`. Increase both
 * when the helper's control protocol or its set of sources changes, so a running helper from an
 * earlier release is replaced instead of reused.
 */
const CAMERA_HELPER_REVISION = 1;
const MIRROR_MODES = new Set(["auto", "on", "off"]);

/** The feed a running helper reports, so a replacement helper can carry it over. */
interface CurrentFeed {
  source: ResolvedSource | null;
  mirror?: string;
}

function currentFeed(status: CameraHelperReply): CurrentFeed {
  const kind = status.source;
  return {
    source:
      kind && kind !== "none"
        ? { kind: kind as CamSourceKind, ...(status.arg ? { arg: status.arg } : {}) }
        : null,
    ...(status.mirror && MIRROR_MODES.has(status.mirror) ? { mirror: status.mirror } : {}),
  };
}

/** `spawnedPid` is the helper this call started, or null when it reused a running one. */
async function ensureHelperWithSource(
  deps: CameraRuntimeDeps,
  opts: {
    udid: string;
    source: ResolvedSource | null;
    forceBuild: boolean;
  },
): Promise<{ shmName: string; spawnedPid: number | null }> {
  const shmName = shmNameForUdid(opts.udid);
  let source = opts.source;
  let mirror: string | undefined;
  let previous: ResolvedSource | null = null;
  if (deps.isHelperAlive(opts.udid)) {
    const status = await deps.sendHelperCommand(opts.udid, { action: "status" });
    const current = currentFeed(status);
    if (
      status.protocol === CAMERA_HELPER_PROTOCOL &&
      status.helperRevision === CAMERA_HELPER_REVISION &&
      !opts.forceBuild
    ) {
      // Enabling without a source joins the feed another session picked, unless a failed switch left none.
      if (!source) {
        if (current.source) return { shmName, spawnedPid: null };
        source = { kind: "placeholder" };
      }
      // Hot-swap source via control socket — no relaunch needed.
      const reply = await deps.sendHelperCommand(opts.udid, {
        action: "switch",
        source: source.kind,
        arg: source.arg,
      });
      if (!reply.ok) throw new Error(reply.error || "helper rejected switch");
      return { shmName, spawnedPid: null };
    }
    // A helper from an earlier release writes a header the injector rejects or lacks a source this
    // release uses, and --build must run the new binary. Replace it, keeping its feed.
    previous = current.source;
    source ??= previous;
    mirror = current.mirror;
  }
  // @ref LLP 0007.001 — a replacement starts with the old feed, then switches.
  // Starting it with the requested source would lose a working feed when that source fails.
  const startSource = previous ?? source ?? { kind: "placeholder" };
  const replaced = await replaceHelper(deps, opts.udid, shmName, {
    source: startSource,
    // A feed carried over from the old helper was not asked for now, so a placeholder may replace
    // it. When the start source is the requested one, the helper must report it working.
    requested: opts.source !== null && sameSource(opts.source, startSource),
    mirror,
    // Build before the old helper stops, so a failed build keeps the running feed.
    helperBin: (!opts.forceBuild && deps.locateHelper()) || deps.buildHelper(),
  });
  if (source && !sameSource(source, startSource)) {
    const reply = await deps.sendHelperCommand(opts.udid, {
      action: "switch",
      source: source.kind,
      arg: source.arg,
    });
    // The replacement keeps the old feed and stays running for the sessions that use it.
    if (!reply.ok) throw new Error(reply.error || "helper rejected switch");
  }
  return replaced;
}

function sameSource(a: ResolvedSource, b: ResolvedSource): boolean {
  return a.kind === b.kind && a.arg === b.arg;
}

/** Stops any helper on `udid` and starts `helperBin` with the given feed. */
async function replaceHelper(
  deps: CameraRuntimeDeps,
  udid: string,
  shmName: string,
  feed: { source: ResolvedSource; requested: boolean; mirror?: string; helperBin: string },
): Promise<{ shmName: string; spawnedPid: number }> {
  // Checks the PID still runs the helper binary before any signal, and reaps stale files.
  deps.stopHelper(udid);
  const spawnedPid = deps.spawnHelper({
    udid,
    helperBin: feed.helperBin,
    shmName,
    socketPath: helperSocketFile(udid),
    source: feed.source.kind,
    arg: feed.source.arg,
  });
  // @ref LLP 0007.001#the-first-source — a helper whose source failed runs the placeholder and says why.
  let status: CameraHelperReply;
  try {
    status = await readNewHelperStatus(deps, udid);
  } catch (error) {
    stopSpawnedHelper(deps, udid, spawnedPid);
    throw new Error(
      `camera helper did not report its source: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof status.initialError === "string") {
    const message = `camera source ${feed.source.kind} failed: ${status.initialError}`;
    if (feed.requested) {
      stopSpawnedHelper(deps, udid, spawnedPid);
      throw new Error(message);
    }
    console.error(`${message}; the camera shows the placeholder`);
  }
  if (feed.mirror) {
    try {
      await deps.sendHelperCommand(udid, { action: "setMirror", mode: feed.mirror });
    } catch {} // non-fatal; the injector falls back to its env or default
  }
  return { shmName, spawnedPid };
}

/**
 * The helper creates its socket file with bind() and accepts connections only after listen(), so a
 * read in between is refused. Retry only that refusal: a timeout or a bad reply fails at once.
 */
async function readNewHelperStatus(
  deps: CameraRuntimeDeps,
  udid: string,
): Promise<CameraHelperReply> {
  const deadline = Date.now() + deps.helperStartTimeoutMs;
  for (;;) {
    try {
      return await deps.sendHelperCommand(udid, { action: "status" });
    } catch (error) {
      const refused = (error as { code?: unknown } | null)?.code === "ECONNREFUSED";
      if (!refused || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function stopSpawnedHelper(deps: CameraRuntimeDeps, udid: string, pid: number): void {
  if (deps.readHelperPid(udid) === pid) deps.stopHelper(udid);
}

export function createCameraCapability(
  overrides: Partial<CameraRuntimeDeps> = {},
): CapabilityDefinition {
  const deps = { ...defaultDeps, ...overrides };
  return {
    name: "camera",
    defaultEnabled: true,
    scope: "allApps",
    loadDelayMs: 0,
    defaultNeverBuilds: true,
    async setEnabled({ udid, options, enabled }) {
      if (!enabled) {
        deps.stopHelper(udid);
        return null;
      }
      const forceBuild = options.forceBuild === "1";
      // Session defaults carry no source. They never build, so a build without camera artifacts starts as before.
      if (!options.kind && !(deps.locateHelper() && deps.locateDylib())) {
        debugCamera("declining default camera capability on %s: native artifacts not built", udid);
        return null;
      }
      // Publication needs the loader. Check it before a helper starts, so a failed enable leaves none running.
      deps.assertLoaderBuilt(udid);
      const dylib = (forceBuild ? null : deps.locateDylib()) ?? deps.buildDylib();
      const kind = (options.kind ?? "placeholder") as CamSourceKind;
      const source: ResolvedSource | null = options.arg
        ? { kind, arg: options.arg }
        : options.kind
          ? { kind }
          : null;
      const { shmName, spawnedPid } = await ensureHelperWithSource(deps, {
        udid,
        source,
        forceBuild,
      });
      return {
        dylib,
        env: {
          SIMCAM_SHM_NAME: shmName,
          ...(options.mirror && options.mirror !== "auto"
            ? { SIMCAM_MIRROR_MODE: options.mirror }
            : {}),
        },
        // A failed publication stops only the helper this enable started, never a feed it reused.
        ...(spawnedPid === null
          ? {}
          : {
              async rollback() {
                if (deps.readHelperPid(udid) === spawnedPid) deps.stopHelper(udid);
              },
            }),
      };
    },
  };
}

// @ref LLP 0020#the-camera-is-present-from-launch — a session arms the camera before apps start, as a phone has one.
export const cameraCapability: CapabilityDefinition = createCameraCapability();
