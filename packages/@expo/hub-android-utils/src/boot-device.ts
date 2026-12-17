import { homedir } from "node:os";
import { defaultAvdGpu } from "./avd-gpu";
import { emulatorGrpcPort, emulatorSerial, formatEmulatorCommand, spawnEmulator } from "./emulator";
import { type AndroidUtilsResult, reportError, result } from "./errors";
import { freeGrpcPort } from "./free-emulator-port";
import { resolveEmulatorPath } from "./sdk-paths";
import type { BootDeviceOptions, BootedDevice, EmulatorExit } from "./types";

/**
 * Boot an AVD headlessly via the `emulator` binary.
 *
 * Spawns a detached, windowless emulator and returns as soon as the process is
 * launched — not once Android has finished booting; track readiness with adb
 * via the returned `serial`. `exited` resolves if the process dies — before
 * the device is adb-online that means the boot failed; the emulator's output
 * is discarded (the detached child outlives us), so failure reports point the
 * user at re-running the returned `command` to see it. Resolves `emulator`
 * from the Android SDK (see `resolveSdkRoot`). Without `options.gpu`, the GPU
 * mode is selected for the host only when the AVD has no saved GPU settings.
 * Saved or unreadable settings omit the flag so the emulator keeps control.
 * gRPC starts with a token on the console port + 3000, or on a free port when that one is taken.
 * The result's `value` is `null`
 * if the process could not be spawned, with the invocation-specific failure in
 * `error`.
 */
export async function bootDevice(
  bootOptions: BootDeviceOptions,
): Promise<AndroidUtilsResult<BootedDevice | null>> {
  try {
    const options = {
      ...bootOptions,
      gpu:
        bootOptions.gpu !== undefined
          ? bootOptions.gpu
          : await defaultAvdGpu(bootOptions.name, {
              env: { ...process.env, ...bootOptions.env },
            }),
      grpcPort: bootOptions.grpcPort ?? (await freeGrpcPort(emulatorGrpcPort(bootOptions.port))),
    };
    const emulator = resolveEmulatorPath(process.env, homedir());
    const spawned = await spawnEmulator(emulator, options);
    if (spawned.error || !spawned.value) return result(null, spawned.error);
    const child = spawned.value;

    const exited = new Promise<EmulatorExit>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal, error: null }));
      child.once("error", (error) =>
        resolve({
          code: null,
          signal: null,
          error: reportError("[android-utils] `emulator` process error:", error),
        }),
      );
    });

    return result({
      serial: emulatorSerial(options.port),
      pid: child.pid ?? null,
      command: formatEmulatorCommand(emulator, options),
      exited,
    });
  } catch (error) {
    return result(null, reportError("[android-utils] Failed to boot device:", error));
  }
}
