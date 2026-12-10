import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { link, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureRecordingCanvas,
  captureRecordingEncoding,
  displayRefreshRate,
  startCaptureRecordingSource,
  type CaptureRecordingSourceOptions,
} from "../src/capture-recording-source.ts";
import type { FoldableDisplays } from "../src/fold.ts";
import { GPU_RECORD, recordingSocketPath } from "../src/gpu-packet.ts";
import {
  GpuCaptureBusyError,
  GpuCaptureEncoderError,
  GpuCaptureUnavailableError,
} from "../src/gpu-session.ts";
import { ScreenRecording } from "../src/screen-recording.ts";

const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x20]);
const pps = Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x3c]);
const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]);
const delta = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x10]);
const keyFrame = Buffer.concat([sps, pps, idr]);

const PIXEL_9_PRO_FOLD: FoldableDisplays = {
  inner: { width: 2076, height: 2152 },
  outer: { width: 1080, height: 2424 },
  closedHinge: { min: 0, max: 30 },
};

function record(
  flags: number,
  data: Buffer,
  pts: bigint,
  width: number,
  height: number,
  fps = 60,
): Buffer {
  const header = Buffer.alloc(32);
  header.write("GPC1");
  header.writeUInt32BE(data.length, 4);
  header.writeBigUInt64BE(pts, 8);
  header.writeUInt32BE(flags, 16);
  header.writeUInt32BE(width, 20);
  header.writeUInt32BE(height, 24);
  header.writeUInt32BE(fps, 28);
  return Buffer.concat([header, data]);
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const hello = (details: Record<string, unknown>, width = 1080, height = 2424) =>
  record(GPU_RECORD.hello, json(details), 0n, width, height);
const configured = (
  canvas: { width: number; height: number },
  contentRect: { x: number; y: number; width: number; height: number },
  fromPts: number,
) =>
  record(
    GPU_RECORD.configured,
    json({
      role: "recording",
      framePath: "gpu",
      encoder: "h264.rtvc",
      rotation: 0,
      contentRect,
      fromPts,
    }),
    0n,
    canvas.width,
    canvas.height,
  );

/** A capture agent on a Unix socket that records each connection's commands. */
async function fakeAgent(root: string) {
  const socketPath = join(root, "emulator-5554.sock");
  const peers: Socket[] = [];
  const commands: Buffer[][] = [];
  let onConnect = (_socket: Socket, _index: number) => {};
  const commandWaiters: Array<() => void> = [];
  const server: Server = createServer((socket) => {
    const index = peers.length;
    peers.push(socket);
    commands.push([]);
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      for (;;) {
        const size = { 0x4b: 1, 0x52: 5, 0x55: 5, 0x43: 9, 0x53: 13 }[pending[0] ?? 0] ?? 0;
        if (!size || pending.length < size) break;
        commands[index]!.push(Buffer.from(pending.subarray(0, size)));
        pending = pending.subarray(size);
      }
      for (const waiter of commandWaiters.splice(0)) waiter();
    });
    onConnect(socket, index);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await link(socketPath, recordingSocketPath(socketPath));
  return {
    socketPath,
    peers,
    commands,
    onConnect(handler: typeof onConnect) {
      onConnect = handler;
    },
    /** Waits until connection `index` sent `count` commands. */
    async commandsOf(index: number, count: number) {
      while ((commands[index]?.length ?? 0) < count)
        await new Promise<void>((resolve) => commandWaiters.push(resolve));
      return commands[index]!;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const peer of peers) peer.destroy();
        server.close(() => resolve());
      }),
  };
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(options: { finish?(): Promise<void>; realWriter?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "capture-recording-"));
  roots.push(root);
  const agent = await fakeAgent(root);
  // The host clock is 9 s ahead of the agent's clock.
  let nowUs = 10_000_000n;
  const samples: Array<{ isKey: boolean; timestamp: number }> = [];
  const recorder = await ScreenRecording.create({
    directory: join(root, "session"),
    udid: "emulator-5554",
    deviceName: "Pixel",
    runtimeDisplayName: "Android 37",
    clock: { monotonicUs: () => nowUs, epochMs: () => 1_700_000_000_000 },
    createWriter: options.realWriter
      ? undefined
      : async ({ path }) => {
          await writeFile(path, "test-writer");
          return {
            add: async (sample) => {
              samples.push({ isKey: sample.isKey, timestamp: sample.timestamp });
            },
            finish: async () => {
              await options.finish?.();
            },
            cancel: async () => {},
          };
        },
  });
  const manifest = async () =>
    JSON.parse(await readFile(join(root, "session", "session.json"), "utf8"));
  const start = (overrides: Partial<CaptureRecordingSourceOptions> = {}) =>
    startCaptureRecordingSource({
      serial: "emulator-5554",
      socketPath: agent.socketPath,
      recorder,
      encoding: { maxSize: 0, fps: 60, bitRate: 8_000_000 },
      displays: null,
      deviceOnline: async () => true,
      log: () => {},
      ...overrides,
    });
  return {
    root,
    agent,
    recorder,
    samples,
    manifest,
    start,
    advance(us: bigint) {
      nowUs += us;
    },
  };
}

