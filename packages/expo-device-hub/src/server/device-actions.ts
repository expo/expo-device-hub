import { reserveEmulatorPort, waitForOptionalCapture } from "./emulator-boot-reservation";
/**
 * Device lifecycle actions for the Expo Hub DevTools server: creating,
 * booting, shutting down, and removing simulators/emulators.
 *
 * These shell out through `@expo/hub-apple-utils` (`xcrun simctl`) and
 * `@expo/hub-android-utils` (`adb` / `avdmanager` / `emulator`). The dashboard
 * calls them via `POST /api/devices/{create,shutdown,remove,boot}` (see `index.ts`).
 */

import { rm } from "node:fs/promises";

import {
  bootDevice as bootAndroidEmulator,
  createDevice as createAndroidDevice,
  emulatorSerial,
  removeDevice as removeAndroidDevice,
  shutdownDevice as shutdownAndroidDevice,
  waitForAdbOffline,
  waitForAdbOnline,
} from "@expo/hub-android-utils";
import {
  bootDevice as bootAppleSimulator,
  createDevice as createAppleSimulator,
  removeDevice as removeAppleDevice,
  shutdownDevice as shutdownAppleDevice,
} from "@expo/hub-apple-utils";

import { type HubDevicePlatform } from "./devices";
import {
  type EmulatorCapture,
  emulatorCaptureArgs,
  emulatorCaptureEnv,
  emulatorCaptureLogPath,
  ensurePrivateDirectory,
} from "./emulator-capture";
import { type SerializableError, toSerializableError } from "./utility-errors";

const ANDROID_AVD_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface EmulatorCameraFeeds {
  launchArgs(serial: string): string[];
  seedPlaceholders(serial: string): Promise<void>;
}

/** A parsed `POST /api/devices/{shutdown,remove}` request body. */
export interface DeviceActionRequest {
  platform: HubDevicePlatform;
  /** udid (iOS) / adb serial (Android) of the device to act on. */
  id: string;
  /**
   * Device/AVD name. Android's `avdmanager delete avd` deletes by name, so
   * remove needs it; iOS acts purely by udid and ignores it.
   */
  name: string;
}

/** Parsed body for `POST /api/devices/create`. */
export interface CreateDeviceActionRequest {
  platform: HubDevicePlatform;
  name: string;
  /** Runtime identifier (iOS) or installed system-image package (Android). */
  runtime: string;
  /** Simulator device type (iOS) or AVD device profile (Android). */
  deviceType: string;
}

/**
 * Parse + validate a device-action request body. Returns `null` (so the caller
 * can answer 400) when the platform is unknown or the id is missing.
 */
export async function parseDeviceAction(request: Request): Promise<DeviceActionRequest | null> {
  let data: unknown;
  try {
    data = await request.json();
  } catch {
    return null;
  }

  if (!data || typeof data !== "object") return null;
  const { platform, id, name } = data as Record<string, unknown>;

  if ((platform !== "ios" && platform !== "android") || typeof id !== "string" || !id) {
    return null;
  }

  return { platform, id, name: typeof name === "string" ? name : "" };
}

