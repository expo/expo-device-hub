import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "events";
import * as device from "../device";
import * as hostActions from "../host-actions";
import {
  applyMicActionResult,
  closeMicAudioStreams,
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
  ownsMicAudioStream,
} from "../mic-frames";
import { createExecWebSocketHandler, parseBinaryMicAudio } from "../socket/server-control";
import { runChildSuite } from "./fixtures/run-child-suite";

const UDID = "11111111-2222-3333-4444-555555555555";
const MIXED_UDID = "aabbccdd-2222-3333-4444-555555555555";

function audioPacket(udid: string, sampleRate: number, pcm: Buffer, opcode = 3): Buffer {
  const device = Buffer.from(udid, "utf-8");
  const rate = Buffer.allocUnsafe(4);
  rate.writeUInt32BE(sampleRate >>> 0, 0);
  return Buffer.concat([Buffer.from([opcode, device.length]), device, rate, pcm]);
}

function stopPacket(udid: string, opcode = 4, extra = Buffer.alloc(0)): Buffer {
  const device = Buffer.from(udid, "utf-8");
  return Buffer.concat([Buffer.from([opcode, device.length]), device, extra]);
}

class TestSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  send(data: string | Buffer): void {
    this.sent.push(JSON.parse(data.toString()));
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

describe("parseBinaryMicAudio", () => {
  test("splits udid, sampleRate, and PCM bytes for valid packets", () => {
    const pcm = Buffer.from([0x10, 0x20, 0x30, 0x40]);
    for (const rate of [MIN_MIC_SAMPLE_RATE, 44_100, 48_000, MAX_MIC_SAMPLE_RATE]) {
      const parsed = parseBinaryMicAudio(audioPacket(UDID, rate, pcm));
      expect(parsed?.udid).toBe(UDID);
      expect(parsed?.sampleRate).toBe(rate);
      expect(parsed?.pcm.equals(pcm)).toBe(true);
    }
  });

  test("rejects non-mic opcodes", () => {
    for (const opcode of [0, 1, 2, 4, 255]) {
      expect(
        parseBinaryMicAudio(audioPacket(UDID, 48_000, Buffer.from([1, 2]), opcode)),
      ).toBeNull();
    }
  });

  test("rejects empty or truncated packets", () => {
    expect(parseBinaryMicAudio(Buffer.alloc(0))).toBeNull();
    expect(parseBinaryMicAudio(Buffer.from([3]))).toBeNull();
    expect(parseBinaryMicAudio(audioPacket(UDID, 48_000, Buffer.alloc(0)))).toBeNull();
    const valid = audioPacket(UDID, 48_000, Buffer.from([1, 2]));
    expect(parseBinaryMicAudio(valid.subarray(0, 41))).toBeNull();
  });

  test("rejects odd-byte PCM payloads", () => {
    expect(parseBinaryMicAudio(audioPacket(UDID, 48_000, Buffer.from([1])))).toBeNull();
    expect(parseBinaryMicAudio(audioPacket(UDID, 48_000, Buffer.from([1, 2, 3])))).toBeNull();
  });

  test("rejects oversized PCM payloads and accepts MAX_MIC_PCM_BYTES", () => {
    expect(
      parseBinaryMicAudio(audioPacket(UDID, 48_000, Buffer.alloc(MAX_MIC_PCM_BYTES + 2))),
    ).toBeNull();
    const maxParsed = parseBinaryMicAudio(
      audioPacket(UDID, 48_000, Buffer.alloc(MAX_MIC_PCM_BYTES)),
    );
    expect(maxParsed?.pcm.length).toBe(MAX_MIC_PCM_BYTES);
  });

  test("rejects out-of-range sample rates", () => {
    for (const rate of [0, MIN_MIC_SAMPLE_RATE - 1, MAX_MIC_SAMPLE_RATE + 1, 0xffff_ffff]) {
      expect(parseBinaryMicAudio(audioPacket(UDID, rate, Buffer.from([1, 2])))).toBeNull();
    }
  });

  test("rejects invalid or non-UUID device IDs", () => {
    expect(
      parseBinaryMicAudio(audioPacket("../../etc/passwd", 48_000, Buffer.from([1, 2]))),
    ).toBeNull();
    expect(parseBinaryMicAudio(audioPacket("DEVICE-A", 48_000, Buffer.from([1, 2])))).toBeNull();
    expect(
      parseBinaryMicAudio(audioPacket("x".repeat(36), 48_000, Buffer.from([1, 2]))),
    ).toBeNull();
  });
});

test("only authenticated binary mic audio reaches a socket-owned sink and releases once on error/close", () => {
  const chunks: Array<{ udid: string; sampleRate: number; owner: symbol }> = [];
  const closed: symbol[] = [];
  const handler = createExecWebSocketHandler({
    path: "/exec-ws",
    execToken: "mic-test",
    onMicAudio: (udid, sampleRate, _pcm, owner) => {
      chunks.push({ udid, sampleRate, owner });
      return true;
    },
    onMicClose: (owner) => closed.push(owner),
  });
  const first = new TestSocket();
  const second = new TestSocket();
  let firstCloseCalls = 0;
  first.close = () => {
    firstCloseCalls++;
    first.readyState = 3;
  };
  handler(new Request("http://localhost/exec-ws"), first);
  handler(new Request("http://localhost/exec-ws"), second);

  const packet = audioPacket(UDID, 48_000, Buffer.from([1, 2, 3, 4]));
  first.emit("message", packet, true);
  expect(chunks).toHaveLength(0);

  for (const socket of [first, second]) {
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    socket.emit("message", audioPacket("../bad", 48_000, Buffer.from([1, 2])), true);
    socket.emit("message", packet, true);
  }
  expect(chunks.map((c) => ({ udid: c.udid, sampleRate: c.sampleRate }))).toEqual([
    { udid: UDID, sampleRate: 48_000 },
    { udid: UDID, sampleRate: 48_000 },
  ]);
  expect(chunks[0]!.owner).not.toBe(chunks[1]!.owner);

  first.emit("error", new Error("reset"));
  first.emit("close");
  first.emit("message", packet, true);
  expect(firstCloseCalls).toBe(1);
  expect(chunks).toHaveLength(2);
  expect(closed).toEqual([chunks[0]!.owner]);

  second.close();
  expect(closed).toEqual([chunks[0]!.owner, chunks[1]!.owner]);
});

test("BINARY_MIC_STOP requires auth, exact header, valid UUID, and shares socket owner", () => {
  const stops: Array<{ udid: string; owner: symbol }> = [];
  let audioOwner: symbol | undefined;
  const handler = createExecWebSocketHandler({
    path: "/exec-ws",
    execToken: "mic-test",
    onMicAudio: (_udid, _rate, _pcm, owner) => {
      audioOwner = owner;
      return true;
    },
    onMicStop: (udid, owner) => stops.push({ udid, owner }),
  });

  const socket = new TestSocket();
  handler(new Request("http://localhost/exec-ws"), socket);
  const stop = stopPacket(UDID);
  socket.emit("message", stop, true);
  expect(stops).toHaveLength(0);

  socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
  socket.emit("message", audioPacket(UDID, 48_000, Buffer.from([1, 2])), true);
  socket.emit("message", stopPacket(UDID, 4, Buffer.from([1])), true);
  socket.emit("message", stopPacket("../bad"), true);
  socket.emit("message", stop.subarray(0, stop.length - 1), true);
  expect(stops).toHaveLength(0);

  socket.emit("message", stop, true);
  expect(stops).toHaveLength(1);
  expect(stops[0]!.udid).toBe(UDID);
  expect(audioOwner).toBeDefined();
  expect(stops[0]!.owner).toBe(audioOwner!);
  socket.close();
});

test("an action finishing after socket close passes null owner and does not claim mic", async () => {
  const result = { stdout: "", stderr: "", exitCode: 0 };
  let finish: ((value: typeof result) => void) | undefined;
  const pending = new Promise<typeof result>((resolve) => {
    finish = resolve;
  });
  const action = spyOn(hostActions, "runHostActionAsync").mockReturnValue(pending);
  let claimedOwner: symbol | null | undefined;
  const socket = new TestSocket();
  try {
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: "mic-test",
      onActionResult: (_action, _params, _res, owner) => {
        claimedOwner = owner;
      },
    });
    handler(new Request("http://localhost/exec-ws"), socket);
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({ id: 1, action: "mic.enable", params: { udid: UDID, source: "stream" } }),
      ),
      false,
    );
    await Bun.sleep(0);
    expect(action).toHaveBeenCalledTimes(1);
    socket.close();
    finish?.(result);
    await Bun.sleep(0);
    expect(claimedOwner).toBeNull();
  } finally {
    socket.close();
    action.mockRestore();
  }
});