const until = async (condition: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("capture recording source", () => {
  test("closing during a reconnect destroys the pending socket before it claims a role", async () => {
    const { agent, start, recorder } = await setup();
    agent.onConnect((socket, index) => {
      if (index === 0) socket.write(hello({ protocol: 3, clockUs: 1_000_000 }));
    });
    const source = await start();
    try {
      // Only an accepted recording connects again; a close before acceptance is a refusal.
      agent.peers[0]!.write(
        configured({ width: 1080, height: 2424 }, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000),
      );
      await source.accepted;
      agent.peers[0]!.destroy();
      await until(() => agent.peers.length === 2);
      source.close();
      await until(() => agent.peers[1]!.destroyed, 100);
      expect(agent.commands[1]).toEqual([]);
    } finally {
      source.close();
      await agent.close();
      await recorder.finish().catch(() => {});
    }
  });

  test("recording fallback leaves a legacy agent's current consumer attached", async () => {
    const { agent, start, recorder } = await setup();
    await unlink(recordingSocketPath(agent.socketPath));
    // Legacy agents have only the primary socket and replace an owner at accept.
    const { createConnection } = await import("node:net");
    agent.onConnect((socket) => socket.write(hello({ protocol: 2 })));
    const owner = createConnection(agent.socketPath);
    await until(() => agent.peers.length === 1);
    try {
      await expect(start()).rejects.toBeInstanceOf(GpuCaptureUnavailableError);
      expect(agent.peers.length).toBe(1);
      expect(owner.destroyed).toBe(false);
    } finally {
      owner.destroy();
      await agent.close();
      await recorder.finish().catch(() => {});
    }
  });

  test("a colliding recording socket is not mistaken for this agent", async () => {
    const { agent, start, recorder } = await setup();
    const path = recordingSocketPath(agent.socketPath);
    await unlink(path);
    let connections = 0;
    const unrelated = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => unrelated.listen(path, resolve));
    try {
      await expect(start()).rejects.toBeInstanceOf(GpuCaptureUnavailableError);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => unrelated.close(() => resolve()));
      await agent.close();
      await recorder.finish().catch(() => {});
    }
  });

  for (const event of ["replacement", "invalid packet", "failed reconnect"] as const) {
    test(`a late ${event} cannot fail a recording that is finalizing`, async () => {
      let finishingWriter!: () => void;
      const writerEntered = new Promise<void>((resolve) => {
        finishingWriter = resolve;
      });
      let releaseWriter!: () => void;
      const writerGate = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      const { agent, start, recorder, manifest, advance } = await setup({
        finish: async () => {
          finishingWriter();
          await writerGate;
        },
      });
      agent.onConnect((socket, index) => {
        if (index === 0) socket.write(hello({ protocol: 3, clockUs: 1_000_000 }));
      });
      const source = await start();
      agent.peers[0]!.write(
        Buffer.concat([
          configured(
            { width: 1080, height: 2424 },
            { x: 0, y: 0, width: 1080, height: 2424 },
            1_000_100,
          ),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
        ]),
      );
      await recorder.ready;
      advance(1_000_000n);
      if (event === "failed reconnect") {
        agent.peers[0]!.destroy();
        await until(() => agent.peers.length === 2);
      }
      const finishing = recorder.finish();
      // Attach the rejection handler before the injected event, including on the old code.
      const outcome = finishing.then(
        () => "complete",
        (error: Error) => error.message,
      );
      await writerEntered;
      const peer = agent.peers[event === "failed reconnect" ? 1 : 0]!;
      try {
        peer.write(
          event === "replacement"
            ? record(GPU_RECORD.replaced, Buffer.alloc(0), 0n, 0, 0)
            : event === "failed reconnect"
              ? hello({ protocol: 2 })
              : Buffer.alloc(32, 0xff),
        );
        await until(() => peer.destroyed);
        expect(recorder.snapshot().status).toBe("finalizing");
      } finally {
        releaseWriter();
        await outcome;
        source.close();
        await agent.close();
      }
      expect(await outcome).toBe("complete");
      expect(await manifest()).toMatchObject({
        status: "complete",
        recording: "recording.mp4",
        stopReason: "session-stop",
      });
    });
  }

  test("a reconnect without hello finishes the existing recording with device-ended", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket, index) => {
      if (index === 0) socket.write(hello({ protocol: 3, clockUs: 1_000_000 }));
    });
    const source = await start({ helloTimeoutMs: 30 });
    try {
      agent.peers[0]!.write(
        Buffer.concat([
          configured(
            { width: 1080, height: 2424 },
            { x: 0, y: 0, width: 1080, height: 2424 },
            1_000_100,
          ),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
        ]),
      );
      await recorder.ready;
      advance(1_000_000n);
      agent.peers[0]!.destroy();
      await until(() => !recorder.active && recorder.snapshot().status !== "finalizing");
      expect(recorder.snapshot().status).toBe("complete");
      expect(await manifest()).toMatchObject({
        stopReason: "device-ended",
        recording: "recording.mp4",
      });
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("takes the recording role with its canvas and its own settings", async () => {
    const { agent, start, recorder, samples } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start({ encoding: { maxSize: 0, fps: 90, bitRate: 6_000_000 } });
    try {
      const commands = await agent.commandsOf(0, 3);
      // U(recording), C(native canvas), S(no cap, the recording's rate and bit rate).
      expect(commands.map((command) => [...command])).toEqual([
        [0x55, 0, 0, 0, 1],
        [0x43, 0, 0, 0x04, 0x38, 0, 0, 0x09, 0x78],
        [0x53, 0, 0, 0, 0, 0, 0, 0, 90, 0, 0x5b, 0x8d, 0x80],
      ]);
      expect(source.canvas).toEqual({ width: 1080, height: 2424 });
      expect(recorder.snapshot().status).toBe("waiting");

      const canvas = { width: 1080, height: 2424 };
      recorder.observePose({ orientation: "portrait" });
      agent.peers[0]!.write(
        Buffer.concat([
          configured(canvas, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000_100),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
          record(GPU_RECORD.frame, delta, 1_016_767n, 1080, 2424),
          record(GPU_RECORD.frame, delta, 1_033_433n, 1080, 2424),
        ]),
      );
      await until(() => samples.length === 2);
      // Timestamps keep the agent's capture times; the first frame starts the file.
      expect(samples.map((sample) => [sample.isKey, sample.timestamp])).toEqual([
        [true, 0],
        [false, 0.016667],
      ]);
      expect(recorder.snapshot().status).toBe("recording");
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("records the device state of every part, on the host clock", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    const canvas = { width: 1080, height: 2424 };
    recorder.observePose({ orientation: "portrait" });
    agent.peers[0]!.write(
      Buffer.concat([
        configured(canvas, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000_100),
        record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
      ]),
    );
    await until(() => recorder.snapshot().status === "recording");
    // The UI turns 0.5 s later on the host clock; the agent's frame 0.6 s later shows it.
    advance(500_000n);
    recorder.observePose({ orientation: "landscape_left" });
    agent.peers[0]!.write(
      Buffer.concat([
        record(GPU_RECORD.frame, delta, 1_600_100n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 1_700_100n, 1080, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 3);
    advance(500_000n);
    await recorder.finish();
    source.close();
    await agent.close();
    const result = await manifest();
    expect(result.width).toBe(1080);
    expect(result.height).toBe(2424);
    expect(result.deviceStates).toEqual([
      {
        timeMs: 0,
        state: {
          width: 1080,
          height: 2424,
          contentRect: { x: 0, y: 0, width: 1080, height: 2424 },
          orientation: "portrait",
        },
      },
      {
        timeMs: 600,
        state: {
          width: 1080,
          height: 2424,
          contentRect: { x: 0, y: 0, width: 1080, height: 2424 },
          orientation: "landscape_left",
        },
      },
    ]);
  });

  test("a fold keeps the canvas and moves the picture", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 3, clockUs: 1_000_000 }, 2076, 2152)),
    );
    let screenChanges = 0;
    const source = await start({
      displays: PIXEL_9_PRO_FOLD,
      onScreenChange: () => screenChanges++,
    });
    const commands = await agent.commandsOf(0, 3);
    // The bounding box of both displays.
    expect([...commands[1]!]).toEqual([0x43, 0, 0, 0x08, 0x1c, 0, 0, 0x09, 0x78]);
    expect(source.canvas).toEqual({ width: 2076, height: 2424 });
    expect(recorder.followsFold).toBe(false); // Hello has not committed capture capabilities.
    const canvas = source.canvas;
    recorder.observePose({ hingeAngle: 180, orientation: "portrait" });
    agent.peers[0]!.write(
      Buffer.concat([
        configured(canvas, { x: 0, y: 136, width: 2076, height: 2152 }, 1_000_100),
        record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 2076, 2424),
      ]),
    );
    await until(() => recorder.snapshot().status === "recording");
    expect(recorder.followsFold).toBe(true);
    advance(1_000_000n);
    recorder.observePose({ hingeAngle: 0 });
    agent.peers[0]!.write(
      Buffer.concat([
        record(GPU_RECORD.resized, Buffer.alloc(0), 0n, 1080, 2424),
        configured(canvas, { x: 498, y: 0, width: 1080, height: 2424 }, 2_000_100),
        record(GPU_RECORD.keyFrame, keyFrame, 2_000_100n, 2076, 2424),
        record(GPU_RECORD.frame, delta, 2_016_767n, 2076, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 3);
    expect(screenChanges).toBe(1);
    advance(1_100_000n);
    await recorder.finish();
    source.close();
    await agent.close();
    const result = await manifest();
    expect(result.deviceStates).toEqual([
      {
        timeMs: 0,
        state: {
          width: 2076,
          height: 2152,
          screen: "inner",
          contentRect: { x: 0, y: 136, width: 2076, height: 2152 },
          hingeAngle: 180,
          orientation: "portrait",
        },
      },
      {
        timeMs: 1000,
        state: {
          width: 1080,
          height: 2424,
          screen: "outer",
          contentRect: { x: 498, y: 0, width: 1080, height: 2424 },
          hingeAngle: 0,
          orientation: "portrait",
        },
      },
    ]);
  });

  test("refuses an agent without the recording role or without an encoder", async () => {
    const { agent, start } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 2 })));
    await expect(start()).rejects.toBeInstanceOf(GpuCaptureUnavailableError);
    expect(agent.commands[0]).toEqual([]);
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 3, clockUs: 1, encoderError: "install x264" })),
    );
    await expect(start()).rejects.toBeInstanceOf(GpuCaptureEncoderError);
    await agent.close();
  });

  test("a rejected recording canvas reports the encoder's reason and leaves the recording to the stream", async () => {
    const { agent, start, recorder } = await setup();
    const message = "NVIDIA output width must be at least 146 pixels";
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    try {
      agent.peers[0]!.write(
        record(
          GPU_RECORD.configured,
          json({ encoderError: message }),
          0n,
          source.canvas.width,
          source.canvas.height,
        ),
      );
      // No frame reached the recorder, so the router records the stream's packets instead.
      await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureEncoderError);
      await expect(source.accepted).rejects.toThrow(message);
      expect(recorder.active).toBe(true);
      expect(recorder.snapshot().status).toBe("waiting");
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("preserves a source failure before validating success-only canvas metadata", async () => {
    const { agent, start, recorder } = await setup();
    const message = "NVIDIA frame capture failed: renderer CUDA registration failed";
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    try {
      // The agent may only know a safe fallback size when the first copy fails.
      // A sized error record is valid even when it cannot acknowledge this canvas.
      agent.peers[0]!.write(
        record(GPU_RECORD.configured, json({ encoderError: message }), 0n, 2, 2),
      );
      await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureEncoderError);
      await expect(source.accepted).rejects.toThrow(message);
      expect(recorder.active).toBe(true);
      expect(recorder.snapshot().status).toBe("waiting");
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("a delayed frame keeps its old geometry after the next fold is configured", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 3, clockUs: 1_000_000 }, 2076, 2152)),
    );
    const source = await start({ displays: PIXEL_9_PRO_FOLD });
    const canvas = source.canvas;
    try {
      agent.peers[0]!.write(
        Buffer.concat([
          configured(canvas, { x: 0, y: 136, width: 2076, height: 2152 }, 1_000_100),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 2076, 2424),
        ]),
      );
      await recorder.ready;
      agent.peers[0]!.write(
        Buffer.concat([
          record(GPU_RECORD.resized, Buffer.alloc(0), 0n, 1080, 2424),
          configured(canvas, { x: 498, y: 0, width: 1080, height: 2424 }, 2_000_100),
          // The asynchronous encoder delivers the old display's frame after the new config.
          record(GPU_RECORD.frame, delta, 1_500_100n, 2076, 2424),
          record(GPU_RECORD.keyFrame, keyFrame, 2_000_100n, 2076, 2424),
        ]),
      );
      await until(() => (recorder.snapshot() as { frames?: number }).frames === 3);
      advance(2_000_000n);
      await recorder.finish();
      expect((await manifest()).deviceStates).toEqual([
        {
          timeMs: 0,
          state: {
            width: 2076,
            height: 2152,
            screen: "inner",
            contentRect: { x: 0, y: 136, width: 2076, height: 2152 },
          },
        },
        {
          timeMs: 1000,
          state: {
            width: 1080,
            height: 2424,
            screen: "outer",
            contentRect: { x: 498, y: 0, width: 1080, height: 2424 },
          },
        },
      ]);
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("stops reconnecting after three retries within a minute", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket, index) =>
      socket.write(hello({ protocol: 3, clockUs: (index + 1) * 1_000_000 })),
    );
    const source = await start();
    try {
      agent.peers[0]!.write(
        Buffer.concat([
          configured(
            { width: 1080, height: 2424 },
            { x: 0, y: 0, width: 1080, height: 2424 },
            1_000_100,
          ),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
        ]),
      );
      await recorder.ready;
      advance(1_000_000n);
      for (let index = 0; index < 3; index++) {
        agent.peers[index]!.destroy();
        await agent.commandsOf(index + 1, 3);
        expect(recorder.active).toBe(true);
      }
      agent.peers[3]!.destroy();
      await until(() => recorder.snapshot().status === "complete");
      expect(agent.peers).toHaveLength(4);
      expect(recorder.snapshot()).toEqual({ status: "complete" });
      const saved = await recorder.finish();
      expect(await readFile(join(saved.directory, "recording.mp4"), "utf8")).toBe("test-writer");
      expect(await manifest()).toMatchObject({
        status: "complete",
        stopReason: "capture-interrupted",
        recording: "recording.mp4",
        frames: 1,
      });
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("refuses a socket that nothing answers", async () => {
    const { start, root } = await setup();
    await expect(start({ socketPath: join(root, "missing.sock") })).rejects.toBeInstanceOf(
      GpuCaptureUnavailableError,
    );
  });

  test("finishes at once with device-ended when the agent is gone", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    await start();
    agent.peers[0]!.write(
      Buffer.concat([
        configured({ width: 1080, height: 2424 }, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000),
        record(GPU_RECORD.keyFrame, keyFrame, 1_000n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 17_667n, 1080, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
    advance(2_000_000n);
    // The emulator exits: its agent removes the socket, and the connection closes.
    await agent.close();
    await unlink(agent.socketPath).catch(() => {});
    await until(() => recorder.snapshot().status === "complete");
    const result = await manifest();
    expect(result.status).toBe("complete");
    expect(result.stopReason).toBe("device-ended");
    expect(result.recording).toBe("recording.mp4");
    // A later stop request publishes the same recording.
    expect((await recorder.finish()).udid).toBe("emulator-5554");
  });

  test("finishes with device-ended when adb no longer lists the device", async () => {
    const { agent, start, recorder, manifest } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    let online = true;
    let connections = 0;
    agent.onConnect((socket) => {
      connections++;
      socket.write(hello({ protocol: 3, clockUs: 1_000_000 }));
    });
    await start({ deviceOnline: async () => online });
    agent.peers[0]!.write(
      Buffer.concat([
        configured({ width: 1080, height: 2424 }, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000),
        record(GPU_RECORD.keyFrame, keyFrame, 1_000n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 17_667n, 1080, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
    online = false;
    agent.peers[0]!.destroy();
    await until(() => recorder.snapshot().status === "complete");
    expect((await manifest()).stopReason).toBe("device-ended");
    expect(connections).toBe(1);
    await agent.close();
  });

  test("connects again when the agent drops the recording and the device still runs", async () => {
    const { agent, start, recorder, samples } = await setup();
    let clockUs = 1_000_000;
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs })));
    const source = await start();
    const canvas = { width: 1080, height: 2424 };
    const rect = { x: 0, y: 0, width: 1080, height: 2424 };
    agent.peers[0]!.write(
      Buffer.concat([
        configured(canvas, rect, 1_000_100),
        record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 1_016_767n, 1080, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
    clockUs = 3_000_000;
    agent.peers[0]!.destroy();
    const commands = await agent.commandsOf(1, 3);
    expect(commands.map((command) => command[0])).toEqual([0x55, 0x43, 0x53]);
    agent.peers[1]!.write(
      Buffer.concat([
        configured(canvas, rect, 3_000_100),
        record(GPU_RECORD.keyFrame, keyFrame, 3_000_100n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 3_016_767n, 1080, 2424),
      ]),
    );
    await until(() => samples.length === 3);
    expect(recorder.active).toBe(true);
    // The same agent's clock goes on, so the gap stays in the file.
    expect(samples.map((sample) => [sample.isKey, sample.timestamp])).toEqual([
      [true, 0],
      [false, 0.016667],
      [true, 2],
    ]);
    source.close();
    await agent.close();
  });

  test("a new agent on the same socket ends the device", async () => {
    const { agent, start, recorder, manifest } = await setup();
    let clockUs = 5_000_000;
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs })));
    await start();
    agent.peers[0]!.write(
      Buffer.concat([
        configured(
          { width: 1080, height: 2424 },
          { x: 0, y: 0, width: 1080, height: 2424 },
          5_000_100,
        ),
        record(GPU_RECORD.keyFrame, keyFrame, 5_000_100n, 1080, 2424),
        record(GPU_RECORD.frame, delta, 5_016_767n, 1080, 2424),
      ]),
    );
    await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
    // The emulator started again: its agent's clock starts over.
    clockUs = 2_000;
    agent.peers[0]!.destroy();
    await until(() => recorder.snapshot().status === "complete");
    expect((await manifest()).stopReason).toBe("device-ended");
    await agent.close();
  });

  test("another recording consumer finishes the footage captured so far", async () => {
    const { agent, start, recorder, manifest, advance } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    try {
      agent.peers[0]!.write(
        Buffer.concat([
          configured(
            { width: 1080, height: 2424 },
            { x: 0, y: 0, width: 1080, height: 2424 },
            1_000_100,
          ),
          record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
          record(GPU_RECORD.frame, delta, 1_016_767n, 1080, 2424),
        ]),
      );
      await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
      advance(1_000_000n);
      agent.peers[0]!.write(record(GPU_RECORD.replaced, Buffer.alloc(0), 0n, 0, 0));
      await until(() => recorder.snapshot().status === "complete");
      const saved = await recorder.finish();
      expect(await readFile(join(saved.directory, "recording.mp4"), "utf8")).toBe("test-writer");
      expect(await manifest()).toMatchObject({
        status: "complete",
        stopReason: "capture-interrupted",
        recording: "recording.mp4",
        frames: 2,
      });
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("a terminal frame-source error finalizes valid footage and keeps the reason", async () => {
    const { agent, start, recorder, manifest } = await setup();
    const message = "NVIDIA frame capture failed: renderer CUDA registration failed";
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    try {
      agent.peers[0]!.write(
        Buffer.concat([
          configured(source.canvas, { x: 0, y: 0, width: 1080, height: 2424 }, 1_000_100),
          record(
            GPU_RECORD.keyFrame,
            keyFrame,
            1_000_100n,
            source.canvas.width,
            source.canvas.height,
          ),
          record(GPU_RECORD.frame, delta, 1_016_767n, source.canvas.width, source.canvas.height),
        ]),
      );
      await until(() => (recorder.snapshot() as { frames?: number }).frames === 2);
      agent.peers[0]!.write(
        record(
          GPU_RECORD.configured,
          json({ encoderError: message, errorSource: "capture" }),
          0n,
          source.canvas.width,
          source.canvas.height,
        ),
      );
      await until(
        () => recorder.snapshot().status === "complete" || recorder.snapshot().status === "failed",
      );
      expect(recorder.snapshot().status).toBe("complete");
      const saved = await recorder.finish();
      expect(await readFile(join(saved.directory, "recording.mp4"), "utf8")).toBe("test-writer");
      expect(await manifest()).toMatchObject({
        status: "complete",
        frames: 2,
        stopReason: "capture-interrupted",
        interruptionReason: message,
        recording: "recording.mp4",
      });
    } finally {
      source.close();
      await agent.close();
    }
  });

  test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
    "a frame-source interruption produces a decodable MP4 through the real socket and writer",
    async () => {
      const encoded = execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=128x96:r=1",
        "-frames:v",
        "1",
        "-c:v",
        "libx264",
        "-profile:v",
        "baseline",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "h264",
        "pipe:1",
      ]);
      const { agent, start, recorder, manifest, advance } = await setup({ realWriter: true });
      const message = "NVIDIA frame capture failed: incompatible renderer texture";
      agent.onConnect((socket) =>
        socket.write(hello({ protocol: 3, clockUs: 1_000_000 }, 128, 96)),
      );
      const source = await start();
      try {
        agent.peers[0]!.write(
          Buffer.concat([
            configured(source.canvas, { x: 0, y: 0, width: 128, height: 96 }, 1_000_100),
            ...[1_000_100n, 1_100_100n, 1_200_100n].map((pts) =>
              record(GPU_RECORD.keyFrame, encoded, pts, 128, 96),
            ),
          ]),
        );
        await until(() => (recorder.snapshot() as { frames?: number }).frames === 3);
        advance(1_000_000n);
        agent.peers[0]!.write(
          record(
            GPU_RECORD.configured,
            json({ encoderError: message, errorSource: "capture" }),
            0n,
            128,
            96,
          ),
        );
        await until(
          () =>
            recorder.snapshot().status === "complete" || recorder.snapshot().status === "failed",
        );
        expect(recorder.snapshot().status).toBe("complete");
        const saved = await recorder.finish();
        const mp4 = join(saved.directory, "recording.mp4");
        const probe = JSON.parse(
          execFileSync(
            "ffprobe",
            [
              "-v",
              "error",
              "-count_frames",
              "-show_entries",
              "stream=codec_name,width,height,nb_read_frames",
              "-of",
              "json",
              mp4,
            ],
            { encoding: "utf8" },
          ),
        );
        expect(probe.streams[0]).toMatchObject({
          codec_name: "h264",
          width: 128,
          height: 96,
          nb_read_frames: "3",
        });
        execFileSync("ffmpeg", ["-v", "error", "-i", mp4, "-f", "null", "-"]);
        expect(await manifest()).toMatchObject({
          status: "complete",
          frames: 3,
          stopReason: "capture-interrupted",
          interruptionReason: message,
          recording: "recording.mp4",
        });
      } finally {
        source.close();
        await agent.close();
      }
    },
  );

  test("a frame-source error before any footage refuses capture and keeps fallback available", async () => {
    const { agent, start, recorder } = await setup();
    const message = "NVIDIA frame capture failed: incompatible renderer texture";
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    try {
      agent.peers[0]!.write(
        record(
          GPU_RECORD.configured,
          json({ encoderError: message, errorSource: "capture" }),
          0n,
          2,
          2,
        ),
      );
      await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureEncoderError);
      await expect(source.accepted).rejects.toThrow(message);
      expect(recorder.active).toBe(true);
      expect(recorder.snapshot().status).toBe("waiting");
    } finally {
      source.close();
      await agent.close();
    }
  });

  test("an interruption before a decodable frame cannot publish an empty recording", async () => {
    const { agent, start, recorder } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 3, clockUs: 1_000_000 })));
    const source = await start();
    agent.peers[0]!.write(
      configured(
        { width: 1080, height: 2424 },
        { x: 0, y: 0, width: 1080, height: 2424 },
        1_000_100,
      ),
    );
    await source.accepted;
    agent.peers[0]!.write(record(GPU_RECORD.replaced, Buffer.alloc(0), 0n, 0, 0));
    await until(() => recorder.snapshot().status === "failed");
    expect(recorder.snapshot()).toEqual({
      status: "failed",
      error: "Recording received no decodable frame.",
    });
    await expect(recorder.finish()).rejects.toThrow("no decodable frame");
    await agent.close();
  });

  test("a refused foldable recording leaves canvas and fold support to fallback", async () => {
    const { agent, start, recorder } = await setup();
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 4, clockUs: 1_000_000 }, 2076, 2152)),
    );
    const source = await start({ displays: PIXEL_9_PRO_FOLD });
    try {
      await agent.commandsOf(0, 3);
      agent.peers[0]!.end(record(GPU_RECORD.replaced, Buffer.alloc(0), 0n, 0, 0));
      await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureBusyError);
      expect(recorder.followsFold).toBe(false);
      const fallback = {
        canvas: { width: 1234, height: 1280 },
        displays: PIXEL_9_PRO_FOLD,
        maxSize: 1280,
      };
      expect(recorder.foldCanvas(fallback)).toBe(fallback);
    } finally {
      source.close();
      await agent.close();
      await recorder.finish().catch(() => {});
    }
  });

  test("an agent with every consumer slot in use refuses the recording without failing it", async () => {
    const { agent, start, recorder } = await setup();
    // Other Hubs hold every slot: the agent answers the settings with the refusal and closes.
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 4, clockUs: 1_000_000, maxConsumers: 4 })),
    );
    const source = await start();
    await agent.commandsOf(0, 3);
    agent.peers[0]!.end(record(GPU_RECORD.replaced, Buffer.alloc(0), 0n, 0, 0));
    await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureBusyError);
    // The router records the stream's packets instead, so the recording still waits.
    expect(recorder.active).toBe(true);
    expect(recorder.snapshot().status).toBe("waiting");
    await until(() => agent.peers[0]!.destroyed);
    expect(agent.peers).toHaveLength(1); // No reconnect after a refusal.
    await agent.close();
  });

  test("an agent that closes the recording before configuring it leaves it to the stream", async () => {
    const { agent, start, recorder } = await setup();
    // The agent takes the settings, then closes without a configured or replaced record.
    agent.onConnect((socket) =>
      socket.write(hello({ protocol: 4, clockUs: 1_000_000, maxConsumers: 4 })),
    );
    const source = await start();
    await agent.commandsOf(0, 3);
    agent.peers[0]!.destroy();
    await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureUnavailableError);
    // The router records the stream's packets instead, so the recording still waits.
    expect(recorder.active).toBe(true);
    expect(recorder.snapshot().status).toBe("waiting");
    expect(agent.peers).toHaveLength(1); // No reconnect before acceptance.
    await agent.close();
  });

  test("an agent that does not configure the recording in time leaves it to the stream", async () => {
    const { agent, start, recorder } = await setup();
    agent.onConnect((socket) => socket.write(hello({ protocol: 4, clockUs: 1_000_000 })));
    const source = await start({ acceptTimeoutMs: 30 });
    await expect(source.accepted).rejects.toBeInstanceOf(GpuCaptureUnavailableError);
    expect(recorder.active).toBe(true);
    await agent.close();
  });

  test("a configured record in the same chunk as hello accepts the recording", async () => {
    const { agent, start, recorder, samples } = await setup();
    agent.onConnect((socket) => {
      socket.write(hello({ protocol: 4, clockUs: 1_000_000 }));
      // The agent answers the settings at once; the source's own timer must not refuse later.
      socket.once("data", () =>
        socket.write(
          Buffer.concat([
            configured(
              { width: 1080, height: 2424 },
              { x: 0, y: 0, width: 1080, height: 2424 },
              1_000_100,
            ),
            record(GPU_RECORD.keyFrame, keyFrame, 1_000_100n, 1080, 2424),
            record(GPU_RECORD.frame, delta, 1_016_767n, 1080, 2424),
          ]),
        ),
      );
    });
    recorder.observePose({ orientation: "portrait" });
    const source = await start({ acceptTimeoutMs: 30 });
    await source.accepted;
    await until(() => samples.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(recorder.active).toBe(true);
    expect(agent.peers[0]!.destroyed).toBe(false);
    source.close();
    await agent.close();
  });
});

