import { describe, expect, test } from "bun:test";
import type { AudioFormatRequest, AudioInjectionStream } from "../src/emulator-grpc.ts";
import { MIC_FORMAT } from "../src/mic-audio.ts";
import {
  attenuateMonoPcmForEmulator,
  MAX_AHEAD_MS,
  MicInjector,
  MicInjectors,
  NoAudioClipError,
  PACKET_MS,
  RECORDING_POLL_MS,
} from "../src/mic-injector.ts";

const PACKET_BYTES = 1_764;

/** Timers that run only when the test advances the clock. */
class FakeClock {
  now = 0;
  #timers: Array<{ due: number; resolve(): void }> = [];

  wait = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const timer = { due: this.now + ms, resolve };
      this.#timers.push(timer);
      signal.addEventListener(
        "abort",
        () => {
          this.#timers = this.#timers.filter((entry) => entry !== timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });

  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await flush();
    while (true) {
      this.#timers.sort((left, right) => left.due - right.due);
      const next = this.#timers[0];
      if (!next || next.due > end) break;
      this.#timers.shift();
      this.now = Math.max(this.now, next.due);
      next.resolve();
      await flush();
    }
    this.now = end;
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
}

type FakeStream = AudioInjectionStream & {
  packets: Buffer[];
  ended: boolean;
  fail(error: Error): void;
};

function fakeStream(): FakeStream {
  let rejectDone!: (error: Error) => void;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => {});
  const stream: FakeStream = {
    packets: [],
    ended: false,
    done,
    write: async (audio) => {
      if (stream.ended) throw new Error("call has ended");
      stream.packets.push(Buffer.from(audio));
    },
    end: async () => {
      stream.ended = true;
      resolveDone();
      await done;
    },
    fail: (error) => {
      stream.ended = true;
      rejectDone(error);
    },
  };
  return stream;
}

function setup() {
  const clock = new FakeClock();
  let recording = false;
  const streams: FakeStream[] = [];
  const formats: AudioFormatRequest[] = [];
  const logs: string[] = [];
  let resets = 0;
  const injector = new MicInjector("emulator-5554", {
    now: () => clock.now,
    wait: clock.wait,
    isRecording: async () => recording,
    openStream: async (format) => {
      formats.push(format);
      const stream = fakeStream();
      streams.push(stream);
      return stream;
    },
    resetStream: () => {
      resets++;
    },
    log: (message) => logs.push(message),
  });
  return {
    clock,
    injector,
    streams,
    formats,
    logs,
    resets: () => resets,
    setRecording: (value: boolean) => {
      recording = value;
    },
  };
}

/** `ms` of a constant 16-bit sample value, so packets show where they came from. */
function constantPcm(ms: number, value: number): Buffer {
  const pcm = Buffer.alloc((44_100 * 2 * ms) / 1_000);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(value, offset);
  return pcm;
}

const isSilent = (packet: Buffer) => packet.every((byte) => byte === 0);

describe("MicInjector", () => {
  test("does nothing until the first play", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    await clock.advance(10_000);
    expect(streams).toEqual([]);
    expect(injector.status()).toMatchObject({ stream: "idle", source: { kind: "silence" } });
  });

  test("opens the call as soon as an app records", async () => {
    const { clock, injector, streams, formats, setRecording } = setup();
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(5_000);
    expect(injector.status().stream).toBe("waiting");
    expect(streams).toEqual([]);

    setRecording(true);
    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(1);
    expect(formats).toEqual([MIC_FORMAT]);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("sends 20 ms packets at most 100 ms ahead of real time", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(5_000, 100), { label: "tone" });
    await clock.advance(500);
    const stream = streams[0]!;
    const before = stream.packets.length;
    await clock.advance(1_000);
    const sent = (stream.packets.length - before) * PACKET_MS;
    expect(sent).toBeGreaterThanOrEqual(1_000 - PACKET_MS);
    expect(sent).toBeLessThanOrEqual(1_000 + MAX_AHEAD_MS);
    expect(stream.packets.every((packet) => packet.length === PACKET_BYTES)).toBe(true);
    expect(stream.packets[0]!.readInt16LE(0)).toBe(50);
    await injector.dispose();
  });

  test("never runs more than 100 ms ahead, also after a start or a resume", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(0);
    const stream = streams[0]!;
    // The first burst at time zero fills the lead and stops there.
    expect(stream.packets.length * PACKET_MS).toBe(MAX_AHEAD_MS);
    let clockStart = 0;
    let countStart = 0;
    const expectLeadInLimit = () => {
      const sentMs = (stream.packets.length - countStart) * PACKET_MS;
      expect(sentMs - (clock.now - clockStart)).toBeLessThanOrEqual(MAX_AHEAD_MS);
    };
    for (let step = 0; step < 50; step++) {
      await clock.advance(PACKET_MS / 2);
      expectLeadInLimit();
    }

    setRecording(false);
    await clock.advance(RECORDING_POLL_MS * 2);
    countStart = stream.packets.length;
    setRecording(true);
    // The next poll sees the recording and resumes, with a new pacing clock.
    await clock.advance(RECORDING_POLL_MS);
    clockStart = clock.now;
    expect((stream.packets.length - countStart) * PACKET_MS).toBe(MAX_AHEAD_MS);
    for (let step = 0; step < 50; step++) {
      await clock.advance(PACKET_MS / 2);
      expectLeadInLimit();
    }
    await injector.dispose();
  });

