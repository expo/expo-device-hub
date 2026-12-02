import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { defaultEmulatorGpu } from "./host-gpu";
import { parseConfigIni } from "./parse-config-ini";

/**
 * Read the named AVD's registry entry, which can point outside the AVD directory.
 * Unreadable/unknown configuration stays under the emulator's control. There is
 * no avdmanager/Java subprocess on this boot path.
 */
async function avdConfig(name: string, env: NodeJS.ProcessEnv, home: string) {
  if (!name || name === "." || name === ".." || /[/\\]/.test(name)) return null;
  const userHome = env.ANDROID_USER_HOME || join(env.ANDROID_SDK_HOME || home, ".android");
  const emulatorHome = env.ANDROID_EMULATOR_HOME || userHome;
  const roots = new Set([
    ...(env.ANDROID_AVD_HOME ? [env.ANDROID_AVD_HOME] : []),
    join(emulatorHome, "avd"),
    join(userHome, "avd"),
    join(home, ".android", "avd"),
  ]);
  for (const root of roots) {
    let registry: string;
    try {
      registry = await readFile(join(root, `${name}.ini`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
    const path = parseConfigIni(registry).path;
    // Let the emulator resolve relative-only or malformed entries itself.
    if (!path || !isAbsolute(path)) return null;
    try {
      return parseConfigIni(await readFile(join(path, "config.ini"), "utf8"));
    } catch {
      return null;
    }
  }
  return null;
}

/** null means omit -gpu and preserve the AVD, including a saved Auto value. */
// @ref LLP 0024#boot-default — the host default fills an absent setting, never overrides a saved one
export async function defaultAvdGpu(
  name: string,
  {
    env = process.env,
    home = homedir(),
    defaultGpu = defaultEmulatorGpu,
  }: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    defaultGpu?: typeof defaultEmulatorGpu;
  } = {},
): Promise<"host" | "auto" | null> {
  const config = await avdConfig(name, env, home);
  if (!config || "hw.gpu.mode" in config || "hw.gpu.enabled" in config) return null;
  return defaultGpu();
}
