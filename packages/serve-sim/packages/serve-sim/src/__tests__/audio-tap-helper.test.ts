import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "child_process";
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  AUDIO_TAP,
  BYTES_PER_SECOND,
  CHUNK_BYTES,
  audioTapBuilt,
  leftChannel,
  startAudioTap,
  tonePower,
} from "./audio-tap-helpers";

// No simulator and no macOS permission: tone mode and the failure exits run on every CI unit shard.
const RUNNER = join(import.meta.dir, "../../Sources/SimAudioTap/tests/run.sh");
// No simulator has this UDID.
const MISSING_UDID = "00000000-0000-4000-8000-00000000A0D1";

describe("SimAudioTap Swift units", () => {
  test("ring, options, events, and writer", async () => {
    const proc = Bun.spawn(["bash", RUNNER], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(`${stdout}${stderr}`).not.toContain("FAIL ");
    // Both streams, so a build failure shows its reason.
    expect(`${stdout}\n${stderr}`).toContain("all passed");
    expect(code).toBe(0);
  }, 180_000);
});

describe("SimAudioTap packaging", () => {
  test("both published packages ship the helper and nothing else from dist/simaudio", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    const hub = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../../../expo-device-hub/package.json"), "utf8"),
    );
    expect(pkg.files).toContain("dist/simaudio/serve-sim-audio-tap");
    // npm takes only listed files from dist/simaudio, so test fixtures built there stay out.
    expect(pkg.files.filter((file: string) => file.startsWith("dist/simaudio"))).toEqual([
      "dist/simaudio/serve-sim-audio-tap",
    ]);
    expect(hub.files).toContain("vendor/serve-sim/dist/simaudio");
  });
});

const describeBuilt = audioTapBuilt() ? describe : describe.skip;
if (!audioTapBuilt())
  console.warn(`skipping serve-sim-audio-tap process tests: build ${AUDIO_TAP} first`);

/** Writes to a non-blocking fd until the pipe has no room left. */
function fillUntilFull(fd: number, block: Buffer): void {
  let full = false;
  while (!full) {
    try {
      writeSync(fd, block);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      full = true;
    }
  }
}