  test("writes nothing while no app records, and resumes on the same call", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(1_000);
    const stream = streams[0]!;

    setRecording(false);
    await clock.advance(500);
    const paused = stream.packets.length;
    const position = injector.status().source;
    await clock.advance(5_000);
    expect(stream.packets.length).toBe(paused);
    // The source does not advance while nothing hears it.
    expect(injector.status().source).toEqual(position);

    setRecording(true);
    // Resumes on the very next poll instead of waiting a second RECORDING_POLL_MS.
    await clock.advance(RECORDING_POLL_MS);
    expect(stream.packets.length).toBeGreaterThan(paused);
    await clock.advance(1_000);
    expect(stream.packets.length).toBeGreaterThan(paused + 30);
    expect(streams.length).toBe(1);
    expect(stream.ended).toBe(false);
    await injector.dispose();
  });

  test("goes back to silence at the end of a file, and loops when asked", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(100, 100), { label: "once" });
    await clock.advance(1_000);
    const once = streams[0]!.packets;
    expect(once.slice(0, 5).every((packet) => packet.readInt16LE(0) === 50)).toBe(true);
    expect(isSilent(once.at(-1)!)).toBe(true);
    // The finished clip stays loaded, so it can be replayed.
    expect(injector.status().source).toEqual({
      kind: "audio",
      label: "once",
      loop: false,
      positionMs: 100,
      durationMs: 100,
      finished: true,
    });

    injector.play(constantPcm(100, 14), { label: "loop", loop: true });
    const start = once.length;
    await clock.advance(1_000);
    expect(once.slice(start).every((packet) => packet.readInt16LE(0) === 7)).toBe(true);
    expect(injector.status().source).toMatchObject({ kind: "audio", label: "loop", loop: true });

    injector.stop();
    await clock.advance(200);
    expect(isSilent(once.at(-1)!)).toBe(true);
    expect(streams[0]!.ended).toBe(false);
    await injector.dispose();
  });

  test("opens a new call after a failure while an app records", async () => {
    const { clock, injector, streams, logs, resets, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(500);
    streams[0]!.fail(new Error("injectAudio: grpc-status 14"));
    await clock.advance(1_000);
    expect(resets()).toBe(1);
    expect(logs).toEqual(["emulator-5554: injectAudio: grpc-status 14"]);
    expect(streams.length).toBe(2);
    expect(injector.status()).toMatchObject({ stream: "streaming", lastError: null });
    await injector.dispose();
  });

  test("dispose ends the call and refuses more audio", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(500);
    await injector.dispose();
    expect(streams[0]!.ended).toBe(true);
    expect(injector.status().stream).toBe("idle");
    expect(() => injector.play(constantPcm(100, 1), { label: "late" })).toThrow("disposed");
  });

  test("rejects empty or sub-frame audio", () => {
    const { injector } = setup();
    expect(() => injector.play(Buffer.alloc(0), { label: "empty" })).toThrow("no samples");
    expect(() => injector.play(Buffer.alloc(1), { label: "half-sample", loop: true })).toThrow(
      "no samples",
    );
  });

  test("attenuateMonoPcmForEmulator halves samples without mutating input", () => {
    const input = Buffer.alloc(13); // 6 whole samples + 1 trailing byte
    const values = [32_767, -32_768, 100, -100, 1, -1];
    values.forEach((value, index) => input.writeInt16LE(value, index * 2));
    input[12] = 0x7f;

    const scaled = attenuateMonoPcmForEmulator(input);
    expect(scaled.length).toBe(12);
    const out: number[] = [];
    for (let offset = 0; offset < scaled.length; offset += 2) out.push(scaled.readInt16LE(offset));
    expect(out).toEqual([16_383, -16_384, 50, -50, 0, 0]);
    // Input buffer stays untouched.
    expect(input.readInt16LE(0)).toBe(32_767);
    expect(input.readInt16LE(2)).toBe(-32_768);
  });
});

