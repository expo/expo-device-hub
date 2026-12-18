import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

// Resolves pre-boot AVD directories from `<avdRoot>/<name>.ini`.
// serve-emu and @expo/hub-android-utils each carry a byte-identical copy of this file, because the
// Hub vendors serve-emu with `npm pack` and serve-emu cannot depend on a private workspace package.
// serve-emu's avd-directory-sync test fails when the copies diverge.

function parseAvdIni(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    if (!key) continue;
    values.set(key, line.slice(separator + 1).trim());
  }
  return values;
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function avdHomeRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const userHome =
    env.ANDROID_USER_HOME?.trim() || join(env.ANDROID_SDK_HOME?.trim() || home, ".android");
  const emulatorHome = env.ANDROID_EMULATOR_HOME?.trim() || userHome;
  const avdHome = env.ANDROID_AVD_HOME?.trim();
  return [
    ...new Set([
      ...(avdHome ? [avdHome] : []),
      join(emulatorHome, "avd"),
      join(userHome, "avd"),
      join(home, ".android", "avd"),
    ]),
  ];
}

/**
 * Resolve the primary AVD home directory using the Android SDK lookup order:
 * `ANDROID_AVD_HOME`, `ANDROID_EMULATOR_HOME/avd`, `ANDROID_USER_HOME/avd`,
 * `ANDROID_SDK_HOME/.android/avd`, else `~/.android/avd`.
 * @ref LLP 0030#launch-preparation — pre-boot AVD directory discovery for environment.ini
 */
export function resolveAvdHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return avdHomeRoots(env, home)[0]!;
}

export interface ResolveAvdDirectoryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /**
   * Whether to fall back to `path.rel` when `path=` is missing or does not point
   * to an existing directory. Defaults to `true`.
   */
  allowRelativePath?: boolean;
  readText?: (path: string) => Promise<string>;
  isDirectory?: (path: string) => Promise<boolean>;
}

/**
 * Resolve an AVD's data directory before boot from `<avdRoot>/<name>.ini`,
 * walking Android's candidate AVD roots on `ENOENT` and stopping at the first
 * root where `<name>.ini` exists.
 * Returns `null` if no `.ini` file is found or if it names no valid directory.
 * @ref LLP 0030#launch-preparation — shared pre-boot AVD lookup with multi-root fallback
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
  const roots = avdHomeRoots(options.env, options.homeDir);
  const readText = options.readText ?? ((path: string) => readFile(path, "utf8"));
  const isDir = options.isDirectory ?? pathIsDirectory;
  const allowRelativePath = options.allowRelativePath ?? true;

  for (const avdHome of roots) {
    let iniText: string;
    try {
      iniText = await readText(join(avdHome, `${name}.ini`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
      return null;
    }
    const values = parseAvdIni(iniText);
    const direct = values.get("path");
    if (direct && isAbsolute(direct) && (await isDir(direct))) {
      return direct;
    }
    const rel = values.get("path.rel");
    if (allowRelativePath && rel && !isAbsolute(rel)) {
      // Match Android Emulator's _avdInfo_getContentPath (`<avdHome>/../<path.rel>`):
      // POSIX follows a symlink on avdHome before resolving `..`, whereas Win32
      // `_wstat64` collapses `..` lexically before traversing a directory junction.
      // Never fall back to an unrelated root once `<name>.ini` has been matched.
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
  return null;
}
