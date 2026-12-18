import { describe, expect, test } from "bun:test";
import type { AudioFormatRequest, AudioInjectionStream } from "../src/emulator-grpc.ts";
import { MIC_FORMAT } from "../src/mic-audio.ts";
import {
  attenuateMonoPcmForEmulator,
  MAX_AHEAD_MS,
  MAX_PRIME_GRPC_RETRIES,
  MIC_BUSY_ERROR,
  MicInjector,
  MicInjectors,
  NoAudioClipError,
  OPEN_AFTER_RECORDING_MS,
  PACKET_MS,
  PRIME_DRAIN_MS,
  PRIME_SILENCE_PACKETS,
  RECORDING_POLL_MS,
  RECORDING_STALE_MS,
} from "../src/mic-injector.ts";
import { MicPrimerError } from "../src/mic-primer.ts";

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
  closeCleanly(): void;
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
    closeCleanly: () => {
      stream.ended = true;
      resolveDone();
    },
  };
  return stream;
}

/**
 * A fake injector. The open delay is 0 by default, so that each test can focus on its own rule;
 * the open-delay tests pass the real value.
 */
function setup({ openAfterRecordingMs = 0 }: { openAfterRecordingMs?: number } = {}) {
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
    openAfterRecordingMs,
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

  test("opens the call after an app has recorded for the open delay", async () => {
    const { clock, injector, streams, formats, setRecording } = setup({
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
    });
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(5_000);
    expect(injector.status().stream).toBe("waiting");
    expect(streams).toEqual([]);

    setRecording(true);
    // The first read that sees the recording starts the delay.
    await clock.advance(RECORDING_POLL_MS);
    await clock.advance(OPEN_AFTER_RECORDING_MS - RECORDING_POLL_MS);
    expect(streams).toEqual([]);
    expect(injector.status().stream).toBe("waiting");

    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(1);
    expect(formats).toEqual([MIC_FORMAT]);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("a read with no recording restarts the open delay", async () => {
    const { clock, injector, streams, setRecording } = setup({
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
    });
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(RECORDING_POLL_MS);

    // A recording that stops before the delay ends never opens the call.
    setRecording(true);
    await clock.advance(OPEN_AFTER_RECORDING_MS - RECORDING_POLL_MS);
    setRecording(false);
    await clock.advance(RECORDING_POLL_MS);
    setRecording(true);
    await clock.advance(OPEN_AFTER_RECORDING_MS);
    expect(streams).toEqual([]);

    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(1);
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
    // The next poll sees the recording and resumes while first draining the stop carryover so
    // QEMU's RingStreambuf never accumulates across recordings.
    await clock.advance(RECORDING_POLL_MS);
    clockStart = clock.now;
    expect((stream.packets.length - countStart) * PACKET_MS).toBeLessThanOrEqual(MAX_AHEAD_MS);
    for (let step = 0; step < 50; step++) {
      await clock.advance(PACKET_MS / 2);
      expectLeadInLimit();
    }
    expect(stream.packets.length).toBeGreaterThan(countStart);
    await injector.dispose();
  });

  test("writes nothing while no app records, and resumes on the same call", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(1_000);
    const stream = streams[0]!;
    expect(injector.status().stream).toBe("streaming");

    setRecording(false);
    await clock.advance(500);
    // The call stays open, but no audio flows.
    expect(injector.status().stream).toBe("paused");
    const paused = stream.packets.length;
    const position = injector.status().source;
    await clock.advance(5_000);
    expect(stream.packets.length).toBe(paused);
    // The source does not advance while nothing hears it.
    expect(injector.status().source).toEqual(position);

    setRecording(true);
    // Resumes on the very next poll; writes resume once the stop carryover finishes draining.
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("streaming");
    await clock.advance(1_000);
    expect(stream.packets.length).toBeGreaterThan(paused + 25);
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

  test("starts the stability window after the first positive read arrives", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let reads = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async (signal) => {
        reads++;
        // Simulate a slow 1,200 ms first ADB read that returns true.
        if (reads === 1) await clock.wait(1_200, signal);
        return true;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    // First read finishes at t = 1,200 ms. A read at 1,450 ms is only 250 ms after confirmation.
    await clock.advance(1_450);
    expect(streams.length).toBe(0);
    // Still under a full 1,000 ms after t = 1,200 ms.
    await clock.advance(500); // t = 1,950 ms
    expect(streams.length).toBe(0);
    // At t = 2,200 ms (1,000 ms after first confirmation), the call opens.
    await clock.advance(250);
    expect(streams.length).toBe(1);
    await injector.dispose();
  });

  test("restarts the stability window when a later poll stalls beyond RECORDING_STALE_MS", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let reads = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async (signal) => {
        reads++;
        // Poll 1 confirms at t = 0. Poll 2 starts at 250 ms and stalls 850 ms until t = 1,100 ms
        // (> RECORDING_STALE_MS since t = 0), so the unobserved gap must not satisfy the 1 s gate.
        if (reads === 2) await clock.wait(850, signal);
        return true;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(1_100);
    expect(streams.length).toBe(0);
    // Fresh stability window starts at t = 1,100 ms; still closed at t = 1,850 ms.
    await clock.advance(750);
    expect(streams.length).toBe(0);
    // Opens at t = 2,100 ms (full 1,000 ms after the t = 1,100 ms confirmation).
    await clock.advance(250);
    expect(streams.length).toBe(1);
    await injector.dispose();
  });

  test("finishes endpoint preparation before the stability window and requires fresh recording if stopped", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let recording = true;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      prepareStream: async (signal) => {
        await clock.wait(2_000, signal);
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(1_000);
    recording = false;
    await clock.advance(2_000);
    expect(streams.length).toBe(0);

    recording = true;
    await clock.advance(OPEN_AFTER_RECORDING_MS);
    expect(streams.length).toBe(0);
    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(1);
    await injector.dispose();
  });

  test("rechecks recording after a delayed openStream so no packets are sent while idle", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let recording = true;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => recording,
      openStream: async (_format, signal) => {
        await clock.wait(2_000, signal);
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(5_000, 100), { label: "tone" });
    await clock.advance(1_000);
    recording = false;
    await clock.advance(2_000);
    expect(streams.length).toBe(1);
    expect(streams[0]!.packets.length).toBe(0);
    expect(injector.status().source).toMatchObject({ kind: "audio", positionMs: 0 });

    recording = true;
    await clock.advance(RECORDING_POLL_MS);
    expect(streams[0]!.packets.length).toBeGreaterThan(0);
    await injector.dispose();
  });

  test("pauses writes after RECORDING_STALE_MS when polling fails with a healthy stream", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let mode: "recording" | "fail" = "recording";
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => {
        if (mode === "fail") throw new Error("adb unavailable");
        return true;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(0);
    const stream = streams[0]!;
    mode = "fail";

    await clock.advance(RECORDING_STALE_MS + 250);
    const pausedCount = stream.packets.length;
    const pausedSource = injector.status().source;
    // Stay failing for 3 more seconds: no extra packets and no source advancement.
    await clock.advance(3_000);
    expect(stream.packets.length).toBe(pausedCount);
    expect(injector.status().source).toEqual(pausedSource);
    expect(streams.length).toBe(1);
    expect(stream.ended).toBe(false);

    // Once polling succeeds again, writes resume on the same open stream.
    mode = "recording";
    await clock.advance(RECORDING_POLL_MS);
    expect(stream.packets.length).toBeGreaterThan(pausedCount);
    expect(streams.length).toBe(1);
    await injector.dispose();
  });

  test("pauses writes after RECORDING_STALE_MS while a slow recording poll is stalled", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let pollCount = 0;
    let releaseStall: ((value: boolean) => void) | null = null;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => {
        pollCount++;
        if (pollCount === 2) {
          return await new Promise<boolean>((resolve) => {
            releaseStall = resolve;
          });
        }
        return true;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(RECORDING_POLL_MS);
    expect(releaseStall).not.toBeNull();

    // Advance past the staleness deadline while the second poll is still pending.
    await clock.advance(RECORDING_STALE_MS);
    const pausedCount = streams[0]!.packets.length;
    await clock.advance(2_000);
    expect(streams[0]!.packets.length).toBe(pausedCount);

    releaseStall!(true);
    await clock.advance(100);
    expect(streams[0]!.packets.length).toBeGreaterThan(pausedCount);
    await injector.dispose();
  });

  test("reopens the call when stream.done resolves unexpectedly while paused", async () => {
    const { clock, injector, streams, resets, setRecording } = setup();
    setRecording(true);
    injector.play(constantPcm(1_000, 100), { label: "tone", loop: true });
    await clock.advance(200);
    setRecording(false);
    await clock.advance(RECORDING_POLL_MS * 2);

    streams[0]!.closeCleanly();
    await clock.advance(RECORDING_POLL_MS * 2);
    expect(resets()).toBe(1);
    expect(injector.status().stream).toBe("waiting");

    setRecording(true);
    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(2);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("recovers when stream.write throws without deadlocking on the recording watcher", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let resets = 0;
    let writes = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      isRecording: async () => true,
      openAfterRecordingMs: 0,
      openStream: async () => {
        const stream = fakeStream();
        if (streams.length === 0) {
          stream.write = async () => {
            writes++;
            if (writes > 1) throw new Error("write broken pipe");
          };
        }
        streams.push(stream);
        return stream;
      },
      resetStream: () => {
        resets++;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone", loop: true });
    await clock.advance(1_000);
    expect(resets).toBe(1);
    expect(streams.length).toBe(2);
    expect(injector.status().stream).toBe("streaming");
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

  test("dispose cancels a call whose write waits for a drain that never comes", async () => {
    const clock = new FakeClock();
    let writes = 0;
    let cancelled = false;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      isRecording: async () => true,
      openAfterRecordingMs: 0,
      // An emulator that accepts the call but stops reading: the second write never drains.
      openStream: async (_format, signal) => {
        const aborted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
        aborted.catch(() => {});
        return {
          done: aborted,
          write: async () => {
            writes++;
            if (writes > 1) await aborted;
          },
          end: () => aborted,
        };
      },
      log: () => {},
    });
    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(100);
    expect(writes).toBe(2);
    let disposed = false;
    const disposing = injector.dispose().then(() => {
      disposed = true;
    });
    await clock.advance(999);
    expect(disposed).toBe(false);
    expect(cancelled).toBe(false);
    await clock.advance(1);
    await disposing;
    expect(cancelled).toBe(true);
    expect(injector.status().stream).toBe("idle");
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

  test("primes the stream on play without waiting OPEN_AFTER_RECORDING_MS", async () => {
    const clock = new FakeClock();
    let recording = false;
    let primeCalls = 0;
    const streams: FakeStream[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      primeStream: async (onReady, signal) => {
        primeCalls++;
        await onReady(signal);
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone", loop: true });
    // Priming opens the stream, writes PRIME_SILENCE_PACKETS, and drains before pausing.
    await clock.advance(PRIME_SILENCE_PACKETS * PACKET_MS + PRIME_DRAIN_MS);
    expect(primeCalls).toBe(1);
    expect(streams.length).toBe(1);
    expect(streams[0]!.packets.length).toBe(PRIME_SILENCE_PACKETS);
    expect(streams[0]!.packets.every(isSilent)).toBe(true);
    expect(injector.status().stream).toBe("paused");
    expect(injector.status().source).toMatchObject({ kind: "audio", positionMs: 0 });

    // When the first app recording begins, audio starts on the next poll (no 1 s open wait).
    recording = true;
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("streaming");
    const nonSilent = streams[0]!.packets.slice(PRIME_SILENCE_PACKETS);
    expect(nonSilent.length).toBeGreaterThan(0);
    expect(nonSilent[0]!.readInt16LE(0)).toBe(50);
    await injector.dispose();
  });

  test("falls back to OPEN_AFTER_RECORDING_MS when priming fails before helper READY", async () => {
    const clock = new FakeClock();
    let recording = false;
    let primeCalls = 0;
    const logs: string[] = [];
    const streams: FakeStream[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      primeStream: async () => {
        primeCalls++;
        throw new Error("AudioRecord not initialized");
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: (message) => logs.push(message),
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(0);
    expect(primeCalls).toBe(1);
    expect(streams.length).toBe(0);
    expect(injector.status().stream).toBe("waiting");
    expect(logs.some((line) => line.includes("falling back to recording wait"))).toBe(true);

    // Fallback waits the full OPEN_AFTER_RECORDING_MS once an app records.
    recording = true;
    await clock.advance(OPEN_AFTER_RECORDING_MS);
    expect(streams.length).toBe(0);
    await clock.advance(RECORDING_POLL_MS);
    expect(streams.length).toBe(1);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("dispose cancels an in-flight prime cleanly", async () => {
    const clock = new FakeClock();
    let aborted = false;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      isRecording: async () => false,
      primeStream: async (_onReady, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          });
        });
      },
      openStream: async () => fakeStream(),
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await flush();
    await injector.dispose();
    expect(aborted).toBe(true);
    expect(injector.status().stream).toBe("idle");
  });

  test("cleans up stream and falls back to recording wait when primer lease aborts after READY", async () => {
    const clock = new FakeClock();
    let recording = false;
    const streams: FakeStream[] = [];
    const logs: string[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      primeStream: async (onReady) => {
        const lease = new AbortController();
        // Simulate helper dying mid-drain after READY and openStream.
        const running = onReady(lease.signal);
        await clock.wait(PRIME_DRAIN_MS / 2, new AbortController().signal);
        lease.abort(new MicPrimerError("mic primer exited before attachment completed"));
        await running;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: (message) => logs.push(message),
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(PRIME_DRAIN_MS);
    // The aborted priming stream was ended, and the injector fell back to waiting for a recording.
    expect(streams.length).toBe(1);
    expect(streams[0]!.ended).toBe(true);
    expect(injector.status().stream).toBe("waiting");
    expect(logs.some((line) => line.includes("falling back to recording wait"))).toBe(true);

    recording = true;
    await clock.advance(OPEN_AFTER_RECORDING_MS + RECORDING_POLL_MS);
    expect(streams.length).toBe(2);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("bounds emulated RingStreambuf occupancy across repeated adversarial start/stop cycles", async () => {
    const QEMU_RING_CAPACITY_MS = 743;
    const clock = new FakeClock();
    let recording = false;
    let bufferedMs = 0;
    let peakBufferedMs = 0;
    let lastUpdateAt = 0;
    const syncDrain = () => {
      const dt = clock.now - lastUpdateAt;
      if (dt > 0) {
        if (recording) bufferedMs = Math.max(0, bufferedMs - dt);
        lastUpdateAt = clock.now;
      }
    };
    const advance = async (ms: number) => {
      // Advance in 1 ms steps so drain tracks exact write timestamps.
      for (let i = 0; i < ms; i++) {
        await clock.advance(1);
        syncDrain();
      }
    };
    let cyclePeak = 0;
    const streams: FakeStream[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => recording,
      primeStream: async (onReady, signal) => {
        // Primer actively records while priming, draining the initial silence packet.
        recording = true;
        await onReady(signal);
        recording = false;
      },
      openStream: async () => {
        const stream = fakeStream();
        const origWrite = stream.write;
        stream.write = async (packet) => {
          syncDrain();
          bufferedMs += PACKET_MS;
          if (bufferedMs > peakBufferedMs) peakBufferedMs = bufferedMs;
          if (bufferedMs > cyclePeak) cyclePeak = bufferedMs;
          await origWrite(packet);
        };
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(2_000, 100), { label: "tone", loop: true });
    // Complete priming (60 ms drain) and wait until just before the first idle poll boundary.
    await advance(PRIME_DRAIN_MS);
    expect(streams.length).toBe(1);
    expect(injector.status().stream).toBe("paused");
    expect(bufferedMs).toBe(0);

    // Run 10 consecutive adversarial cycles: each recording starts 5 ms before a 250 ms poll
    // and stops 5 ms after a poll ~1 s later, minimizing real drain during resume lag and
    // maximizing post-stop writes.
    const cyclePeaks: number[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      const writesBefore = streams[0]!.packets.length;
      cyclePeak = bufferedMs;

      // Idle until 5 ms before the next 250 ms poll (poll fires at +250 ms from cycle start).
      const idleUntilPrePoll =
        cycle === 0 ? RECORDING_POLL_MS - 5 : RECORDING_POLL_MS - PACKET_MS - 5;
      await advance(idleUntilPrePoll);
      recording = true;
      await advance(5); // positive poll fires here; guest has drained only 5 ms

      // Record across 4 poll intervals (1_000 ms), then stop 5 ms after the last positive poll.
      await advance(RECORDING_POLL_MS * 4 + 5);
      recording = false;

      // Remaining 245 ms until the negative poll detects stop, plus PACKET_MS for the active
      // pacing wait to observe the pause without writing another packet.
      await advance(RECORDING_POLL_MS - 5 + PACKET_MS);
      expect(injector.status().stream).toBe("paused");
      expect(streams[0]!.packets.length).toBeGreaterThan(writesBefore);
      cyclePeaks.push(cyclePeak);
    }

    // Ring buffer occupancy must stay far below QEMU's ~743 ms overflow threshold and never drift up.
    expect(peakBufferedMs).toBeLessThan(400);
    expect(peakBufferedMs).toBeLessThan(QEMU_RING_CAPACITY_MS);
    expect(cyclePeaks.at(-1)!).toBeLessThanOrEqual(cyclePeaks[0]! + PACKET_MS);
    await injector.dispose();
  });

  test("charges carryover after a stale pause once a poll confirms recording stopped", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    let pollCount = 0;
    let releaseStall: ((value: boolean) => void) | null = null;
    let recording = true;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => {
        pollCount++;
        if (pollCount === 2) {
          return await new Promise<boolean>((resolve) => {
            releaseStall = resolve;
          });
        }
        return recording;
      },
      openStream: async () => {
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(60_000, 100), { label: "tone" });
    await clock.advance(RECORDING_POLL_MS);
    expect(releaseStall).not.toBeNull();

    // Advance past staleness while the second poll is stalled and the app actually stopped.
    recording = false;
    await clock.advance(RECORDING_STALE_MS);
    expect(injector.status().stream).toBe("paused");
    const pausedCount = streams[0]!.packets.length;

    // Stalled poll resolves false (confirming stop), then a new recording starts before the next poll.
    releaseStall!(false);
    await clock.advance(RECORDING_POLL_MS - 5);
    recording = true;
    await clock.advance(5);
    expect(injector.status().stream).toBe("streaming");

    // Full stale carryover (~750 ms) must drain before new packets are written (~650 ms wait).
    await clock.advance(400);
    expect(streams[0]!.packets.length).toBe(pausedCount);
    await clock.advance(400);
    expect(streams[0]!.packets.length).toBeGreaterThan(pausedCount);
    await injector.dispose();
  });

  test("stops retrying on FAILED_PRECONDITION (grpc-status 9) until play() is called again", async () => {
    const clock = new FakeClock();
    let recording = false;
    let busy = true;
    let primeCalls = 0;
    const streams: FakeStream[] = [];
    const logs: string[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      primeStream: async (onReady, signal) => {
        primeCalls++;
        await onReady(signal);
      },
      openStream: async () => {
        const stream = fakeStream();
        if (busy) {
          stream.fail(
            new Error("injectAudio: grpc-status 9 (There can be only one microphone active)"),
          );
        }
        streams.push(stream);
        return stream;
      },
      log: (message) => logs.push(message),
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(60_000);
    // Must not spin-restart the primer helper over 60 s when another Hub holds the mic.
    expect(primeCalls).toBe(1);
    expect(injector.status()).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
      lastError: MIC_BUSY_ERROR,
    });
    expect(logs).toEqual([`emulator-5554: ${MIC_BUSY_ERROR}`]);

    // Once the other Hub releases the mic, a new play() retries priming cleanly.
    busy = false;
    injector.play(constantPcm(1_000, 200), { label: "tone2" });
    await clock.advance(PRIME_DRAIN_MS);
    expect(primeCalls).toBe(2);
    expect(injector.status()).toMatchObject({
      stream: "paused",
      lastError: null,
    });
    recording = true;
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("streaming");
    expect(streams[1]!.packets[PRIME_SILENCE_PACKETS]!.readInt16LE(0)).toBe(100);
    await injector.dispose();
  });

  test("backs off and falls back to recording wait after repeated non-busy gRPC failures during priming", async () => {
    const clock = new FakeClock();
    let recording = false;
    let failGrpc = true;
    let primeCalls = 0;
    const streams: FakeStream[] = [];
    const logs: string[] = [];
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => recording,
      primeStream: async (onReady, signal) => {
        primeCalls++;
        await onReady(signal);
      },
      openStream: async () => {
        if (failGrpc) {
          throw new Error("injectAudio: grpc-status 14 (unavailable)");
        }
        const stream = fakeStream();
        streams.push(stream);
        return stream;
      },
      log: (message) => logs.push(message),
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await flush();
    expect(primeCalls).toBe(1);

    // 1st backoff is 250 ms.
    await clock.advance(RECORDING_POLL_MS - 1);
    expect(primeCalls).toBe(1);
    await clock.advance(1);
    expect(primeCalls).toBe(2);

    // 2nd backoff is 1_000 ms (4x).
    await clock.advance(RECORDING_POLL_MS * 4 - 1);
    expect(primeCalls).toBe(2);
    await clock.advance(1);
    expect(primeCalls).toBe(MAX_PRIME_GRPC_RETRIES);

    // After MAX_PRIME_GRPC_RETRIES consecutive failures, priming is disabled and must never loop.
    await clock.advance(60_000);
    expect(primeCalls).toBe(MAX_PRIME_GRPC_RETRIES);
    expect(injector.status().stream).toBe("waiting");
    expect(logs.some((line) => line.includes("falling back to recording wait"))).toBe(true);

    // Once gRPC recovers and an app records for OPEN_AFTER_RECORDING_MS, fallback succeeds.
    failGrpc = false;
    recording = true;
    await clock.advance(OPEN_AFTER_RECORDING_MS + RECORDING_POLL_MS);
    expect(primeCalls).toBe(MAX_PRIME_GRPC_RETRIES);
    expect(streams.length).toBe(1);
    expect(injector.status().stream).toBe("streaming");
    await injector.dispose();
  });

  test("stops retrying on FAILED_PRECONDITION (grpc-status 9) from non-primed openStream", async () => {
    const clock = new FakeClock();
    let busy = true;
    let openCalls = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: 0,
      isRecording: async () => true,
      primeStream: null,
      openStream: async () => {
        openCalls++;
        const stream = fakeStream();
        if (busy) {
          stream.fail(
            new Error("injectAudio: grpc-status 9 (There can be only one microphone active)"),
          );
        }
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(60_000);
    expect(openCalls).toBe(1);
    expect(injector.status()).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
      lastError: MIC_BUSY_ERROR,
    });

    busy = false;
    injector.play(constantPcm(1_000, 200), { label: "tone2" });
    await clock.advance(100);
    expect(openCalls).toBe(2);
    expect(injector.status()).toMatchObject({
      stream: "streaming",
      lastError: null,
    });
    await injector.dispose();
  });

  test("disables priming after repeated immediate post-prime stream drops", async () => {
    const clock = new FakeClock();
    let primeCalls = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      openAfterRecordingMs: OPEN_AFTER_RECORDING_MS,
      isRecording: async () => false,
      primeStream: async (onReady, signal) => {
        primeCalls++;
        await onReady(signal);
      },
      openStream: async () => {
        const stream = fakeStream();
        // Succeed during priming (PRIME_DRAIN_MS), then drop right after entering #sendAudio.
        void clock.wait(PRIME_DRAIN_MS + 10, new AbortController().signal).then(() => {
          stream.fail(new Error("injectAudio: grpc-status 14 (stream dropped after prime)"));
        });
        return stream;
      },
      log: () => {},
    });

    injector.play(constantPcm(1_000, 100), { label: "tone" });
    await clock.advance(60_000);
    // Must stop restarting the primer helper after MAX_PRIME_GRPC_RETRIES consecutive drops.
    expect(primeCalls).toBe(MAX_PRIME_GRPC_RETRIES);
    expect(injector.status().stream).toBe("waiting");
    await injector.dispose();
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
    // Advance mid-iteration (1_000 ms + 40 ms -> 40 ms into the 100 ms clip).
    await clock.advance(1_040);
    expect(injector.setLoop(false).source).toMatchObject({
      loop: false,
      positionMs: 40,
      finished: false,
    });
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

  test("setLoop(false) at a packet-aligned boundary stops without an extra playback", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    // Exact multiple of PACKET_MS (20 ms) and MAX_AHEAD_MS (100 ms): initial burst sends the whole clip.
    injector.play(constantPcm(MAX_AHEAD_MS, 100), { label: "exact", loop: true });
    await clock.advance(0);
    const stream = streams[0]!;
    expect(stream.packets.length).toBe(MAX_AHEAD_MS / PACKET_MS);
    expect(stream.packets.every((packet) => everySample(packet, 50))).toBe(true);
    // While looping, status normalizes EOF back to 0 and never reads as finished.
    expect(injector.status().source).toMatchObject({
      kind: "audio",
      loop: true,
      positionMs: 0,
      durationMs: MAX_AHEAD_MS,
      finished: false,
    });

    // Repeated setLoop(true) while already looping at EOF must be idempotent so a subsequent
    // setLoop(false) before the next packet wraps still stops without an extra playback.
    expect(injector.setLoop(true).source).toMatchObject({
      kind: "audio",
      loop: true,
      positionMs: 0,
      durationMs: MAX_AHEAD_MS,
      finished: false,
    });
    // Disabling loop before the next packet wraps finishes at EOF instead of starting iteration 2.
    expect(injector.setLoop(false).source).toMatchObject({
      kind: "audio",
      loop: false,
      positionMs: MAX_AHEAD_MS,
      durationMs: MAX_AHEAD_MS,
      finished: true,
    });
    const before = stream.packets.length;
    await clock.advance(PACKET_MS * 2);
    expect(stream.packets.length).toBe(before + 2);
    expect(stream.packets.slice(before).every(isSilent)).toBe(true);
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
    await clock.advance(RECORDING_POLL_MS * 3);
    expect(stream.packets.length).toBeGreaterThan(paused);
    // The next recording starts clean instead of with a burst of stale audio.
    expect(stream.packets.slice(paused).every(isSilent)).toBe(true);
    await injector.dispose();
  });

  test("validates sampleRate while idle and drops live PCM during delayed open even across stop/restart", async () => {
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
      openAfterRecordingMs: 0,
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

    // Transition to "starting" (openStream pending): stop recording, push 100 ms of idle audio,
    // then restart recording before openStream resolves. Idle samples must be dropped.
    recording = true;
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("starting");
    recording = false;
    await clock.advance(100);
    expect(injector.pushStreamPcm(streamId, constantPcm(100, 200), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({ bufferedMs: 0 });
    recording = true;
    resolveOpen(stream);
    await clock.advance(40);
    // First packets on the newly confirmed recording must not contain the idle 200 (100 attenuated) samples.
    expect(stream.packets.every(isSilent)).toBe(true);

    // Fresh audio pushed after open confirms recording is delivered normally.
    const before = stream.packets.length;
    expect(injector.pushStreamPcm(streamId, constantPcm(40, 100), 44_100)).toBe(true);
    await clock.advance(40);
    expect(
      stream.packets.slice(before, before + 2).every((packet) => everySample(packet, 50)),
    ).toBe(true);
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

  test("resets recording freshness on grpc-status 9 busy exit so a later startStream drops idle PCM", async () => {
    const clock = new FakeClock();
    let recording = true;
    let calls = 0;
    const injector = new MicInjector("emulator-5554", {
      now: () => clock.now,
      wait: clock.wait,
      isRecording: async () => recording,
      openAfterRecordingMs: 0,
      openStream: async () => {
        calls++;
        if (calls === 1) {
          const done = Promise.reject(
            new Error("injectAudio: grpc-status 9 (There can be only one microphone active)"),
          );
          done.catch(() => {});
          return {
            done,
            write: async () => {
              throw new Error("call has ended");
            },
            end: async () => {},
          };
        }
        return fakeStream();
      },
      log: () => {},
    });

    injector.play(constantPcm(40, 100), { loop: false, label: "first" });
    await clock.advance(0);
    expect(injector.status().stream).toBe("idle");
    expect(injector.status().lastError).toContain("Another Hub is already connected");

    // Recording stops immediately after busy exit; within RECORDING_STALE_MS, a new live stream
    // must still drop idle PCM while waiting.
    recording = false;
    await clock.advance(100);
    const { streamId } = injector.startStream({ sampleRate: 44_100 });
    expect(injector.pushStreamPcm(streamId, constantPcm(100, 200), 44_100)).toBe(true);
    expect(injector.status().source).toMatchObject({
      kind: "stream",
      bufferedMs: 0,
      droppedMs: 0,
    });
    await injector.dispose();
  });

  test("drops live PCM while waiting out stop carryover on resume so latency does not build up", async () => {
    const { clock, injector, streams, setRecording } = setup();
    setRecording(true);
    const { streamId } = injector.startStream({ sampleRate: 44_100 });
    await clock.advance(0);
    expect(streams.length).toBe(1);

    // Stop recording after packets have been written so stop carryover is charged (~350 ms).
    setRecording(false);
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    expect(injector.status().stream).toBe("paused");

    // Resume recording: while pacing waits out the carryover before writing, live PCM must not
    // accumulate in the jitter buffer or increment droppedMs.
    setRecording(true);
    await clock.advance(RECORDING_POLL_MS);
    expect(injector.status().stream).toBe("streaming");
    const writesAtResume = streams[0]!.packets.length;
    for (let i = 0; i < 6; i++) {
      expect(injector.pushStreamPcm(streamId, constantPcm(20, 400), 44_100)).toBe(true);
      await clock.advance(20);
    }
    expect(streams[0]!.packets.length).toBe(writesAtResume);
    expect(injector.status().source).toMatchObject({
      kind: "stream",
      bufferedMs: 0,
      droppedMs: 0,
    });

    // Once carryover finishes draining, new live PCM flows normally again.
    await clock.advance(300);
    const writesAfterDrain = streams[0]!.packets.length;
    expect(writesAfterDrain).toBeGreaterThan(writesAtResume);
    expect(injector.pushStreamPcm(streamId, constantPcm(40, 200), 44_100)).toBe(true);
    await clock.advance(40);
    expect(
      streams[0]!.packets.slice(writesAfterDrain).some((packet) => everySample(packet, 100)),
    ).toBe(true);
    await injector.dispose();
  });
});

describe("MicInjectors", () => {
  test("keeps one injector per serial and reports idle without creating one", async () => {
    const created: string[] = [];
    const injectors = new MicInjectors({
      create: (serial) => {
        created.push(serial);
        return new MicInjector(serial, { openStream: async () => fakeStream() });
      },
      readBootId: () => null,
    });
    expect(injectors.status("emulator-5554")).toMatchObject({ stream: "idle" });
    expect(created).toEqual([]);
    expect(injectors.get("emulator-5554")).toBe(injectors.get("emulator-5554"));
    injectors.get("emulator-5556");
    expect(created).toEqual(["emulator-5554", "emulator-5556"]);
    await injectors.disposeAll();
  });

  test("delete disposes a serial's injector, and the next get makes a new one", async () => {
    const injectors = new MicInjectors({
      create: (serial) => new MicInjector(serial, { isRecording: async () => false }),
      readBootId: () => null,
    });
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

  test("verifyBoot called from MicInjector.#loop settles cleanly without deadlocking on boot change", async () => {
    let bootId: string | null = "pid_1.ini:1000:8554";
    let verifySettled = false;
    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async () => {
            bootId = "pid_2.ini:2000:8554";
            throw new Error("emulator disconnected");
          },
          verifyBoot: async () => {
            const same = await injectors.verifyBoot(serial);
            if (!same) verifySettled = true;
            return same;
          },
          log: () => {},
        }),
      readBootId: () => bootId,
    });

    const old = injectors.get("emulator-5554");
    old.play(constantPcm(40, 100), { label: "boot1", loop: false });
    const deadline = Date.now() + 500;
    while (!verifySettled) {
      if (Date.now() > deadline) {
        throw new Error("verifyBoot deadlocked inside MicInjector.#loop");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(injectors.status("emulator-5554")).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    // The new boot identity must have been recorded so the next operation starts cleanly on boot 2.
    const op = injectors.beginOperation();
    expect(await injectors.syncBoot("emulator-5554", { beforeOperationId: op })).toBe(
      "pid_2.ini:2000:8554",
    );
    expect(injectors.commitOperation("emulator-5554", op)).toBe(true);
    await injectors.disposeAll();
  });

  test("rechecks boot identity after reconnect prepareStream and delivers no samples to the new boot", async () => {
    const clock = new FakeClock();
    let bootId: string | null = "pid_1.ini:1000:8554";
    let prepareCalls = 0;
    let notifySecondPrepare!: () => void;
    const secondPrepareStarted = new Promise<void>((resolve) => {
      notifySecondPrepare = resolve;
    });
    let releaseSecondPrepare!: () => void;
    const streamsByBoot: Array<{ boot: string | null; stream: FakeStream }> = [];
    const endReasons: string[] = [];

    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          now: () => clock.now,
          wait: clock.wait,
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          prepareStream: async () => {
            prepareCalls++;
            if (prepareCalls === 2) {
              notifySecondPrepare();
              await new Promise<void>((resolve) => {
                releaseSecondPrepare = resolve;
              });
            }
          },
          openStream: async () => {
            const stream = fakeStream();
            streamsByBoot.push({ boot: bootId, stream });
            return stream;
          },
          verifyBoot: () => injectors.verifyBoot(serial),
          log: () => {},
        }),
      readBootId: () => bootId,
    });

    const injector = injectors.get("emulator-5554");
    const { streamId } = injector.startStream({
      onEnd: (reason) => endReasons.push(reason),
    });
    await clock.advance(0);
    expect(streamsByBoot.length).toBe(1);
    expect(streamsByBoot[0]!.boot).toBe("pid_1.ini:1000:8554");

    // Stream fails while boot A is still alive -> catch check sees boot A and schedules reconnect.
    streamsByBoot[0]!.stream.fail(new Error("injectAudio: transient grpc failure"));
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    await secondPrepareStarted;
    expect(prepareCalls).toBe(2);
    expect(endReasons).toEqual([]);

    // Boot B takes over the serial during reconnect prepareStream.
    bootId = "pid_2.ini:2000:8554";
    releaseSecondPrepare();
    await flush();

    expect(endReasons).toEqual(["disposed"]);
    expect(injector.pushStreamPcm(streamId, constantPcm(20, 400), 44_100)).toBe(false);
    expect(injectors.status("emulator-5554")).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    // Boot B must never receive a stream or samples from boot A's source.
    expect(streamsByBoot.filter((entry) => entry.boot === "pid_2.ini:2000:8554")).toEqual([]);
    expect(streamsByBoot.length).toBe(1);

    // Next operation on boot B commits cleanly without self-invalidating.
    const op = injectors.beginOperation();
    expect(await injectors.syncBoot("emulator-5554", { beforeOperationId: op })).toBe(
      "pid_2.ini:2000:8554",
    );
    expect(injectors.commitOperation("emulator-5554", op)).toBe(true);
    await injectors.disposeAll();
  });

  test("disposes on disconnect when boot identity was unknown even if discovery stays unavailable", async () => {
    const clock = new FakeClock();
    const streams: FakeStream[] = [];
    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          now: () => clock.now,
          wait: clock.wait,
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async () => {
            const stream = fakeStream();
            streams.push(stream);
            return stream;
          },
          verifyBoot: () => injectors.verifyBoot(serial),
          log: () => {},
        }),
      readBootId: () => null,
    });

    const injector = injectors.get("emulator-5554");
    injector.play(constantPcm(40, 200), { label: "once", loop: false });
    await clock.advance(100);
    expect(streams.length).toBe(1);
    expect(injectors.status("emulator-5554").source).toMatchObject({
      kind: "audio",
      label: "once",
      finished: true,
    });

    streams[0]!.fail(new Error("injectAudio: grpc-status 14"));
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    expect(streams.length).toBe(1);
    expect(injectors.status("emulator-5554")).toMatchObject({
      stream: "idle",
      source: { kind: "silence" },
    });
    await injectors.disposeAll();
  });

  test("retries transient gRPC failures when boot identity is known and unchanged", async () => {
    const clock = new FakeClock();
    const bootId = "pid_1.ini:1000:8554";
    const streams: FakeStream[] = [];
    const injectors: MicInjectors = new MicInjectors({
      create: (serial) =>
        new MicInjector(serial, {
          now: () => clock.now,
          wait: clock.wait,
          openAfterRecordingMs: 0,
          isRecording: async () => true,
          openStream: async () => {
            const stream = fakeStream();
            streams.push(stream);
            return stream;
          },
          verifyBoot: () => injectors.verifyBoot(serial),
          log: () => {},
        }),
      readBootId: () => bootId,
    });

    const injector = injectors.get("emulator-5554");
    injector.play(constantPcm(1_000, 100), { label: "tone", loop: true });
    await clock.advance(0);
    expect(streams.length).toBe(1);

    streams[0]!.fail(new Error("injectAudio: grpc-status 14"));
    await clock.advance(RECORDING_POLL_MS + PACKET_MS);
    expect(streams.length).toBe(2);
    expect(injectors.status("emulator-5554")).toMatchObject({
      stream: "streaming",
      source: { kind: "audio", label: "tone" },
    });
    await injectors.disposeAll();
  });
});
