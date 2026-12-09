import { describe, expect, test } from "bun:test";

import {
  AndroidCameraChannel,
  type AndroidCameraChannelClose,
  androidCameraErrorCodeMessage,
  androidCameraWsUrlFor,
  type CameraSocket,
  MAX_CAMERA_WS_FRAME_BYTES,
  MAX_CAMERA_WS_TEXT_BYTES,
  parseAndroidCameraWsMessage,
} from "../android-camera-socket";
import { cameraStatus, FAKE_JPEG } from "./browser-camera-fakes";

const imageUrl = (facing: string, digest: string | null) => `img:${facing}:${digest}`;

class FakeSocket implements CameraSocket {
  static last: FakeSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "blob";
  readonly sent: (string | Uint8Array)[] = [];
  readonly closes: [number | undefined, string | undefined][] = [];
  readonly listeners = new Map<string, ((event: any) => void)[]>();
  throwOnSend = false;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.last = this;
  }

  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array) {
    if (this.throwOnSend) throw new Error("closed");
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closes.push([code, reason]);
    this.readyState = 3;
  }

  emit(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  message(value: unknown) {
    this.emit("message", { data: typeof value === "string" ? value : JSON.stringify(value) });
  }

  status(owner: boolean, overrides = {}) {
    this.message({
      type: "camera-status",
      camera: { supported: true, ...cameraStatus(overrides) },
      owner,
    });
  }
}

function channel(token: string | null = null) {
  const created = new AndroidCameraChannel({
    baseUrl: "https://hub.example.test/base/vendor/serve-emu/",
    device: "emulator-5554",
    token,
    imageUrl,
    WebSocket: FakeSocket,
  });
  return { channel: created, socket: FakeSocket.last! };
}

describe("androidCameraWsUrlFor", () => {
  test("keeps the mount path, switches to wss, preserves wss, and names the device", () => {
    expect(androidCameraWsUrlFor("https://hub.example.test/base/vendor/serve-emu", "emu 1")).toBe(
      "wss://hub.example.test/base/vendor/serve-emu/ws/camera?device=emu+1",
    );
    expect(androidCameraWsUrlFor("wss://hub.example.test/base/vendor/serve-emu", "emu 1")).toBe(
      "wss://hub.example.test/base/vendor/serve-emu/ws/camera?device=emu+1",
    );
    expect(androidCameraWsUrlFor("http://localhost:3300/", null)).toBe(
      "ws://localhost:3300/ws/camera",
    );
    expect(androidCameraWsUrlFor("ws://localhost:3300/", null)).toBe(
      "ws://localhost:3300/ws/camera",
    );
  });
});

describe("parseAndroidCameraWsMessage", () => {
  test("reads the three server messages", () => {
    expect(
      parseAndroidCameraWsMessage(
        JSON.stringify({ type: "camera-status", camera: {}, owner: true }),
      ),
    ).toEqual({ type: "camera-status", camera: {}, owner: true });
    for (const reason of ["replaced", "stopped", "shutdown"]) {
      expect(
        parseAndroidCameraWsMessage(JSON.stringify({ type: "camera-stopped", reason })),
      ).toEqual({ type: "camera-stopped", reason } as never);
    }
    expect(
      parseAndroidCameraWsMessage(JSON.stringify({ type: "error", error: "x", code: "no-image" })),
    ).toEqual({ type: "error", error: "x", code: "no-image" });
  });

  test("drops anything else", () => {
    for (const value of [
      "not json",
      "[]",
      "null",
      JSON.stringify({ type: "camera-status", camera: {} }),
      JSON.stringify({ type: "camera-status", camera: null, owner: true }),
      JSON.stringify({ type: "camera-status", camera: [], owner: true }),
      JSON.stringify({ type: "camera-stopped", reason: "other" }),
      JSON.stringify({ type: "mic-status" }),
      new ArrayBuffer(4),
    ]) {
      expect(parseAndroidCameraWsMessage(value)).toBeNull();
    }
  });
});

