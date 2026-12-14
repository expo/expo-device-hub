import { describe, expect, test } from "bun:test";
import {
  EMULATOR_AUDIO_FORMAT,
  EmulatorAudioCapture,
  type EmulatorAudioClock,
  type EmulatorAudioStreamOpener,
  PcmQueue,
  streamOpenerForSerial,
} from "../src/emulator-audio.ts";
import type { EmulatorAudioPacket } from "../src/emulator-grpc.ts";
import { OPUS_FRAME_BYTES, type OpusEncoderOptions } from "../src/opus-encoder.ts";

class FakeClock implements EmulatorAudioClock {
  #now = 0;
  #nextId = 1;
  readonly #timers = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.#now;
  }

  /** A step of the host's wall clock, as NTP makes. */
  wallStepMs = 0;

  wallNow(): number {
    return 1_800_000_000_000 + this.#now + this.wallStepMs;
  }

  /** Extra lateness of every timer, as on a loaded host. */
  delay = 0;

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + ms + this.delay, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  /** Timers that have not run yet. */
  get pending(): number {
    return this.#timers.size;
  }

  /** Moves time forward without running timers, as a blocked event loop does. */
  jump(ms: number): void {
    this.#now += ms;
  }

  /** Runs every timer due within `ms`, in time order, and lets promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.#now = Math.max(this.#now, due[1].at);
      due[1].callback();
      await settle();
    }
    this.#now = end;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

/** A stream opener whose calls the test drives by hand. */
class FakeStreams {
  readonly calls: {
    send: (packet: Partial<EmulatorAudioPacket> & { audio: Buffer }) => void;
    end: (error?: Error) => void;
    signal: AbortSignal;
  }[] = [];

  readonly open: EmulatorAudioStreamOpener = (onPacket, signal) =>
    new Promise<void>((resolve, reject) => {
      const end = (error?: Error) => (error ? reject(error) : resolve());
      signal.addEventListener("abort", () => resolve(), { once: true });
      this.calls.push({
        signal,
        end,
        send: (packet) => {
          try {
            onPacket({ format: EMULATOR_AUDIO_FORMAT, timestampUs: 0n, ...packet });
          } catch (error) {
            end(error as Error);
          }
        },
      });
    });

  get last() {
    return this.calls.at(-1)!;
  }
}

/** An encoder that records each frame and answers each write with a packet of its first byte. */
class FakeEncoders {
  readonly instances: {
    frames: Buffer[];
    closed: boolean;
    options: OpusEncoderOptions;
    accept: boolean;
  }[] = [];

  readonly create = (options: OpusEncoderOptions) => {
    const instance = { frames: [] as Buffer[], closed: false, options, accept: true };
    this.instances.push(instance);
    return {
      write: (frame: Buffer) => {
        if (!instance.accept) return false;
        instance.frames.push(frame);
        options.onPacket(Buffer.from([frame[0]!]));
        return true;
      },
      close: async () => {
        instance.closed = true;
      },
    };
  };

  get last() {
    return this.instances.at(-1)!;
  }
}

function setup() {
  const clock = new FakeClock();
  const streams = new FakeStreams();
  const encoders = new FakeEncoders();
  const capture = new EmulatorAudioCapture({
    serial: "emulator-5554",
    openStream: streams.open,
    createEncoder: encoders.create,
    clock,
  });
  return { clock, streams, encoders, capture };
}

function pcm(byte: number, bytes: number): Buffer {
  return Buffer.alloc(bytes, byte);
}

describe("PcmQueue", () => {
  test("takes whole frames across chunks and pads a short take with silence", () => {
    const queue = new PcmQueue();
    queue.push(pcm(1, 4));
    queue.push(pcm(2, 8));
    expect([...queue.take(6)]).toEqual([1, 1, 1, 1, 2, 2]);
    expect([...queue.take(8)]).toEqual([2, 2, 2, 2, 2, 2, 0, 0]);
    expect(queue.bytes).toBe(0);
  });
});

