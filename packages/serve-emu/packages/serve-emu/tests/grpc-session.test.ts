import { EventEmitter } from "node:events";
import http2, { type ServerHttp2Stream } from "node:http2";
import { describe, expect, test } from "bun:test";
import {
  GrpcAccessUnitBoundaryCadence,
  GrpcEncoderLifecycle,
  GrpcCaptureDiagnosticsTracker,
  GrpcInputState,
  GrpcMmapNotificationScheduler,
  GrpcNativeTouchGeometryMonitor,
  GrpcVideoPacketQueue,
  H264StartupGate,
  androidKeyGestureToKeyboardEvents,
  androidKeycodeToW3c,
  grpcImageModeBehavior,
  isUsablePngFrame,
  isUsableRgbFrame,
  normalizeGrpcGestureText,
  normalizeGrpcText,
  parseDisplaySizeSignal,
  readMmapImageNotification,
  resolveGrpcDisplayGeometry,
  splitInputChannel,
  startGrpcSession,
  type GrpcMmapNotificationSchedulerClock,
  type GrpcSessionClient,
  type GrpcSessionEncoder,
  type GrpcSessionRuntime,
} from "../src/grpc-session.ts";
import {
  EmulatorGrpcClient,
  IMG_FORMAT_PNG,
  IMG_FORMAT_RGB888,
  type EmuImage,
  type ImageFormatRequest,
  type GrpcScreenshotImageSource,
  type KeyboardEventRequest,
} from "../src/emulator-grpc.ts";
import type { H264EncoderOpts, QuarterTurn } from "../src/h264-encoder.ts";
import { compileGesture, parseGesture } from "../src/input.ts";
import type { ScrcpyControlSession, VideoFrame } from "../src/scrcpy.ts";
import { encodeEmulatorImage, grpcFrame } from "./fixtures/grpc.ts";

const CONFIG_FRAME: VideoFrame = {
  type: "frame",
  data: Buffer.from([0, 0, 0, 1, 0x67, 0x01, 0, 0, 0, 1, 0x68, 0x01]),
  pts: 0n,
  isConfig: true,
  isKey: false,
};

const SPS_FRAME: VideoFrame = {
  ...CONFIG_FRAME,
  data: Buffer.from([0, 0, 0, 1, 0x67, 0x01]),
};

const PPS_FRAME: VideoFrame = {
  ...CONFIG_FRAME,
  data: Buffer.from([0, 0, 0, 1, 0x68, 0x01]),
};

const KEY_FRAME: VideoFrame = {
  type: "frame",
  data: Buffer.from([0, 0, 0, 1, 0x65]),
  pts: 1n,
  isConfig: false,
  isKey: true,
};

class FakeMmapSchedulerClock implements GrpcMmapNotificationSchedulerClock {
  nowMs = 0;
  #nextTimer = 1;
  readonly #timers = new Map<number, { at: number; callback: () => void }>();
  readonly #microtasks: Array<() => void> = [];

  now(): number {
    return this.nowMs;
  }

  queueMicrotask(callback: () => void): void {
    this.#microtasks.push(callback);
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.#nextTimer++;
    this.#timers.set(id, { at: this.nowMs + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  flushMicrotasks(): void {
    while (this.#microtasks.length > 0) this.#microtasks.shift()!();
  }

  advance(delayMs: number): void {
    const target = this.nowMs + delayMs;
    while (true) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.nowMs = due[1].at;
      due[1].callback();
    }
    this.nowMs = target;
  }
}

function mmapNotification(seq: number, timestampUs: bigint): EmuImage {
  return {
    width: 1,
    height: 1,
    format: IMG_FORMAT_RGB888,
    rotation: 0,
    image: Buffer.alloc(0),
    seq,
    timestampUs,
  };
}

