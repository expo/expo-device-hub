import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { listAllDevices, readEmuConsoleValue, type Device } from "./adb.ts";
import {
  ANDROID_SDK_HINT,
  androidExecutable,
  androidSdkRoots,
  describeAndroidSdkRoots,
  type AndroidSdkRoot,
} from "./android-sdk.ts";
import {
  CameraEngineError,
  parseEmulatorWebcamList,
  parseIniValues,
  type CameraMode,
  type HostWebcam,
} from "./camera-feed-validation.ts";
import { cameraLaunchArgs, prepareEnvironmentCameraLaunch, seedCameraFeeds } from "./camera.ts";
import { isEmulatorSerial, parseEmulatorSerial } from "./device-capabilities.ts";
import { execText, type ExecResult } from "./exec.ts";

export type EmulatorVersion = readonly [number, number, number];

/**
 * First Android Emulator release that supports `-camera-* environment` and
 * `VirtualSceneService/reloadEnvironment`.
 * @ref LLP 0030#emulator-version-and-fallback — environment mode requires 36.6.11 or later
 */
export const MIN_ENVIRONMENT_CAMERA_VERSION: EmulatorVersion = [36, 6, 11];

const EMULATOR_VERSION_PATTERN = /Android emulator version\s+(\d+)\.(\d+)\.(\d+)(?:\.\d+)?/i;

export function parseEmulatorVersion(output: string): EmulatorVersion | null {
  const match = output.match(EMULATOR_VERSION_PATTERN);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function emulatorVersionSupportsEnvironment(version: EmulatorVersion | null): boolean {
  if (!version) return false;
  const [major, minor, patch] = version;
  const [minMajor, minMinor, minPatch] = MIN_ENVIRONMENT_CAMERA_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

function resolveAndroidUserDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const emulatorHome = env.ANDROID_EMULATOR_HOME?.trim();
  if (emulatorHome) return emulatorHome;
  const userHome = env.ANDROID_USER_HOME?.trim();
  if (userHome) return userHome;
  const sdkHome = env.ANDROID_SDK_HOME?.trim();
  if (sdkHome) return join(sdkHome, ".android");
  return join(home, ".android");
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the AVD home directory using the Android SDK lookup order:
 * `ANDROID_AVD_HOME`, `ANDROID_EMULATOR_HOME/avd`, `ANDROID_USER_HOME/avd`,
 * `ANDROID_SDK_HOME/.android/avd`, else `~/.android/avd`.
 * @ref LLP 0030#launch-preparation — pre-boot AVD directory discovery for environment.ini
 */
export function resolveAvdHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const avdHome = env.ANDROID_AVD_HOME?.trim();
  if (avdHome) return avdHome;
  return join(resolveAndroidUserDir(env, home), "avd");
}

export type ResolveAvdDirectoryOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  readText?: (path: string) => Promise<string>;
  isDirectory?: (path: string) => Promise<boolean>;
};

export async function resolveAvdDirectory(
  avd: string,
  options: ResolveAvdDirectoryOptions = {},
): Promise<string | null> {
  const name = avd.startsWith("@") ? avd.slice(1) : avd;
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    return null;
  }
  const avdHome = resolveAvdHome(options.env, options.homeDir);
  const readText = options.readText ?? ((path: string) => readFile(path, "utf8"));
  const isDir = options.isDirectory ?? pathIsDirectory;
  let text: string;
  try {
    text = await readText(join(avdHome, `${name}.ini`));
  } catch {
    return null;
  }
  const values = parseIniValues(text);
  const direct = values.get("path");
  if (direct && (await isDir(direct))) return direct;
  const rel = values.get("path.rel");
  if (rel) {
    // Match Android Emulator's _avdInfo_getContentPath (`<avdHome>/../<path.rel>`):
    // POSIX follows a symlink on avdHome before resolving `..`, whereas Win32
    // `_wstat64` collapses `..` lexically before traversing a directory junction.
    // Never fall back to an unrelated ANDROID_USER_HOME when ANDROID_AVD_HOME is set.
    const platform = options.platform ?? process.platform;
    const avdHomeBase = resolve(
      platform === "win32" ? avdHome : await realpath(avdHome).catch(() => avdHome),
    );
    const bases = new Set<string>([dirname(avdHomeBase), avdHomeBase]);
    for (const base of bases) {
      const candidate = resolve(base, rel);
      if (await isDir(candidate)) return candidate;
    }
  }
  return null;
}