describe("EmulatorAudioCapture", () => {
  test("encodes silence every 20 ms while the emulator sends nothing", async () => {
    const { clock, encoders, capture } = setup();
    const packets: Buffer[] = [];
    capture.subscribe((packet) => packets.push(packet));
    await clock.advance(100);
    expect(encoders.last.frames.map((frame) => frame.length)).toEqual(
      Array(5).fill(OPUS_FRAME_BYTES),
    );
    expect(encoders.last.frames.every((frame) => frame.every((byte) => byte === 0))).toBe(true);
    expect(packets).toHaveLength(5);
    expect(capture.snapshot().silentFrames).toBe(5);
  });

  test("encodes each complete frame when it arrives, and adds no silence while PCM flows", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    await clock.advance(20);
    const frames = encoders.last.frames;
    expect(frames).toHaveLength(1);
    for (let step = 0; step < 10; step++) {
      // Half a frame every 10 ms, as the emulator sends it.
      streams.last.send({ audio: pcm(10 + step, OPUS_FRAME_BYTES / 2) });
      await clock.advance(10);
    }
    expect(frames.map((frame) => [frame[0], frame.at(-1)])).toEqual([
      [0, 0],
      [10, 11],
      [12, 13],
      [14, 15],
      [16, 17],
      [18, 19],
    ]);
    expect(capture.snapshot().silentFrames).toBe(1);
  });

  test("flushes the end of a sound, padded with silence, when the emulator goes idle", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    streams.last.send({ audio: pcm(5, OPUS_FRAME_BYTES + 400) });
    await clock.advance(59);
    const frames = encoders.last.frames;
    expect(frames).toHaveLength(1);
    await clock.advance(1);
    expect(frames).toHaveLength(3);
    expect([frames[1]![0], frames[1]![399], frames[1]![400]]).toEqual([5, 5, 0]);
    expect(frames[2]!.every((byte) => byte === 0)).toBe(true);
  });

  test("drops a frame when the emulator runs 400 ms ahead of the host clock", async () => {
    const { streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    streams.last.send({ audio: pcm(1, OPUS_FRAME_BYTES * 22) });
    expect(encoders.last.frames).toHaveLength(20);
    expect(capture.snapshot().droppedFrames).toBe(2);
  });

  test("adds one frame of silence when the emulator falls 400 ms behind", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    // PCM keeps coming, but slower than real time: 10 ms of audio every 20 ms.
    for (let step = 0; step < 42; step++) {
      streams.last.send({ audio: pcm(1, OPUS_FRAME_BYTES / 2) });
      await clock.advance(20);
    }
    const snapshot = capture.snapshot();
    expect(snapshot.silentFrames).toBe(1);
    expect(encoders.last.frames.filter((frame) => frame[0] === 0)).toHaveLength(1);
  });

  test("fans each packet out to every listener, and one throwing listener stops none", async () => {
    const { clock, capture } = setup();
    const first: Buffer[] = [];
    const second: Buffer[] = [];
    capture.subscribe(() => {
      throw new Error("listener failed");
    });
    capture.subscribe((packet) => first.push(packet));
    capture.subscribe((packet) => second.push(packet));
    await clock.advance(60);
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(3);
  });

  test("runs one stream while it has listeners, and stops after the last leaves", async () => {
    const { clock, streams, encoders, capture } = setup();
    const offFirst = capture.subscribe(() => {});
    const offSecond = capture.subscribe(() => {});
    expect(streams.calls).toHaveLength(1);
    offFirst();
    offFirst();
    expect(capture.running).toBe(true);
    offSecond();
    expect(capture.running).toBe(false);
    expect(streams.last.signal.aborted).toBe(true);
    expect(encoders.last.closed).toBe(true);
    const framesAtStop = encoders.last.frames.length;
    await clock.advance(100);
    expect(encoders.last.frames).toHaveLength(framesAtStop);

    capture.subscribe(() => {});
    expect(streams.calls).toHaveLength(2);
    expect(encoders.instances).toHaveLength(2);
    capture.close();
    expect(capture.snapshot().listeners).toBe(0);
  });

  test("keeps sending silence while the call reconnects, with growing delays", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    streams.last.end(new Error("grpc-status 14"));
    await settle();
    expect(capture.snapshot().lastError).toBe("streamAudio: grpc-status 14");
    await clock.advance(240);
    expect(streams.calls).toHaveLength(1);
    await clock.advance(10);
    expect(streams.calls).toHaveLength(2);
    streams.last.end();
    await settle();
    expect(capture.snapshot().lastError).toBe("streamAudio ended");
    await clock.advance(499);
    expect(streams.calls).toHaveLength(2);
    await clock.advance(1);
    expect(streams.calls).toHaveLength(3);
    // A call that delivered audio resets the delay.
    streams.last.send({ audio: pcm(1, 4) });
    streams.last.end(new Error("emulator restarted"));
    await settle();
    await clock.advance(250);
    expect(streams.calls).toHaveLength(4);
    expect(capture.snapshot().streamRestarts).toBe(3);
    expect(encoders.last.frames.length).toBe(Math.floor(clock.now() / 20));
  });

  test("ends the call when the emulator sends another format or split frames", async () => {
    for (const format of [
      { samplingRate: 44_100, channels: "stereo", sampleFormat: "s16" },
      { samplingRate: 48_000, channels: "mono", sampleFormat: "s16" },
      { samplingRate: 48_000, channels: "stereo", sampleFormat: "u8" },
    ] as const) {
      const { streams, capture } = setup();
      capture.subscribe(() => {});
      streams.last.send({ format, audio: pcm(1, 4) });
      await settle();
      expect(capture.snapshot().lastError).toBe(
        `streamAudio: streamAudio sent ${JSON.stringify(format)}`,
      );
      capture.close();
    }

    const second = setup();
    second.capture.subscribe(() => {});
    second.streams.last.send({ audio: pcm(1, 6) });
    await settle();
    expect(second.capture.snapshot().lastError).toContain("6 bytes, not whole frames");
  });

  test("restarts a failed encoder after a second, and ignores the failed one", async () => {
    const { clock, encoders, capture } = setup();
    const packets: Buffer[] = [];
    capture.subscribe((packet) => packets.push(packet));
    const failed = encoders.last;
    failed.options.onExit("ffmpeg exited with code 1");
    expect(failed.closed).toBe(true);
    expect(capture.snapshot().lastError).toBe("Opus encoder: ffmpeg exited with code 1");
    failed.options.onPacket(Buffer.from([9]));
    expect(packets).toEqual([]);
    expect(capture.snapshot().packetsEncoded).toBe(0);
    await clock.advance(999);
    expect(encoders.instances).toHaveLength(1);
    await clock.advance(1);
    expect(encoders.instances).toHaveLength(2);
    expect(capture.snapshot().encoderRestarts).toBe(1);
    failed.options.onExit("ffmpeg exited with code 1");
    expect(encoders.last.closed).toBe(false);
  });

  test("restarts an encoder that stops reading its input for 500 ms", async () => {
    const { clock, encoders, capture } = setup();
    capture.subscribe(() => {});
    encoders.last.accept = false;
    // The first rejected write is at 20 ms.
    await clock.advance(500);
    expect(encoders.instances).toHaveLength(1);
    await clock.advance(20);
    expect(capture.snapshot().lastError).toBe(
      "Opus encoder: ffmpeg did not read its input for 500 ms",
    );
    await clock.advance(1_000);
    expect(encoders.instances).toHaveLength(2);
  });

  test("does not restart an encoder that rejects many frames of one late tick, or one later", async () => {
    const { clock, encoders, capture } = setup();
    capture.subscribe(() => {});
    encoders.last.accept = false;
    // A 300 ms stall: the one late tick (after its one-turn wait) tries 15 frames at once.
    clock.jump(300);
    await clock.advance(1);
    encoders.last.accept = true;
    await clock.advance(20);
    expect(capture.snapshot().encoderDroppedFrames).toBe(15);
    // A frame refused 600 ms later starts a new block.
    await clock.advance(600);
    encoders.last.accept = false;
    await clock.advance(20);
    expect(encoders.instances).toHaveLength(1);
    expect(capture.snapshot().lastError).toBeNull();
  });

  test("drops the PCM that the emulator made during a stall, however late it comes", async () => {
    // The emulator keeps the stall's whole PCM, a part, or none. It comes in 10 ms packets, 32 in
    // a turn of the event loop, 6 ms apart; or 40 ms after the tick saw the stall, 25 ms apart.
    const cases = [
      [600, 600, 6],
      [5_000, 5_000, 6],
      [5_000, 2_000, 25],
      [3_600_000, 200, 6],
      [600, 0, 6],
    ] as const;
    for (const [stallMs, backlogMs, gapMs] of cases) {
      for (const tickFirst of [true, false]) {
        const { clock, streams, encoders, capture } = setup();
        capture.subscribe(() => {});
        const send = (byte: number, bytes: number, madeAt = clock.wallNow()) =>
          streams.last.send({ audio: pcm(byte, bytes), timestampUs: BigInt(madeAt) * 1_000n });
        // Sound plays, with half a frame queued (byte 4) when the event loop stalls.
        send(5, OPUS_FRAME_BYTES);
        await clock.advance(20);
        send(4, OPUS_FRAME_BYTES / 2);
        const madeAt = clock.wallNow() + stallMs - backlogMs;
        clock.jump(stallMs);
        const stallEnd = clock.now();
        if (tickFirst) await clock.advance(gapMs === 6 ? 1 : 40);
        const before = encoders.last.frames.length;
        for (let ms = 0; ms < backlogMs; ms += 10) {
          if (ms && ms % 320 === 0) await clock.advance(gapMs);
          send(7, OPUS_FRAME_BYTES / 2, madeAt + ms);
        }
        // The wall clock steps back 1 h. Then live PCM (byte 9) comes 25 or 15 ms apart for 1 s.
        clock.wallStepMs = -3_600_000;
        for (let step = 0; step < 50; step++) {
          send(9, OPUS_FRAME_BYTES);
          // At 600 ms the emulator, a little ahead of the host clock, sends one frame more (with no stamp).
          if (step === 30) send(9, OPUS_FRAME_BYTES, 0);
          await clock.advance(step % 2 ? 15 : 25);
        }
        const sent = encoders.last.frames.slice(before).map((frame) => frame[0]);
        // No old sound goes out, and all live sound does. Silence fills only the time that the old
        // PCM took to come, so the stream stays on the host clock.
        expect(sent.filter((byte) => byte === 7 || byte === 4)).toHaveLength(0);
        expect(sent.filter((byte) => byte === 9)).toHaveLength(51);
        expect(capture.snapshot().droppedFrames).toBe(backlogMs / 20);
        const clockFrames = (clock.now() - stallEnd) / 20;
        expect(Math.abs(encoders.last.frames.length - before - clockFrames)).toBeLessThanOrEqual(2);
        capture.close();
      }
    }
  });

  test("a late tick waits a turn, and again when the loop blocks in that turn", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    const sent: Buffer[] = [];
    const send = (audio: Buffer) => (sent.push(audio), streams.last.send({ audio }));
    for (let round = 0; round < 3; round++) {
      // Sound plays. The next tick runs 11 ms late and waits a turn; the loop blocks 79 ms in
      // that turn, and the late wait runs before the waiting PCM.
      send(pcm(3, OPUS_FRAME_BYTES * 1.5));
      await clock.advance(20 - (clock.now() % 20));
      clock.jump(31);
      await clock.advance(0);
      clock.jump(79);
      await clock.advance(0);
      for (let packet = 0; packet < 8; packet++) send(pcm(4, OPUS_FRAME_BYTES / 2));
      await clock.advance(1);
    }
    // The sound was never taken for an idle emulator: no silence, and no padded half frame.
    expect(capture.snapshot().silentFrames).toBe(0);
    expect(Buffer.concat(encoders.last.frames)).toEqual(
      Buffer.concat(sent).subarray(0, 16 * OPUS_FRAME_BYTES),
    );
    capture.close();
  });

  test("a new run takes no half frame, stall or late packet from the last one", async () => {
    const { clock, streams, encoders, capture } = setup();
    const unsubscribe = capture.subscribe(() => {});
    const old = streams.last;
    old.send({ audio: pcm(4, OPUS_FRAME_BYTES / 2) });
    clock.jump(600);
    old.send({ audio: pcm(4, OPUS_FRAME_BYTES) });
    unsubscribe();
    capture.subscribe(() => {});
    old.send({ audio: pcm(4, OPUS_FRAME_BYTES) });
    // Made 1 ms before it came, as live packets are.
    streams.last.send({
      audio: pcm(6, OPUS_FRAME_BYTES),
      timestampUs: BigInt(clock.wallNow() - 1) * 1_000n,
    });
    expect(encoders.last.frames.map((frame) => [frame[0], frame.at(-1)])).toEqual([[6, 6]]);
    capture.close();
  });

  test("waits longer after each failed call, up to 5 s", async () => {
    const { clock, streams, capture } = setup();
    capture.subscribe(() => {});
    const failAfter = async (openMs: number) => {
      await clock.advance(openMs);
      const calls = streams.calls.length;
      const endedAt = clock.now();
      streams.last.end(new Error("unavailable"));
      // Let capture see the failed call at this time, then wait for the next call.
      await clock.advance(0);
      while (streams.calls.length === calls) await clock.advance(10);
      return clock.now() - endedAt;
    };
    const waits: number[] = [];
    for (let attempt = 0; attempt < 8; attempt++) waits.push(await failAfter(0));
    expect(waits).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
    // A silent call open shorter than the longest wait failed; one open that long was healthy.
    expect([await failAfter(4_990), await failAfter(5_000), await failAfter(0)]).toEqual([
      5_000, 250, 500,
    ]);
    capture.close();
  });

  test("stopping during a retry wait leaves no timer", async () => {
    const { clock, streams, capture } = setup();
    const unsubscribe = capture.subscribe(() => {});
    streams.last.end(new Error("unavailable"));
    await clock.advance(10);
    unsubscribe();
    await clock.advance(0);
    expect(clock.pending).toBe(0);
  });

  test("keeps the ticks on the 20 ms grid after a slightly late one", async () => {
    const { clock, encoders, capture } = setup();
    capture.subscribe(() => {});
    // The first tick (due at 20 ms) runs 5 ms late; the next is still due at 40 ms.
    clock.jump(25);
    await clock.advance(0);
    expect(encoders.last.frames).toHaveLength(1);
    await clock.advance(15);
    expect(encoders.last.frames).toHaveLength(2);
    capture.close();
  });

  test("streams only from a discovered endpoint with a token, and never activates gRPC", async () => {
    let adbCalls = 0;
    const discovery = (file: string | null) => ({
      discoveryDirs: () => ["/avd/running"],
      readDirectory: () => (file === null ? [] : ["pid_1.ini"]),
      processIsAlive: () => true,
      readText: () => file ?? "",
      modifiedMs: () => 0,
      runAdb: (async () => {
        adbCalls++;
        throw new Error("adb is not used");
      }) as never,
    });
    // No discovery file, then one without a token.
    for (const file of [null, "port.serial=5554\ngrpc.port=8554\n"]) {
      const open = streamOpenerForSerial("emulator-5554", discovery(file));
      await expect(open(() => {}, new AbortController().signal)).rejects.toThrow(
        "emulator emulator-5554 has no gRPC endpoint with a token",
      );
    }
    expect(adbCalls).toBe(0);
  });

  test("a write refused just before a long block: a healthy encoder goes on, a stuck one restarts", async () => {
    for (const stuck of [false, true]) {
      const { clock, streams, encoders, capture } = setup();
      capture.subscribe(() => {});
      streams.last.send({ audio: pcm(5, OPUS_FRAME_BYTES) });
      await clock.advance(20);
      // The loop is busy (the tick is 45 ms late), a write is refused, then the loop blocks.
      clock.jump(65);
      encoders.last.accept = false;
      streams.last.send({ audio: pcm(5, OPUS_FRAME_BYTES) });
      clock.jump(480);
      encoders.last.accept = !stuck;
      streams.last.send({ audio: pcm(7, OPUS_FRAME_BYTES * 25) });
      // A stuck ffmpeg restarts 500 ms after the block, not counting the block.
      await clock.advance(480);
      expect(capture.snapshot().lastError).toBeNull();
      await clock.advance(40);
      expect(capture.snapshot().lastError?.includes("did not read its input") ?? false).toBe(stuck);
      capture.close();
    }
  });

  test("a tick that fires up to 1 ms early sends its frame, with no extra timer", async () => {
    // performance.now() has fractions: the start + k frames can round 1 ULP down.
    for (const startMs of [0, 1000.137]) {
      const { clock, encoders, capture } = setup();
      clock.jump(startMs);
      const setTimeout = clock.setTimeout.bind(clock);
      let timers = 0;
      clock.setTimeout = (callback, ms) => {
        timers++;
        return setTimeout(callback, ms);
      };
      clock.delay = -0.8;
      capture.subscribe(() => {});
      await clock.advance(2_000);
      expect([encoders.last.frames.length, timers]).toEqual([100, 101]);
      capture.close();
    }
  });

  test("restarts a stuck encoder in time when every timer runs late", async () => {
    for (const delay of [15, 35]) {
      const { clock, encoders, capture } = setup();
      capture.subscribe(() => {});
      clock.delay = delay;
      encoders.last.accept = false;
      let elapsed = 0;
      while (capture.snapshot().lastError === null && elapsed < 5_000) {
        await clock.advance(10);
        elapsed += 10;
      }
      // The tick waits two turns when its timer is more than a frame late.
      expect(elapsed).toBeLessThanOrEqual(500 + 4 * delay);
    }
  });

  test("a 400 ms block caught up in the late tick's wait is not a stall", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    const send = (byte: number, frames: number) =>
      streams.last.send({ audio: pcm(byte, frames * OPUS_FRAME_BYTES) });
    send(3, 1);
    await clock.advance(20);
    send(3, 1);
    // A 400 ms block (the drift bound); its PCM and half a live frame come in the tick's wait.
    clock.jump(420);
    await clock.advance(0);
    send(3, 19);
    send(5, 0.5);
    await clock.advance(9);
    send(6, 0.5);
    await clock.advance(20);
    expect(encoders.last.frames.map((frame) => [frame[0], frame.at(-1)])).toContainEqual([5, 6]);
    expect(capture.snapshot().silentFrames).toBe(0);
    capture.close();
  });

  test("a stall split by the late tick's waits is still a stall", async () => {
    const { clock, capture } = setup();
    capture.subscribe(() => {});
    await clock.advance(20);
    // The event loop blocks 350 ms before the late tick, and again in each of its two waits.
    for (let block = 0; block < 3; block++) {
      clock.jump(350);
      await clock.advance(0);
    }
    // The clock starts again at the stall, then catches up only the last block (a 350 ms burst
    // of silence), not 1 s.
    expect(capture.snapshot().silentFrames).toBe(1 + 1 + 17);
    capture.close();
  });

  test("stopping during the encoder restart wait leaves one open encoder after a new start", async () => {
    const { clock, encoders, capture } = setup();
    const unsubscribe = capture.subscribe(() => {});
    encoders.last.options.onExit("crashed");
    await clock.advance(500);
    unsubscribe();
    await clock.advance(100);
    capture.subscribe(() => {});
    await clock.advance(1_000);
    expect(encoders.instances).toHaveLength(2);
    expect(encoders.instances.filter((encoder) => !encoder.closed)).toHaveLength(1);
    capture.close();
  });

  test("a listener that stops and starts capture during a long silent tick sends no old silence", async () => {
    const { clock, encoders, capture } = setup();
    let restarted = false;
    let unsubscribe = () => {};
    const listener = () => {
      if (restarted) return;
      restarted = true;
      unsubscribe();
      unsubscribe = capture.subscribe(listener);
    };
    unsubscribe = capture.subscribe(listener);
    // An 80 ms block: the late tick fills 5 frames, and the first packet restarts capture.
    clock.jump(100);
    await clock.advance(1);
    expect(encoders.instances).toHaveLength(2);
    expect(encoders.last.frames).toHaveLength(0);
    unsubscribe();
  });

  test("a listener removed by another during a packet does not get it", async () => {
    const { clock, capture } = setup();
    const got: Buffer[] = [];
    let removeSecond = () => {};
    capture.subscribe(() => removeSecond());
    removeSecond = capture.subscribe((packet) => got.push(packet));
    await clock.advance(40);
    expect(got).toEqual([]);
    capture.close();
  });

  test("a listener that stops capture during a silent tick leaves no timer", async () => {
    const { clock, encoders, capture } = setup();
    const unsubscribe = capture.subscribe(() => unsubscribe());
    await clock.advance(20);
    expect(encoders.last.frames).toHaveLength(1);
    expect(clock.pending).toBe(0);
    expect(capture.running).toBe(false);
  });

  test("a listener that stops and starts capture during a packet leaves one clock", async () => {
    const { clock, encoders, capture } = setup();
    const second: number[] = [];
    let first = true;
    let unsubscribe = capture.subscribe(() => {
      if (!first) return;
      first = false;
      unsubscribe();
      unsubscribe = capture.subscribe((packet) => second.push(packet[0]!));
    });
    await clock.advance(20);
    expect(encoders.instances).toHaveLength(2);
    // The stopped encoder's packet does not reach the new subscription.
    expect(second).toEqual([]);
    // One tick timer only, and none after the last listener goes.
    expect(clock.pending).toBe(1);
    await clock.advance(200);
    expect(encoders.last.frames).toHaveLength(10);
    expect(second).toHaveLength(10);
    unsubscribe();
    expect(clock.pending).toBe(0);
  });

  test("a listener added during a packet gets the next packet, not that one", async () => {
    const { clock, capture } = setup();
    const late: number[] = [];
    let added = false;
    capture.subscribe(() => {
      if (added) return;
      added = true;
      capture.subscribe((packet) => late.push(packet[0]!));
    });
    await clock.advance(20);
    expect(late).toEqual([]);
    await clock.advance(20);
    expect(late).toHaveLength(1);
    capture.close();
  });

  test("a blocked event loop is not taken for a stuck encoder", async () => {
    // Block 520 ms with the tick first, with one frame first, or with the PCM of the block
    // first (then the tick writes nothing); and block 1.2 s with `drain` before half a frame.
    for (const [blockMs, pcmBytes, drainFirst] of [
      [520, 0, false],
      [520, OPUS_FRAME_BYTES, false],
      [520, OPUS_FRAME_BYTES * 26, false],
      [1_200, OPUS_FRAME_BYTES / 2, true],
    ] as const) {
      const { clock, streams, encoders, capture } = setup();
      capture.subscribe(() => {});
      await clock.advance(20);
      // ffmpeg's input pipe is full: one frame is refused at 40 ms.
      encoders.last.accept = false;
      await clock.advance(20);
      expect(capture.snapshot().encoderDroppedFrames).toBe(1);
      // The event loop blocks while ffmpeg drains. Its `drain` waits behind the late tick
      // (or behind PCM that came in first).
      clock.jump(blockMs);
      if (drainFirst) encoders.last.accept = true;
      if (pcmBytes) streams.last.send({ audio: pcm(5, pcmBytes) });
      await clock.advance(0);
      encoders.last.accept = true;
      await clock.advance(1);
      expect(encoders.instances).toHaveLength(1);
      expect(capture.snapshot().lastError).toBeNull();
      capture.close();
    }
  });

  test("restarts a stuck encoder after a blocked event loop while PCM flows", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    await clock.advance(20);
    // ffmpeg sticks 200 ms before the event loop blocks.
    encoders.last.accept = false;
    await clock.advance(220);
    clock.jump(520);
    streams.last.send({ audio: pcm(5, OPUS_FRAME_BYTES * 26) });
    // ffmpeg stays stuck while the emulator keeps sending 10 ms packets.
    let elapsed = 0;
    while (capture.snapshot().lastError === null && elapsed < 1_000) {
      streams.last.send({ audio: pcm(5, OPUS_FRAME_BYTES / 2) });
      await clock.advance(10);
      elapsed += 10;
    }
    expect(capture.snapshot().lastError).toBe(
      "Opus encoder: ffmpeg did not read its input for 500 ms",
    );
    // About 500 ms of running time in all (300 ms after the block), not at once or much later.
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThanOrEqual(360);
  });

  test("an empty packet does not keep capture out of its idle state", async () => {
    const { clock, streams, encoders, capture } = setup();
    capture.subscribe(() => {});
    for (let step = 0; step < 5; step++) {
      streams.last.send({ audio: Buffer.alloc(0) });
      await clock.advance(20);
    }
    expect(encoders.last.frames).toHaveLength(5);
    expect(capture.snapshot().silentFrames).toBe(5);
  });

  for (const [name, bytesPerTick] of [
    ["leads", (OPUS_FRAME_BYTES * 3) / 2],
    ["trails", OPUS_FRAME_BYTES / 2],
  ] as const) {
    test(`goes idle without a gap or a burst after the emulator ${name} the host clock`, async () => {
      const { clock, streams, encoders, capture } = setup();
      capture.subscribe(() => {});
      // 40 packets at 1.5 or 0.5 frames per tick: about 20 frames of drift.
      for (let step = 0; step < 39; step++) {
        streams.last.send({ audio: pcm(3, bytesPerTick) });
        await clock.advance(20);
      }
      streams.last.send({ audio: pcm(3, bytesPerTick) });
      // Count from the tick right after the last packet.
      const counts: number[] = [];
      for (let step = 0; step < 13; step++) {
        const before = encoders.last.frames.length;
        await clock.advance(20);
        counts.push(encoders.last.frames.length - before);
      }
      // The idle detection (60 ms) waits at most two ticks without a packet. Then capture fills
      // what the encoded time trails the clock by, at most 4 frames at once (none when it
      // leads, because the stream is already ahead), then one frame each tick.
      expect(counts.join(",")).not.toContain("0,0,0");
      expect(Math.max(...counts)).toBeLessThanOrEqual(4);
      expect(counts.slice(3)).toEqual(Array(10).fill(1));
      expect(counts.slice(0, 3)).toEqual(name === "leads" ? [0, 0, 1] : [0, 1, 4]);
    });
  }

  test("handles an encoder that fails before createEncoder returns", async () => {
    const clock = new FakeClock();
    const streams = new FakeStreams();
    let creates = 0;
    const capture = new EmulatorAudioCapture({
      serial: "emulator-5554",
      openStream: streams.open,
      clock,
      createEncoder: (options) => {
        creates++;
        if (creates === 1) options.onExit("spawn failed");
        if (creates === 2) throw new Error("no ffmpeg");
        return { write: () => true, close: async () => {} };
      },
    });
    capture.subscribe(() => {});
    expect(capture.snapshot().lastError).toBe("Opus encoder: spawn failed");
    await clock.advance(1_000);
    expect(creates).toBe(2);
    expect(capture.snapshot().lastError).toBe("Opus encoder: no ffmpeg");
    await clock.advance(1_000);
    expect(creates).toBe(3);
    expect(capture.snapshot().encoderRestarts).toBe(2);
  });

  test("forgets a blocked encoder when capture stops and starts again", async () => {
    const { clock, encoders, capture } = setup();
    const unsubscribe = capture.subscribe(() => {});
    encoders.last.accept = false;
    await clock.advance(400);
    unsubscribe();
    capture.subscribe(() => {});
    encoders.last.accept = false;
    await clock.advance(200);
    expect(encoders.instances).toHaveLength(2);
    expect(capture.snapshot().lastError).toBeNull();
  });

  test("an empty packet does not reset the reconnect delay", async () => {
    const { clock, streams, capture } = setup();
    capture.subscribe(() => {});
    streams.last.send({ audio: Buffer.alloc(0) });
    streams.last.end(new Error("grpc-status 14"));
    await settle();
    await clock.advance(250);
    expect(streams.calls).toHaveLength(2);
    streams.last.send({ audio: Buffer.alloc(0) });
    streams.last.end(new Error("grpc-status 14"));
    await settle();
    await clock.advance(250);
    expect(streams.calls).toHaveLength(2);
    await clock.advance(250);
    expect(streams.calls).toHaveLength(3);
  });

  test("counts each subscribe call, also of the same function, and ignores stale removers", () => {
    const { capture } = setup();
    const listener = () => {};
    const first = capture.subscribe(listener);
    const second = capture.subscribe(listener);
    first();
    expect(capture.running).toBe(true);
    second();
    expect(capture.running).toBe(false);

    const stale = capture.subscribe(listener);
    capture.close();
    const current = capture.subscribe(listener);
    stale();
    expect(capture.running).toBe(true);
    current();
    expect(capture.running).toBe(false);
  });

  test("catches up after a short stall, and restarts the clock after a long one", async () => {
    const { clock, encoders, capture } = setup();
    capture.subscribe(() => {});
    clock.jump(200);
    await clock.advance(1);
    // The one late tick writes every frame of silence that came due during the stall.
    expect(encoders.last.frames).toHaveLength(10);

    // A silent stall above the drift bound (400 ms) starts the clock again: one frame, not 30.
    clock.jump(600);
    await clock.advance(1);
    expect(encoders.last.frames).toHaveLength(11);
    await clock.advance(20);
    expect(encoders.last.frames).toHaveLength(12);
  });
});
