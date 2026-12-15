import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer, type Socket } from "node:net";
import { subscribeAimVideo, type AimVideoSession } from "../../src/aim-video.ts";
import { ControlInputQueue } from "../../src/control-input-queue.ts";
import type { CreateAppDependencies } from "../../src/middleware.ts";
import { FramedReader } from "../../src/scrcpy.ts";
import { prepareDecodableScrcpySession } from "../../src/stream-session.ts";

export const AIM_FIXTURE_SIZE = { width: 128, height: 96 };
const CONFIG_FLAG = 1n << 62n;
const KEY_FLAG = 1n << 61n;

function nalUnits(annexB: Buffer): Buffer[] {
  const starts: { prefix: number; payload: number }[] = [];
  for (let i = 0; i + 2 < annexB.length; i++) {
    if (annexB[i] !== 0 || annexB[i + 1] !== 0 || annexB[i + 2] !== 1) continue;
    starts.push({ prefix: i > 0 && annexB[i - 1] === 0 ? i - 1 : i, payload: i + 3 });
    i += 2;
  }
  return starts.map(({ payload }, index) =>
    annexB.subarray(payload, starts[index + 1]?.prefix ?? annexB.length),
  );
}

function packet(flags: bigint, ptsUs: bigint, nals: readonly Buffer[]): Buffer {
  const data = Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal]));
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(flags | ptsUs);
  header.writeUInt32BE(data.length, 8);
  return Buffer.concat([header, data]);
}

/**
 * Moving video that ffmpeg encodes, as the scrcpy v4 packets of an AIM producer: SPS and PPS in a
 * config packet before each key frame, then one packet for each frame. The timestamps start at
 * `firstPtsUs`, as on a host clock that did not start with the subscription.
 */
export function encodeAimVideoPackets({
  frames = 20,
  fps = 10,
  firstPtsUs = 86_400_000_000n,
} = {}): Buffer {
  const annexB = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc=s=${AIM_FIXTURE_SIZE.width}x${AIM_FIXTURE_SIZE.height}:r=${fps}`,
    "-frames:v",
    String(frames),
    "-c:v",
    "libx264",
    "-profile:v",
    "baseline",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(fps),
    "-f",
    "h264",
    "pipe:1",
  ]);
  const packets: Buffer[] = [];
  let config: Buffer[] = [];
  let prefix: Buffer[] = [];
  let frame = 0n;
  for (const nal of nalUnits(annexB)) {
    const type = nal[0]! & 0x1f;
    if (type === 7 || type === 8) config.push(nal);
    else if (type !== 1 && type !== 5) prefix.push(nal);
    else {
      if (config.length) packets.push(packet(CONFIG_FLAG, 0n, config));
      const ptsUs = firstPtsUs + (frame++ * 1_000_000n) / BigInt(fps);
      packets.push(packet(type === 5 ? KEY_FLAG : 0n, ptsUs, [...prefix, nal]));
      config = [];
      prefix = [];
    }
  }
  if (Number(frame) !== frames) throw new Error(`ffmpeg encoded ${frame} of ${frames} frames`);
  return Buffer.concat(packets);
}

/**
 * A producer on a Unix socket that answers each `AIMV` subscription with the preamble and
 * `video`, then sends nothing more, as a compositor does for a screen that stays the same.
 */
export async function startAimProducer(socketPath: string, video: Buffer) {
  const subscriptions: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    void new FramedReader(socket).read(20, "header").then(
      (subscription) => {
        subscriptions.push(subscription);
        const preamble = Buffer.alloc(81);
        preamble.write("Example display", 1);
        preamble.write("h264", 65);
        preamble.writeUInt32BE(0x80000000, 69);
        preamble.writeUInt32BE(AIM_FIXTURE_SIZE.width, 73);
        preamble.writeUInt32BE(AIM_FIXTURE_SIZE.height, 77);
        socket.write(Buffer.concat([preamble, video]));
      },
      () => socket.destroy(),
    );
  });
  server.listen(socketPath);
  await once(server, "listening");
  return {
    /** The 20 bytes of each subscription, in the order in which they arrived. */
    subscriptions,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/**
 * `startSession` for `createApp`: the AIM subscription of `openAimVideo`, with a control
 * transport that needs no device. So a test runs the app's capture reader on a producer socket.
 */
export const startAimSessionWithoutDevice: NonNullable<
  CreateAppDependencies["startSession"]
> = async (options) => {
  if (options.mode !== "aim" || options.aimVideo?.serial !== options.serial) {
    throw new Error(`no AIM video socket is bound to ${options.serial}`);
  }
  const video = await subscribeAimVideo(options.aimVideo.socketPath, options);
  const controlSocket = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    write: () => true,
  });
  const raw = {
    transport: "aim",
    serial: options.serial,
    scid: "00000001",
    localPort: 0,
    proc: new EventEmitter(),
    controlSocket,
    meta: video.meta,
    readFrame: video.readFrame,
    controls: new ControlInputQueue({ socket: controlSocket as never }),
    close: async () => video.close(),
  } as unknown as AimVideoSession;
  return prepareDecodableScrcpySession(raw, options.signal);
};