test("mic ownership loss notifies once per device case-insensitively and resets on stream re-enable", async () => {
  const action = spyOn(hostActions, "runHostActionAsync").mockResolvedValue({
    stdout: "",
    stderr: "",
    exitCode: 0,
  });
  const socket = new TestSocket();
  let owns = true;
  try {
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: "mic-test",
      onMicAudio: () => owns,
    });
    handler(new Request("http://localhost/exec-ws"), socket);
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    const upperPacket = audioPacket(MIXED_UDID.toUpperCase(), 48_000, Buffer.from([1, 2]));
    const lowerPacket = audioPacket(MIXED_UDID.toLowerCase(), 48_000, Buffer.from([1, 2]));

    socket.emit("message", upperPacket, true);
    expect(socket.sent.filter((m) => m.micStopped)).toHaveLength(0);

    owns = false;
    socket.emit("message", upperPacket, true);
    socket.emit("message", lowerPacket, true);
    expect(socket.sent.filter((m) => m.micStopped)).toEqual([
      { micStopped: MIXED_UDID.toUpperCase() },
    ]);

    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 1,
          action: "mic.enable",
          params: { udid: MIXED_UDID.toLowerCase(), source: "stream" },
        }),
      ),
      false,
    );
    await Bun.sleep(0);
    socket.emit("message", lowerPacket, true);
    expect(socket.sent.filter((m) => m.micStopped)).toHaveLength(2);
  } finally {
    socket.close();
    action.mockRestore();
  }
});

