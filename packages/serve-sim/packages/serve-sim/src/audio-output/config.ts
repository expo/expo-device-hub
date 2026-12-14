import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { capabilityAssetBaseDir } from "../capabilities/runtime/assets";

/** `0`, `off`, `false`, or `no` turns device audio output off. `--no-audio-output` sets it. */
export const AUDIO_OUTPUT_ENV = "SERVE_SIM_AUDIO_OUTPUT";
export const AUDIO_TAP_BIN_ENV = "SERVE_SIM_AUDIO_TAP_BIN";
/** Starts the helper as `<launcher> <helper> <args...> --no-disclaim`. */
export const AUDIO_TAP_LAUNCHER_ENV = "SERVE_SIM_AUDIO_TAP_LAUNCHER";
/** `tap` (default) or `tone`. The tone source needs no macOS permission. */
export const AUDIO_TAP_SOURCE_ENV = "SERVE_SIM_AUDIO_TAP_SOURCE";
export const AUDIO_TAP_FREQUENCY_ENV = "SERVE_SIM_AUDIO_TAP_FREQUENCY";

export type AudioOutputConfig =
  | { enabled: false; reason: "disabled" | "helper-missing" | "invalid-config"; detail?: string }
  | {
      enabled: true;
      helperPath: string;
      launcherPath?: string;
      source?: "tap" | "tone";
      frequencyHz?: number;
    };

export function locateAudioTapHelper(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simaudio", "serve-sim-audio-tap"),
    join(baseDir, "simaudio", "serve-sim-audio-tap"),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return resolve(candidate);
  return null;
}

function isOff(value: string | undefined): boolean {
  return ["0", "off", "false", "no"].includes(value?.trim().toLowerCase() ?? "");
}

export function resolveAudioOutputConfig(
  env: NodeJS.ProcessEnv = process.env,
  locateHelper: () => string | null = locateAudioTapHelper,
  exists: (path: string) => boolean = existsSync,
): AudioOutputConfig {
  if (isOff(env[AUDIO_OUTPUT_ENV])) return { enabled: false, reason: "disabled" };
  const override = env[AUDIO_TAP_BIN_ENV]?.trim();
  const launcher = env[AUDIO_TAP_LAUNCHER_ENV]?.trim();
  for (const [name, path] of [
    [AUDIO_TAP_BIN_ENV, override],
    [AUDIO_TAP_LAUNCHER_ENV, launcher],
  ] as const) {
    if (path && !isAbsolute(path)) {
      return { enabled: false, reason: "invalid-config", detail: `${name} must be absolute` };
    }
    if (path && !exists(path)) {
      return { enabled: false, reason: "helper-missing", detail: `${name} does not exist` };
    }
  }
  const helperPath = override || locateHelper();
  if (!helperPath) return { enabled: false, reason: "helper-missing" };
  const sourceText = env[AUDIO_TAP_SOURCE_ENV]?.trim().toLowerCase();
  if (sourceText && sourceText !== "tap" && sourceText !== "tone") {
    return {
      enabled: false,
      reason: "invalid-config",
      detail: `${AUDIO_TAP_SOURCE_ENV}=${sourceText}`,
    };
  }
  const source = sourceText as "tap" | "tone" | undefined;
  const frequencyText = env[AUDIO_TAP_FREQUENCY_ENV]?.trim();
  const frequencyHz = frequencyText ? Number(frequencyText) : undefined;
  // The helper's own range. Outside it, the helper exits with a usage error.
  if (frequencyHz !== undefined && !(frequencyHz >= 1 && frequencyHz <= 20_000)) {
    return {
      enabled: false,
      reason: "invalid-config",
      detail: `${AUDIO_TAP_FREQUENCY_ENV}=${frequencyText}`,
    };
  }
  return {
    enabled: true,
    helperPath,
    ...(launcher ? { launcherPath: launcher } : {}),
    ...(source ? { source } : {}),
    ...(frequencyHz !== undefined ? { frequencyHz } : {}),
  };
}

/** The helper command line from the frozen contract in LLP 0032. */
export function audioTapCommand(
  config: Extract<AudioOutputConfig, { enabled: true }>,
  udid: string,
): { command: string; args: string[] } {
  const helperArgs = ["--udid", udid];
  if (config.source) helperArgs.push("--source", config.source);
  if (config.frequencyHz !== undefined) helperArgs.push("--frequency", String(config.frequencyHz));
  if (!config.launcherPath) return { command: config.helperPath, args: helperArgs };
  // The launcher owns the macOS permission, so the helper must not disclaim it.
  return {
    command: config.launcherPath,
    args: [config.helperPath, ...helperArgs, "--no-disclaim"],
  };
}