describe("androidCameraErrorCodeMessage", () => {
  test("acts on the code, not the backend text", () => {
    expect(androidCameraErrorCodeMessage("emulator-restart-required", "raw")).toContain(
      "Restart the emulator",
    );
    expect(androidCameraErrorCodeMessage("live-unsupported", "raw")).toContain("36.6.11");
    expect(androidCameraErrorCodeMessage("no-image", "raw")).toContain("image");
    expect(androidCameraErrorCodeMessage("future-code", "raw")).toBe("raw");
  });
});

describe("AndroidCameraChannel", () => {
  test("offers the token only as a subprotocol and takes binary as ArrayBuffer", () => {
    const { socket } = channel("secret");
    expect(socket.url).toBe(
      "wss://hub.example.test/base/vendor/serve-emu/ws/camera?device=emulator-5554",
    );
    expect(socket.url).not.toContain("secret");
    expect(socket.protocols).toEqual(["serve-emu.token.secret"]);
    expect(socket.binaryType).toBe("arraybuffer");
    expect(channel(null).socket.protocols).toBeUndefined();
  });

  test("holds text until the first camera-status, then sends it in order", () => {
    const { channel: camera, socket } = channel();
    camera.selectSource({ kind: "webcam", id: "host-cam-1" });
    camera.start();
    socket.open();
    expect(socket.sent).toEqual([]);
    socket.status(false);
    expect(socket.sent).toEqual([
      '{"type":"select-source","source":{"kind":"webcam","id":"host-cam-1"}}',
      '{"type":"start"}',
    ]);
    camera.stop();
    expect(socket.sent.at(-1)).toBe('{"type":"stop"}');
  });

  test("stop before attach removes an unsent start before queuing stop", () => {
    const { channel: camera, socket } = channel();
    camera.start();
    camera.selectSource({ kind: "webcam", id: "host-cam-1" });
    camera.stop();
    socket.open();
    socket.status(false);
    expect(socket.sent).toEqual([
      '{"type":"select-source","source":{"kind":"webcam","id":"host-cam-1"}}',
      '{"type":"stop"}',
    ]);
  });

  test("cancelPendingStart removes an unsent pre-attach start before it hits the wire", () => {
    const { channel: camera, socket } = channel();
    expect(camera.cancelPendingStart()).toBe(false);
    camera.start();
    expect(camera.pendingStart).toBe(true);
    expect(camera.cancelPendingStart()).toBe(true);
    expect(camera.pendingStart).toBe(false);
    expect(camera.cancelPendingStart()).toBe(false);
    socket.open();
    socket.status(false);
    expect(socket.sent).toEqual([]);
  });

  test("never queues into early after attach, bounds early queue, checks readyState during flush, and drops >4 KiB text", () => {
    const { channel: camera, socket } = channel();
    // Oversized text (multi-byte UTF-8 exceeding 4096 bytes) is dropped pre-attach.
    camera.selectSource({ kind: "webcam", id: "é".repeat(MAX_CAMERA_WS_TEXT_BYTES / 2) });
    for (let i = 0; i < 40; i++) {
      camera.selectSource({ kind: "webcam", id: `cam-${i}` });
    }
    socket.open();
    socket.status(false);
    expect(socket.sent).toHaveLength(32);
    expect(socket.sent[0]).toBe('{"type":"select-source","source":{"kind":"webcam","id":"cam-0"}}');
    expect(socket.sent[31]).toBe(
      '{"type":"select-source","source":{"kind":"webcam","id":"cam-31"}}',
    );

    // Oversized text is also dropped post-attach.
    camera.selectSource({ kind: "webcam", id: "a".repeat(MAX_CAMERA_WS_TEXT_BYTES) });
    expect(socket.sent).toHaveLength(32);

    // Post-attach non-OPEN socket drops messages instead of queuing them.
    socket.readyState = 2;
    camera.start();
    camera.selectSource({ kind: "image" });
    expect(camera.pendingStart).toBe(false);
    expect(socket.sent).toHaveLength(32);

    // Flushing early stops if readyState leaves OPEN.
    const second = channel();
    second.channel.selectSource({ kind: "image" });
    second.channel.selectSource({ kind: "placeholder" });
    second.socket.readyState = 2;
    second.socket.status(false);
    expect(second.socket.sent).toEqual([]);
  });

  test("rapid stop -> start holds start until stop release arrives and ignores pre-stop owner:true", () => {
    const { channel: camera, socket } = channel();
    socket.open();
    socket.status(true, { source: "browser" });
    expect(camera.owner).toBe(true);

    camera.stop();
    expect(socket.sent).toEqual(['{"type":"stop"}']);
    expect(camera.awaitingStopRelease).toBe(true);

    camera.start();
    // Still held; not sent yet.
    expect(socket.sent).toEqual(['{"type":"stop"}']);
    expect(camera.pendingStart).toBe(true);

    // An in-flight pre-stop status with owner: true does not release the stop or dispatch start.
    socket.status(true, { source: "browser", inUse: true });
    expect(camera.awaitingStopRelease).toBe(true);
    expect(camera.pendingStart).toBe(true);
    expect(socket.sent).toEqual(['{"type":"stop"}']);

    // Once camera-stopped arrives, the held start is dispatched.
    socket.message({ type: "camera-stopped", reason: "stopped" });
    expect(camera.awaitingStopRelease).toBe(false);
    expect(camera.pendingStart).toBe(false);
    expect(socket.sent).toEqual(['{"type":"stop"}', '{"type":"start"}']);

    // Following camera-status(owner: false) does not duplicate start.
    socket.status(false, { source: "placeholder" });
    expect(socket.sent).toEqual(['{"type":"stop"}', '{"type":"start"}']);
  });

  test("rapid stop -> start also releases on camera-status(owner: false) and supports cancelPendingStart and shutdown", () => {
    // Release on camera-status(owner: false)
    const first = channel();
    first.socket.open();
    first.socket.status(true, { source: "browser" });
    first.channel.stop();
    first.channel.start();
    first.socket.status(false, { source: "placeholder" });
    expect(first.socket.sent).toEqual(['{"type":"stop"}', '{"type":"start"}']);
    expect(first.channel.awaitingStopRelease).toBe(false);
    expect(first.channel.pendingStart).toBe(false);

    // cancelPendingStart cancels held start before release
    const second = channel();
    second.socket.open();
    second.socket.status(true, { source: "browser" });
    second.channel.stop();
    second.channel.start();
    expect(second.channel.cancelPendingStart()).toBe(true);
    expect(second.channel.pendingStart).toBe(false);
    second.socket.message({ type: "camera-stopped", reason: "stopped" });
    expect(second.socket.sent).toEqual(['{"type":"stop"}']);

    // shutdown does not dispatch a held start
    const third = channel();
    third.socket.open();
    third.socket.status(true, { source: "browser" });
    third.channel.stop();
    third.channel.start();
    third.socket.message({ type: "camera-stopped", reason: "shutdown" });
    expect(third.socket.sent).toEqual(['{"type":"stop"}']);
    expect(third.channel.awaitingStopRelease).toBe(false);
    expect(third.channel.pendingStart).toBe(false);
  });

  test("start -> stop -> start while first start is in flight promotes on owner:true and dispatches only on release", () => {
    const { channel: camera, socket } = channel();
    socket.open();
    socket.status(false, { source: "placeholder" });

    // Msg #1: start goes on the wire while not yet owner.
    camera.start();
    expect(socket.sent).toEqual(['{"type":"start"}']);

    // Msg #2: stop while msg #1 is still in flight enters awaitingStopRelease ("from-in-flight-start").
    camera.stop();
    expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    expect(camera.awaitingStopRelease).toBe(true);

    // Msg #3: start is held pending release.
    camera.start();
    expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    expect(camera.pendingStart).toBe(true);

    // A pre-start 1 Hz status poll with owner: false must NOT release early.
    socket.status(false, { source: "placeholder" });
    expect(camera.awaitingStopRelease).toBe(true);
    expect(camera.pendingStart).toBe(true);
    expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

    // Msg #1's owner: true promotes from-in-flight-start -> from-owner without releasing.
    socket.status(true, { source: "browser" });
    expect(camera.awaitingStopRelease).toBe(true);
    expect(camera.pendingStart).toBe(true);
    expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

    // Msg #2's camera-stopped releases and dispatches msg #3 start.
    socket.message({ type: "camera-stopped", reason: "stopped" });
    expect(camera.awaitingStopRelease).toBe(false);
    expect(camera.pendingStart).toBe(false);
    expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);

    // Early-flushed start also tracks startInFlight, and promoted from-owner releases on owner: false.
    const flushed = channel();
    flushed.channel.start();
    flushed.socket.open();
    flushed.socket.status(false, { source: "placeholder" });
    expect(flushed.socket.sent).toEqual(['{"type":"start"}']);
    flushed.channel.stop();
    flushed.channel.start();
    expect(flushed.channel.awaitingStopRelease).toBe(true);
    expect(flushed.channel.pendingStart).toBe(true);
    flushed.socket.status(false, { source: "placeholder" });
    expect(flushed.socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    flushed.socket.status(true, { source: "browser" });
    expect(flushed.socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
    flushed.socket.status(false, { source: "placeholder" });
    expect(flushed.channel.awaitingStopRelease).toBe(false);
    expect(flushed.channel.pendingStart).toBe(false);
    expect(flushed.socket.sent).toEqual([
      '{"type":"start"}',
      '{"type":"stop"}',
      '{"type":"start"}',
    ]);
  });

  test("unrelated errors while start is in flight do not clear startInFlight", () => {
    for (const code of ["bad-frame", "not-owner", "no-image", "unknown-webcam"]) {
      const { channel: camera, socket } = channel();
      const errors: string[] = [];
      camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
      socket.open();
      socket.status(false, { source: "placeholder" });

      camera.start();
      expect(socket.sent).toEqual(['{"type":"start"}']);

      socket.message({ type: "error", code, error: "unrelated" });
      expect(errors).toEqual([code]);

      // stop() still sees the in-flight start and holds the following start until release.
      camera.stop();
      camera.start();
      expect(camera.awaitingStopRelease).toBe(true);
      expect(camera.pendingStart).toBe(true);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

      socket.status(true, { source: "browser" });
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

      socket.message({ type: "camera-stopped", reason: "stopped" });
      expect(camera.awaitingStopRelease).toBe(false);
      expect(camera.pendingStart).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
    }

    // By contrast, a start refusal clears startInFlight and still reaches listeners.
    const { channel: camera, socket } = channel();
    const errors: string[] = [];
    camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
    socket.open();
    socket.status(false, { source: "placeholder" });
    camera.start();
    socket.message({ type: "error", code: "unavailable", error: "busy" });
    expect(errors).toEqual(["unavailable"]);
    camera.stop();
    expect(camera.awaitingStopRelease).toBe(false);
  });

  test("start -> stop -> start handles start refusal errors while in flight", () => {
    // Transient refusals release awaitingStopRelease, dispatch the held start, and suppress
    // forwarding the stopped session's stale error to listeners.
    for (const code of ["device-unavailable", "unavailable"]) {
      const { channel: camera, socket } = channel();
      const errors: string[] = [];
      camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
      socket.open();
      socket.status(false, { source: "placeholder" });
      camera.start();
      camera.stop();
      camera.start();
      expect(camera.awaitingStopRelease).toBe(true);
      expect(camera.pendingStart).toBe(true);

      // Non-refusal error does not release early and still reaches listeners.
      socket.message({ type: "error", code: "bad-frame", error: "bad frame" });
      expect(camera.awaitingStopRelease).toBe(true);
      expect(camera.pendingStart).toBe(true);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
      expect(errors).toEqual(["bad-frame"]);

      socket.message({ type: "error", code, error: "busy" });
      expect(camera.awaitingStopRelease).toBe(false);
      expect(camera.pendingStart).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
      expect(errors).toEqual(["bad-frame"]);
    }

    // Permanent refusals release awaitingStopRelease, suppress the held start, and forward the error.
    for (const code of ["live-unsupported", "emulator-restart-required", "not-emulator"]) {
      const { channel: camera, socket } = channel();
      const errors: string[] = [];
      camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
      socket.open();
      socket.status(false, { source: "placeholder" });
      camera.start();
      camera.stop();
      camera.start();
      expect(camera.awaitingStopRelease).toBe(true);
      expect(camera.pendingStart).toBe(true);

      socket.message({ type: "error", code, error: "unsupported" });
      expect(camera.awaitingStopRelease).toBe(false);
      expect(camera.pendingStart).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);
      expect(errors).toEqual([code]);
    }
  });

  test("a start that fails with reload-failed or bad-message ends the in-flight start", () => {
    for (const code of ["reload-failed", "bad-message"]) {
      const { channel: camera, socket } = channel();
      const errors: string[] = [];
      camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
      socket.open();
      socket.status(false, { source: "image" });

      camera.start();
      expect(socket.sent).toEqual(['{"type":"start"}']);

      // The start is refused before ownership; the requesting session still hears it.
      socket.message({ type: "error", code, error: "refused" });
      expect(errors).toEqual([code]);
      expect(camera.owner).toBe(false);

      // A later stop has no in-flight start to wait for.
      camera.stop();
      expect(camera.awaitingStopRelease).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

      socket.status(false, { source: "placeholder" });
      camera.start();
      expect(camera.awaitingStopRelease).toBe(false);
      expect(camera.pendingStart).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
    }
  });

  test("start -> stop -> start releases the held start when the first start fails with reload-failed or bad-message", () => {
    for (const code of ["reload-failed", "bad-message"]) {
      const { channel: camera, socket } = channel();
      const errors: string[] = [];
      camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
      socket.open();
      socket.status(false, { source: "image" });

      camera.start();
      camera.stop();
      camera.start();
      expect(camera.awaitingStopRelease).toBe(true);
      expect(camera.pendingStart).toBe(true);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}']);

      // Start #1 fails: release "from-in-flight-start", send start #2, and drop start #1's stale error.
      socket.message({ type: "error", code, error: "refused" });
      expect(camera.awaitingStopRelease).toBe(false);
      expect(camera.pendingStart).toBe(false);
      expect(socket.sent).toEqual(['{"type":"start"}', '{"type":"stop"}', '{"type":"start"}']);
      expect(errors).toEqual([]);
    }
  });

  test("reload-failed while owning forwards the error, keeps the owner, and never releases a stop early", () => {
    const { channel: camera, socket } = channel();
    const errors: string[] = [];
    camera.subscribe({ error: (errorCode) => errors.push(errorCode) });
    socket.open();
    socket.status(true, { source: "browser" });

    // An owned live frame reload fails.
    socket.message({ type: "error", code: "reload-failed", error: "refused" });
    expect(errors).toEqual(["reload-failed"]);
    expect(camera.owner).toBe(true);
    expect(camera.awaitingStopRelease).toBe(false);

    // "from-owner" waits for camera-stopped or owner: false, not for a refusal.
    camera.stop();
    camera.start();
    expect(camera.awaitingStopRelease).toBe(true);
    expect(camera.pendingStart).toBe(true);
    socket.message({ type: "error", code: "reload-failed", error: "refused" });
    expect(errors).toEqual(["reload-failed", "reload-failed"]);
    expect(camera.awaitingStopRelease).toBe(true);
    expect(camera.pendingStart).toBe(true);
    expect(socket.sent).toEqual(['{"type":"stop"}']);

    socket.message({ type: "camera-stopped", reason: "stopped" });
    expect(camera.awaitingStopRelease).toBe(false);
    expect(camera.pendingStart).toBe(false);
    expect(socket.sent).toEqual(['{"type":"stop"}', '{"type":"start"}']);
  });

  test("stop -> start -> selectSource clears pendingStartAfterStop so start never follows select-source", () => {
    const { channel: camera, socket } = channel();
    socket.open();
    socket.status(true, { source: "browser" });

    camera.stop();
    camera.start();
    expect(camera.pendingStart).toBe(true);

    camera.selectSource({ kind: "image" });
    expect(camera.pendingStart).toBe(false);
    expect(socket.sent).toEqual([
      '{"type":"stop"}',
      '{"type":"select-source","source":{"kind":"image"}}',
    ]);

    socket.message({ type: "camera-stopped", reason: "stopped" });
    socket.status(false, { source: "image" });
    expect(camera.awaitingStopRelease).toBe(false);
    expect(socket.sent).toEqual([
      '{"type":"stop"}',
      '{"type":"select-source","source":{"kind":"image"}}',
    ]);
  });

  test("reports status, owner, and the last status", () => {
    const { channel: camera, socket } = channel();
    const seen: [string, boolean][] = [];
    camera.subscribe({ status: (read, owner) => seen.push([read.status.source, owner]) });
    socket.open();
    expect(camera.attached).toBe(false);
    socket.status(false, { source: "image" });
    socket.status(true, { source: "browser" });
    expect(seen).toEqual([
      ["image", false],
      ["browser", true],
    ]);
    expect(camera.attached).toBe(true);
    expect(camera.owner).toBe(true);
    expect(camera.lastStatus?.status.source).toBe("browser");
    socket.message({ type: "camera-status", camera: { supported: "no" }, owner: true });
    expect(seen).toHaveLength(2);
  });

  test("camera-stopped clears the owner and reaches listeners", () => {
    const { channel: camera, socket } = channel();
    const reasons: string[] = [];
    camera.subscribe({ stopped: (reason) => reasons.push(reason) });
    socket.open();
    socket.status(true);
    socket.message({ type: "camera-stopped", reason: "replaced" });
    expect(reasons).toEqual(["replaced"]);
    expect(camera.owner).toBe(false);
  });

  test("an error before attach becomes the refusal of the close", () => {
    const { channel: camera, socket } = channel();
    const errors: string[] = [];
    let closed: AndroidCameraChannelClose | null = null;
    camera.subscribe({
      error: (code) => errors.push(code),
      closed: (close) => (closed = close),
    });
    socket.open();
    socket.message({
      type: "error",
      error: "camera needs an Android emulator",
      code: "not-emulator",
    });
    socket.emit("close", { code: 1008, reason: "camera needs an Android emulator" });
    expect(errors).toEqual(["not-emulator"]);
    expect(closed!).toEqual({
      code: 1008,
      reason: "camera needs an Android emulator",
      attached: false,
      refusal: { code: "not-emulator", message: "The camera feed needs an Android emulator." },
    });
    expect(camera.closed).toBe(true);
  });

  test("an error with no code keeps the backend text", () => {
    const { channel: camera, socket } = channel();
    const errors: string[] = [];
    camera.subscribe({ error: (_code, message) => errors.push(message) });
    socket.open();
    socket.status(false);
    socket.message({ type: "error", error: "something new" });
    expect(errors).toEqual(["something new"]);
  });

  test("sends a frame only when attached, open, below 512 KiB buffered, and below 2 MiB", () => {
    const { channel: camera, socket } = channel();
    expect(camera.sendFrame(FAKE_JPEG)).toBe("closed");
    socket.open();
    expect(camera.sendFrame(FAKE_JPEG)).toBe("busy");
    socket.status(true);
    expect(camera.sendFrame(FAKE_JPEG)).toBe("sent");
    expect(socket.sent.at(-1)).toBe(FAKE_JPEG);
    socket.bufferedAmount = 512 * 1024 + 1;
    expect(camera.busy()).toBe(true);
    expect(camera.sendFrame(FAKE_JPEG)).toBe("busy");
    socket.bufferedAmount = 0;
    expect(camera.sendFrame(new Uint8Array(MAX_CAMERA_WS_FRAME_BYTES + 1))).toBe("oversize");
    expect(camera.sendFrame(new Uint8Array(MAX_CAMERA_WS_FRAME_BYTES))).toBe("sent");
    socket.throwOnSend = true;
    expect(camera.sendFrame(FAKE_JPEG)).toBe("closed");
  });

  test("close() closes once, tells listeners once, and drops later messages", () => {
    const { channel: camera, socket } = channel();
    const closes: number[] = [];
    const statuses: boolean[] = [];
    camera.subscribe({
      closed: (close) => closes.push(close.code),
      status: (_r, o) => statuses.push(o),
    });
    socket.open();
    camera.close();
    camera.close();
    socket.emit("close", { code: 1000 });
    socket.status(true);
    camera.start();
    expect(closes).toEqual([1000]);
    expect(socket.closes).toEqual([[1000, "closed"]]);
    expect(statuses).toEqual([]);
    expect(socket.sent).toEqual([]);
    expect(camera.sendFrame(FAKE_JPEG)).toBe("closed");
  });

  test("an unsubscribed listener hears nothing", () => {
    const { channel: camera, socket } = channel();
    const seen: boolean[] = [];
    const off = camera.subscribe({ status: (_read, owner) => seen.push(owner) });
    socket.open();
    off();
    socket.status(true);
    expect(seen).toEqual([]);
  });
});
