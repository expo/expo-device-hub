import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse, quote } from "shell-quote";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import { execSdkTool } from "./exec-sdk-tool";
import { parseConfigIni } from "./parse-config-ini";
import type { BootDeviceOptions, CameraLaunchPreparation, EmulatorVersion } from "./types";

/**
 * First Android Emulator release that supports `-camera-* environment` and
 * `VirtualSceneService/reloadEnvironment`.
 * @ref LLP 0030#emulator-version-and-fallback — environment mode requires 36.6.11 or later
 */
export const MIN_ENVIRONMENT_CAMERA_VERSION: EmulatorVersion = [36, 6, 11];

/** Emulator flags that wire both cameras to the `environment` virtual scene. */
export const ENVIRONMENT_CAMERA_ARGS = [
  "-camera-back",
  "environment",
  "-camera-front",
  "environment",
] as const;

const EMULATOR_VERSION_PATTERN = /Android emulator version\s+(\d+)\.(\d+)\.(\d+)(?:\.\d+)?/i;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Parse `[major, minor, patch]` from `emulator -version` output, or `null` when unreadable. */
export function parseEmulatorVersion(output: string): EmulatorVersion | null {
  const match = output.match(EMULATOR_VERSION_PATTERN);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is at least `MIN_ENVIRONMENT_CAMERA_VERSION` (`36.6.11`). */
export function emulatorVersionSupportsEnvironment(version: EmulatorVersion | null): boolean {
  if (!version) return false;
  const [major, minor, patch] = version;
  const [minMajor, minMinor, minPatch] = MIN_ENVIRONMENT_CAMERA_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/** Read the installed emulator binary's version, or `null` on failure. Never throws. */
export async function readEmulatorVersion(
  emulatorPath: string,
  exec: typeof execSdkTool = execSdkTool,
): Promise<EmulatorVersion | null> {
  try {
    const { stdout, stderr } = await exec(emulatorPath, ["-version"], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    return parseEmulatorVersion(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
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

export interface ResolveAvdDirectoryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  readText?: (path: string) => Promise<string>;
  isDirectory?: (path: string) => Promise<boolean>;
}

/**
 * Resolve an AVD's data directory before boot from `<avd home>/<name>.ini`.
 * Returns `null` if the `.ini` file is missing or names no existing directory.
 */
export async function resolveAvdDirectory(
  avdName: string,
  options: ResolveAvdDirectoryOptions = {},
): Promise<string | null> {
  const name = avdName.startsWith("@") ? avdName.slice(1) : avdName;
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
  let iniText: string;
  try {
    iniText = await readText(join(avdHome, `${name}.ini`));
  } catch {
    return null;
  }
  const values = parseConfigIni(iniText);
  if (values.path && (await isDir(values.path))) return values.path;
  if (values["path.rel"]) {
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
      const candidate = resolve(base, values["path.rel"]);
      if (await isDir(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Format `environment.ini` using only the fixed `version` and `scene.mode` keys.
 * Refuses control characters and empty or surrounding-whitespace values.
 * @ref LLP 0030#feed-engine-rules — rule 11: fixed keys only, no control characters
 */
export function formatEnvironmentIni(sceneMode?: string): string {
  if (sceneMode === undefined) return "version = 1\n";
  if (sceneMode.length === 0 || sceneMode.trim() !== sceneMode) {
    throw new Error(
      "[android-utils] Refusing to write environment.ini with empty or padded scene.mode",
    );
  }
  if (hasControlCharacters(sceneMode)) {
    throw new Error("[android-utils] Refusing to write environment.ini with control characters");
  }
  return `version = 1\nscene.mode = ${sceneMode}\n`;
}

/**
 * Atomically write `<avdDir>/environment.ini` via temp file + rename before boot.
 * @ref LLP 0030#launch-preparation — atomic write so the emulator never reads a partial file
 */
export async function writeEnvironmentIni(avdDir: string, sceneMode?: string): Promise<void> {
  const content = formatEnvironmentIni(sceneMode);
  const target = join(avdDir, "environment.ini");
  const staging = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, content, "utf8");
    await rename(staging, target);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

export interface PrepareEmulatorCameraLaunchOptions {
  emulatorPath: string;
  avdName: string;
  /**
   * Required absolute path to the placeholder PNG used as the initial
   * `scene.mode = imagefile:<path>` in `environment.ini` when `environment`
   * mode is selected.
   */
  placeholderImagePath: string;
  fallbackArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  readVersion?: (emulatorPath: string) => Promise<EmulatorVersion | null>;
  resolveAvdDir?: (avdName: string) => Promise<string | null>;
  writeIni?: (avdDir: string, sceneMode: string) => Promise<void>;
}

/**
 * Prepare camera launch arguments and `environment.ini` for an emulator boot.
 * Uses `environment` mode when the emulator is >= 36.6.11 and the AVD directory
 * can be prepared; otherwise falls back to `fallbackArgs` (`imagefile:` mode).
 * @ref LLP 0030#emulator-version-and-fallback — version gate and imagefile fallback
 */
export async function prepareEmulatorCameraLaunch(
  options: PrepareEmulatorCameraLaunchOptions,
): Promise<CameraLaunchPreparation> {
  const version = await (options.readVersion ?? readEmulatorVersion)(options.emulatorPath);
  if (!emulatorVersionSupportsEnvironment(version)) {
    return { mode: "imagefile", args: [...(options.fallbackArgs ?? [])] };
  }

  const avdDir = await (
    options.resolveAvdDir ??
    ((name: string) =>
      resolveAvdDirectory(name, {
        env: options.env,
        homeDir: options.homeDir,
        platform: options.platform,
      }))
  )(options.avdName);
  if (!avdDir) {
    return { mode: "imagefile", args: [...(options.fallbackArgs ?? [])] };
  }

  if (!options.placeholderImagePath || !options.placeholderImagePath.trim()) {
    throw new Error(
      "[android-utils] placeholderImagePath is required for environment camera mode so environment.ini has scene.mode",
    );
  }
  if (options.placeholderImagePath.trim() !== options.placeholderImagePath) {
    throw new Error(
      "[android-utils] placeholderImagePath must not have leading or trailing whitespace",
    );
  }
  if (!isAbsolute(options.placeholderImagePath)) {
    throw new Error("[android-utils] placeholderImagePath must be an absolute path");
  }
  const sceneMode = `imagefile:${options.placeholderImagePath}`;
  if (hasControlCharacters(sceneMode)) {
    throw new Error(
      "[android-utils] Refusing to write environment.ini with control characters in path",
    );
  }

  await (options.writeIni ?? writeEnvironmentIni)(avdDir, sceneMode);
  return { mode: "environment", args: [...ENVIRONMENT_CAMERA_ARGS] };
}

/** The adb serial for an emulator started on the given console port. */
export function emulatorSerial(port: number): string {
  return `emulator-${port}`;
}

/** Split an environment string into argv without running a shell. */
function parseExtraArgs(value: string): string[] {
  // Preserve $NAME literally; spawn does not perform shell expansion.
  return parse(value, (name) => `$${name}`).map((arg) => {
    if (typeof arg !== "string") {
      throw new Error("Invalid EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: quote shell syntax");
    }
    return arg;
  });
}

/**
 * Build the `emulator` arguments for a boot.
 * `-gpu` is `options.gpu`, or `auto` to let the emulator choose the GPU backend;
 * `bootDevice` picks the host mode only for an AVD without saved GPU settings;
 * `null` omits the flag to preserve the AVD configuration.
 * `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` is appended last, with shell-style quoting,
 * so a `-gpu` there wins: the emulator takes the last `-gpu`.
 */
export function buildEmulatorArgs(options: BootDeviceOptions, env = process.env): string[] {
  return [
    "-avd",
    options.name,
    "-no-audio",
    "-no-window",
    "-no-metrics",
    ...(options.gpu === null ? [] : ["-gpu", options.gpu ?? "auto"]),
    "-no-boot-anim",
    "-port",
    String(options.port),
    ...(options.extraArgs ?? []),
    ...(env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS
      ? parseExtraArgs(env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS)
      : []),
  ];
}

/**
 * The boot invocation as a human-runnable shell command — what error messages
 * offer the user to reproduce a failed boot with the full emulator output
 * visible in their terminal. Variables that the boot adds, such as a preloaded
 * library, come first, so the command reproduces their effect too.
 */
export function formatEmulatorCommand(emulatorPath: string, options: BootDeviceOptions): string {
  const variables = Object.entries(options.env ?? {}).map(
    ([name, value]) => `${name}=${quote([value])}`,
  );
  return [...variables, quote([emulatorPath, ...buildEmulatorArgs(options)])].join(" ");
}

/**
 * Spawn a detached, headless `emulator` process.
 *
 * The child is fully detached (its own process group, ignored stdio, `unref`ed)
 * so it keeps running after the parent exits. Resolves with the
 * {@link ChildProcess}, or `null` plus `error` if it could not be spawned.
 */
export function spawnEmulator(
  emulatorPath: string,
  options: BootDeviceOptions,
): Promise<AndroidUtilsResult<ChildProcess | null>> {
  try {
    const child = spawn(emulatorPath, buildEmulatorArgs(options), {
      detached: true,
      stdio: "ignore",
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    });

    return new Promise((resolve) => {
      const onError = (error: Error) => {
        resolve(result(null, reportError("[android-utils] Failed to spawn `emulator`:", error)));
      };
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.unref();
        resolve(result(child));
      });
    });
  } catch (error) {
    return Promise.resolve(
      result(null, reportError("[android-utils] Failed to spawn `emulator`:", error)),
    );
  }
}
