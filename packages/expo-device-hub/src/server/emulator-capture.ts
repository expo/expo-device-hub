import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { EMULATOR_CAPTURE_PACKAGE, installEmulatorCapture } from "./emulator-capture-install";

/** Turns the experimental emulator capture on: `1`. The CLI flag sets it too. */
export const EMULATOR_CAPTURE_ENV = "EXPO_DEVICE_HUB_EXPERIMENTAL_EMULATOR_CAPTURE";
/** The absolute path of a locally built agent library, used instead of the installed package. */
export const EMULATOR_CAPTURE_LIBRARY_ENV = "EXPO_DEVICE_HUB_EMULATOR_CAPTURE_LIBRARY";
export const EMULATOR_CAPTURE_FLAG = "--experimental-emulator-capture";
/** Opt-in Linux NVIDIA agent. Unset keeps the existing x264 software path. */
export const EMULATOR_CAPTURE_BACKEND_ENV = "EXPO_EMULATOR_CAPTURE_BACKEND";

function nvidiaRequested(env: NodeJS.ProcessEnv): boolean {
  const value = env[EMULATOR_CAPTURE_BACKEND_ENV]?.trim();
  if (value && value !== "nvidia")
    throw new Error(`${EMULATOR_CAPTURE_BACKEND_ENV} must be nvidia or unset`);
  return value === "nvidia";
}

/** Experimental capture for the emulators the Hub boots (macOS on Apple silicon, Linux x86-64). */
export type EmulatorCapture = {
  /**
   * The agent library preloaded into each emulator. Resolves once the package is installed;
   * rejects when it cannot be, and a later call tries again.
   */
  library(): Promise<string>;
  /** What keeps the agent from loading now, for display; null when nothing is known to. */
  problem(): string | null;
  /** Where each emulator's agent socket is created as `<serial>.sock`. */
  socketDirectory: string;
  /** The host the agent was built for: it picks the preload variable and the renderer. */
  platform: "darwin" | "linux";
};

const PRELOAD_VARIABLE = { darwin: "DYLD_INSERT_LIBRARIES", linux: "LD_PRELOAD" } as const;

const SUPPORTED_HOSTS = "macOS on Apple silicon or Linux x86-64";

function capturePlatform(
  platform: NodeJS.Platform,
  arch: string,
): EmulatorCapture["platform"] | null {
  if (platform === "darwin" && arch === "arm64") return "darwin";
  if (platform === "linux" && arch === "x64") return "linux";
  return null;
}

/** The x264 library that the Linux agent encodes with. The agent supports this build only. */
export const X264_LIBRARY = "libx264.so.165";

// Where the dynamic loader finds libraries on common distributions, after LD_LIBRARY_PATH.
const LIBRARY_DIRECTORIES = [
  "/lib/x86_64-linux-gnu",
  "/usr/lib/x86_64-linux-gnu",
  "/usr/local/lib",
  "/lib64",
  "/usr/lib64",
  "/lib",
  "/usr/lib",
];

function readLoaderCache(): string | null {
  for (const command of ["/sbin/ldconfig", "/usr/sbin/ldconfig"]) {
    try {
      return execFileSync(command, ["-p"], {
        encoding: "utf8",
        timeout: 1_000,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // An unavailable cache is inconclusive. The agent's dlopen is authoritative.
    }
  }
  return null;
}

// @ref LLP 0021#encoder — the system's x264 build 165; the Hub checks for it before a boot
/**
 * Why the agent cannot encode on this host, or null. The Linux agent loads x264 from the
 * system and reports a missing library itself; this check lets the Hub say so before it boots
 * an emulator with the agent.
 */
export function emulatorCaptureEncoderProblem(
  platform: EmulatorCapture["platform"],
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  loaderCache: () => string | null = readLoaderCache,
): string | null {
  if (platform !== "linux") return null;
  // @ref LLP 0021#nvidia-integration — NVENC does not load x264; driver checks belong to the agent
  if (nvidiaRequested(env)) return null;
  const directories = [
    ...(env.LD_LIBRARY_PATH ?? "").split(/[:;]/).filter(isAbsolute),
    ...LIBRARY_DIRECTORIES,
  ];
  if (directories.some((directory) => exists(join(directory, X264_LIBRARY)))) return null;
  // Relative and empty entries depend on QEMU's working directory, not the Hub's.
  if (env.LD_LIBRARY_PATH && env.LD_LIBRARY_PATH.split(/[:;]/).some((p) => !isAbsolute(p)))
    return null;
  const cache = loaderCache();
  if (cache === null) return null;
  for (const line of cache.split("\n")) {
    const entry = /^\s*libx264\.so\.165\s+\([^)]*\bx86-64\b[^)]*\)\s+=>\s+(\/.*)\s*$/.exec(line);
    if (entry && exists(entry[1].trim())) return null;
  }
  return `x264 build 165 (${X264_LIBRARY}) is missing. Install it with: sudo apt install libx264-165 (Ubuntu 26.04 or later), then start the emulator again from the Hub.`;
}