describe("capture recording defaults", () => {
  test("the frame rate is the display's refresh rate, capped at 120", () => {
    expect(displayRefreshRate("hw.lcd.width = 1080\nhw.lcd.vsync = 60\n")).toBe(60);
    expect(displayRefreshRate("hw.lcd.vsync = 90")).toBe(90);
    expect(displayRefreshRate("hw.lcd.vsync = 144")).toBe(120);
    expect(displayRefreshRate("hw.lcd.vsync = 0")).toBe(null);
    expect(displayRefreshRate("hw.lcd.width = 1080")).toBe(null);
    expect(displayRefreshRate(null)).toBe(null);
  });

  test("native size, the refresh rate and 8 Mbit/s unless the start asks otherwise", () => {
    expect(captureRecordingEncoding(undefined, "hw.lcd.vsync = 90")).toEqual({
      maxSize: 0,
      fps: 90,
      bitRate: 8_000_000,
    });
    expect(captureRecordingEncoding({}, null)).toEqual({
      maxSize: 0,
      fps: 60,
      bitRate: 8_000_000,
    });
    expect(
      captureRecordingEncoding({ maxSize: 1280, fps: 30, bitRate: 4_000_000 }, "hw.lcd.vsync = 90"),
    ).toEqual({ maxSize: 1280, fps: 30, bitRate: 4_000_000 });
  });

  test("the canvas is the native display, or a foldable's bounding box", () => {
    expect(captureRecordingCanvas({ width: 1080, height: 2424 }, null, 0)).toEqual({
      width: 1080,
      height: 2424,
    });
    expect(captureRecordingCanvas({ width: 1080, height: 2424 }, null, 1280)).toEqual({
      width: 570,
      height: 1280,
    });
    expect(captureRecordingCanvas({ width: 2076, height: 2152 }, PIXEL_9_PRO_FOLD, 0)).toEqual({
      width: 2076,
      height: 2424,
    });
    // Each display is capped first: 1234x1280 inner and 570x1280 outer.
    expect(captureRecordingCanvas({ width: 2076, height: 2152 }, PIXEL_9_PRO_FOLD, 1280)).toEqual({
      width: 1234,
      height: 1280,
    });
  });
});
