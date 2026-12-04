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
  ({ runHostAction, sendMicAudio, stopMicAudio, onMicStopped } =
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
