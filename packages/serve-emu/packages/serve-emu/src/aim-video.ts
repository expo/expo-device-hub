import { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { getDeviceSize, getDisplayRotation } from "./adb.ts";
import { SocketControlWriter, type ControlInputQueue } from "./control-input-queue.ts";
import { resetVideoPacket } from "./input.ts";
import { createScrcpyDisplayControls } from "./scrcpy-display-input.ts";
import {
  FramedReader,
  parseVideoPreamble,
  readFrame,
  startScrcpyControl,
  type ScrcpyControlSession,
  type ScrcpySession,
  type StartOpts,
} from "./scrcpy.ts";
import { procExitDetail } from "./session-status.ts";
import type { EmuSession, StreamFailure } from "./stream-session.ts";

export type AimVideoSession = Omit<ScrcpyControlSession, "transport"> &
  Pick<ScrcpySession, "meta" | "readFrame"> & {
    transport: "aim";
    controls: ControlInputQueue;
    startupSignal: AbortSignal;
    onControlFailure: EmuSession["onFatal"];
  };

export type AimVideoDependencies = {
  getDeviceSize?: typeof getDeviceSize;
  startScrcpyControl?: typeof startScrcpyControl;
};

// @ref LLP 0008#aim-compositor-video — the subscription selects capture settings before v4 video
export async function subscribeAimVideo(socketPath: string, options: StartOpts) {
  const video = new Socket();
  const reader = new FramedReader(video);
  const deadline = AbortSignal.timeout(10_000);
  const handshake = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const cancelled = Promise.withResolvers<never>();
  const cancel = () =>
    cancelled.reject(
      handshake.reason === deadline.reason
        ? new Error("Timed out waiting for the AIM video preamble", { cause: deadline.reason })
        : handshake.reason,
    );
  try {
    handshake.throwIfAborted();
    handshake.addEventListener("abort", cancel, { once: true });
    video.connect(socketPath);
    const subscription = Buffer.alloc(20);
    subscription.write("AIMV");
    subscription.writeUInt32BE(1, 4);
    subscription.writeUInt32BE(options.maxSize ?? 0, 8);
    subscription.writeUInt32BE(options.maxFps ?? 0, 12);
    subscription.writeUInt32BE(options.bitRate ?? 0, 16);
    video.write(subscription);
    const header = await Promise.race([reader.read(81, "header"), cancelled.promise]);
    const { deviceName, codecName, width, height, protocol, extra } = parseVideoPreamble(header);
    if (header[0] !== 0 || codecName !== "h264" || protocol !== 4 || extra.length !== 0) {
      throw new Error("Invalid AIM video preamble, expected scrcpy v4 H.264");
    }
    const requests = new SocketControlWriter(video);
    return {
      meta: { deviceName, codecId: codecName, width, height },
      readFrame: () => readFrame(reader, protocol),
      resetVideo: (signal: AbortSignal) => requests.write(resetVideoPacket(), signal),
      close() {
        requests.close(new Error("AIM video session closed"));
        video.destroy();
      },
    };
  } catch (error) {
    video.destroy();
    throw error;
  } finally {
    handshake.removeEventListener("abort", cancel);
  }
}

// @ref LLP 0008#aim-compositor-video — the compositor can outlive the input transport
function watchAimControl(control: ScrcpyControlSession, callerSignal: AbortSignal | undefined) {
  const { proc, controlSocket } = control;
  const failed = new AbortController();
  let failure: StreamFailure | undefined;
  const fail = (detail: StreamFailure, cause?: Error) => {
    if (failure || callerSignal?.aborted) return;
    failure = detail;
    failed.abort(new Error(detail.message, { cause }));
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    const { reason, ...detail } = procExitDetail(code, signal, control.stderrTail?.());
    fail({ message: reason, ...detail });
  };
  const onError = (error: Error) =>
    fail(
      { message: `scrcpy control socket error: ${error.message}`, code: "control-socket-error" },
      error,
    );
  const onClose = () =>
    fail({ message: "scrcpy control socket closed", code: "control-socket-closed" });

  proc.on("exit", onExit);
  controlSocket.on("error", onError);
  controlSocket.on("close", onClose);
  if (proc.exitCode !== null || proc.signalCode !== null) {
    onExit(proc.exitCode, proc.signalCode);
  } else if (controlSocket.errored instanceof Error) {
    onError(controlSocket.errored);
  } else if (controlSocket.destroyed || controlSocket.readableEnded || !controlSocket.writable) {
    onClose();
  }
  return {
    signal: failed.signal,
    onFailure(listener: (failure: StreamFailure) => void) {
      if (failure) {
        listener(failure);
        return () => {};
      }
      const notify = () => {
        if (failure) listener(failure);
      };
      failed.signal.addEventListener("abort", notify, { once: true });
      return () => failed.signal.removeEventListener("abort", notify);
    },
    stop() {
      proc.off("exit", onExit);
      controlSocket.off("error", onError);
      controlSocket.off("close", onClose);
    },
  };
}

export async function openAimVideo(
  options: StartOpts,
  socketPath: string,
  dependencies: AimVideoDependencies = {},
): Promise<AimVideoSession> {
  const panel = await (dependencies.getDeviceSize ?? getDeviceSize)(options.serial);
  const control = await (dependencies.startScrcpyControl ?? startScrcpyControl)(options);
  const watcher = watchAimControl(control, options.signal);
  const startupSignal = options.signal
    ? AbortSignal.any([options.signal, watcher.signal])
    : watcher.signal;
  const closeControl = async () => {
    try {
      await control.close();
    } finally {
      watcher.stop();
    }
  };
  let subscription: Awaited<ReturnType<typeof subscribeAimVideo>> | undefined;
  try {
    startupSignal.throwIfAborted();
    subscription = await subscribeAimVideo(socketPath, {
      ...options,
      signal: startupSignal,
    });
    startupSignal.throwIfAborted();
    const video = subscription;
    const controls = createScrcpyDisplayControls(control, {
      panelSize: () => panel,
      frameRotation: () => 0,
      displayRotation: (signal) =>
        getDisplayRotation(options.serial, undefined, { signal, lane: "interactive" }),
      sleep: (ms, signal) => sleep(ms, undefined, { signal }),
      resetVideo: video.resetVideo,
    });
    return {
      ...control,
      transport: "aim",
      meta: video.meta,
      controls,
      startupSignal,
      onControlFailure: watcher.onFailure,
      readFrame: video.readFrame,
      close() {
        controls.close(new Error("AIM video session closed"));
        video.close();
        return closeControl();
      },
    };
  } catch (error) {
    subscription?.close();
    try {
      await closeControl();
    } catch (cleanupError) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AggregateError([error, cleanupError], message, { cause: error });
    }
    throw error;
  }
}