export type EmulatorLaunch = {
  serial: string;
  proc: ChildProcess | null;
  ownsProcess: boolean;
  /** True when this launch attached serve-emu's camera feeds (`environment` or `imagefile`). */
  cameraFeed: boolean;
  /** Which camera mode this launch wired, when `cameraFeed` is true. */
  cameraMode?: CameraMode;
  /** Resolved AVD directory when `environment` camera mode was prepared before boot. */
  avdDir?: string;
  /** Version detected from the launched emulator binary when camera wiring was probed. */
  emulatorVersion?: EmulatorVersion | null;
  stop: () => void;
};

export type RunningAvd = {
  serial: string;
  avd: string;
  state: string;
};

export type StartEmulatorOpts = {
  avd: string;
  emulatorPath?: string;
  port?: number;
  restartAvd?: boolean;
  bootTimeoutMs?: number;
  /**
   * Emulator `-gpu` mode. Defaults to `host` because the AVD's own `auto`
   * frequently falls back to a software Vulkan compositor (llvmpipe/lavapipe),
   * which caps the guest at a janky ~20fps and makes the stream stutter no
   * matter how good the transport is. `host` uses the real GPU (Metal/Vulkan)
   * for smooth ~60fps rendering. Pass `swiftshader_indirect` for headless hosts
   * without a usable GPU.
   */
  gpu?: string;
  /**
   * Attach serve-emu's still-image camera feeds with `-camera-back` and
   * `-camera-front imagefile:<path>`. The emulator only reads those flags at
   * startup, so a session that wants camera passthrough has to ask for it here.
   */
  camera?: boolean;
};

export type EmulatorResolverDependencies = {
  execText?: typeof execText;
  existsSync?: typeof existsSync;
  env?: NodeJS.ProcessEnv;
  cacheKey?: string;
};

export type EmulatorRuntimeDependencies = EmulatorResolverDependencies & {
  listAllDevices?: typeof listAllDevices;
  spawn?: typeof spawn;
  sleep?: (delayMs: number) => Promise<unknown>;
  now?: () => number;
  platform?: NodeJS.Platform;
  readEmulatorVersion?: (emulatorPath: string) => Promise<EmulatorVersion | null>;
  readAvdDirectory?: (avdName: string) => Promise<string | null>;
  disposeCamera?: (serial: string) => Promise<void>;
};

function execSucceeded(result: ExecResult<string>): boolean {
  return result.status === 0 && result.error === null;
}

function execFailure(result: ExecResult<string>): string {
  return result.stderr.trim() || result.error?.message || result.stdout.trim() || "unknown error";
}

const EMULATOR_VERSION_CACHE_MS = 10_000;

let emulatorResolutionCache: {
  key: string;
  resolution: Promise<string>;
} | null = null;

let emulatorVersionCache: {
  key: string;
  version: EmulatorVersion;
  expiresAt: number;
} | null = null;

function sdkEmulatorCandidates(roots: readonly AndroidSdkRoot[]): string[] {
  const executable = androidExecutable("emulator");
  return roots.flatMap((root) => [
    join(root.path, "emulator", executable),
    join(root.path, "tools", executable),
  ]);
}

function emulatorEnvironmentKey(env: NodeJS.ProcessEnv): string {
  return [
    env.PATH ?? "",
    env.ANDROID_HOME ?? "",
    env.ANDROID_SDK_ROOT ?? "",
    env.HOME ?? "",
    env.LOCALAPPDATA ?? "",
  ].join("\0");
}

export function clearEmulatorResolutionCache(): void {
  emulatorResolutionCache = null;
  emulatorVersionCache = null;
}