describe("gRPC screenshot session helpers", () => {
  test("maps printable Android keycodes", () => {
    expect(androidKeycodeToW3c(7)).toBe("0");
    expect(androidKeycodeToW3c(29)).toBe("a");
    expect(androidKeycodeToW3c(54)).toBe("z");
    expect(androidKeycodeToW3c(62)).toBe(" ");
    expect(androidKeycodeToW3c(999)).toBeNull();
  });

  test("preserves down/up actions for mapped and special Android keys", () => {
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 66,
        action: "down",
      }),
    ).toEqual([{ evdev: 28, eventType: "down" }]);
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 66,
        action: "up",
      }),
    ).toEqual([{ evdev: 28, eventType: "up" }]);
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 3,
        action: "down",
      }),
    ).toEqual([{ key: "GoHome", eventType: "down" }]);
    expect(androidKeyGestureToKeyboardEvents({ type: "key", keycode: 187 })).toEqual([
      { key: "AppSwitch", eventType: "press" },
    ]);
  });

  test("wraps supported Android metaState modifiers around keypresses", () => {
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 29,
        metaState: 0x1000,
      }),
    ).toEqual([
      { evdev: 29, eventType: "down" },
      { key: "a", eventType: "press" },
      { evdev: 29, eventType: "up" },
    ]);
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 29,
        action: "down",
        metaState: 0x1000,
      }),
    ).toEqual([
      { evdev: 29, eventType: "down" },
      { key: "a", eventType: "down" },
    ]);
    expect(
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 29,
        action: "up",
        metaState: 0x1000,
      }),
    ).toEqual([
      { key: "a", eventType: "up" },
      { evdev: 29, eventType: "up" },
    ]);
  });

  test("rejects Android metaState bits that gRPC cannot encode", () => {
    expect(() =>
      androidKeyGestureToKeyboardEvents({
        type: "key",
        keycode: 29,
        metaState: 0x0010_0000,
      }),
    ).toThrow("cannot encode Android key metaState bits 0x100000");
  });

  test("accepts only complete RGB888 frames", () => {
    const base = {
      width: 2,
      height: 3,
      format: IMG_FORMAT_RGB888,
      rotation: 0,
      seq: 1,
      timestampUs: 1n,
    };
    expect(isUsableRgbFrame({ ...base, image: Buffer.alloc(2 * 3 * 3) })).toBe(true);
    expect(isUsableRgbFrame({ ...base, image: Buffer.alloc(2 * 3 * 3 - 1) })).toBe(false);
    expect(isUsableRgbFrame({ ...base, format: 0, image: Buffer.alloc(18) })).toBe(false);
  });

  test("selects image-mode validation, encoding, and pacing behavior", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const base = {
      width: 2,
      height: 3,
      format: IMG_FORMAT_PNG,
      rotation: 0,
      seq: 1,
      timestampUs: 1n,
    };
    expect(isUsablePngFrame({ ...base, image: png })).toBe(true);
    expect(isUsablePngFrame({ ...base, image: Buffer.from("not png") })).toBe(false);
    const pngBehavior = grpcImageModeBehavior("png", 60);
    expect(pngBehavior.encoderInputFormat).toBe("png");
    expect(pngBehavior.predecodeMaxFps).toBe(60);
    expect(pngBehavior.needsEncoderFollowUp(false, true)).toBe(true);
    expect(pngBehavior.needsEncoderFollowUp(true, false)).toBe(true);
    expect(pngBehavior.needsEncoderFollowUp(true, true)).toBe(false);

    const rgbBehavior = grpcImageModeBehavior("rgb888", 24);
    expect(rgbBehavior.encoderInputFormat).toBe("rgb24");
    expect(rgbBehavior.predecodeMaxFps).toBeUndefined();
    expect(rgbBehavior.needsEncoderFollowUp(false, true)).toBe(true);
    expect(rgbBehavior.needsEncoderFollowUp(true, false)).toBe(true);
    expect(rgbBehavior.needsEncoderFollowUp(true, true)).toBe(false);

    const mmapBehavior = grpcImageModeBehavior("mmap", 60);
    expect(mmapBehavior.encoderInputFormat).toBe("rgb24");
    expect(mmapBehavior.predecodeMaxFps).toBeUndefined();
    expect(mmapBehavior.needsEncoderFollowUp(false, true)).toBe(true);
    expect(mmapBehavior.needsEncoderFollowUp(true, false)).toBe(true);
    expect(mmapBehavior.needsEncoderFollowUp(true, true)).toBe(false);
  });

  test("treats an empty 0x0 MMAP notification as an inactive-display marker", () => {
    let readCalls = 0;
    const result = readMmapImageNotification(
      {
        width: 0,
        height: 0,
        format: IMG_FORMAT_RGB888,
        rotation: 0,
        image: Buffer.alloc(0),
        seq: 7,
        timestampUs: 1_000_000n,
      },
      () => {
        readCalls++;
        throw new Error("inactive display must not read the MMAP region");
      },
    );

    expect(result).toEqual({ image: null, read: null });
    expect(readCalls).toBe(0);
  });

  test("uses the oriented screenshot dimensions and touch coordinate space", () => {
    const geometry = resolveGrpcDisplayGeometry({
      inputWidth: 289,
      inputHeight: 641,
      nativeWidth: 1080,
      nativeHeight: 2400,
    });

    expect(geometry.encodedSize).toEqual({ width: 288, height: 640 });
    expect(geometry.touchSize).toEqual({ width: 1080, height: 2400 });
    expect(geometry.mapTouch(0.25, 0.75)).toEqual({ x: 270, y: 1800 });
    expect(geometry.mapTouch(1, 1)).toEqual({ x: 1079, y: 2399 });
  });

  test("drops MMAP notifications during cooldown without a trailing snapshot", () => {
    const clock = new FakeMmapSchedulerClock();
    const diagnostics = new GrpcCaptureDiagnosticsTracker({
      imageMode: "mmap",
      windowCapacity: 8,
    });
    const consumed: Array<{ seq: number; receivedAtMs: number }> = [];
    const scheduler = new GrpcMmapNotificationScheduler({
      maxFps: 20,
      clock,
      onPacingEvent: (event) => diagnostics.recordGrpcMessage(event),
      consume(image, receivedAtMs) {
        consumed.push({ seq: image.seq, receivedAtMs });
        diagnostics.recordUsableImage(
          { ...image, image: Buffer.alloc(3) },
          receivedAtMs,
          receivedAtMs,
        );
      },
    });
    const push = (image: EmuImage, receivedAtMs: number) => {
      diagnostics.recordGrpcMessage(
        "received",
        { messageBytes: 10, pacingDelayMs: 0 },
        clock.now(),
      );
      scheduler.push(image, receivedAtMs);
    };

    push(mmapNotification(1, 1_000_000n), 1_000);
    expect(consumed).toHaveLength(0);
    clock.flushMicrotasks();
    expect(consumed).toEqual([{ seq: 1, receivedAtMs: 1_000 }]);

    clock.advance(10);
    push(mmapNotification(2, 1_050_000n), 1_010);
    clock.advance(10);
    push(mmapNotification(3, 1_100_000n), 1_020);
    expect(consumed).toHaveLength(1);

    clock.advance(29);
    expect(consumed).toHaveLength(1);
    clock.advance(1);
    expect(consumed).toHaveLength(1);

    push(mmapNotification(4, 1_150_000n), 1_050);
    clock.flushMicrotasks();
    expect(consumed).toEqual([
      { seq: 1, receivedAtMs: 1_000 },
      { seq: 4, receivedAtMs: 1_050 },
    ]);
    expect(diagnostics.snapshot()).toMatchObject({
      rawGrpcMessagesReceived: 4,
      rawGrpcMessagesEmitted: 2,
      rawGrpcMessagesCoalesced: 2,
      usableImages: 2,
      sequenceGaps: 2,
      grpcMessageBytesReceived: 40,
      transportBytes: 6,
    });
    scheduler.close();
  });

  test("selects newest metadata from a synchronous MMAP decode backlog", () => {
    const clock = new FakeMmapSchedulerClock();
    const consumed: number[] = [];
    const events: string[] = [];
    const scheduler = new GrpcMmapNotificationScheduler({
      maxFps: 60,
      clock,
      consume: (image) => consumed.push(image.seq),
      onPacingEvent: (event) => events.push(event),
    });

    scheduler.push(mmapNotification(1, 1n), 1);
    scheduler.push(mmapNotification(2, 2n), 2);
    scheduler.push(mmapNotification(3, 3n), 3);
    expect(consumed).toEqual([]);

    clock.flushMicrotasks();
    expect(consumed).toEqual([3]);
    expect(events).toEqual(["coalesced", "coalesced", "emitted"]);
  });

  test("cancels a pending MMAP snapshot on abort", () => {
    const clock = new FakeMmapSchedulerClock();
    const abort = new AbortController();
    const consumed: number[] = [];
    const scheduler = new GrpcMmapNotificationScheduler({
      maxFps: 10,
      clock,
      signal: abort.signal,
      consume: (image) => consumed.push(image.seq),
    });

    scheduler.push(mmapNotification(1, 1n), 1);
    clock.flushMicrotasks();
    clock.advance(10);
    scheduler.push(mmapNotification(2, 2n), 2);
    abort.abort();
    clock.advance(200);
    scheduler.push(mmapNotification(3, 3n), 3);

    expect(consumed).toEqual([1]);
    expect(() => scheduler.close()).not.toThrow();
  });

  test("learns a robust boundary cadence without retaining idle gaps", () => {
    const cadence = new GrpcAccessUnitBoundaryCadence(1_000 / 60);
    cadence.recordFreshImage(0);
    expect(cadence.boundaryDelayMs()).toBe(100);

    for (const now of [50, 100, 150, 200]) cadence.recordFreshImage(now);
    expect(cadence.boundaryDelayMs()).toBe(75);

    // An isolated slower frame does not dominate the rolling estimate.
    cadence.recordFreshImage(300);
    expect(cadence.boundaryDelayMs()).toBe(75);

    // A static pause is ignored rather than poisoning the learned cadence.
    cadence.recordFreshImage(1_000);
    expect(cadence.boundaryDelayMs()).toBe(75);

    // A genuinely slow source is learned, but final-frame latency stays bounded.
    const slowCadence = new GrpcAccessUnitBoundaryCadence(1_000 / 60);
    slowCadence.recordFreshImage(0);
    slowCadence.recordFreshImage(1_000);
    expect(slowCadence.boundaryDelayMs()).toBe(100);
    slowCadence.recordFreshImage(2_000);
    expect(slowCadence.boundaryDelayMs()).toBe(250);
  });

  test("serializes and coalesces encoder resets without clearing queued packets", async () => {
    const queuedPackets = ["encoded-before-reset"];
    const createRequests: Array<{
      announceSize: boolean;
      clearPending: boolean;
    }> = [];
    let nextId = 0;
    let active = 0;
    let maxActive = 0;
    let releaseFirstClose!: () => void;
    const firstClose = new Promise<void>((resolve) => {
      releaseFirstClose = resolve;
    });

    const lifecycle = new GrpcEncoderLifecycle((restart) => {
      createRequests.push(restart);
      if (restart.clearPending) queuedPackets.length = 0;
      const id = ++nextId;
      let encoderClosed = false;
      active++;
      maxActive = Math.max(maxActive, active);
      return {
        async close() {
          if (encoderClosed) return;
          encoderClosed = true;
          if (id === 1) await firstClose;
          active--;
        },
      };
    });

    await lifecycle.restart({ announceSize: false, clearPending: false });
    const restarting = lifecycle.restart({
      announceSize: true,
      clearPending: false,
    });
    const coalesced = lifecycle.restart({
      announceSize: false,
      clearPending: false,
    });

    expect(restarting).toBe(coalesced);
    expect(createRequests).toHaveLength(1);
    releaseFirstClose();
    await restarting;

    expect(createRequests).toEqual([
      { announceSize: false, clearPending: false },
      { announceSize: true, clearPending: false },
    ]);
    expect(queuedPackets).toEqual(["encoded-before-reset"]);
    expect(maxActive).toBe(1);

    await lifecycle.close();
    expect(active).toBe(0);
  });

  test("does not lose a reset requested as the lifecycle drain completes", async () => {
    const createRequests: Array<{
      announceSize: boolean;
      clearPending: boolean;
    }> = [];
    let boundaryRestart: Promise<unknown> | null = null;
    let lifecycle!: GrpcEncoderLifecycle<{ close(): Promise<void> }>;
    lifecycle = new GrpcEncoderLifecycle((restart) => {
      createRequests.push(restart);
      if (createRequests.length === 1) {
        queueMicrotask(() => {
          queueMicrotask(() => {
            boundaryRestart = lifecycle.restart({
              announceSize: true,
              clearPending: false,
            });
          });
        });
      }
      return { async close() {} };
    });

    await lifecycle.restart({ announceSize: false, clearPending: false });
    await Promise.resolve();
    expect(boundaryRestart).not.toBeNull();
    await boundaryRestart;

    expect(createRequests).toEqual([
      { announceSize: false, clearPending: false },
      { announceSize: true, clearPending: false },
    ]);
    await lifecycle.close();
  });

  test("bounds queued H.264 bytes at a decodable keyframe boundary", () => {
    const config: VideoFrame = {
      ...CONFIG_FRAME,
      data: Buffer.from([0x67, 0x01]),
    };
    const firstKey: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x65, 0x01]),
    };
    const delta: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.alloc(5, 0x41),
      isKey: false,
    };
    const latestKey: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x65, 0x02]),
    };
    const queue = new GrpcVideoPacketQueue(10);

    expect(queue.push(config).queued).toBe(true);
    expect(queue.push(firstKey).queued).toBe(true);
    expect(queue.push(delta).queued).toBe(true);
    expect(queue.push(latestKey)).toEqual({
      queued: true,
      needsKeyFrame: false,
    });

    expect(queue.byteLength).toBe(4);
    expect(queue.shift()).toBe(config);
    expect(queue.shift()).toBe(latestKey);
    expect(queue.shift()).toBeUndefined();
  });

  test("keeps the config associated with the retained keyframe", () => {
    const configA: VideoFrame = {
      ...CONFIG_FRAME,
      data: Buffer.from([0x67, 0x01]),
    };
    const firstKey: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x65, 0x00]),
    };
    const oldDelta: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.alloc(5, 0x40),
      isKey: false,
    };
    const retainedKey: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x65, 0x01]),
    };
    const retainedDelta: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x41]),
      isKey: false,
    };
    const configB: VideoFrame = {
      ...CONFIG_FRAME,
      data: Buffer.from([0x67, 0x02]),
    };
    const queue = new GrpcVideoPacketQueue(12);

    queue.push(configA);
    queue.push(firstKey);
    queue.push(oldDelta);
    queue.push(retainedKey);
    queue.push(retainedDelta);
    expect(queue.push(configB)).toEqual({
      queued: true,
      needsKeyFrame: false,
    });

    expect(queue.shift()).toBe(configA);
    expect(queue.shift()).toBe(retainedKey);
    expect(queue.shift()).toBe(retainedDelta);
    expect(queue.shift()).toBe(configB);
    expect(queue.shift()).toBeUndefined();
  });

  test("drops deltas and requests a keyframe when no safe queue boundary exists", () => {
    const config: VideoFrame = {
      ...CONFIG_FRAME,
      data: Buffer.from([0x67, 0x01]),
    };
    const delta: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.alloc(4, 0x41),
      isKey: false,
    };
    const key: VideoFrame = {
      ...KEY_FRAME,
      data: Buffer.from([0x65, 0x01]),
    };
    const queue = new GrpcVideoPacketQueue(8);

    queue.push(config);
    queue.push(delta);
    expect(queue.push(delta)).toEqual({
      queued: false,
      needsKeyFrame: true,
    });
    expect(queue.byteLength).toBe(0);
    expect(queue.push(delta).queued).toBe(false);
    expect(queue.push(config).queued).toBe(false);
    expect(queue.push(key).queued).toBe(true);

    expect(queue.shift()).toBe(config);
    expect(queue.shift()).toBe(key);
    expect(queue.shift()).toBeUndefined();
  });

  test("reports cumulative gRPC capture loss, source timing, and encoder writes", () => {
    const diagnostics = new GrpcCaptureDiagnosticsTracker({
      imageMode: "mmap",
      windowCapacity: 4,
    });
    const pacingEvents = [
      "received",
      "emitted",
      "received",
      "coalesced",
      "received",
      "emitted",
      "received",
      "coalesced",
      "received",
      "emitted",
    ] as const;
    for (const [index, event] of pacingEvents.entries()) {
      diagnostics.recordGrpcMessage(
        event,
        { messageBytes: 10, pacingDelayMs: 0 },
        100 + index * 10,
      );
    }

    diagnostics.recordUsableImage(
      { seq: 10, timestampUs: 1_000_000n, image: Buffer.alloc(20) },
      1_002,
      1_002,
    );
    diagnostics.recordUsableImage(
      { seq: 12, timestampUs: 1_020_000n, image: Buffer.alloc(22) },
      1_025,
      1_026,
    );
    diagnostics.recordUsableImage(
      { seq: 13, timestampUs: 1_050_000n, image: Buffer.alloc(24) },
      1_057,
      1_058,
    );
    diagnostics.recordImageDecode({ messageBytes: 10, decodeMs: 0.2 });
    diagnostics.recordImageDecode({ messageBytes: 10, decodeMs: 0.4 });
    diagnostics.recordMmapRead({
      image: Buffer.alloc(20),
      attempts: 2,
      bytesRead: 80,
      readMs: 1.5,
    });
    diagnostics.recordMmapRead({
      image: null,
      attempts: 3,
      bytesRead: 144,
      readMs: 2.5,
    });
    diagnostics.recordEncoderWrite(false, true, 24, 2_000);
    diagnostics.recordEncoderWrite(false, false, 24, 2_010);
    diagnostics.recordEncoderWrite(true, true, 24, 2_015);
    diagnostics.recordEncoderWrite(false, true, 24, 2_020);

    expect(diagnostics.snapshot()).toEqual({
      imageMode: "mmap",
      encoderName: "libx264",
      rawGrpcMessagesReceived: 5,
      rawGrpcMessagesEmitted: 3,
      rawGrpcMessagesCoalesced: 2,
      usableImages: 3,
      sourceTimestampFps: 60,
      rawMessageReceiveFps: 50,
      usableImageFps: 35.7,
      freshEncoderWriteFps: 50,
      sequenceGaps: 1,
      imagePayloadBytes: 24,
      transportBytes: 66,
      grpcMessageBytesReceived: 50,
      mmapFileBytesRead: 224,
      mmapReadRetries: 3,
      mmapTornFramesDropped: 1,
      sourceTimestampIntervalMs: {
        windowSamples: 2,
        latest: 30,
        p50: 10,
        p95: 30,
        max: 30,
      },
      rawMessageReceiveIntervalMs: {
        windowSamples: 4,
        latest: 20,
        p50: 20,
        p95: 20,
        max: 20,
      },
      productionToReceiveLatencyMs: {
        windowSamples: 3,
        latest: 7,
        p50: 5,
        p95: 7,
        max: 7,
      },
      productionToUsableLatencyMs: {
        windowSamples: 3,
        latest: 8,
        p50: 6,
        p95: 8,
        max: 8,
      },
      protobufDecodeTimeMs: {
        windowSamples: 2,
        latest: 0.4,
        p50: 0.4,
        p95: 0.4,
        max: 0.4,
      },
      sharedReadCopyTimeMs: {
        windowSamples: 2,
        latest: 2.5,
        p50: 2.5,
        p95: 2.5,
        max: 2.5,
      },
      freshEncoderWriteAttempts: 3,
      repeatEncoderWriteAttempts: 1,
      acceptedEncoderWrites: 3,
      encoderBackpressureRejections: 1,
    });
  });

  test("resets active cadence after a long idle without clearing latency history", () => {
    const diagnostics = new GrpcCaptureDiagnosticsTracker({
      imageMode: "mmap",
      windowCapacity: 8,
    });
    const image = Buffer.alloc(1);
    const record = (seq: number, timestampUs: bigint, atMs: number) => {
      diagnostics.recordGrpcMessage("received", undefined, atMs);
      diagnostics.recordUsableImage({ seq, timestampUs, image }, atMs, atMs);
      diagnostics.recordEncoderWrite(false, true, image.length, atMs);
    };

    record(1, 1_000_000n, 1_000);
    record(2, 1_020_000n, 1_020);
    expect(diagnostics.snapshot()).toMatchObject({
      sourceTimestampFps: 50,
      rawMessageReceiveFps: 50,
      usableImageFps: 50,
      freshEncoderWriteFps: 50,
    });

    // Three seconds with no source image begins a new active burst. The idle
    // interval itself is not averaged into any cadence window.
    record(3, 4_020_000n, 4_020);
    expect(diagnostics.snapshot()).toMatchObject({
      sourceTimestampFps: null,
      rawMessageReceiveFps: null,
      usableImageFps: null,
      freshEncoderWriteFps: null,
    });
    record(4, 4_045_000n, 4_045);

    expect(diagnostics.snapshot()).toMatchObject({
      sourceTimestampFps: 40,
      rawMessageReceiveFps: 40,
      usableImageFps: 40,
      freshEncoderWriteFps: 40,
      sourceTimestampIntervalMs: {
        windowSamples: 1,
        latest: 25,
        p50: 25,
        p95: 25,
        max: 25,
      },
      rawMessageReceiveIntervalMs: {
        windowSamples: 1,
        latest: 25,
        p50: 25,
        p95: 25,
        max: 25,
      },
      productionToReceiveLatencyMs: { windowSamples: 4 },
      productionToUsableLatencyMs: { windowSamples: 4 },
    });
  });

  test("refreshes native touch size only after the display-size signal changes", async () => {
    let displaySizeOutput = "Physical size: 1440x2960\nOverride size: 1080x2220\n";
    let probeCalls = 0;
    let failProbe = false;
    const updates: Array<{ width: number; height: number }> = [];
    const monitor = new GrpcNativeTouchGeometryMonitor({
      initialDisplaySizeSignal: parseDisplaySizeSignal(displaySizeOutput),
      readDisplaySizeSignal: async () => parseDisplaySizeSignal(displaySizeOutput),
      readNativeImage: async () => {
        probeCalls++;
        if (failProbe) throw new Error("PNG probe failed");
        return { width: 1200, height: 2400 };
      },
      onNativeSize: (size) => updates.push(size),
    });
    const signal = new AbortController().signal;

    await monitor.poll(signal);
    await monitor.poll(signal);
    expect(probeCalls).toBe(0);

    displaySizeOutput = "Physical size: 1440x2960\nOverride size: 900x1850\n";
    await monitor.poll(signal);
    expect(probeCalls).toBe(1);
    expect(updates).toEqual([{ width: 1200, height: 2400 }]);

    await monitor.poll(signal);
    expect(probeCalls).toBe(1);

    displaySizeOutput = "Physical size: 1000x2000\n";
    failProbe = true;
    await expect(monitor.poll(signal)).rejects.toThrow("PNG probe failed");
    failProbe = false;
    await monitor.poll(signal);
    expect(probeCalls).toBe(3);
    expect(updates.at(-1)).toEqual({ width: 1200, height: 2400 });
  });

  test("reruns a forced native-size probe and suppresses its stale result", async () => {
    let resolveFirstProbe!: (size: { width: number; height: number }) => void;
    let probeCalls = 0;
    const updates: Array<{ width: number; height: number }> = [];
    const monitor = new GrpcNativeTouchGeometryMonitor({
      initialDisplaySizeSignal: "physical:1080x2400",
      readDisplaySizeSignal: async () => "physical:1080x2400",
      readNativeImage: async () => {
        probeCalls++;
        if (probeCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstProbe = resolve;
          });
        }
        return { width: 1080, height: 2400 };
      },
      onNativeSize: (size) => updates.push(size),
    });
    const signal = new AbortController().signal;

    const firstRotation = monitor.poll(signal, true);
    await Promise.resolve();
    const secondRotation = monitor.poll(signal, true);
    resolveFirstProbe({ width: 2400, height: 1080 });
    await Promise.all([firstRotation, secondRotation]);

    expect(probeCalls).toBe(2);
    expect(updates).toEqual([{ width: 1080, height: 2400 }]);
  });

  test("parses bounded physical and override size signals", () => {
    expect(parseDisplaySizeSignal("Physical size: 1440x2960\nOverride size: 1080x2220\n")).toBe(
      "physical:1440x2960;override:1080x2220",
    );
    expect(() => parseDisplaySizeSignal("size unavailable")).toThrow(
      "could not parse emulator display size",
    );
    expect(() => parseDisplaySizeSignal("x".repeat(4_097))).toThrow(
      "display size response exceeds 4096 byte limit",
    );
  });

  test("releases interrupted touch and key downs with a cleanup signal", async () => {
    const calls: Array<{
      kind: "touch" | "key";
      value: unknown;
      signal: AbortSignal | undefined;
    }> = [];
    const interrupted = new AbortController();
    const cleanup = new AbortController();
    let interruptTouch = true;
    let interruptKey = true;
    const input = new GrpcInputState({
      async sendTouch(points, signal) {
        calls.push({ kind: "touch", value: points, signal });
        if (interruptTouch) {
          interruptTouch = false;
          throw new Error("touch interrupted");
        }
      },
      async sendKey(event, signal) {
        calls.push({ kind: "key", value: event, signal });
        if (interruptKey) {
          interruptKey = false;
          throw new Error("key interrupted");
        }
      },
    });

    await expect(
      input.sendTouch([{ x: 120, y: 240, identifier: 7, pressure: 1 }], interrupted.signal),
    ).rejects.toThrow("touch interrupted");
    await expect(
      input.sendKey({ evdev: 29, eventType: "down" }, interrupted.signal),
    ).rejects.toThrow("key interrupted");

    await input.releaseAll(cleanup.signal);

    expect(calls.slice(2).map(({ kind, value }) => ({ kind, value }))).toEqual([
      {
        kind: "touch",
        value: [{ x: 120, y: 240, identifier: 7, pressure: 0 }],
      },
      {
        kind: "key",
        value: { evdev: 29, eventType: "up" },
      },
    ]);
    expect(calls[2]?.signal).toBe(cleanup.signal);
    expect(calls[3]?.signal).toBe(cleanup.signal);
    expect(cleanup.signal.aborted).toBe(false);
  });

  test("validates the normalized text shared by both control backends", () => {
    expect(normalizeGrpcText("hello\nworld")).toBe("hello\nworld");
    expect(() => normalizeGrpcText(`${"a".repeat(300)}é`)).toThrow("ASCII text only");

    const parsed = parseGesture({
      type: "text",
      text: `${"a".repeat(300)}é`,
    });
    const compiled = compileGesture(parsed, {
      width: 1080,
      height: 2400,
    }).gesture;
    if (compiled.type !== "text") throw new Error("expected text gesture");
    expect(compiled.text).toBe("a".repeat(300));
    expect(normalizeGrpcGestureText(compiled)).toBe("a".repeat(300));
  });

  test("becomes ready only after H.264 config and a keyframe", async () => {
    const gate = new H264StartupGate();
    const signal = new AbortController().signal;
    let ready = false;
    const waiting = gate.wait(signal, 1_000).then(() => {
      ready = true;
    });

    gate.observe(SPS_FRAME);
    await Promise.resolve();
    expect(ready).toBe(false);

    gate.observe(KEY_FRAME);
    await Promise.resolve();
    expect(ready).toBe(false);

    gate.observe(PPS_FRAME);
    await waiting;
    expect(ready).toBe(true);
  });

  test("rejects startup when the encoder fails after emitting config", async () => {
    const gate = new H264StartupGate();
    const waiting = gate.wait(new AbortController().signal, 1_000);
    gate.observe(CONFIG_FRAME);
    gate.fail(new Error("ffmpeg exited before producing a keyframe"));

    await expect(waiting).rejects.toThrow("ffmpeg exited before producing a keyframe");
  });

  test("bounds H.264 startup readiness with abort and timeout", async () => {
    const aborted = new AbortController();
    const abortWait = new H264StartupGate().wait(aborted.signal, 1_000);
    aborted.abort(new Error("switch cancelled"));
    await expect(abortWait).rejects.toThrow("switch cancelled");

    await expect(new H264StartupGate().wait(new AbortController().signal, 5)).rejects.toThrow(
      "timed out waiting for decodable H.264 output",
    );
  });
});

