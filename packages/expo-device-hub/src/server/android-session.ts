import { randomUUID } from "node:crypto";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { createRouter } from "../../vendor/serve-emu/dist/middleware.js";
import { listAndroidEmulators } from "./devices";
import type { StandaloneServeEmuOptions } from "./serve-emu-options";

type RecordingRouter = Pick<
  ReturnType<typeof createRouter>,
  "startScreenRecording" | "finishScreenRecording" | "stopAll"
>;
type RecordingLimits = Pick<
  Parameters<RecordingRouter["startScreenRecording"]>[0],
  "maxFileBytes" | "maxDurationMs" | "minFreeBytes" | "encoding"
>;

export type RecordingStart = { started: true } | { started: false; reason: string };
export type RecordingFinish = { recorded: true } | { recorded: false; reason: string };

const isSocket = (path: string): Promise<boolean> =>
  stat(path).then(
    (stats) => stats.isSocket(),
    () => false,
  );

/** Owns one Android host lifetime; the router owns its canonical capture and muxer. */
export class AndroidSession {
  private startTask: Promise<RecordingStart> | null = null;
  private directory: string | null = null;
  private finishTask: Promise<RecordingFinish> | null = null;
  private shutdownTask: Promise<void> | null = null;

  constructor(
    private readonly router: RecordingRouter,
    private readonly listEmulators: typeof listAndroidEmulators = listAndroidEmulators,
    private readonly aimVideo?: StandaloneServeEmuOptions["aimVideo"],
  ) {}

  async startRecording(directory: string, limits: RecordingLimits = {}): Promise<RecordingStart> {
    if (this.startTask || this.finishTask) {
      throw new Error("Android recording must start once, before session finalization.");
    }
    this.startTask = this.startRecordingAsync(directory, limits);
    return await this.startTask;
  }

  private async startRecordingAsync(
    directory: string,
    limits: RecordingLimits,
  ): Promise<RecordingStart> {
    this.directory = directory;
    await mkdir(directory, { recursive: true });
    // Never reuse a previous session's result list.
    await writeFile(join(directory, "recordings.json"), "[]", { flag: "wx" });
    const { devices, error } = await this.listEmulators();
    const aim = this.aimVideo;
    // @ref LLP 0023#aim-recording-target — discovery lists AIM as physical, so require its socket binding
    const booted = devices.filter(
      (device) => device.booted && (!device.physical || device.id === aim?.serial),
    );
    const device = booted[0];
    // Recording is best effort. The session must still start, so the empty list stays for the uploader.
    const skipped = (reason: string): RecordingStart => ({
      started: false,
      reason: `${reason}${error ? ` ${error.message}` : ""}`,
    });
    if (booted.length !== 1 || !device) {
      return skipped(
        aim
          ? `Expected one booted AIM recording target, found ${booted.length}.`
          : `Android recording requires exactly one booted emulator; found ${booted.length}.`,
      );
    }
    if (aim) {
      // The router streams the compositor socket for the bound serial only. Another device would record another source.
      if (device.id !== aim.serial) {
        return skipped("The AIM video socket is bound to another serial.");
      }
      if (!(await isSocket(aim.socketPath))) {
        return skipped("The AIM video socket is unavailable.");
      }
    }
    try {
      await this.router.startScreenRecording({
        ...limits,
        directory: join(directory, randomUUID()),
        udid: device.id,
        deviceName: device.name,
        runtimeDisplayName: device.version,
      });
    } catch (cause) {
      // A stale or busy AIM socket can fail after stat. Keep the Hub available for a later viewer.
      if (!aim) throw cause;
      return skipped(
        `AIM recording could not start. ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    return { started: true };
  }

  finishRecording(): Promise<RecordingFinish> {
    return (this.finishTask ??= (async () => {
      const start = await this.startTask;
      if (!start) return { recorded: false, reason: "Android recording was not requested." };
      if (!start.started) return { recorded: false, reason: start.reason };
      const recording = await this.router.finishScreenRecording();
      if (!recording || !this.directory) {
        return { recorded: false, reason: "Android recording produced no result." };
      }
      const resultPath = join(this.directory, "recordings.json");
      await writeFile(`${resultPath}.partial`, JSON.stringify([recording]));
      await rename(`${resultPath}.partial`, resultPath);
      return { recorded: true };
    })());
  }

  shutdown(): Promise<void> {
    return (this.shutdownTask ??= (async () => {
      try {
        await this.finishRecording();
      } finally {
        await this.router.stopAll();
      }
    })());
  }
}
