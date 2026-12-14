import { type ChildProcess, spawn } from "node:child_process";
import { parse, quote } from "shell-quote";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import type { BootDeviceOptions } from "./types";

/** The adb serial for an emulator started on the given console port. */
export function emulatorSerial(port: number): string {
  return `emulator-${port}`;
}

/**
 * The preferred gRPC port of an emulator on the given console port: the emulator's own default
 * pairing (8554 for 5554). `bootDevice` uses another port when this one is taken.
 */
export function emulatorGrpcPort(consolePort: number): number {
  const port = consolePort + 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`No gRPC port pairs with console port ${consolePort}`);
  }
  return port;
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
 * `-grpc <port> -grpc-use-token` starts gRPC at boot with the console token as its bearer token,
 * and the discovery file names the port and the token. On emulator 37.3.10, `-grpc-use-token`
 * alone started no gRPC on macOS, and the EAS Linux image starts none at boot without these flags.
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
    // @ref-pending LLP 0032#android-capture-with-grpc-streamaudio — gRPC with a token from boot
    "-grpc",
    String(options.grpcPort ?? emulatorGrpcPort(options.port)),
    "-grpc-use-token",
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