test("bounds mic ownership notifications to 64 devices per socket", () => {
  const socket = new TestSocket();
  createExecWebSocketHandler({
    path: "/exec-ws",
    execToken: "mic-test",
    onMicAudio: () => false,
  })(new Request("http://localhost/exec-ws"), socket);
  socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
  for (let i = 0; i < 65; i++) {
    const device = `${i.toString(16).padStart(8, "0")}-2222-3333-4444-555555555555`;
    socket.emit("message", audioPacket(device, 48_000, Buffer.from([1, 2])), true);
  }
  expect(socket.readyState).toBe(3);
  expect(socket.sent.filter((m) => m.micStopped)).toHaveLength(64);
});

test("serializes mic actions per device case-insensitively and independently of camera actions", async () => {
  const result = { stdout: "", stderr: "", exitCode: 0 };
  let finishOlderMic: ((value: typeof result) => void) | undefined;
  let finishCamera: ((value: typeof result) => void) | undefined;
  const started: string[] = [];

  const action = spyOn(hostActions, "runHostActionAsync").mockImplementation((msg) => {
    started.push(String(msg.action));
    if (msg.action === "camera.inject") {
      return new Promise((resolve) => {
        finishCamera = resolve;
      });
    }
    if (msg.action === "mic.switch") {
      return new Promise((resolve) => {
        finishOlderMic = resolve;
      });
    }
    return Promise.resolve(result);
  });

  let newOwner: symbol | undefined;
  const handler = createExecWebSocketHandler({
    path: "/exec-ws",
    execToken: "mic-test",
    onMicAudio: (_udid, _rate, _pcm, owner) => {
      newOwner = owner;
      return true;
    },
    onActionResult: applyMicActionResult,
    onMicClose: closeMicAudioStreams,
  });

  const [older, newer] = [new TestSocket(), new TestSocket()];
  try {
    for (const socket of [older, newer]) {
      handler(new Request("http://localhost/exec-ws"), socket);
      socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    }

    // Start a pending camera action on the same device: mic actions must NOT wait for it.
    older.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 1,
          action: "camera.inject",
          params: { udid: MIXED_UDID.toUpperCase(), mirror: "auto", source: "stream" },
        }),
      ),
      false,
    );
    older.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 2,
          action: "mic.switch",
          params: { udid: MIXED_UDID.toLowerCase(), source: "silence" },
        }),
      ),
      false,
    );
    newer.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 1,
          action: "mic.enable",
          params: { udid: MIXED_UDID.toUpperCase(), source: "stream" },
        }),
      ),
      false,
    );

    await Bun.sleep(0);
    // Both camera.inject and mic.switch started; newer mic.enable waits on mic.switch (same UDID despite case).
    expect(started).toEqual(["camera.inject", "mic.switch"]);

    finishOlderMic?.(result);
    await Bun.sleep(0);
    expect(started).toEqual(["camera.inject", "mic.switch", "mic.enable"]);

    newer.emit("message", audioPacket(MIXED_UDID.toUpperCase(), 48_000, Buffer.from([1, 2])), true);
    expect(newOwner).toBeDefined();
    expect(ownsMicAudioStream(MIXED_UDID, newOwner!)).toBe(true);

    finishCamera?.(result);
    await Bun.sleep(0);
  } finally {
    older.close();
    newer.close();
    action.mockRestore();
  }
});