const everySample = (packet: Buffer, value: number) => {
  for (let offset = 0; offset < packet.length; offset += 2) {
    if (packet.readInt16LE(offset) !== value) return false;
  }
  return true;
};

describe("MicInjector file clips", () => {
  test("replays a finished one-shot clip from the start", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(100, 100), { label: "once" });
    await clock.advance(1_000);
    const packets = streams[0]!.packets;
    expect(isSilent(packets.at(-1)!)).toBe(true);
    expect(injector.status().source).toMatchObject({ finished: true, positionMs: 100 });

    expect(injector.replay().source).toEqual({
      kind: "audio",
      label: "once",
      loop: false,
      positionMs: 0,
      durationMs: 100,
      finished: false,
    });
    const start = packets.length;
    await clock.advance(1_000);
    const replayed = packets.slice(start);
    // 100 ms is exactly five packets of the clip, then silence again.
    expect(replayed.slice(0, 5).every((packet) => everySample(packet, 50))).toBe(true);
    expect(replayed.slice(5).every(isSilent)).toBe(true);
    expect(injector.status().source).toMatchObject({ finished: true });
    // The same call carries the replay (LLP 0026, Android rule 3).
    expect(streams.length).toBe(1);
    expect(streams[0]!.ended).toBe(false);
    await injector.dispose();
  });

  test("replay can switch the clip to looping", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(100, 100), { label: "once" });
    await clock.advance(1_000);
    const start = streams[0]!.packets.length;
    expect(injector.replay({ loop: true }).source).toMatchObject({ loop: true, finished: false });
    await clock.advance(1_000);
    const looped = streams[0]!.packets.slice(start);
    expect(looped.length).toBeGreaterThan(40);
    expect(looped.every((packet) => everySample(packet, 50))).toBe(true);
    // A replay without `loop` keeps the current loop flag.
    expect(injector.replay().source).toMatchObject({ loop: true, positionMs: 0 });
    await injector.dispose();
  });

  test("setLoop(true) wraps a finished clip and plays it again", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(100, 100), { label: "once" });
    await clock.advance(1_000);
    expect(injector.setLoop(true).source).toEqual({
      kind: "audio",
      label: "once",
      loop: true,
      positionMs: 0,
      durationMs: 100,
      finished: false,
    });
    const start = streams[0]!.packets.length;
    await clock.advance(1_000);
    expect(streams[0]!.packets.slice(start).every((packet) => everySample(packet, 50))).toBe(true);
    await injector.dispose();
  });

  test("setLoop(false) lets a looping clip stop at its end", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(100, 100), { label: "loop", loop: true });
    await clock.advance(1_000);
    expect(injector.setLoop(false).source).toMatchObject({ loop: false, finished: false });
    await clock.advance(1_000);
    expect(isSilent(streams[0]!.packets.at(-1)!)).toBe(true);
    expect(injector.status().source).toMatchObject({
      kind: "audio",
      loop: false,
      positionMs: 100,
      finished: true,
    });
    await injector.dispose();
  });

  test("setLoop(true) on a playing clip keeps its position", async () => {
    const { clock, injector, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(400, 100), { label: "tone" });
    await clock.advance(40);
    const before = injector.status().source;
    expect(before).toMatchObject({ kind: "audio", loop: false, finished: false });
    if (before.kind !== "audio") throw new Error("expected audio source");
    expect(before.positionMs).toBeGreaterThan(0);
    expect(before.positionMs).toBeLessThan(before.durationMs);
    expect(injector.setLoop(true).source).toMatchObject({
      loop: true,
      positionMs: before.positionMs,
      finished: false,
    });
    // replay mid-playback resets position to 0 and can disable loop
    expect(injector.replay({ loop: false }).source).toMatchObject({
      loop: false,
      positionMs: 0,
      finished: false,
    });
    await injector.dispose();
  });

  test("replay and setLoop need a loaded clip", async () => {
    const { injector } = setup();
    expect(() => injector.replay()).toThrow(NoAudioClipError);
    expect(() => injector.setLoop(true)).toThrow("no audio clip loaded");
    injector.play(constantPcm(100, 1), { label: "x" });
    injector.stop();
    expect(() => injector.replay()).toThrow(NoAudioClipError);
    injector.startStream();
    expect(() => injector.replay({ loop: true })).toThrow(NoAudioClipError);
    expect(() => injector.setLoop(false)).toThrow(NoAudioClipError);
    await injector.dispose();
    expect(() => injector.replay()).toThrow("disposed");
    expect(() => injector.setLoop(true)).toThrow("disposed");
  });
});

