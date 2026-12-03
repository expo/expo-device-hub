import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import { resolveAdbPath } from "./sdk-paths";

const execFileAsync = promisify(execFile);

/** The compositor renderer reported by a running Android device or emulator. */
export interface AndroidRenderer {
  /** The GLES renderer string or Vulkan device name, unchanged. */
  renderer: string;
  /** A short name: the software renderer, what the emulator's translator names, or the renderer. */
  name: string;
  /** Whether a software renderer draws the frames on the host's CPU. */
  software: boolean;
}

/** Software renderers that an emulator can pick, directly or under ANGLE. */
const SOFTWARE_RENDERERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bswiftshader\b/i, "SwiftShader"],
  [/\blavapipe\b/i, "lavapipe"],
  [/\bllvmpipe\b/i, "llvmpipe"],
];

function initializedVulkan(dump: string): boolean {
  return (
    /^[\t ]*-+RE Vulkan(?: \((?:Ganesh|Graphite)\))?-+[\t ]*\r?$/m.test(dump) &&
    /^[\t ]*Vulkan device initialized:[\t ]*1[\t ]*\r?$/m.test(dump)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Enumerated devices do not identify the active renderer when more than one exists. */
function parseVulkanRenderer(json: string | undefined): AndroidRenderer | null {
  if (!json) return null;
  try {
    const data: unknown = JSON.parse(json);
    if (!isRecord(data) || !Array.isArray(data.devices) || data.devices.length !== 1) return null;
    const device: unknown = data.devices[0];
    if (!isRecord(device) || !isRecord(device.properties)) return null;
    const { deviceName: renderer, deviceType } = device.properties;
    if (typeof renderer !== "string" || !renderer.trim()) return null;
    const properties = isRecord(device.core12) ? device.core12.properties : null;
    const driver =
      isRecord(properties) && typeof properties.driverName === "string"
        ? properties.driverName
        : "";
    const software = SOFTWARE_RENDERERS.find(([pattern]) =>
      pattern.test(`${renderer} ${driver}`),
    )?.[1];
    // Vulkan CPU=4, integrated GPU=1, discrete GPU=2. Virtual/other devices
    // alone are not hardware evidence; a known software driver still is CPU.
    if (!software && deviceType !== 4 && deviceType !== 1 && deviceType !== 2) return null;
    return {
      renderer,
      name: software ?? renderer,
      software: software !== undefined || deviceType === 4,
    };
  } catch {
    return null;
  }
}

/** Split on the commas outside parentheses: renderer strings nest their own commas. */
function splitTopLevel(value: string): string[] {
  const fields: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") depth--;
    else if (value[i] === "," && depth === 0) {
      fields.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  fields.push(value.slice(start).trim());
  return fields;
}

/**
 * Parse the active RenderEngine from `dumpsys SurfaceFlinger`. Direct Vulkan
 * needs the additional `cmd gpu vkjson` properties; ambiguous or missing data
 * stays unknown rather than substituting a GLES or capability-only result.
 */
// @ref LLP 0024#warning — classify active GLES or unambiguous Vulkan within the existing probe
export function parseAndroidRenderer(dump: string, vulkanJson?: string): AndroidRenderer | null {
  if (initializedVulkan(dump)) return parseVulkanRenderer(vulkanJson);
  const line = /^[\t ]*GLES:[\t ]*([^\r\n]*)/m.exec(dump)?.[1];
  if (!line) return null;
  const renderer = splitTopLevel(line)[1];
  if (!renderer) return null;
  const software = SOFTWARE_RENDERERS.find(([pattern]) => pattern.test(renderer))?.[1];
  const translated = /^Android Emulator OpenGL ES Translator \((.*)\)$/.exec(renderer)?.[1];
  return { renderer, name: software ?? translated ?? renderer, software: software !== undefined };
}

/**
 * Read the renderer of a running Android device or emulator with
 * `adb shell dumpsys SurfaceFlinger`, and Vulkan device properties only when
 * SurfaceFlinger reports an initialized Vulkan RenderEngine.
 *
 * The emulator's own output cannot tell whether `-gpu host` would work, so this
 * reads what the guest actually renders with. Bounded by `timeoutMs`; a command
 * failure, a timeout, or a cancellation returns `null` with the failure in
 * `error`, and output without a renderer returns `null`. Never throws.
 */
export async function readAndroidRenderer(
  serial: string,
  {
    timeoutMs = 3_000,
    signal,
    adbPath,
  }: {
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Override SDK resolution, e.g. for a custom adb installation. */
    adbPath?: string;
  } = {},
): Promise<AndroidUtilsResult<AndroidRenderer | null>> {
  try {
    const started = performance.now();
    const binary = adbPath ?? resolveAdbPath(process.env, homedir());
    const { stdout } = await execFileAsync(
      binary,
      ["-s", serial, "shell", "dumpsys", "SurfaceFlinger"],
      { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024 },
    );
    if (!initializedVulkan(stdout)) return result(parseAndroidRenderer(stdout));
    // Both subprocesses share the original deadline, including command startup.
    const remaining = Math.floor(timeoutMs - (performance.now() - started));
    if (remaining <= 0) throw new Error("Android renderer probe timed out");
    const { stdout: vulkan } = await execFileAsync(
      binary,
      ["-s", serial, "shell", "cmd", "gpu", "vkjson"],
      { timeout: remaining, signal, maxBuffer: 4 * 1024 * 1024 },
    );
    return result(parseAndroidRenderer(stdout, vulkan));
  } catch (error) {
    return result(
      null,
      reportError(`[android-utils] Failed to read the renderer of ${serial}:`, error),
    );
  }
}