export async function resolveEmulator(
  explicit?: string,
  dependencies: EmulatorResolverDependencies = {},
): Promise<string> {
  if (explicit) return explicit;

  const env = dependencies.env ?? process.env;
  const cacheKey = dependencies.cacheKey ?? emulatorEnvironmentKey(env);
  if (emulatorResolutionCache?.key === cacheKey) {
    return emulatorResolutionCache.resolution;
  }

  const runExec = dependencies.execText ?? execText;
  const pathExists = dependencies.existsSync ?? existsSync;
  const resolution = (async () => {
    const pathProbe = await runExec("emulator", ["-version"], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    if (
      (pathProbe.status === 0 && !pathProbe.error) ||
      pathProbe.error?.message.includes("EPIPE")
    ) {
      return "emulator";
    }

    const roots = androidSdkRoots({ env, homeDir: env.HOME, existsSync: pathExists });
    for (const candidate of sdkEmulatorCandidates(roots)) {
      if (pathExists(candidate)) return candidate;
    }

    throw new Error(
      "Could not find Android Emulator on PATH or in " +
        `${describeAndroidSdkRoots(roots)}. ${ANDROID_SDK_HINT}`,
      { cause: pathProbe.error ?? undefined },
    );
  })();
  emulatorResolutionCache = { key: cacheKey, resolution };
  try {
    return await resolution;
  } catch (error) {
    if (emulatorResolutionCache?.resolution === resolution) {
      emulatorResolutionCache = null;
    }
    throw error;
  }
}

async function readEmulatorVersionWithBinary(
  emulator: string,
  runExec: typeof execText = execText,
): Promise<EmulatorVersion | null> {
  try {
    const r = await runExec(emulator, ["-version"], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    if (!execSucceeded(r)) return null;
    return parseEmulatorVersion(`${r.stdout}\n${r.stderr}`);
  } catch {
    return null;
  }
}

function versionCacheKey(
  emulatorPath: string | undefined,
  env: NodeJS.ProcessEnv,
  explicitKey: string | undefined,
): string {
  if (emulatorPath === undefined) {
    return explicitKey ?? emulatorEnvironmentKey(env);
  }
  const isBareBinary = !emulatorPath.includes("/") && !emulatorPath.includes("\\");
  return isBareBinary ? `${emulatorPath}\0${emulatorEnvironmentKey(env)}` : emulatorPath;
}

/** Read the installed emulator binary's version, or `null` when unavailable or unreadable. */
export async function readEmulatorVersion(
  emulatorPath?: string,
  dependencies: EmulatorResolverDependencies = {},
): Promise<EmulatorVersion | null> {
  const canCache = dependencies.execText === undefined;
  const env = dependencies.env ?? process.env;
  const cacheKey = versionCacheKey(emulatorPath, env, dependencies.cacheKey);
  if (
    canCache &&
    emulatorVersionCache?.key === cacheKey &&
    Date.now() < emulatorVersionCache.expiresAt
  ) {
    return emulatorVersionCache.version;
  }
  try {
    const emulator = await resolveEmulator(emulatorPath, dependencies);
    const version = await readEmulatorVersionWithBinary(emulator, dependencies.execText);
    if (canCache && version !== null) {
      emulatorVersionCache = {
        key: cacheKey,
        version,
        expiresAt: Date.now() + EMULATOR_VERSION_CACHE_MS,
      };
    }
    return version;
  } catch {
    return null;
  }
}

/** Query the host's available webcams via `emulator -webcam-list`. */
export async function listHostWebcams(
  emulatorPath?: string,
  dependencies: EmulatorResolverDependencies & { signal?: AbortSignal } = {},
): Promise<HostWebcam[]> {
  const runExec = dependencies.execText ?? execText;
  const emulator = await resolveEmulator(emulatorPath, dependencies);
  const result = await runExec(emulator, ["-webcam-list"], {
    timeout: 5_000,
    maxBuffer: 256 * 1024,
    signal: dependencies.signal,
  });
  if (!execSucceeded(result)) {
    throw new Error(`emulator -webcam-list failed: ${execFailure(result)}`, {
      cause: result.error ?? undefined,
    });
  }
  return parseEmulatorWebcamList(`${result.stdout}\n${result.stderr}`);
}

async function listAvdsWithEmulator(
  emulator: string,
  runExec: typeof execText = execText,
): Promise<string[]> {
  const r = await runExec(emulator, ["-list-avds"], {
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
  if (!execSucceeded(r)) {
    throw new Error(`emulator -list-avds failed: ${execFailure(r)}`, {
      cause: r.error ?? undefined,
    });
  }
  return r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function listAvds(
  emulatorPath?: string,
  dependencies: EmulatorResolverDependencies = {},
): Promise<string[]> {
  return listAvdsWithEmulator(
    await resolveEmulator(emulatorPath, dependencies),
    dependencies.execText,
  );
}

function avdName(avd: string): string {
  return avd.startsWith("@") ? avd.slice(1) : avd;
}

function emulatorAvdArg(avd: string): string {
  return avd.startsWith("@") ? avd : `@${avd}`;
}

function usedPortsFromDevices(devices: readonly Device[]): Set<number> {
  const ports = new Set<number>();
  for (const device of devices) {
    const parsed = parseEmulatorSerial(device.serial);
    if (parsed) ports.add(Number(parsed.consolePort));
  }
  return ports;
}

async function usedEmulatorPorts(
  readDevices: typeof listAllDevices = listAllDevices,
): Promise<Set<number>> {
  return usedPortsFromDevices(await readDevices());
}

function pickAvailablePortFromUsed(used: ReadonlySet<number>): number {
  for (let port = 5554; port <= 5682; port += 2) {
    if (!used.has(port)) return port;
  }
  throw new Error("No available emulator console ports in the 5554-5682 range.");
}

function validateEmulatorPort(port: number): void {
  if (!Number.isInteger(port) || port < 5554 || port > 5682 || port % 2 !== 0) {
    throw new Error("--emulator-port must be an even integer from 5554 through 5682.");
  }
}

function adb(
  serial: string,
  args: string[],
  runExec: typeof execText = execText,
): Promise<ExecResult<string>> {
  return runExec("adb", ["-s", serial, ...args], { timeout: 5_000 });
}

async function runningAvdName(
  serial: string,
  runExec: typeof execText = execText,
): Promise<string | null> {
  const fromConsole = await readEmuConsoleValue(serial, ["avd", "name"], runExec);
  if (fromConsole) return fromConsole;

  const fromProp = await adb(serial, ["shell", "getprop", "ro.boot.qemu.avd_name"], runExec);
  if (execSucceeded(fromProp)) {
    const name = fromProp.stdout.trim();
    if (name) return name;
  }

  return null;
}

export async function resolveRunningAvds(
  devices: readonly Device[],
  runExec: typeof execText = execText,
): Promise<RunningAvd[]> {
  const emulators = devices.filter((device) => isEmulatorSerial(device.serial));
  const named = await Promise.all(
    emulators.map(async (device) => {
      const avd = await runningAvdName(device.serial, runExec);
      return avd ? { serial: device.serial, avd, state: device.state } : null;
    }),
  );
  return named.filter((entry): entry is RunningAvd => entry !== null);
}

export async function listRunningAvds(
  devices?: readonly Device[],
  dependencies: Pick<EmulatorRuntimeDependencies, "execText" | "listAllDevices"> = {},
): Promise<RunningAvd[]> {
  const snapshot = devices ?? (await (dependencies.listAllDevices ?? listAllDevices)());
  return resolveRunningAvds(snapshot, dependencies.execText);
}

export async function stopEmulator(
  serial: string,
  runExec: typeof execText = execText,
): Promise<void> {
  const r = await adb(serial, ["emu", "kill"], runExec);
  if (!execSucceeded(r)) {
    throw new Error(`Failed to stop ${serial}: ${execFailure(r)}`);
  }
}

async function waitForEmulatorExit(
  serial: string,
  timeoutMs = 30_000,
  dependencies: Pick<EmulatorRuntimeDependencies, "listAllDevices" | "sleep" | "now"> = {},
): Promise<Device[]> {
  const now = dependencies.now ?? Date.now;
  const pause = dependencies.sleep ?? sleep;
  const readDevices = dependencies.listAllDevices ?? listAllDevices;
  const startedAt = now();
  while (now() - startedAt < timeoutMs) {
    const devices = await readDevices();
    if (!devices.some((device) => device.serial === serial)) return devices;
    await pause(500);
  }
  throw new Error(`Timed out waiting for ${serial} to stop.`);
}

async function waitForBoot(
  serial: string,
  proc: ChildProcess,
  timeoutMs: number,
  dependencies: Pick<EmulatorRuntimeDependencies, "execText" | "sleep" | "now"> = {},
): Promise<void> {
  const now = dependencies.now ?? Date.now;
  const pause = dependencies.sleep ?? sleep;
  const runExec = dependencies.execText ?? execText;
  const startedAt = now();
  while (now() - startedAt < timeoutMs) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`emulator exited before boot completed (code ${proc.exitCode ?? "null"})`);
    }

    const state = await adb(serial, ["get-state"], runExec);
    if (execSucceeded(state) && state.stdout.trim() === "device") {
      const boot = await adb(serial, ["shell", "getprop", "sys.boot_completed"], runExec);
      if (execSucceeded(boot) && boot.stdout.trim() === "1") return;
    }

    await pause(1_000);
  }

  throw new Error(`Timed out waiting for ${serial} to boot.`);
}

export async function startEmulator(
  opts: StartEmulatorOpts,
  dependencies: EmulatorRuntimeDependencies = {},
): Promise<EmulatorLaunch> {
  const runExec = dependencies.execText ?? execText;
  const emulator = await resolveEmulator(opts.emulatorPath, dependencies);
  const name = avdName(opts.avd);
  const avds = await listAvdsWithEmulator(emulator, runExec);
  if (!avds.includes(name)) {
    const available = avds.length ? avds.join(", ") : "(none)";
    throw new Error(`Unknown AVD "${name}". Available AVDs: ${available}`);
  }

  const readDevices = dependencies.listAllDevices ?? listAllDevices;
  let currentDevices = await readDevices();
  const running =
    (await resolveRunningAvds(currentDevices, runExec)).find((entry) => entry.avd === name) ?? null;
  if (running) {
    if (!opts.restartAvd) {
      return {
        serial: running.serial,
        proc: null,
        ownsProcess: false,
        cameraFeed: false,
        stop: () => {},
      };
    }
    await stopEmulator(running.serial, runExec);
    currentDevices = await waitForEmulatorExit(running.serial, 30_000, dependencies);
    await dependencies.disposeCamera?.(running.serial);
  }

  let port: number;
  if (opts.port !== undefined) {
    validateEmulatorPort(opts.port);
    const usedPorts = usedPortsFromDevices(currentDevices);
    if (usedPorts.has(opts.port)) {
      throw new Error(
        `Emulator console port ${opts.port} (emulator-${opts.port}) is already in use by another running emulator.`,
      );
    }
    port = opts.port;
  } else {
    const usedPorts = await usedEmulatorPorts(dependencies.listAllDevices);
    port = pickAvailablePortFromUsed(usedPorts);
  }

  const serial = `emulator-${port}`;
  if (serial !== running?.serial) {
    await dependencies.disposeCamera?.(serial);
  }
  const args = [emulatorAvdArg(name), "-port", String(port), "-no-metrics"];
  if (opts.gpu) args.push("-gpu", opts.gpu);
  let cameraMode: CameraMode = null;
  let cameraAvdDir: string | undefined;
  let emulatorVersion: EmulatorVersion | null | undefined;
  if (opts.camera) {
    const version = dependencies.readEmulatorVersion
      ? await dependencies.readEmulatorVersion(emulator)
      : await readEmulatorVersion(emulator, dependencies);
    emulatorVersion = version;
    const avdDir = emulatorVersionSupportsEnvironment(version)
      ? await (dependencies.readAvdDirectory
          ? dependencies.readAvdDirectory(name)
          : resolveAvdDirectory(name, {
              env: dependencies.env,
              homeDir: dependencies.env?.HOME || undefined,
              platform: dependencies.platform,
            }))
      : null;
    if (avdDir) {
      try {
        // @ref LLP 0030#emulator-version-and-fallback — emulator >= 36.6.11 uses environment mode
        args.push(...(await prepareEnvironmentCameraLaunch(serial, avdDir)));
        cameraMode = "environment";
        cameraAvdDir = avdDir;
      } catch (error) {
        if (error instanceof CameraEngineError) throw error;
      }
    }
    if (cameraMode !== "environment") {
      // @ref LLP 0030#emulator-version-and-fallback — fallback to imagefile flags when version is old/unreadable or AVD dir unavailable
      await seedCameraFeeds(serial);
      args.push(...cameraLaunchArgs(serial));
      cameraMode = "imagefile";
    }
  }

  // @ref LLP 0030#feed-engine-rules — rule 8: discard emulator stdout/stderr (3 INFO lines per reload)
  const proc = (dependencies.spawn ?? spawn)(emulator, args, {
    stdio: "ignore",
  });
  const spawnError = new Promise<never>((_, reject) => {
    proc.once("error", reject);
  });
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    adb(serial, ["emu", "kill"], runExec).catch(() => {});
    try {
      proc.kill("SIGTERM");
    } catch {}
  };

  try {
    await Promise.race([
      waitForBoot(serial, proc, opts.bootTimeoutMs ?? 120_000, dependencies),
      spawnError,
    ]);
    return {
      serial,
      proc,
      ownsProcess: true,
      cameraFeed: Boolean(opts.camera),
      cameraMode,
      ...(cameraAvdDir ? { avdDir: cameraAvdDir } : {}),
      ...(emulatorVersion !== undefined ? { emulatorVersion } : {}),
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
