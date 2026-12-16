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

export type AimVideoSession = Omit<ScrcpyControlSession, "transport"> &
  Pick<ScrcpySession, "meta" | "readFrame"> & {
    transport: "aim";
    controls: ControlInputQueue;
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

export async function openAimVideo(
  options: StartOpts,
  socketPath: string,
  dependencies: AimVideoDependencies = {},
): Promise<AimVideoSession> {
  const panel = await (dependencies.getDeviceSize ?? getDeviceSize)(options.serial);
  const control = await (dependencies.startScrcpyControl ?? startScrcpyControl)(options);
  try {
    const video = await subscribeAimVideo(socketPath, options);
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
      readFrame: video.readFrame,
      close() {
        controls.close(new Error("AIM video session closed"));
        video.close();
        return control.close();
      },
    };
  } catch (error) {
    await control.close();
    throw error;
  }
}
