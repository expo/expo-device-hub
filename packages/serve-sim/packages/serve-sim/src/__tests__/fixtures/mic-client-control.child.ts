import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { parseBinaryMicAudio } from "../../socket/server-control";

const TOKEN = "mic-client-control-token";
const UDID = "aabbccdd-2222-3333-4444-555555555555";

const binaryFrames: Uint8Array[] = [];
let socket: FakeSocket;

class FakeSocket {
  static readonly OPEN = 1;
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  queueSends = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    queueMicrotask(() => {
      this.onopen?.();
      this.reply({ ready: true });
    });
  }

  send(raw: string | Uint8Array): void {
    if (raw instanceof Uint8Array) {
      binaryFrames.push(raw);
      // As a browser: what a send queues counts at once, and leaves as the network takes it.
      if (this.queueSends) this.bufferedAmount += raw.byteLength;
      return;
    }
    const parsed = JSON.parse(raw) as { id?: number };
    if (typeof parsed.id === "number") {
      queueMicrotask(() => this.reply({ id: parsed.id, stdout: "", stderr: "", exitCode: 0 }));
    }
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  reply(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

let runHostAction: typeof import("../../socket/client-control").runHostAction;
let sendCameraFrame: typeof import("../../socket/client-control").sendCameraFrame;
let sendMicAudio: typeof import("../../socket/client-control").sendMicAudio;
let stopMicAudio: typeof import("../../socket/client-control").stopMicAudio;
let onMicStopped: typeof import("../../socket/client-control").onMicStopped;

beforeAll(async () => {
  const globals = globalThis as Record<string, unknown>;
  globals.WebSocket = function OpenedSocket(this: FakeSocket) {
    socket = new FakeSocket();
    return socket;
  };
  (globals.WebSocket as { OPEN?: number }).OPEN = 1;
  globals.window = {
    __SIM_PREVIEW__: { execToken: TOKEN, basePath: "/" },
    location: {
      href: "http://127.0.0.1:3100/",
      protocol: "http:",
      host: "127.0.0.1:3100",
      pathname: "/",
    },
  };
  ({ runHostAction, sendCameraFrame, sendMicAudio, stopMicAudio, onMicStopped } =
    await import("../../socket/client-control"));
  // Trigger socket open and handshake.
  await runHostAction("appearance.get", { udid: UDID });
});

afterAll(() => {
  const globals = globalThis as Record<string, unknown>;
  delete globals.WebSocket;
  delete globals.window;
});

describe("client-control mic binary helpers", () => {
  it("encodes opcode 3 mic audio and round-trips through parseBinaryMicAudio", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    expect(sendMicAudio(UDID, pcm, 44_100)).toBe("sent");
    const wire = binaryFrames.at(-1)!;
    expect(wire[0]).toBe(3);
    expect(wire[1]).toBe(36);
    const parsed = parseBinaryMicAudio(Buffer.from(wire));
    expect(parsed).not.toBeNull();
    expect(parsed!.udid).toBe(UDID.toUpperCase());
    expect(parsed!.sampleRate).toBe(44_100);
    expect([...parsed!.pcm]).toEqual([0x01, 0x02, 0x03, 0x04]);
  });

  it("encodes opcode 4 stopMicAudio", () => {
    stopMicAudio(UDID);
    const wire = binaryFrames.at(-1)!;
    expect(wire[0]).toBe(4);
    expect(wire[1]).toBe(36);
    expect(wire.length).toBe(38);
    expect(new TextDecoder().decode(wire.subarray(2))).toBe(UDID);
  });

  it("drops invalid PCM, sample rates, device IDs, and congested sends", () => {
    const baseline = binaryFrames.length;
    expect(sendMicAudio(UDID, new Uint8Array(0), 48_000)).toBe("dropped");
    expect(sendMicAudio(UDID, new Uint8Array([1, 2, 3]), 48_000)).toBe("dropped");
    expect(sendMicAudio(UDID, new Uint8Array(256 * 1024 + 2), 48_000)).toBe("dropped");
    expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 7_999)).toBe("dropped");
    expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 96_001)).toBe("dropped");
    expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 48_000.5)).toBe("dropped");
    for (const badUdid of ["", "DEVICE-A", "x".repeat(36)]) {
      expect(sendMicAudio(badUdid, new Uint8Array([1, 2]), 48_000)).toBe("dropped");
      stopMicAudio(badUdid);
    }
    socket.bufferedAmount = 512 * 1024 + 1;
    expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 48_000)).toBe("dropped");
    socket.bufferedAmount = 0;
    expect(binaryFrames).toHaveLength(baseline);
  });

  it("checks the send queue as it will be after the send, and keeps its last part for mic audio", () => {
    const KIB = 1024;
    const micChunk = new Uint8Array(1920); // 20 ms of 48 kHz mono PCM
    const micMessage = 2 + 36 + 4 + micChunk.length;
    const frame = new Uint8Array(96 * KIB);
    const frameMessage = 2 + 36 + frame.length;
    try {
      // A camera frame goes only while the queue stays at 384 KiB or less with it.
      socket.bufferedAmount = 384 * KIB - frameMessage;
      expect(sendCameraFrame(UDID, frame)).toBe("sent");
      socket.bufferedAmount = 384 * KIB - frameMessage + 1;
      expect(sendCameraFrame(UDID, frame)).toBe("dropped");
      // The old check: under 512 KiB before the send. The frame took the part for mic audio.
      socket.bufferedAmount = 500 * KIB;
      expect(sendCameraFrame(UDID, frame)).toBe("dropped");
      // Mic audio goes while the queue stays at 512 KiB or less with it.
      expect(sendMicAudio(UDID, micChunk, 48_000)).toBe("sent");
      socket.bufferedAmount = 512 * KIB - micMessage;
      expect(sendMicAudio(UDID, micChunk, 48_000)).toBe("sent");
      socket.bufferedAmount = 512 * KIB - micMessage + 1;
      expect(sendMicAudio(UDID, micChunk, 48_000)).toBe("dropped");
      // An empty queue takes a frame that is larger than the camera's part of the queue.
      socket.bufferedAmount = 0;
      expect(sendCameraFrame(UDID, new Uint8Array(1024 * KIB))).toBe("sent");
      socket.bufferedAmount = 1;
      expect(sendCameraFrame(UDID, new Uint8Array(1024 * KIB))).toBe("dropped");
    } finally {
      socket.bufferedAmount = 0;
    }
  });

  it("camera frames on a slow link do not stop mic audio", () => {
    // The link takes 480 KiB each second. The camera offers 15 frames of 96 KiB each second
    // (1440 KiB), and the mic 50 chunks of 20 ms (94 KiB). One step is 1 ms.
    const KIB = 1024;
    const DRAIN_PER_MS = (480 * KIB) / 1000;
    const frame = new Uint8Array(96 * KIB);
    const micChunk = new Uint8Array(1920);
    let cameraSent = 0;
    let micSent = 0;
    let micOffered = 0;
    let longestMicGapMs = 0;
    let lastMicSentAt = 0;
    socket.bufferedAmount = 0;
    socket.queueSends = true;
    try {
      let nextCameraAt = 0;
      for (let ms = 0; ms < 6000; ms++) {
        socket.bufferedAmount = Math.max(0, socket.bufferedAmount - DRAIN_PER_MS);
        // The camera goes first in a step: the order that is worst for the mic.
        if (ms >= nextCameraAt) {
          nextCameraAt += 1000 / 15;
          if (sendCameraFrame(UDID, frame) === "sent") cameraSent++;
        }
        if (ms % 20 === 0) {
          micOffered++;
          if (sendMicAudio(UDID, micChunk, 48_000) === "sent") {
            micSent++;
            longestMicGapMs = Math.max(longestMicGapMs, ms - lastMicSentAt);
            lastMicSentAt = ms;
          }
        }
      }
    } finally {
      socket.queueSends = false;
      socket.bufferedAmount = 0;
    }
    expect(micOffered).toBe(300);
    // Every chunk goes: the helper stops a stream that gets no audio for 2 s.
    expect(micSent).toBe(300);
    expect(longestMicGapMs).toBe(20);
    // The camera gets what the link has left: (480 - 94) / 96 is 4 frames each second.
    expect(cameraSent).toBeGreaterThanOrEqual(20);
    expect(cameraSent).toBeLessThanOrEqual(30);
  });

  it("dispatches micStopped case-insensitively and honors unsubscribe", () => {
    let calls = 0;
    const unsubscribe = onMicStopped(UDID.toLowerCase(), () => {
      calls++;
    });
    socket.reply({ micStopped: "99999999-2222-3333-4444-555555555555" });
    expect(calls).toBe(0);
    socket.reply({ micStopped: UDID.toUpperCase() });
    expect(calls).toBe(1);
    unsubscribe();
    socket.reply({ micStopped: UDID.toUpperCase() });
    expect(calls).toBe(1);
  });

  it("reports disconnected when ws.send throws or after socket closes", () => {
    const origSend = socket.send;
    socket.send = () => {
      throw new Error("closed");
    };
    try {
      expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 48_000)).toBe("disconnected");
    } finally {
      socket.send = origSend;
    }
    socket.close();
    expect(sendMicAudio(UDID, new Uint8Array([1, 2]), 48_000)).toBe("disconnected");
  });
});