describeBuilt("serve-sim-audio-tap process contract", () => {
  test.each([
    [[]],
    [["--udid", "booted"]],
    [["--udid", MISSING_UDID, "--source", "mic"]],
    [["--udid", MISSING_UDID, "--frequency", "0"]],
    [["--udid", MISSING_UDID, "--extra"]],
  ])("usage error %j exits 2 with a JSON error line", async (args) => {
    const run = startAudioTap(args);
    expect(await run.finished()).toBe(2);
    expect(run.events()).toEqual([
      expect.objectContaining({ event: "error", code: "usage" }) as never,
    ]);
    expect(run.audio().length).toBe(0);
  });

  test("a full stderr pipe cannot stop an exit", async () => {
    // A reader that stopped reading stderr: the pipe is full before the helper starts.
    const dir = mkdtempSync(join(tmpdir(), "serve-sim-audio-tap-"));
    const fifo = join(dir, "events");
    execFileSync("mkfifo", [fifo]);
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const filler = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    const block = Buffer.alloc(4_096, 0x20);
    fillUntilFull(filler, block);
    // The helper's own end blocks, as an inherited pipe does.
    const stderrFd = openSync(fifo, constants.O_WRONLY);
    const started = Date.now();
    const child = spawn(AUDIO_TAP, [], { stdio: ["ignore", "ignore", stderrFd] });
    closeSync(stderrFd);
    try {
      const exited = new Promise<number | null>((resolve) =>
        child.on("exit", (code) => resolve(code)),
      );
      const result = await Promise.race([exited, Bun.sleep(4_000).then(() => "hung" as const)]);
      expect(result).toBe(2);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      child.kill("SIGKILL");
      closeSync(filler);
      closeSync(reader);
      unlinkSync(fifo);
      rmdirSync(dir);
    }
  }, 10_000);

  test.each([["SIGTERM"], ["SIGINT"]] as const)(
    "tone mode streams 48 kHz stereo float at real-time pace and exits 0 on %s",
    async (signal) => {
      const run = startAudioTap([
        "--udid",
        MISSING_UDID,
        "--source",
        "tone",
        "--frequency",
        "1000",
      ]);
      await run.waitForEvent((event) => event.event === "ready", 2_000);
      const readyAt = Date.now();
      await Bun.sleep(1_500);
      const elapsed = (Date.now() - readyAt) / 1_000;
      expect(await run.stop(signal)).toBe(0);

      const audio = run.audio();
      // Whole 10 ms chunks only, even when stopped mid-stream.
      expect(audio.length % CHUNK_BYTES).toBe(0);
      const seconds = audio.length / BYTES_PER_SECOND;
      expect(seconds).toBeGreaterThan(elapsed * 0.8);
      expect(seconds).toBeLessThan(elapsed * 1.2 + 0.2);

      const left = leftChannel(audio);
      for (let frame = 0; frame < left.length; frame += 997) {
        expect(audio.readFloatLE(frame * 8 + 4)).toBe(left[frame]!);
      }
      // Amplitude 0.25 gives power near 0.25² / 4.
      expect(tonePower(left, 1_000)).toBeGreaterThan(0.01);
      expect(tonePower(left, 440)).toBeLessThan(1e-5);
      expect(tonePower(left, 1_100)).toBeLessThan(1e-5);
      expect(run.events()).toEqual([{ event: "ready" }]);
    },
  );

  test("tap mode is not in this build: exits 5 with tap-failed", async () => {
    const run = startAudioTap(["--udid", MISSING_UDID]);
    expect(await run.finished()).toBe(5);
    expect(run.events()).toEqual([
      expect.objectContaining({ event: "error", code: "tap-failed" }) as never,
    ]);
    expect(run.audio().length).toBe(0);
  });

  test("tone mode defaults to 440 Hz", async () => {
    const run = startAudioTap(["--udid", MISSING_UDID, "--source", "tone"]);
    await run.waitForEvent((event) => event.event === "ready", 2_000);
    await Bun.sleep(500);
    expect(await run.stop()).toBe(0);
    const left = leftChannel(run.audio());
    expect(tonePower(left, 440)).toBeGreaterThan(0.01);
    expect(tonePower(left, 1_000)).toBeLessThan(1e-5);
  });

  test("a stalled reader loses the oldest audio, and SIGTERM still exits 0", async () => {
    // A FIFO lets the test stop reading completely; a Bun pipe would keep buffering.
    const dir = mkdtempSync(join(tmpdir(), "serve-sim-audio-tap-"));
    const fifo = join(dir, "audio");
    execFileSync("mkfifo", [fifo]);
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const writerFd = openSync(fifo, constants.O_WRONLY);
    const child = spawn(AUDIO_TAP, ["--udid", MISSING_UDID, "--source", "tone"], {
      stdio: ["ignore", writerFd, "ignore"],
    });
    closeSync(writerFd);
    const exited = new Promise<number | null>((resolve) =>
      child.on("exit", (code) => resolve(code)),
    );
    const buffer = Buffer.alloc(1 << 20);
    // Every byte read, so the samples can be checked as well as the counts.
    const stream: Buffer[] = [];
    const drain = (): number => {
      let total = 0;
      for (;;) {
        try {
          const count = readSync(reader, buffer, 0, buffer.length, null);
          if (count <= 0) return total;
          stream.push(Buffer.from(buffer.subarray(0, count)));
          total += count;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EAGAIN") return total;
          throw error;
        }
      }
    };
    try {
      await Bun.sleep(300);
      drain();
      // Two seconds without reading: 768 KB of audio would be waiting if none were dropped.
      await Bun.sleep(2_000);
      let burst = drain();
      await Bun.sleep(30);
      burst += drain();
      // At most the pipe buffer (16 to 64 KB) plus the helper's 100 ms backlog, not the whole 2 s.
      expect(burst).toBeGreaterThan(0);
      expect(burst / BYTES_PER_SECOND).toBeLessThan(0.6);

      // After the stall, new audio keeps flowing at real-time pace.
      const resumedAt = Date.now();
      let resumed = 0;
      while (Date.now() - resumedAt < 1_000) {
        await Bun.sleep(20);
        resumed += drain();
      }
      const resumedSeconds = resumed / BYTES_PER_SECOND;
      const elapsed = (Date.now() - resumedAt) / 1_000;
      expect(resumedSeconds).toBeGreaterThan(elapsed * 0.8);
      expect(resumedSeconds).toBeLessThan(elapsed * 1.2 + 0.05);
      // The tone never stopped, so no silence may appear: a blocked write is not a stall.
      const left = leftChannel(Buffer.concat(stream));
      let zeroRun = 0;
      let longestZeroRun = 0;
      for (const sample of left) {
        zeroRun = sample === 0 ? zeroRun + 1 : 0;
        longestZeroRun = Math.max(longestZeroRun, zeroRun);
      }
      expect(longestZeroRun).toBeLessThan(10);

      // Fill the pipe again so the writer is stuck in write() when the signal arrives.
      await Bun.sleep(1_000);
      const started = Date.now();
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(Date.now() - started).toBeLessThan(3_000);
      // The writer was stuck in write(), so the last chunk can be cut short: a reader
      // that stops reading gets no whole-chunk promise at exit.
    } finally {
      child.kill("SIGKILL");
      closeSync(reader);
      unlinkSync(fifo);
      rmdirSync(dir);
    }
  }, 15_000);
});
