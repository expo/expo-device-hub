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

export type AimVideoSession = Omit<ScrcpyControlSession, "transport"> &
  Pick<ScrcpySession, "meta" | "readFrame"> & {
    transport: "aim";
    controls: ControlInputQueue;
    startupSignal: AbortSignal;
    stopStartupWatch(): void;
  };

export type AimVideoDependencies = {
  getDeviceSize?: typeof getDeviceSize;
  startScrcpyControl?: typeof startScrcpyControl;
};

// @ref LLP 0008#aim-compositor-video — the subscription selects capture settings before v4 video
export async function subscribeAimVideo(socketPath: string, options: StartOpts) {
  const video = new Socket();
  const reader = new FramedReader(video);
  const handshake = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(10_000),
  ]);
  const cancel = () =>
    video.destroy(new Error("AIM video handshake cancelled", { cause: handshake.reason }));
  handshake.addEventListener("abort", cancel, { once: true });
  try {
    handshake.throwIfAborted();
    video.connect(socketPath);
    const subscription = Buffer.alloc(20);
    subscription.write("AIMV");
    subscription.writeUInt32BE(1, 4);
    subscription.writeUInt32BE(options.maxSize ?? 0, 8);
    subscription.writeUInt32BE(options.maxFps ?? 0, 12);
    subscription.writeUInt32BE(options.bitRate ?? 0, 16);
    video.write(subscription);
    const header = await reader.read(81, "header");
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
function watchAimStartup(control: ScrcpyControlSession) {
  const { proc, controlSocket } = control;
  const failed = new AbortController();
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    const { reason } = procExitDetail(code, signal, control.stderrTail?.());
    failed.abort(new Error(reason));
  };
  const onError = (cause: Error) =>
    failed.abort(new Error(`scrcpy control socket error: ${cause.message}`, { cause }));
  const onClose = () => failed.abort(new Error("scrcpy control socket closed"));

  proc.on("exit", onExit);
  controlSocket.on("error", onError);
  controlSocket.on("end", onClose);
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
    stop() {
      proc.off("exit", onExit);
      controlSocket.off("error", onError);
      controlSocket.off("end", onClose);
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
  const watcher = watchAimStartup(control);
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
      stopStartupWatch: watcher.stop,
      readFrame: video.readFrame,
      close() {
        controls.close(new Error("AIM video session closed"));
        video.close();
        return closeControl();
      },
    };
  } catch (error) {
    // The video reader wraps cancellation as a socket error. Keep the control
    // failure that triggered it, before closing control can emit another event.
    const cause =
      startupSignal.aborted && startupSignal.reason === watcher.signal.reason
        ? watcher.signal.reason
        : error;
    subscription?.close();
    try {
      await closeControl();
    } catch (cleanupError) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new AggregateError([cause, cleanupError], message, { cause });
    }
    throw cause;
  }
}