/** Whether the user turned the capture on with the variable (`1`, `true`, `yes`, `on`). */
export function emulatorCaptureRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[EMULATOR_CAPTURE_ENV]?.trim().toLowerCase();
  return !!value && ["1", "true", "yes", "on"].includes(value);
}

/** Why the `emulator-capture` stream source is not available while the feature is off. */
export function emulatorCaptureOffReason(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (
    platform !== "linux" &&
    emulatorCaptureRequested(env) &&
    env[EMULATOR_CAPTURE_BACKEND_ENV]?.trim() === "nvidia"
  )
    return `${EMULATOR_CAPTURE_BACKEND_ENV}=nvidia requires Linux x86-64. Unset it for this host.`;
  if (!capturePlatform(platform, arch)) return `Emulator capture needs ${SUPPORTED_HOSTS}.`;
  return `Turned off. Restart the Hub with ${EMULATOR_CAPTURE_FLAG}, or set ${EMULATOR_CAPTURE_ENV}=1 for expo start.`;
}

/**
 * Reads the experiment's configuration, or null when it is off or the host cannot run it (the
 * off reason then says why). Starts installing the agent package in the background when no
 * local library is named. Throws for a local library path that does not exist.
 */
export function readEmulatorCapture(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  install: () => Promise<string> = () => installEmulatorCapture({ platform }),
  encoderProblem: (host: EmulatorCapture["platform"]) => string | null = (host) =>
    emulatorCaptureEncoderProblem(host, env),
): EmulatorCapture | null {
  if (!emulatorCaptureRequested(env)) return null;
  const host = capturePlatform(platform, arch);
  if (!host) {
    // A shared environment file can turn it on for every machine; the Hub still starts.
    console.warn(`[emulator capture] ${emulatorCaptureOffReason(platform, arch)}`);
    return null;
  }
  const nvidia = nvidiaRequested(env);
  if (nvidia && host !== "linux") {
    // @ref LLP 0020#integration — shared environment files must not stop an unsupported Hub
    console.warn(`[emulator capture] ${emulatorCaptureOffReason(platform, arch, env)}`);
    return null;
  }
  const localLibrary = env[EMULATOR_CAPTURE_LIBRARY_ENV]?.trim() || undefined;
  if (localLibrary !== undefined && (!isAbsolute(localLibrary) || !existsSync(localLibrary))) {
    throw new Error(
      `${EMULATOR_CAPTURE_LIBRARY_ENV} must be the absolute path of the agent library (libexpo_emulator_capture.dylib, libexpo_emulator_capture.so or libexpo_emulator_capture_nvidia.so); ${localLibrary} does not exist`,
    );
  }
  if (host === "linux" && localLibrary !== undefined) {
    const name = basename(localLibrary);
    // Local builds may use custom names. Reject the two known artifacts when
    // their required renderer/encoder selection is demonstrably inconsistent.
    if (
      (name === "libexpo_emulator_capture.so" && nvidia) ||
      (name === "libexpo_emulator_capture_nvidia.so" && !nvidia)
    )
      throw new Error(
        `${EMULATOR_CAPTURE_LIBRARY_ENV} and ${EMULATOR_CAPTURE_BACKEND_ENV} select different backends`,
      );
  }
  let encoderStatus = encoderProblem(host);
  let pending: Promise<string> | null = null;
  let problem: string | null = null;
  /** Installs the package once; after a failure, the next call tries again. */
  const installed = (): Promise<string> => {
    pending ??= install()
      .then((path) => {
        if (!nvidia) return path;
        const library = join(dirname(path), "libexpo_emulator_capture_nvidia.so");
        if (!existsSync(library)) throw new Error(`NVIDIA capture agent is missing: ${library}`);
        return library;
      })
      .then(
        (path) => {
          problem = null;
          return path;
        },
        (error: unknown) => {
          // The install error names the package and npm's reason.
          problem =
            error instanceof Error
              ? error.message
              : `Installing ${EMULATOR_CAPTURE_PACKAGE} failed: ${String(error)}`;
          pending = null; // The next boot tries again.
          throw error;
        },
      );
    return pending;
  };
  const library = (): Promise<string> => {
    // Checked at every boot, so an encoder that the user installs meanwhile counts.
    const encoder = (encoderStatus = encoderProblem(host));
    if (encoder !== null) return Promise.reject(new Error(encoder));
    return (localLibrary !== undefined ? Promise.resolve(localLibrary) : installed()).then(
      (path) => {
        if (host === "linux" && /[:\s]/.test(path))
          throw new Error(
            "Linux capture library path contains an LD_PRELOAD separator (space, whitespace or colon): " +
              path +
              ". Move the library to a path without these characters.",
          );
        return path;
      },
    );
  };
  if (localLibrary === undefined) {
    problem = `Installing ${EMULATOR_CAPTURE_PACKAGE}…`;
    // In the background, also while the encoder is missing: a boot after the user installs
    // it does not wait for npm.
    installed().catch((error: unknown) => {
      console.warn(`[emulator capture] ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  const startupProblem = encoderStatus;
  if (startupProblem !== null) console.warn(`[emulator capture] ${startupProblem}`);
  // The same default directory as `expo-emulator-capture launch`, so emulators
  // started either way are found by serial.
  return {
    library,
    // An encoder problem needs the user, so it comes before the install state.
    problem: () => encoderStatus ?? problem,
    socketDirectory: join(tmpdir(), "expo-emulator-capture"),
    platform: host,
  };
}

/**
 * Creates the socket directory, or checks the one that exists: it holds the sockets and logs,
 * so only this user may own or write it. On a shared `/tmp`, another user could otherwise
 * create it first and replace a socket.
 */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(`${path} must be a directory that only this user can access (mode 0700)`);
  }
}

/** The agent's log for one emulator that the Hub boots, next to its socket. */
export function emulatorCaptureLogPath(socketDirectory: string, serial: string): string {
  return join(socketDirectory, `${serial}.log`);
}

const MAX_LOG_TAIL_BYTES = 64 * 1024;

// @ref LLP 0031#loading — diagnostics trust only private regular logs, never links or pipes
/** The end of a trusted regular file, or an empty string when it cannot be read. */
function readTail(path: string): string {
  let descriptor: number | null = null;
  try {
    const directory = lstatSync(dirname(path));
    const uid = process.getuid?.();
    if (
      !directory.isDirectory() ||
      (uid !== undefined && directory.uid !== uid) ||
      (directory.mode & 0o077) !== 0
    )
      return "";
    // O_NONBLOCK prevents a hostile FIFO from hanging before fstat can reject it.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (!info.isFile() || (uid !== undefined && info.uid !== uid)) return "";
    const size = info.size;
    const length = Math.min(size, MAX_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(descriptor, buffer, 0, length, size - length);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

// @ref LLP 0031#integration — the agent's own reason when it turned itself off
/**
 * Why an emulator has no agent socket, shown below the stream source select: the install state
 * when it is the cause; else the reason from the agent's log when the agent turned itself off,
 * for example after an emulator update; otherwise how to get the agent.
 */
export function emulatorCaptureMissingAgentReason(
  capture: EmulatorCapture,
  serial: string,
  readLog: (path: string) => string = readTail,
): string {
  const problem = capture.problem();
  if (problem) return problem;
  const disabled = readLog(emulatorCaptureLogPath(capture.socketDirectory, serial))
    .split("\n")
    .map((line) => /capture disabled: (.+)$/.exec(line)?.[1]?.trim())
    .filter(Boolean)
    .at(-1);
  if (disabled) return `The capture agent turned itself off in this emulator: ${disabled}.`;
  return "This emulator started without the capture agent. Stop it and start it again from the Hub.";
}

/**
 * The renderer flags for every emulator the Hub boots while the capture is on, also when the
 * agent cannot load, so the renderer does not depend on the install.
 * EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS comes later and can still override them.
 */
export function emulatorCaptureArgs(
  platform: EmulatorCapture["platform"],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  // @ref LLP 0021#nvidia-integration — CUDA interoperability needs NVIDIA host GL textures
  if (platform === "linux" && nvidiaRequested(env)) return ["-gpu", "host", "-feature", "-Vulkan"];
  return platform === "darwin"
    ? // @ref LLP 0031#frame-paths — the GPU frame path needs host rendering
      // `-gpu auto` picks a software renderer on a headless Mac.
      ["-gpu", "host"]
    : // @ref LLP 0021#renderer — lavapipe kept 60 fps with the readback on the render thread
      ["-gpu", "lavapipe"];
}

/**
 * The environment that loads the capture agent into one emulator: the preload, the socket and
 * the log. A library the Hub's own environment already preloads stays preloaded, after the agent.
 */
export function emulatorCaptureEnv(
  capture: Pick<EmulatorCapture, "socketDirectory" | "platform"> & { library: string },
  serial: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const variable = PRELOAD_VARIABLE[capture.platform];
  return {
    [variable]: [capture.library, inherited[variable]].filter(Boolean).join(":"),
    EXPO_EMULATOR_CAPTURE_SOCKET: join(capture.socketDirectory, `${serial}.sock`),
    EXPO_EMULATOR_CAPTURE_LOG: emulatorCaptureLogPath(capture.socketDirectory, serial),
  };
}