describe("MicInjector live streams", () => {
  test("starts a stream and reports its buffer", async () => {
    const { clock, injector, setRecording } = setup();
    const started = injector.startStream({ sampleRate: 48_000, label: "browser" });
    expect(started.streamId).toBe(1);
    expect(started.status).toMatchObject({
      stream: "waiting",
      source: {
        kind: "stream",
        label: "browser",
        sampleRate: 48_000,
        bufferedMs: 0,
        droppedMs: 0,
      },
    });
    const next = injector.startStream();
    expect(next.streamId).toBe(2);
    expect(next.status.source).toEqual({
      kind: "stream",
      label: "live",
      sampleRate: 44_100,
      bufferedMs: 0,
      droppedMs: 0,
    });
    expect(() => injector.startStream({ sampleRate: 1_000 })).toThrow(RangeError);

    setRecording(true);
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("streaming");
    // 20 ms at 48 kHz becomes about 20 ms at 44.1 kHz in the buffer.
    expect(injector.pushStreamPcm(next.streamId, Buffer.alloc(1_920), 48_000)).toBe(true);
    expect(injector.status().source).toMatchObject({
      kind: "stream",
      sampleRate: 48_000,
      bufferedMs: 20,
    });
    await injector.dispose();
  });

  test("sends pushed PCM on the call while an app records, and endStream keeps the call", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    const { streamId } = injector.startStream();
    await clock.advance(0);
    const stream = streams[0]!;
    // The first burst fills the lead with silence, because no audio has arrived yet.
    expect(stream.packets.length).toBe(MAX_AHEAD_MS / PACKET_MS);
    expect(stream.packets.every(isSilent)).toBe(true);

    expect(injector.pushStreamPcm(streamId, constantPcm(40, 100), 44_100)).toBe(true);
    const start = stream.packets.length;
    await clock.advance(40);
    const live = stream.packets.slice(start);
    expect(live.length).toBe(2);
    expect(live.every((packet) => everySample(packet, 50))).toBe(true);

    // An underrun sends silence instead of waiting or skipping ahead.
    await clock.advance(100);
    expect(isSilent(stream.packets.at(-1)!)).toBe(true);

    expect(injector.endStream(streamId).source).toEqual({ kind: "silence" });
    expect(injector.pushStreamPcm(streamId, constantPcm(20, 100), 44_100)).toBe(false);
    await clock.advance(200);
    expect(isSilent(stream.packets.at(-1)!)).toBe(true);
    // LLP 0026 (Android rule 3): the call stays open after the stream ends.
    expect(stream.ended).toBe(false);
    expect(streams.length).toBe(1);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("ignores a stale stream id after a newer stream, a file, or a stop", async () => {
    const { injector } = setup();
    const chunk = constantPcm(20, 100);
    const first = injector.startStream().streamId;
    const second = injector.startStream().streamId;
    expect(second).toBeGreaterThan(first);
    expect(injector.pushStreamPcm(first, chunk, 44_100)).toBe(false);
    // Ending an old stream leaves the newer one alone.
    expect(injector.endStream(first).source).toMatchObject({ kind: "stream" });

    injector.play(constantPcm(100, 1), { label: "file" });
    expect(injector.pushStreamPcm(second, chunk, 44_100)).toBe(false);
    expect(injector.endStream(second).source).toMatchObject({ kind: "audio", label: "file" });

    const third = injector.startStream().streamId;
    expect(third).toBeGreaterThan(second);
    injector.stop();
    expect(injector.pushStreamPcm(third, chunk, 44_100)).toBe(false);

    const fourth = injector.startStream().streamId;
    await injector.dispose();
    expect(injector.pushStreamPcm(fourth, chunk, 44_100)).toBe(false);
    expect(() => injector.startStream()).toThrow("disposed");
  });

  test("tells the owner of a live stream when another source replaces or ends it", async () => {
    const { injector, logs } = setup();
    const ends: string[] = [];
    const onEnd = (name: string) => (reason: string) => ends.push(`${name}:${reason}`);

    const first = injector.startStream({ onEnd: onEnd("first") });
    injector.startStream({ onEnd: onEnd("second") });
    expect(ends).toEqual(["first:replaced"]);
    // The owner is told after the new source is in place.
    injector.play(constantPcm(100, 1), { label: "file" });
    expect(ends).toEqual(["first:replaced", "second:replaced"]);
    // A file has no owner to tell.
    injector.stop();
    expect(ends).toHaveLength(2);

    injector.startStream({ onEnd: onEnd("third") });
    injector.stop();
    expect(ends.at(-1)).toBe("third:stopped");

    // The owner that ends its own stream is not told again.
    const fourth = injector.startStream({ onEnd: onEnd("fourth") });
    injector.endStream(fourth.streamId);
    injector.stop();
    expect(ends).toHaveLength(3);
    // A stale id ends nothing and tells nobody.
    injector.endStream(first.streamId);

    // A failing callback does not break the injector.
    injector.startStream({
      onEnd: () => {
        throw new Error("socket is gone");
      },
    });
    expect(() => injector.startStream({ onEnd: onEnd("sixth") })).not.toThrow();
    expect(logs.some((line) => line.includes("socket is gone"))).toBe(true);

    await injector.dispose();
    expect(ends.at(-1)).toBe("sixth:disposed");
    // A second dispose does not tell anyone again.
    await injector.dispose();
    expect(ends.filter((end) => end.startsWith("sixth"))).toEqual(["sixth:disposed"]);
  });

  test("MicInjectors.delete and disposeAll end live streams as disposed", async () => {
    const injectors = new MicInjectors(
      (serial) => new MicInjector(serial, { isRecording: async () => false }),
    );
    const ends: string[] = [];
    injectors.get("emulator-5554").startStream({ onEnd: (reason) => ends.push(`a:${reason}`) });
    injectors.get("emulator-5556").startStream({ onEnd: (reason) => ends.push(`b:${reason}`) });
    const deleted = injectors.delete("emulator-5554");
    // The owner hears at once, before the call has ended.
    expect(ends).toEqual(["a:disposed"]);
    await deleted;
    const all = injectors.disposeAll();
    expect(ends).toEqual(["a:disposed", "b:disposed"]);
    await all;
  });

  test("discards pushed PCM while no app records", async () => {
    const { clock, injector, streams } = setup();
    const { streamId } = injector.startStream();
    await clock.advance(1_000);
    expect(injector.status().stream).toBe("waiting");
    expect(injector.pushStreamPcm(streamId, constantPcm(200, 100), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 0, droppedMs: 0 });
    expect(streams).toEqual([]);
    await injector.dispose();
  });

  test("clears queued live audio when the recording stops", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    const { streamId } = injector.startStream();
    await clock.advance(240);
    const stream = streams[0]!;
    expect(injector.pushStreamPcm(streamId, constantPcm(200, 100), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 200 });

    // The next poll sees that the recording stopped, before the pacer drains the queue.
    setRecording(false);
    await clock.advance(RECORDING_POLL_MS - 240 + PACKET_MS);
    expect(injector.status().source).toMatchObject({ kind: "stream", bufferedMs: 0 });
    const paused = stream.packets.length;

    // Audio pushed while paused is dropped too.
    expect(injector.pushStreamPcm(streamId, constantPcm(100, 100), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 0 });

    setRecording(true);
    await clock.advance(RECORDING_POLL_MS);
    expect(stream.packets.length).toBeGreaterThan(paused);
    // The next recording starts clean instead of with a burst of stale audio.
    expect(stream.packets.slice(paused).every(isSilent)).toBe(true);
    await injector.dispose();
  });

  test("validates and tracks sampleRate while idle and accepts audio while starting", async () => {
    const clock = new FakeClock();
    let recording = false;
    let resolveOpen!: (stream: FakeStream) => void;
    const stream = fakeStream();
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      isRecording: async () => recording,
      openStream: () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    });
    const { streamId } = injector.startStream();
    await clock.advance(0);
    expect(injector.status().stream).toBe("waiting");
    // Invalid rate throws even while idle, and valid rate updates status.
    expect(() => injector.pushStreamPcm(streamId, constantPcm(20, 100), 0)).toThrow(RangeError);
    expect(injector.pushStreamPcm(streamId, constantPcm(20, 100), 48_000)).toBe(true);
    expect(injector.status().source).toMatchObject({
      kind: "stream",
      sampleRate: 48_000,
      bufferedMs: 0,
    });

    // Transition to "starting" (openStream still pending): audio pushed now is kept.
    recording = true;
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("starting");
    expect(injector.pushStreamPcm(streamId, constantPcm(40, 100), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 40 });
    resolveOpen(stream);
    await clock.advance(40);
    expect(stream.packets.slice(0, 2).every((packet) => everySample(packet, 50))).toBe(true);
    await injector.dispose();
  });

  test("recovers without deadlocking when stream ends cleanly or write throws, clearing stale audio", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    const { streamId } = injector.startStream();
    await clock.advance(0);
    expect(streams.length).toBe(1);
    const first = streams[0]!;
    // Queue live audio, then simulate server closing cleanly (grpc-status: 0 -> stream.done resolves)
    // and write() throwing without stream.done rejecting.
    expect(injector.pushStreamPcm(streamId, constantPcm(200, 100), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 200 });
    await first.end();

    // Injector must exit #sendAudio without deadlocking, clear stale buffer, and reopen.
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    expect(streams.length).toBe(2);
    expect(injector.status().stream).toBe("streaming");
    // Stale pre-failure audio must NOT leak into the reopened stream.
    expect(streams[1]!.packets.every(isSilent)).toBe(true);

    // Also verify write() throwing independently of stream.done recovers cleanly.
    const second = streams[1]!;
    second.write = async () => {
      throw new Error("write exploded");
    };
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    expect(streams.length).toBe(3);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });
});

