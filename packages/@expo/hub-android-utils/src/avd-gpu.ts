import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveAvdDirectory } from "./avd-directory";
import { defaultEmulatorGpu } from "./host-gpu";
import { parseConfigIni } from "./parse-config-ini";

/**
 * Read the named AVD's registry entry, which can point outside the AVD directory.
 * Unreadable/unknown configuration stays under the emulator's control. There is
 * no avdmanager/Java subprocess on this boot path.
 */
async function avdConfig(name: string, env: NodeJS.ProcessEnv, home: string) {
  // Let the emulator resolve relative-only or malformed entries itself.
  const avdDir = await resolveAvdDirectory(name, {
    env,
    homeDir: home,
    allowRelativePath: false,
  });
  if (!avdDir) return null;
  try {
    return parseConfigIni(await readFile(join(avdDir, "config.ini"), "utf8"));
  } catch {
    return null;
  }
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