/** Parse and validate the stable toolchain identifiers needed to create a device. */
export async function parseCreateDeviceAction(
  request: Request,
): Promise<CreateDeviceActionRequest | null> {
  let data: unknown;
  try {
    data = await request.json();
  } catch {
    return null;
  }

  if (!data || typeof data !== "object") return null;
  const { platform, name, runtime, deviceType } = data as Record<string, unknown>;
  if (
    (platform !== "ios" && platform !== "android") ||
    !isNonEmptyString(name) ||
    !isNonEmptyString(runtime) ||
    !isNonEmptyString(deviceType) ||
    (platform === "android" && !ANDROID_AVD_NAME_PATTERN.test(name.trim()))
  ) {
    return null;
  }

  return {
    platform,
    name: name.trim(),
    runtime: runtime.trim(),
    deviceType: deviceType.trim(),
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface DeviceActionResult {
  ok: boolean;
  errors: SerializableError[];
}

function errorList(error: SerializableError | null): SerializableError[] {
  return error ? [error] : [];
}

const ANDROID_EXIT_TIMEOUT_MS = 30_000;

async function shutdownAndroidHubDevice(
  serial: string,
  onAndroidShutdown?: (serial: string) => Promise<void>,
): Promise<DeviceActionResult> {
  const shutdown = await shutdownAndroidDevice({ serial });
  if (shutdown.error || !shutdown.value) {
    return { ok: false, errors: errorList(toSerializableError(shutdown.error)) };
  }

  const offline = await waitForAdbOffline(serial, ANDROID_EXIT_TIMEOUT_MS);
  if (offline.value) {
    // A later emulator boot can reuse this serial; dispose any live microphone injector/socket now.
    await onAndroidShutdown?.(serial).catch(() => {});
    return { ok: true, errors: [] };
  }

  const timedOut = {
    message: `${serial} did not exit within ${ANDROID_EXIT_TIMEOUT_MS / 1000}s of the shutdown`,
    error: offline.error?.error ?? null,
  };
  return { ok: false, errors: errorList(toSerializableError(timedOut)) };
}

/** Shut a running simulator/emulator down. Resolves to whether it succeeded. */
export async function shutdownHubDevice(
  { platform, id }: DeviceActionRequest,
  onAndroidShutdown?: (serial: string) => Promise<void>,
): Promise<DeviceActionResult> {
  if (platform === "ios") {
    const result = await shutdownAppleDevice({ udid: id });
    return { ok: result.value, errors: errorList(toSerializableError(result.error)) };
  }

  return shutdownAndroidHubDevice(id, onAndroidShutdown);
}

/**
 * Remove (delete) a simulator/emulator permanently. A running device can't be
 * cleanly deleted, so shut it down first and then delete: iOS by udid, Android
 * by AVD name. A shutdown error stops the operation before deletion.
 */
export async function removeHubDevice(
  { platform, id, name }: DeviceActionRequest,
  onAndroidShutdown?: (serial: string) => Promise<void>,
): Promise<DeviceActionResult> {
  if (platform === "ios") {
    const shutdown = await shutdownAppleDevice({ udid: id });
    if (shutdown.error || !shutdown.value) {
      return {
        ok: false,
        errors: errorList(toSerializableError(shutdown.error)),
      };
    }

    const removed = await removeAppleDevice({ udid: id });
    return {
      ok: removed.value,
      errors: errorList(toSerializableError(removed.error)),
    };
  }

  const shutdown = await shutdownAndroidHubDevice(id, onAndroidShutdown);
  if (!shutdown.ok) return shutdown;

  const removed = await removeAndroidDevice({ name });
  return {
    ok: removed.value,
    errors: errorList(toSerializableError(removed.error)),
  };
}

const BOOT_READY_TIMEOUT_MS = 180_000;

/** Result of a create/boot request — the streamable device id once accepted. */
export interface BootDeviceResult {
  ok: boolean;
  /** iOS simulator UDID or Android adb serial. */
  id?: string;
  /** Backwards-compatible Android adb serial. */
  serial?: string;
  error?: string;
  errors: SerializableError[];
}

/**
 * Boot a shut-down simulator/emulator through the platform utility. Android
 * waits until the new adb serial is online; iOS returns after `simctl` accepts
 * the boot and uses the existing UDID as its stream id.
 *
 * The wait races against the emulator process dying: a bad AVD/config kills the
 * process within seconds, and burning the full 3-minute timeout on a corpse
 * would leave the dashboard with a meaningless "timed out". The emulator's
 * output isn't captured (the detached child outlives this server), so an early
 * exit reports the exit code plus the exact command to re-run for the details.
 */
export async function bootHubDevice(
  { platform, id, name }: DeviceActionRequest,
  cameraFeeds: EmulatorCameraFeeds,
  capture: EmulatorCapture | null = null,
): Promise<BootDeviceResult> {
  if (platform === "ios") {
    const booted = await bootAppleSimulator({ udid: id });
    const errors = errorList(toSerializableError(booted.error));
    return booted.value
      ? { ok: true, id, errors }
      : { ok: false, id, error: `Failed to boot iOS simulator ${name || id}`, errors };
  }

  const avdName = name || id;
  if (!avdName) return { ok: false, error: "Missing AVD name", errors: [] };

  return bootAndroidHubDevice(avdName, cameraFeeds, capture);
}

/** Create a new virtual device, then boot it through the same platform utility. */
export async function createHubDevice(
  { platform, name, runtime, deviceType }: CreateDeviceActionRequest,
  cameraFeeds: EmulatorCameraFeeds,
  capture: EmulatorCapture | null = null,
): Promise<BootDeviceResult> {
  if (platform === "ios") {
    const created = await createAppleSimulator({ name, runtime, deviceType });
    const udid = created.value;
    if (created.error || !udid) {
      return {
        ok: false,
        error: `Failed to create iOS simulator ${name}`,
        errors: errorList(toSerializableError(created.error)),
      };
    }

    const booted = await bootAppleSimulator({ udid });
    const errors = errorList(toSerializableError(booted.error));
    return booted.value
      ? { ok: true, id: udid, errors }
      : {
          ok: false,
          id: udid,
          error: `Created ${name}, but failed to boot it`,
          errors,
        };
  }

  const created = await createAndroidDevice({
    name,
    package: runtime,
    device: deviceType,
  });
  if (created.error || !created.value) {
    return {
      ok: false,
      error: `Failed to create Android emulator ${name}`,
      errors: errorList(toSerializableError(created.error)),
    };
  }

  return bootAndroidHubDevice(name, cameraFeeds, capture);
}

/**
 * Boot an emulator with camera feeds attached, and the experimental capture
 * agent when it is configured.
 *
 * Camera feeds are optional. A seeding failure only costs the fake camera, so
 * the boot continues without the feed launch args and reports the failure in
 * `errors` next to whatever the boot itself produced.
 */
async function bootAndroidHubDevice(
  avdName: string,
  cameraFeeds: EmulatorCameraFeeds,
  capture: EmulatorCapture | null,
): Promise<BootDeviceResult> {
  const bootStartedAt = Date.now();
  // Bound the optional install; its shared task continues for later boots.
  let captureError: SerializableError | null = null;
  const withoutAgent = (error: unknown) => {
    captureError = toSerializableError({
      message: `${avdName} starts without the emulator capture agent`,
      error,
    });
    return null;
  };
  let captureLibrary = capture
    ? await waitForOptionalCapture(capture.library()).catch(withoutAgent)
    : null;
  if (capture && captureLibrary) {
    captureLibrary = await ensurePrivateDirectory(capture.socketDirectory).then(
      () => captureLibrary,
      withoutAgent,
    );
  }

  const allocated = await reserveEmulatorPort();
  if (allocated.error || allocated.value === null) {
    return {
      ok: false,
      error: `Failed to allocate an emulator port for ${avdName}`,
      errors: errorList(toSerializableError(allocated.error)),
    };
  }

  let spawnedExit: Promise<unknown> | null = null;
  try {
    const serial = emulatorSerial(allocated.value);
    let seedError: SerializableError | null = null;
    try {
      await cameraFeeds.seedPlaceholders(serial);
    } catch (error) {
      seedError = toSerializableError({
        message: `Failed to prepare camera feeds for ${avdName}`,
        error,
      });
    }

    const captureEnv =
      capture && captureLibrary
        ? emulatorCaptureEnv({ ...capture, library: captureLibrary }, serial)
        : null;
    if (capture && captureEnv) {
      // A log from an earlier emulator on this serial would give a stale reason.
      await rm(emulatorCaptureLogPath(capture.socketDirectory, serial), { force: true }).catch(
        () => {},
      );
    }
    const preBootErrors = [...errorList(seedError), ...errorList(captureError)];
    const extraArgs = [
      ...(seedError === null ? cameraFeeds.launchArgs(serial) : []),
      ...(capture ? emulatorCaptureArgs(capture.platform) : []),
    ];
    const bootedResult = await bootAndroidEmulator({
      name: avdName,
      port: allocated.value,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      ...(captureEnv ? { env: captureEnv } : {}),
    });
    const booted = bootedResult.value;
    if (bootedResult.error || !booted) {
      return {
        ok: false,
        error: `Failed to spawn emulator for ${avdName}`,
        errors: [...preBootErrors, ...errorList(toSerializableError(bootedResult.error))],
      };
    }

    spawnedExit = booted.exited;
    const abort = new AbortController();
    const outcome = await Promise.race([
      waitForAdbOnline(
        booted.serial,
        Math.max(1, BOOT_READY_TIMEOUT_MS - (Date.now() - bootStartedAt)),
        { signal: abort.signal },
      ).then((online) => ({ kind: "wait" as const, online })),
      booted.exited.then((exit) => ({ kind: "exited" as const, exit })),
    ]);
    abort.abort();

    if (outcome.kind === "exited") {
      const ended =
        outcome.exit.code != null
          ? `exited with code ${outcome.exit.code}`
          : outcome.exit.signal
            ? `was killed by ${outcome.exit.signal}`
            : "exited";
      return {
        ok: false,
        id: booted.serial,
        serial: booted.serial,
        error:
          `The emulator process for "${avdName}" ${ended} before coming online.\n\n` +
          `For details, try running it manually:\n${booted.command}`,
        errors: [...preBootErrors, ...errorList(toSerializableError(outcome.exit.error))],
      };
    }

    if (outcome.online.error) {
      return {
        ok: false,
        id: booted.serial,
        serial: booted.serial,
        error: `Failed while waiting for ${avdName} to come online`,
        errors: [...preBootErrors, ...errorList(toSerializableError(outcome.online.error))],
      };
    }

    const runningAvd = outcome.online.value;
    if (runningAvd !== null && runningAvd !== avdName) {
      // Another emulator already held this console port, so the process we
      // spawned can never become this serial; left alone it lingers, holding
      // the AVD and its memory. Stop it by our own PID: the serial, and so
      // `adb emu kill`, belongs to the other emulator.
      const stopError = stopSpawnedEmulator(avdName, booted.pid);
      return {
        ok: false,
        error:
          `"${runningAvd}" is already running on ${booted.serial}, so "${avdName}" could not ` +
          `start on that port. ` +
          (stopError === null
            ? "The new emulator was told to stop; boot it again once it has exited."
            : "The new emulator could not be stopped; stop it before booting again."),
        errors: [...preBootErrors, ...errorList(stopError)],
      };
    }

    return runningAvd !== null
      ? { ok: true, id: booted.serial, serial: booted.serial, errors: preBootErrors }
      : {
          ok: false,
          id: booted.serial,
          serial: booted.serial,
          error: "Timed out waiting for the emulator to come online",
          errors: preBootErrors,
        };
  } finally {
    if (spawnedExit) void spawnedExit.then(allocated.release, allocated.release);
    else allocated.release();
  }
}

/**
 * Send SIGTERM to an emulator this Hub spawned. Returns `null` once the signal
 * is sent or the process has already exited (`ESRCH`), and an error otherwise.
 */
function stopSpawnedEmulator(avdName: string, pid: number | null): SerializableError | null {
  const failed = (error: unknown) =>
    toSerializableError({ message: `Failed to stop the emulator spawned for ${avdName}`, error });
  if (pid === null) return failed(new Error("The emulator process has no PID"));
  try {
    process.kill(pid, "SIGTERM");
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
    return failed(error);
  }
}