describe("MicInjectors", () => {
  test("keeps one injector per serial and reports idle without creating one", async () => {
    const created: string[] = [];
    const injectors = new MicInjectors((serial) => {
      created.push(serial);
      return new MicInjector(serial, { openStream: async () => fakeStream() });
    });
    expect(injectors.status("emulator-5554")).toMatchObject({ stream: "idle" });
    expect(created).toEqual([]);
    expect(injectors.get("emulator-5554")).toBe(injectors.get("emulator-5554"));
    injectors.get("emulator-5556");
    expect(created).toEqual(["emulator-5554", "emulator-5556"]);
    await injectors.disposeAll();
  });

  test("delete disposes a serial's injector, and the next get makes a new one", async () => {
    const injectors = new MicInjectors(
      (serial) => new MicInjector(serial, { isRecording: async () => false }),
    );
    const old = injectors.get("emulator-5554");
    old.play(Buffer.alloc(4), { label: "old.wav", loop: true });
    await injectors.delete("emulator-5554");
    expect(() => old.play(Buffer.alloc(4), { label: "x" })).toThrow("disposed");
    expect(injectors.status("emulator-5554").source).toEqual({ kind: "silence" });
    expect(injectors.get("emulator-5554")).not.toBe(old);
    // Deleting a serial with no injector does nothing.
    await injectors.delete("emulator-5556");
    await injectors.disposeAll();
  });
});