test("a closed viewer's late mic stream enable leaves a newer viewer's claim intact", async () => {
  const result = { stdout: "", stderr: "", exitCode: 0 };
  let finishFirst: ((value: typeof result) => void) | undefined;
  const first = new Promise<typeof result>((resolve) => {
    finishFirst = resolve;
  });
  const action = spyOn(hostActions, "runHostActionAsync")
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(result);

  let audioOwner: symbol | undefined;
  const handler = createExecWebSocketHandler({
    path: "/exec-ws",
    execToken: "mic-test",
    onMicAudio: (_udid, _rate, _pcm, owner) => {
      audioOwner = owner;
      return true;
    },
    onActionResult: applyMicActionResult,
    onMicClose: closeMicAudioStreams,
  });

  const [older, newer] = [new TestSocket(), new TestSocket()];
  try {
    for (const socket of [older, newer]) {
      handler(new Request("http://localhost/exec-ws"), socket);
      socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    }
    const enable = JSON.stringify({
      id: 1,
      action: "mic.enable",
      params: { udid: UDID, source: "stream" },
    });
    older.emit("message", Buffer.from(enable), false);
    newer.emit("message", Buffer.from(enable), false);

    await Bun.sleep(0);
    expect(action).toHaveBeenCalledTimes(1);
    // The older viewer closes while its enable runs. A queued one would not run at all.
    older.close();
    finishFirst?.(result);
    await Bun.sleep(0);
    expect(action).toHaveBeenCalledTimes(2);

    newer.emit("message", audioPacket(UDID, 48_000, Buffer.from([1, 2])), true);
    expect(audioOwner).toBeDefined();
    expect(ownsMicAudioStream(UDID, audioOwner!)).toBe(true);
  } finally {
    older.close();
    newer.close();
    action.mockRestore();
  }
});

test("mic.disable resolves shut-down simulator names without requiring a booted device", async () => {
  const resolveAny = spyOn(device, "resolveDeviceAsync").mockResolvedValue(UDID);
  const resolveBooted = spyOn(device, "resolveBootedDeviceAsync").mockRejectedValue(
    new device.DeviceResolutionError("No booted simulator matches that device name."),
  );
  const dispatched: Array<{ action: unknown; params: unknown }> = [];
  const action = spyOn(hostActions, "runHostActionAsync").mockImplementation(async (msg) => {
    dispatched.push({ action: msg.action, params: msg.params });
    return { stdout: "", stderr: "", exitCode: 0 };
  });
  const socket = new TestSocket();
  try {
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: "mic-test",
    });
    handler(new Request("http://localhost/exec-ws"), socket);
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({ id: 1, action: "mic.disable", params: { udid: "Shutdown iPhone" } }),
      ),
      false,
    );
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 2,
          action: "mic.enable",
          params: { udid: "Shutdown iPhone", source: "silence" },
        }),
      ),
      false,
    );
    await Bun.sleep(10);

    expect(resolveAny).toHaveBeenCalledWith("Shutdown iPhone");
    expect(resolveBooted).toHaveBeenCalledWith("Shutdown iPhone");
    expect(dispatched).toEqual([{ action: "mic.disable", params: { udid: UDID } }]);
    expect(socket.sent.find((m) => m.id === 1)).toEqual({
      id: 1,
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(socket.sent.find((m) => m.id === 2)).toEqual({
      id: 2,
      error: "No booted simulator matches that device name.",
    });
  } finally {
    socket.close();
    action.mockRestore();
    resolveBooted.mockRestore();
    resolveAny.mockRestore();
  }
});

test("client-control mic binary helpers round-trip and enforce guards", async () => {
  const { exitCode, output } = await runChildSuite("mic-client-control.child.ts", {
    timeoutMs: 45_000,
  });
  expect(output).toContain("5 pass");
  expect(exitCode).toBe(0);
}, 60_000);