class FakeGrpcClient implements GrpcSessionClient {
  readonly keys: KeyboardEventRequest[] = [];
  readonly touches: unknown[] = [];
  closed = false;
  streamImage:
    | ((image: EmuImage, source: GrpcScreenshotImageSource, receivedAtMs: number) => void)
    | null = null;
  sessionError: ((error: Error) => void) | null = null;

  constructor(
    readonly probe: EmuImage,
    readonly emitInitialStreamImage = true,
  ) {}

  readonly probeFormats: ImageFormatRequest[] = [];
  streamFormat: ImageFormatRequest | null = null;
  streamMaxFps: number | undefined;

  async getScreenshot(format: ImageFormatRequest): Promise<EmuImage> {
    this.probeFormats.push(format);
    return this.probe;
  }

  streamScreenshot(
    format: ImageFormatRequest,
    onImage: (image: EmuImage, source: GrpcScreenshotImageSource, receivedAtMs: number) => void,
    signal: AbortSignal,
    _options?: {
      maxFps?: number;
      onPacingEvent?: (event: "received" | "emitted" | "coalesced") => void;
    },
  ): Promise<void> {
    this.streamFormat = format;
    this.streamMaxFps = _options?.maxFps;
    this.streamImage = onImage;
    if (this.emitInitialStreamImage) onImage(this.probe, "stream", Date.now());
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async sendTouch(points: unknown[]): Promise<void> {
    this.touches.push(points);
  }

  async sendKey(event: KeyboardEventRequest): Promise<void> {
    this.keys.push(event);
  }

  onSessionError(listener: (error: Error) => void): () => void {
    this.sessionError = listener;
    return () => {
      if (this.sessionError === listener) this.sessionError = null;
    };
  }

  close(): void {
    this.closed = true;
  }
}

class FakeGrpcEncoder implements GrpcSessionEncoder {
  writable = true;
  readonly width: number;
  readonly height: number;
  readonly quarterTurn: QuarterTurn;
  closed = false;
  writes = 0;
  lastBuffer: Buffer | null = null;
  acceptedWrites = 0;
  #published = false;

