import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import { simulatorBootEnv } from "./capabilities/runtime/additional-dylibs";

const execFileAsync = promisify(execFile);

function commandOutput(args: string[], stdout: string): string {
  const insert =
    (args[0] === "getenv" && args[2] === "DYLD_INSERT_LIBRARIES") ||
    (args[0] === "spawn" &&
      args[2] === "launchctl" &&
      args[3] === "getenv" &&
      args[4] === "DYLD_INSERT_LIBRARIES");
  return insert ? stdout.replace(/\n$/, "") : stdout.trim();
}

// What `simctl get_app_container` prints for a bundle id the device does not have (ENOENT).
export const APP_NOT_INSTALLED = "domain=NSPOSIXErrorDomain, code=2";

/** A real `get_app_container` path, not "(null)" and not a relative path we would write into cwd. */
export function isContainerPath(container: string): boolean {
  return container.startsWith("/");
}

export const SIMCTL_TIMEOUT_MS = 30_000;
export const BOOT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

// Errors nameTimeout labeled, tracked by identity so arguments with newlines still match.
const simctlTimeouts = new WeakSet<Error>();

// A stalled simulator and a failed command need different fixes, so say which one happened.
function nameTimeout(error: unknown, args: string[], timeout: number): boolean {
  const { killed, signal, code } = error as { killed?: boolean; signal?: string; code?: string };
  // Timeout 0 means no limit, so a SIGTERM then came from elsewhere.
  if (
    timeout <= 0 ||
    !(error instanceof Error) ||
    !((killed && signal === "SIGTERM") || code === "ETIMEDOUT")
  )
    return false;
  error.message = `xcrun simctl ${args.join(" ")} timed out after ${timeout / 1000} s`;
  simctlTimeouts.add(error);
  return true;
}

/** True for an error nameTimeout labeled, or one caused by it: a simctl call hit its time limit. */
export function isSimctlTimeout(error: unknown): boolean {
  for (let depth = 0; error instanceof Error && depth < 8; depth++, error = error.cause) {
    if (simctlTimeouts.has(error)) return true;
  }
  return false;
}

export interface SimctlOptions {
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

function optionsFor(
  value: number | SimctlOptions,
): Required<Pick<SimctlOptions, "timeout" | "maxBuffer">> & Pick<SimctlOptions, "env"> {
  const options = typeof value === "number" ? { timeout: value } : value;
  return {
    timeout: options.timeout ?? SIMCTL_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    ...(options.env ? { env: options.env } : {}),
  };
}

function commandCanBoot(args: string[]): boolean {
  return (
    args[0] === "boot" ||
    (args[0] === "bootstatus" &&
      args.slice(2).some((arg) => arg === "--boot" || /^-[^-]*b/.test(arg)))
  );
}

async function execSimctl(
  args: string[],
  timeoutOrOptions: number | SimctlOptions,
  residentBootOnSpawn?: () => void,
): Promise<string> {
  const options = optionsFor(timeoutOrOptions);
  const env = {
    ...(args[0] === "boot" || args[0] === "bootstatus"
      ? simulatorBootEnv(
          args[1]!,
          residentBootOnSpawn ? "residentBoot" : commandCanBoot(args) ? "boot" : "observe",
        )
      : process.env),
    ...options.env,
  };
  const result = execFileAsync("xcrun", ["simctl", ...args], {
    encoding: "utf-8",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    env,
  });
  if (residentBootOnSpawn) result.child.once("spawn", residentBootOnSpawn);
  const { stdout } = await result.catch((error: unknown) => {
    // stdout can hold clipboard text, which must not reach logs.
    if (error instanceof Error && "stdout" in error) delete (error as { stdout?: unknown }).stdout;
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    ) {
      throw error;
    }
    if (nameTimeout(error, args, options.timeout)) throw error;
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw stderr ? new Error(`simctl ${args[0]}: ${stderr}`, { cause: error }) : error;
  });
  return stdout;
}

export function simctlRaw(
  args: string[],
  timeoutOrOptions: number | SimctlOptions = {},
): Promise<string> {
  return execSimctl(args, timeoutOrOptions);
}

/** Boot a pending enrollment while its caller holds the device lock. onSpawn must not throw. */
export async function simctlBootResident(udid: string, onSpawn: () => void): Promise<void> {
  await execSimctl(["boot", udid], BOOT_TIMEOUT_MS, onSpawn);
}

export async function simctl(
  args: string[],
  timeoutOrOptions: number | SimctlOptions = {},
): Promise<string> {
  return commandOutput(args, await simctlRaw(args, timeoutOrOptions));
}

export function simctlSync(args: string[], timeoutOrOptions: number | SimctlOptions = {}): string {
  const options = optionsFor(timeoutOrOptions);
  try {
    const env = {
      ...(args[0] === "boot" || args[0] === "bootstatus"
        ? simulatorBootEnv(args[1]!, commandCanBoot(args) ? "boot" : "observe")
        : process.env),
      ...options.env,
    };
    const stdout = execFileSync("xcrun", ["simctl", ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
      env,
    });
    return commandOutput(args, stdout);
  } catch (error) {
    nameTimeout(error, args, options.timeout);
    throw error;
  }
}