  constructor(
    readonly options: H264EncoderOpts,
    readonly behavior: {
      writeResults?: boolean[];
      publishAfterAcceptedWrites?: number;
      autoBackpressure?: boolean;
    } = {},
  ) {
    this.width = options.width;
    this.height = options.height;
    this.quarterTurn = options.quarterTurn ?? 0;
  }

  write(_rgb: Buffer, _ptsUs: bigint): boolean {
    this.writes++;
    this.lastBuffer = _rgb;
    const accepted = this.behavior.writeResults?.shift() ?? true;
    if (!accepted) return false;
    this.acceptedWrites++;
    if (this.behavior.autoBackpressure) this.writable = false;
    if (
      !this.#published &&
      this.acceptedWrites >= (this.behavior.publishAfterAcceptedWrites ?? 1)
    ) {
      this.#published = true;
      this.options.onFrame(CONFIG_FRAME);
      this.options.onFrame(KEY_FRAME);
    }
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function integrationImage(rotation = 0, width = 4, height = 6): EmuImage {
  return {
    width,
    height,
    format: IMG_FORMAT_PNG,
    rotation,
    image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    seq: rotation + 1,
    timestampUs: BigInt(rotation + 1),
  };
}

function integrationRuntime(
  client: GrpcSessionClient,
  encoders: FakeGrpcEncoder[],
  encoderBehavior: {
    writeResults?: boolean[];
    publishAfterAcceptedWrites?: number;
    autoBackpressure?: boolean;
  } = {},
): GrpcSessionRuntime {
  return {
    async resolveEncoder() {
      return "libx264";
    },
    reportEncoderFailure() {},
    async ensureEndpoint() {
      return { port: 8554, token: "token", avdName: "Pixel_9" };
    },
    createClient: () => client,
    createEncoder: (options) => {
      const encoder = new FakeGrpcEncoder(options, encoderBehavior);
      encoders.push(encoder);
      return encoder;
    },
    async isDeviceAwake() {
      return true;
    },
    async wakeDevice() {},
    async sleep() {},
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition was not reached");
}

describe("startGrpcSession integration", () => {
  test("consumes buffered RGB frames during encoder backpressure and submits the newest", async () => {
    const width = 540,
      height = 1170,
      count = 8;
    const frame = (seq: number) => {
      const pixels = Buffer.alloc(width * height * 3);
      pixels.writeUInt32LE(seq);
      return grpcFrame(
        encodeEmulatorImage({ format: IMG_FORMAT_RGB888, width, height, image: pixels, seq }),
      );
    };
    let source: ServerHttp2Stream | undefined;
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      stream.on("error", () => {});
      stream.resume();
      const streaming = String(headers[":path"]).endsWith("/streamScreenshot");
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        ...(streaming ? {} : { "grpc-status": "0" }),
      });
      if (streaming) {
        source = stream;
        stream.write(frame(0));
      } else stream.end(frame(0));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const endpoint = { port: address.port, token: null, avdName: "test" };
    const client = new EmulatorGrpcClient(endpoint);
    const encoders: FakeGrpcEncoder[] = [];
    let session: Awaited<ReturnType<typeof startGrpcSession>> | undefined;
    try {
      session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "rgb888",
          inputSource: "grpc",
        },
        {
          readDisplaySizeSignal: async () => `physical:${width}x${height}`,
          runtime: {
            ...integrationRuntime(client, encoders, { autoBackpressure: true }),
            ensureEndpoint: async () => endpoint,
          },
        },
      );
      for (let seq = 1; seq <= count; seq++) source!.write(frame(seq));
      await waitFor(() => session!.diagnostics!().grpcCapture!.usableImages === count + 1);
      expect(encoders[0]!.acceptedWrites).toBe(1);
      encoders[0]!.writable = true;
      encoders[0]!.options.onWritable!();
      expect(encoders[0]!.acceptedWrites).toBe(2);
      expect(encoders[0]!.lastBuffer!.readUInt32LE()).toBe(count);
    } finally {
      await session?.close();
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each([false, true])(
    "recovers or fails a missing drain when writable=%s",
    async (writable) => {
      const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
      const client = new FakeGrpcClient(rgb);
      const encoders: FakeGrpcEncoder[] = [];
      const session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "rgb888",
          inputSource: "grpc",
        },
        {
          encoderDrainTimeoutMs: 25,
          readDisplaySizeSignal: async () => "physical:4x6",
          runtime: integrationRuntime(client, encoders, { autoBackpressure: true }),
        },
      );
      try {
        const failures: string[] = [];
        session.onFatal((failure) => failures.push(failure.code!));
        client.streamImage!({ ...rgb, seq: 2 }, "stream", Date.now());
        encoders[0]!.writable = writable;
        await waitFor(() => (writable ? encoders[0]!.acceptedWrites === 2 : failures.length > 0));
        expect(failures).toEqual(writable ? [] : ["encoder-exit"]);
        expect(encoders[0]!.writes).toBe(writable ? 2 : 1);
      } finally {
        await session.close();
      }
    },
  );

  test("fails startup promptly if the encoder never drains", async () => {
    const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    await expect(
      startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "rgb888",
          inputSource: "grpc",
        },
        {
          encoderDrainTimeoutMs: 25,
          readDisplaySizeSignal: async () => "physical:4x6",
          runtime: integrationRuntime(client, encoders, {
            autoBackpressure: true,
            publishAfterAcceptedWrites: 2,
          }),
        },
      ),
    ).rejects.toThrow("ffmpeg input remained backpressured for 25ms");
    expect(client.closed).toBe(true);
    expect(encoders[0]!.closed).toBe(true);
  });

  test("a successful drain or close cancels the stall watchdog", async () => {
    const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
      },
      {
        encoderDrainTimeoutMs: 25,
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, { autoBackpressure: true }),
      },
    );
    const failures: string[] = [];
    session.onFatal((failure) => failures.push(failure.message));
    try {
      encoders[0]!.writable = true;
      encoders[0]!.options.onWritable!();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(failures).toEqual([]);
      client.streamImage!({ ...rgb, seq: 2 }, "stream", Date.now());
      await session.close();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(failures).toEqual([]);
      expect(encoders[0]!.acceptedWrites).toBe(2);
    } finally {
      await session.close();
    }
  });

  test("ignores a synchronous writable callback during encoder construction", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: {
          ...integrationRuntime(client, encoders),
          createEncoder(options) {
            options.onWritable!();
            const encoder = new FakeGrpcEncoder(options);
            encoders.push(encoder);
            return encoder;
          },
        },
      },
    );
    expect(encoders[0]!.acceptedWrites).toBe(1);
    await session.close();
  });

  test.each(["png", "rgb888"] as const)(
    "%s handoff submits immediately whenever the encoder is ready",
    async (grpcImageMode) => {
      const rgb =
        grpcImageMode === "png"
          ? integrationImage()
          : { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
      const client = new FakeGrpcClient(rgb);
      const encoders: FakeGrpcEncoder[] = [];
      const session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode,
          inputSource: "grpc",
          maxFps: 1,
        },
        {
          readDisplaySizeSignal: async () => "physical:4x6",
          runtime: integrationRuntime(client, encoders),
        },
      );
      try {
        const initial = encoders[0]!.acceptedWrites;
        for (let seq = 2; seq <= 5; seq++) {
          client.streamImage!({ ...rgb, seq, image: Buffer.from(rgb.image) }, "stream", Date.now());
          expect(encoders[0]!.acceptedWrites).toBe(initial + seq - 1);
        }
      } finally {
        await session.close();
      }
    },
  );

  test("RGB handoff resumes the newest pending frame on drain without polling", async () => {
    const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const behavior = { writeResults: [true] };
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
        maxFps: 1,
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, behavior),
      },
    );
    try {
      const encoder = encoders[0]!;
      behavior.writeResults.push(false);
      client.streamImage!({ ...rgb, seq: 2 }, "stream", Date.now());
      const attempts = encoder.writes;
      client.streamImage!({ ...rgb, seq: 3, image: Buffer.alloc(72, 3) }, "stream", Date.now());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(encoder.writes).toBe(attempts);
      expect(encoder.options.onWritable).toBeDefined();
      encoder.options.onWritable!();
      expect(encoder.acceptedWrites).toBe(2);
      expect(encoder.lastBuffer).toEqual(Buffer.alloc(72, 3));
      encoder.options.onWritable!();
      expect(encoder.acceptedWrites).toBe(2);
      await session.close();
      encoder.options.onWritable!();
      expect(encoder.acceptedWrites).toBe(2);
    } finally {
      await session.close();
    }
  });

  test("ignores stale drains after replacing a backpressured encoder", async () => {
    const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, { autoBackpressure: true }),
      },
    );
    try {
      client.streamImage!({ ...rgb, width: 6, height: 4 }, "stream", Date.now());
      await waitFor(() => encoders[1]?.acceptedWrites === 1);
      expect(encoders[0]!.closed).toBe(true);
      client.streamImage!(
        { ...rgb, width: 6, height: 4, image: Buffer.alloc(72, 9) },
        "stream",
        Date.now(),
      );
      encoders[0]!.options.onWritable!();
      expect(encoders[1]!.acceptedWrites).toBe(1);
      encoders[1]!.writable = true;
      encoders[1]!.options.onWritable!();
      expect(encoders[1]!.acceptedWrites).toBe(2);
      expect(encoders[1]!.lastBuffer).toEqual(Buffer.alloc(72, 9));
    } finally {
      await session.close();
    }
  });

  test.each(["software", "hardware"] as const)(
    "resolves %s once and keeps the backend across size changes",
    async (encoder) => {
      const client = new FakeGrpcClient(integrationImage());
      const encoders: FakeGrpcEncoder[] = [];
      const resolved = encoder === "hardware" ? "h264_videotoolbox" : "libx264";
      const requests: string[] = [];
      const session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "png",
          inputSource: "grpc",
          encoder,
        },
        {
          readDisplaySizeSignal: async () => "physical:4x6",
          runtime: {
            ...integrationRuntime(client, encoders),
            async resolveEncoder(requested, signal) {
              expect(signal.aborted).toBe(false);
              requests.push(requested);
              return resolved;
            },
          },
        },
      );
      try {
        expect(requests).toEqual([encoder]);
        expect(encoders[0]!.options.encoderName).toBe(resolved);
        expect(session.diagnostics?.().grpcCapture?.encoderName).toBe(resolved);
        client.streamImage!(integrationImage(0, 6, 4), "stream", Date.now());
        await waitFor(() => encoders.length === 2);
        expect(encoders[1]!.options.encoderName).toBe(resolved);
        expect(requests).toHaveLength(1);
      } finally {
        await session.close();
      }
    },
  );

  test("reports unexpected hardware encoder exits to invalidate availability", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const failures: Array<{ encoderName: string; message: string }> = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
        encoder: "hardware",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: {
          ...integrationRuntime(client, encoders),
          async resolveEncoder() {
            return "h264_videotoolbox";
          },
          reportEncoderFailure(encoderName, message) {
            failures.push({ encoderName, message });
          },
        },
      },
    );
    try {
      const fatal: string[] = [];
      session.onFatal((failure) => fatal.push(failure.message));
      encoders[0]!.options.onExit("ffmpeg hardware session exhausted");
      encoders[0]!.options.onExit("duplicate exit");
      expect(failures).toEqual([
        {
          encoderName: "h264_videotoolbox",
          message: "ffmpeg hardware session exhausted",
        },
      ]);
      expect(fatal).toEqual(["ffmpeg hardware session exhausted"]);
    } finally {
      await session.close();
    }
  });

  test("does not report encoder failures during replacement, close, or abort", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const failures: string[] = [];
    const controller = new AbortController();
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
        encoder: "hardware",
        signal: controller.signal,
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: {
          ...integrationRuntime(client, encoders),
          async resolveEncoder() {
            return "h264_videotoolbox";
          },
          reportEncoderFailure(_encoderName, message) {
            failures.push(message);
          },
          createEncoder(options) {
            const encoder = new FakeGrpcEncoder(options);
            encoder.close = async () => {
              encoder.closed = true;
              options.onExit("encoder intentionally stopped");
            };
            encoders.push(encoder);
            return encoder;
          },
        },
      },
    );
    const fatal: string[] = [];
    session.onFatal((failure) => fatal.push(failure.message));
    try {
      client.streamImage!(integrationImage(0, 6, 4), "stream", Date.now());
      await waitFor(() => encoders.length === 2);
      expect(encoders[0]!.closed).toBe(true);
      encoders[0]!.options.onExit("late exit from replaced encoder");
      controller.abort();
      encoders[1]!.options.onExit("exit after abort");
      await session.close();
      expect(failures).toEqual([]);
      expect(fatal).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("does not invalidate hardware availability after a software encoder failure", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const failures: string[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: {
          ...integrationRuntime(client, encoders),
          reportEncoderFailure(_encoderName, message) {
            failures.push(message);
          },
        },
      },
    );
    try {
      encoders[0]!.options.onExit("libx264 failed");
      expect(failures).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("returns hardware probe failure before opening capture without trying software", async () => {
    const requested: string[] = [];
    let endpointCalls = 0;
    await expect(
      startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "png",
          inputSource: "grpc",
          encoder: "hardware",
        },
        {
          runtime: {
            async resolveEncoder(encoder) {
              requested.push(encoder);
              throw new Error("VideoToolbox hardware unavailable");
            },
            async ensureEndpoint() {
              endpointCalls++;
              throw new Error("must not open capture");
            },
          },
        },
      ),
    ).rejects.toThrow("VideoToolbox hardware unavailable");
    expect(requested).toEqual(["hardware"]);
    expect(endpointCalls).toBe(0);
  });

  test("RGB888 drains incoming frames independently of the encoder FPS limit", async () => {
    const width = 192;
    const height = 192;
    const frameCount = 120;
    const frame = (sequence: number): Buffer => {
      const pixels = Buffer.alloc(width * height * 3);
      pixels.writeUInt32LE(sequence);
      return grpcFrame(
        encodeEmulatorImage({
          format: IMG_FORMAT_RGB888,
          width,
          height,
          image: pixels,
          seq: sequence,
        }),
      );
    };
    let screenshotStream: ServerHttp2Stream | undefined;
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers) => {
      stream.on("error", () => {});
      stream.resume();
      const streaming = String(headers[":path"]).endsWith("/streamScreenshot");
      stream.respond({
        ":status": 200,
        "content-type": "application/grpc",
        ...(streaming ? {} : { "grpc-status": "0" }),
      });
      if (streaming) {
        screenshotStream = stream;
        stream.write(frame(0));
      } else {
        stream.end(frame(0));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing gRPC port");
    const endpoint = { port: address.port, token: null, avdName: "Pixel_9" };
    const client = new EmulatorGrpcClient(endpoint);
    const encoders: FakeGrpcEncoder[] = [];
    let session: Awaited<ReturnType<typeof startGrpcSession>> | undefined;
    try {
      session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "rgb888",
          inputSource: "grpc",
          maxFps: 30,
        },
        {
          readDisplaySizeSignal: async () => "physical:192x192",
          runtime: {
            ...integrationRuntime(client, encoders),
            ensureEndpoint: async () => endpoint,
          },
        },
      );
      // Large messages span multiple HTTP/2 chunks. Pausing the readable stream
      // must not turn a finite incoming burst into seconds of stale playback.
      for (let sequence = 1; sequence <= frameCount; sequence++) {
        screenshotStream!.write(frame(sequence));
      }
      const deadline = performance.now() + 2000;
      while (encoders[0]!.lastBuffer!.readUInt32LE() !== frameCount) {
        if (performance.now() >= deadline) {
          throw new Error(
            `Timed out after 2000ms waiting for RGB888 frame ${frameCount} to reach the encoder; last frame was ${encoders[0]!.lastBuffer!.readUInt32LE()}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(session.diagnostics!().grpcCapture).toMatchObject({
        rawGrpcMessagesReceived: frameCount + 1,
        rawGrpcMessagesEmitted: frameCount + 1,
        rawGrpcMessagesCoalesced: 0,
      });
      expect(encoders[0]!.lastBuffer!.readUInt32LE()).toBe(frameCount);
      expect(encoders[0]!.options).toMatchObject({ fps: 30, inputFormat: "rgb24" });
      expect(encoders[0]!.acceptedWrites).toBeGreaterThanOrEqual(frameCount + 1);
    } finally {
      await session?.close();
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each([0, 8, 1280])(
    "streams in-band RGB888 at maxSize=%s with rgb24 input and no MMAP",
    async (maxSize) => {
      const rgb = {
        ...integrationImage(),
        format: IMG_FORMAT_RGB888,
        image: Buffer.alloc(4 * 6 * 3, 123),
      };
      const client = new FakeGrpcClient(rgb);
      const encoders: FakeGrpcEncoder[] = [];
      const parent = new AbortController();
      const session = await startGrpcSession(
        {
          serial: "emulator-5554",
          mode: "grpc-screenshot",
          grpcImageMode: "rgb888",
          inputSource: "grpc",
          maxSize,
          maxFps: 24,
          signal: parent.signal,
        },
        {
          readDisplaySizeSignal: async () => "physical:4x6",
          runtime: integrationRuntime(client, encoders),
        },
      );
      try {
        expect(client.probeFormats).toEqual([{ format: IMG_FORMAT_RGB888 }]);
        expect(client.streamFormat).toEqual({
          format: IMG_FORMAT_RGB888,
          width: maxSize,
          height: maxSize,
        });
        expect(client.streamMaxFps).toBeUndefined();
        expect(encoders[0]!.options).toMatchObject({
          width: 4,
          height: 6,
          inputFormat: "rgb24",
          quarterTurn: 0,
        });
        expect(encoders[0]!.lastBuffer).toBe(rgb.image);
        expect(session.diagnostics!().grpcCapture).toMatchObject({
          imageMode: "rgb888",
          usableImages: 1,
          transportBytes: 72,
          imagePayloadBytes: 72,
          mmapFileBytesRead: 0,
          mmapReadRetries: 0,
          mmapTornFramesDropped: 0,
          sharedReadCopyTimeMs: null,
        });
        // Already oriented images must not be rotated again, including 180 degrees.
        client.streamImage!({ ...rgb, rotation: 2 }, "stream", Date.now());
        expect(encoders).toHaveLength(1);
        const landscape = {
          ...rgb,
          rotation: 1,
          width: 6,
          height: 4,
          image: Buffer.alloc(72, 42),
        };
        client.streamImage!(landscape, "stream", Date.now());
        await waitFor(() => encoders.length === 2);
        expect(encoders[0]!.closed).toBe(true);
        expect(encoders[1]!.options).toMatchObject({
          width: 6,
          height: 4,
          quarterTurn: 0,
          inputFormat: "rgb24",
        });
        await waitFor(() => encoders[1]!.lastBuffer === landscape.image);
        expect(session.meta).toMatchObject({ width: 6, height: 4 });
        // A native-size display can grow; no startup-sized shared region constrains it.
        if (maxSize === 0) {
          const larger = {
            ...rgb,
            width: 8,
            height: 10,
            image: Buffer.alloc(240),
          };
          client.streamImage!(larger, "probe", Date.now());
          await waitFor(() => encoders.length === 3);
          await waitFor(() => encoders[2]!.lastBuffer === larger.image);
          expect(session.meta).toMatchObject({ width: 8, height: 10 });
        }
        parent.abort();
        await session.close();
        const writes = encoders.map((encoder) => encoder.writes);
        client.streamImage!(rgb, "stream", Date.now());
        expect(encoders.map((encoder) => encoder.writes)).toEqual(writes);
        expect(encoders.every((encoder) => encoder.closed)).toBe(true);
        expect(client.closed).toBe(true);
      } finally {
        await session.close();
      }
    },
  );

  test("ignores RGB888 inactivity markers and rejects malformed stream and fallback images", async () => {
    const rgb = {
      ...integrationImage(),
      format: IMG_FORMAT_RGB888,
      image: Buffer.alloc(72),
    };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders),
      },
    );
    try {
      client.streamImage!(
        { ...rgb, width: 0, height: 0, image: Buffer.alloc(0) },
        "stream",
        Date.now(),
      );
      expect(session.diagnostics!().grpcCapture!.usableImages).toBe(1);
      for (const invalid of [
        { ...rgb, image: Buffer.alloc(71) },
        { ...rgb, image: Buffer.alloc(73) },
        { ...rgb, image: Buffer.alloc(0) },
        { ...rgb, format: IMG_FORMAT_PNG },
        { ...rgb, width: 0 },
        { ...rgb, width: -1 },
        { ...rgb, width: 1.5 },
        { ...rgb, width: 16_385 },
        { ...rgb, height: Number.NaN },
      ]) {
        for (const source of ["stream", "probe"] as const) {
          expect(() => client.streamImage!(invalid, source, Date.now())).toThrow(
            "RGB888 screenshot must contain",
          );
        }
      }
      expect(session.diagnostics!().grpcCapture!.usableImages).toBe(1);
    } finally {
      await session.close();
    }
  });

  test("keeps only the latest RGB888 frame during encoder backpressure", async () => {
    const rgb = {
      ...integrationImage(),
      format: IMG_FORMAT_RGB888,
      image: Buffer.alloc(72),
    };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const behavior = { writeResults: [true] };
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
        maxFps: 60,
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, behavior),
      },
    );
    try {
      behavior.writeResults.push(false, false, true);
      let newest = rgb;
      for (let seq = 2; seq < 102; seq++) {
        newest = { ...rgb, seq, image: Buffer.alloc(72, seq) };
        client.streamImage!(newest, "stream", Date.now());
      }
      expect(encoders[0]!.writes).toBe(2);
      encoders[0]!.options.onWritable!();
      expect(encoders[0]!.writes).toBe(3);
      encoders[0]!.options.onWritable!();
      expect(encoders[0]!.acceptedWrites).toBe(2);
      expect(encoders[0]!.lastBuffer).toBe(newest.image);
      expect(encoders[0]!.writes).toBe(4);
      expect(session.diagnostics!().grpcCapture).toMatchObject({
        usableImages: 101,
        acceptedEncoderWrites: 2,
        encoderBackpressureRejections: 2,
      });
    } finally {
      await session.close();
    }
  });

  test("routes controls through a control-only scrcpy session", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const packets: Buffer[] = [];
    let controlCloseCalls = 0;
    let probeStarted = false;
    client.getScreenshot = async () => {
      probeStarted = true;
      return client.probe;
    };
    const controlSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      writable: true,
      write(packet: Buffer, callback: (error?: Error | null) => void) {
        packets.push(Buffer.from(packet));
        callback();
        return true;
      },
    });
    const controlProcess = new EventEmitter();
    const controlSession = {
      transport: "scrcpy-control",
      serial: "emulator-5554",
      scid: "00000001",
      localPort: 27_183,
      controlSocket,
      proc: controlProcess,
      async close() {
        controlCloseCalls++;
      },
    } as unknown as ScrcpyControlSession;
    let resolveControl!: (session: ScrcpyControlSession) => void;
    const controlReady = new Promise<ScrcpyControlSession>((resolve) => {
      resolveControl = resolve;
    });
    const starting = startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "scrcpy",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders),
        startScrcpyControl: () => controlReady,
      },
    );
    await waitFor(() => probeStarted);
    expect(controlCloseCalls).toBe(0);
    resolveControl(controlSession);
    const session = await starting;

    const gesture = { type: "tap", x: 0.25, y: 0.5 } as const;
    await session.controls.enqueue(gesture, { width: 2, height: 3 }).completion;

    expect(session.inputSource).toBe("scrcpy");
    expect(packets).toEqual(
      compileGesture(gesture, { width: 4, height: 6 }).steps.map((step) => step.packet),
    );
    expect(client.keys).toEqual([]);
    await session.close();
    expect(controlCloseCalls).toBe(1);
  });

  test("starts, routes hardware controls through gRPC keys, and closes resources", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders),
      },
    );

    for (const type of ["back", "home", "recents", "power"] as const) {
      await session.controls.enqueue({ type }, { width: 4, height: 6 }).completion;
    }

    expect(client.keys).toEqual([
      { key: "GoBack" },
      { key: "GoHome" },
      { key: "AppSwitch" },
      { key: "Power" },
    ]);
    expect(encoders).toHaveLength(1);
    expect(encoders[0]!.options.encoderName).toBe("libx264");
    await waitFor(() => encoders[0]!.writes >= 2);
    await session.readFrame();
    await session.readFrame();
    const pendingRead = session.readFrame();
    await session.close();
    await expect(pendingRead).resolves.toBeNull();
    expect(client.closed).toBe(true);
    expect(encoders[0]!.closed).toBe(true);
  });

  test("retries a boundary write rejected by encoder backpressure", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const starting = startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, {
          writeResults: [true, false, true],
          publishAfterAcceptedWrites: 2,
        }),
      },
    );

    await waitFor(() => encoders[0]?.writes === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(encoders[0]!.writes).toBe(2);
    encoders[0]!.options.onWritable!();
    const session = await starting;
    expect(encoders[0]!.writes).toBe(3);
    expect(encoders[0]!.acceptedWrites).toBe(2);
    await session.close();
  });

  test("warms up a static RGB encoder until it produces its first frame", async () => {
    const rgb = { ...integrationImage(), format: IMG_FORMAT_RGB888, image: Buffer.alloc(72) };
    const client = new FakeGrpcClient(rgb);
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        inputSource: "grpc",
        maxFps: 120,
        signal: AbortSignal.timeout(1_500),
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, { publishAfterAcceptedWrites: 4 }),
      },
    );
    try {
      expect(encoders[0]!.acceptedWrites).toBe(4);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(encoders[0]!.acceptedWrites).toBe(4);
    } finally {
      await session.close();
    }
  });

  test("uses the bounded startup boundary flush at a very low max FPS", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
        maxFps: 0.01,
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders, {
          publishAfterAcceptedWrites: 2,
        }),
      },
    );

    expect(encoders[0]!.writes).toBe(2);
    await session.close();
  });

  test("does not rotate or restart an already oriented streamed image", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders),
      },
    );

    client.streamImage!(integrationImage(2), "stream", Date.now());
    await Promise.resolve();

    expect(encoders.map((encoder) => encoder.quarterTurn)).toEqual([0]);
    expect(encoders[0]!.closed).toBe(false);
    await session.close();
  });

  test("restarts the encoder once when streamed image dimensions change", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const encoders: FakeGrpcEncoder[] = [];
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, encoders),
      },
    );

    client.streamImage!(integrationImage(0, 6, 4), "stream", Date.now());
    await waitFor(() => encoders.length === 2);

    expect(encoders.map(({ width, height }) => ({ width, height }))).toEqual([
      { width: 4, height: 6 },
      { width: 6, height: 4 },
    ]);
    expect(encoders.map((encoder) => encoder.quarterTurn)).toEqual([0, 0]);
    await session.close();
  });

  test("latches a transport failure for late subscribers", async () => {
    const client = new FakeGrpcClient(integrationImage());
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, []),
      },
    );
    const early: unknown[] = [];
    const late: unknown[] = [];
    session.onFatal((failure) => early.push(failure));

    client.sessionError!(new Error("connection reset"));
    session.onFatal((failure) => late.push(failure));

    expect(early).toEqual([
      {
        message: "emulator gRPC connection error: connection reset",
        code: "grpc-connection-error",
      },
    ]);
    expect(late).toEqual(early);
    await session.close();
  });

  test("aborts startup and closes the client while waiting for its first stream image", async () => {
    const controller = new AbortController();
    const client = new FakeGrpcClient(integrationImage(), false);
    const starting = startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "grpc",
        signal: controller.signal,
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        runtime: integrationRuntime(client, []),
      },
    );
    await waitFor(() => client.streamImage !== null);

    controller.abort(new Error("source switch cancelled"));

    await expect(starting).rejects.toThrow("source switch cancelled");
    expect(client.closed).toBe(true);
  });
});

describe("split input source", () => {
  type Event = { channel: "grpc" | "scrcpy"; at: "start" | "end"; detail: string };

  // A 4x6 panel; every gRPC touch and scrcpy write lands in one shared log.
  const startSplitSession = async (
    options: {
      frame?: EmuImage;
      splitSwitchDelayMs?: number;
      touchGate?: () => Promise<void>;
    } = {},
  ) => {
    const client = new FakeGrpcClient(options.frame ?? integrationImage());
    const log: Event[] = [];
    const packets: Buffer[] = [];
    const sleeps: number[] = [];
    let controlCloseCalls = 0;
    client.sendTouch = async (points: unknown[]) => {
      const detail = JSON.stringify(points);
      log.push({ channel: "grpc", at: "start", detail });
      await options.touchGate?.();
      client.touches.push(points);
      log.push({ channel: "grpc", at: "end", detail });
    };
    const controlSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      writable: true,
      write(packet: Buffer, callback: (error?: Error | null) => void) {
        packets.push(Buffer.from(packet));
        log.push({ channel: "scrcpy", at: "start", detail: packet.toString("hex") });
        log.push({ channel: "scrcpy", at: "end", detail: packet.toString("hex") });
        callback();
        return true;
      },
    });
    const controlSession = {
      transport: "scrcpy-control",
      serial: "emulator-5554",
      scid: "00000001",
      localPort: 27_183,
      controlSocket,
      proc: new EventEmitter(),
      async close() {
        controlCloseCalls++;
      },
    } as unknown as ScrcpyControlSession;
    const session = await startGrpcSession(
      {
        serial: "emulator-5554",
        mode: "grpc-screenshot",
        grpcImageMode: "png",
        inputSource: "split",
      },
      {
        readDisplaySizeSignal: async () => "physical:4x6",
        splitSwitchDelayMs: options.splitSwitchDelayMs ?? 0,
        runtime: {
          ...integrationRuntime(client, []),
          async sleep(ms) {
            sleeps.push(ms);
          },
        },
        startScrcpyControl: async () => controlSession,
      },
    );
    return {
      client,
      session,
      log,
      packets,
      sleeps,
      controlCloseCalls: () => controlCloseCalls,
    };
  };
  const screen = { width: 1, height: 1 };

  test("sends touches through gRPC and keys, text and buttons through scrcpy", async () => {
    const { client, session, packets } = await startSplitSession();
    try {
      expect(session.inputSource).toBe("split");
      const touchGestures = [
        { type: "tap", x: 0.25, y: 0.5 },
        { type: "swipe", x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.9, durationMs: 80 },
        { type: "touch", action: "down", x: 0.5, y: 0.5 },
        { type: "touch", action: "up", x: 0.5, y: 0.5 },
      ] as const;
      for (const gesture of touchGestures) {
        expect(splitInputChannel(gesture)).toBe("grpc");
        await session.controls.enqueue(gesture, screen).completion;
      }
      expect(packets).toEqual([]);
      const touchCount = client.touches.length;
      expect(touchCount).toBeGreaterThan(4);

      const keyGestures = [
        { type: "key", keycode: 29 },
        { type: "text", text: "Příliš 😀" },
        { type: "back" },
        { type: "home" },
        { type: "recents" },
        { type: "power" },
      ] as const;
      for (const gesture of keyGestures) {
        expect(splitInputChannel(gesture)).toBe("scrcpy");
        await session.controls.enqueue(gesture, screen).completion;
      }
      expect(packets).toEqual(
        keyGestures.flatMap((gesture) =>
          compileGesture(gesture, { width: 4, height: 6 }).steps.map((step) => step.packet),
        ),
      );
      expect(client.touches).toHaveLength(touchCount);
      expect(client.keys).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("maps a touch on a turned frame to the panel like the grpc source", async () => {
    const { client, session } = await startSplitSession({
      frame: integrationImage(1, 6, 4),
    });
    try {
      await session.controls.enqueue({ type: "tap", x: 0.25, y: 0.5 }, screen).completion;
      // The same panel point as the grpc source: (0.5, 0.25) of the 4x6 panel.
      expect(client.touches).toEqual([
        [{ x: 2, y: 2, identifier: 0, pressure: expect.any(Number) }],
        [{ x: 2, y: 2, identifier: 0, pressure: 0 }],
      ]);
    } finally {
      await session.close();
    }
  });

  test("keeps the order across channel switches and never overlaps the two channels", async () => {
    let releaseTouch!: () => void;
    let touchGate: Promise<void> | null = null;
    const { session, log } = await startSplitSession({
      touchGate: () => touchGate ?? Promise.resolve(),
    });
    try {
      touchGate = new Promise((resolve) => {
        releaseTouch = resolve;
      });
      const done = [
        session.controls.enqueue({ type: "touch", action: "down", x: 0.5, y: 0.5 }, screen),
        session.controls.enqueue({ type: "text", text: "a" }, screen),
        session.controls.enqueue({ type: "touch", action: "up", x: 0.5, y: 0.5 }, screen),
        session.controls.enqueue({ type: "back" }, screen),
      ].map((handle) => handle.completion);
      await waitFor(() => log.length === 1);
      // The text waits while the gRPC touch is still in flight.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(log.map((event) => `${event.channel}:${event.at}`)).toEqual(["grpc:start"]);
      touchGate = null;
      releaseTouch();
      await Promise.all(done);
      expect(log.map((event) => `${event.channel}:${event.at}`)).toEqual([
        "grpc:start",
        "grpc:end",
        "scrcpy:start",
        "scrcpy:end",
        "grpc:start",
        "grpc:end",
        // Back is a key down and a key up.
        "scrcpy:start",
        "scrcpy:end",
        "scrcpy:start",
        "scrcpy:end",
      ]);
    } finally {
      await session.close();
    }
  });

  test("waits only when the channel changes", async () => {
    const { session, sleeps } = await startSplitSession({ splitSwitchDelayMs: 15 });
    try {
      const send = (gesture: Parameters<typeof session.controls.enqueue>[0]) =>
        session.controls.enqueue(gesture, screen).completion;
      await send({ type: "touch", action: "down", x: 0.5, y: 0.5 });
      await send({ type: "touch", action: "up", x: 0.5, y: 0.5 });
      expect(sleeps).toEqual([]);
      await send({ type: "text", text: "a" });
      await send({ type: "back" });
      expect(sleeps).toEqual([15]);
      await send({ type: "touch", action: "down", x: 0.5, y: 0.5 });
      await send({ type: "touch", action: "up", x: 0.5, y: 0.5 });
      expect(sleeps).toEqual([15, 15]);
    } finally {
      await session.close();
    }
  });

  test("close rejects queued input, releases a held gRPC pointer and closes scrcpy", async () => {
    let releaseTouch!: () => void;
    let gate: Promise<void> | null = null;
    const { client, session, packets, controlCloseCalls } = await startSplitSession({
      touchGate: () => gate ?? Promise.resolve(),
    });
    await session.controls.enqueue({ type: "touch", action: "down", x: 0.5, y: 0.5 }, screen)
      .completion;
    gate = new Promise((resolve) => {
      releaseTouch = resolve;
    });
    const move = session.controls.enqueue(
      { type: "touch", action: "move", x: 0.6, y: 0.6 },
      screen,
    ).completion;
    const text = session.controls.enqueue({ type: "text", text: "late" }, screen).completion;
    await waitFor(() => session.controls.snapshot().active);
    const closing = session.close();
    gate = null;
    releaseTouch();
    await closing;
    await expect(move).rejects.toThrow();
    await expect(text).rejects.toThrow();
    expect(packets).toEqual([]);
    // The held pointer goes up once the queue is closed.
    expect(client.touches.at(-1)).toEqual([
      expect.objectContaining({ identifier: 0, pressure: 0 }),
    ]);
    expect(controlCloseCalls()).toBe(1);
  });
});
