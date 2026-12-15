// A stand-in for serve-sim-audio-tap that speaks the LLP 0032 helper contract without a
// Core Audio tap: float32 stereo 48 kHz on stdout in 480-frame chunks at real-time pace,
// JSON events on stderr, and the contract's exit codes.
//
// FAKE_AUDIO_TAP_LOG: append one JSON line per start and stop, with argv.
// FAKE_AUDIO_TAP_FAIL: an error code to report after FAKE_AUDIO_TAP_FAIL_AFTER_MS (default 0).
// FAKE_AUDIO_TAP_PATTERN: `tone` (default) or `alternate`: 500 ms tone, 500 ms of zeros.
// FAKE_AUDIO_TAP_RIGHT_FREQUENCY: the right channel's tone (default: `--frequency`, as on the left).
// FAKE_AUDIO_TAP_STUBBORN=1: ignore SIGTERM, and start a child that holds stdout and stderr.
// FAKE_AUDIO_TAP_UNTERMINATED: an error code to write without a newline, then exit with 5.
// FAKE_AUDIO_TAP_STUBBORN_CHILD=1: exit on SIGTERM, but start a child that ignores SIGTERM and
// holds stdout and stderr, like a launcher whose helper is slow to stop.
// FAKE_AUDIO_TAP_NO_OUTPUT=1: write nothing to stdout, like a helper waiting on a permission prompt.
// FAKE_AUDIO_TAP_CHECK_DEVICE=1: report device-not-found unless `--udid` is a booted simulator.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const SAMPLE_RATE = 48_000;
const FRAMES = 480;
const args = process.argv.slice(2);

function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function log(event: string, pid = process.pid): void {
  const path = process.env.FAKE_AUDIO_TAP_LOG;
  if (path) appendFileSync(path, `${JSON.stringify({ event, pid, args })}\n`);
}

const udid = option("--udid");
if (!udid) {
  process.stderr.write(`${JSON.stringify({ event: "error", code: "usage", message: "--udid" })}\n`);
  process.exit(2);
}
if (process.env.FAKE_AUDIO_TAP_CHECK_DEVICE === "1") {
  const booted = execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
    encoding: "utf8",
  });
  if (!booted.includes(udid)) {
    const event = { event: "error", code: "device-not-found", message: udid };
    process.stderr.write(`${JSON.stringify(event)}\n`, () => process.exit(4));
    await new Promise(() => {});
  }
}
const frequency = Number(option("--frequency") ?? "440");
const rightFrequency = Number(process.env.FAKE_AUDIO_TAP_RIGHT_FREQUENCY ?? frequency);
const alternate = process.env.FAKE_AUDIO_TAP_PATTERN === "alternate";
log("start");

const exitCodes: Record<string, number> = {
  "permission-required": 3,
  "device-not-found": 4,
  "tap-failed": 5,
};
const failure = process.env.FAKE_AUDIO_TAP_FAIL;
const unterminated = process.env.FAKE_AUDIO_TAP_UNTERMINATED;
const stubborn = process.env.FAKE_AUDIO_TAP_STUBBORN === "1";
if (stubborn) {
  const child = spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "inherit"] });
  log("grandchild", child.pid);
}
if (process.env.FAKE_AUDIO_TAP_STUBBORN_CHILD === "1") {
  const child = spawn("sh", ["-c", 'trap "" TERM; exec sleep 30'], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  log("grandchild", child.pid);
}
if (unterminated) {
  process.stderr.write(
    JSON.stringify({ event: "error", code: unterminated, message: "fake" }),
    () => process.exit(5),
  );
} else if (failure) {
  setTimeout(
    () => {
      process.stderr.write("not json, ignored\n");
      process.stderr.write(
        `${JSON.stringify({ event: "error", code: failure, message: "fake" })}\n`,
      );
      log("fail");
      process.exit(exitCodes[failure] ?? 5);
    },
    Number(process.env.FAKE_AUDIO_TAP_FAIL_AFTER_MS ?? "0"),
  );
} else {
  process.stderr.write(`${JSON.stringify({ event: "ready" })}\n`);
  process.stderr.write(`${JSON.stringify({ event: "future-event", value: 1 })}\n`);
  process.stderr.write(`${JSON.stringify({ event: "processes", names: ["FakeApp"] })}\n`);
}

let sent = 0;
const started = performance.now();
const silentOutput = process.env.FAKE_AUDIO_TAP_NO_OUTPUT === "1";
const timer = setInterval(() => {
  if (silentOutput) return;
  const due = Math.floor(((performance.now() - started) / 1000) * (SAMPLE_RATE / FRAMES));
  if (due <= sent) return;
  const chunks = Math.min(due - sent, 20);
  const buffer = Buffer.alloc(chunks * FRAMES * 2 * 4);
  for (let chunk = 0; chunk < chunks; chunk += 1) {
    for (let frame = 0; frame < FRAMES; frame += 1) {
      const index = (sent + chunk) * FRAMES + frame;
      const silent = alternate && Math.floor(index / (SAMPLE_RATE / 2)) % 2 === 1;
      const wave = (hz: number) =>
        silent ? 0 : 0.5 * Math.sin((2 * Math.PI * hz * index) / SAMPLE_RATE);
      const offset = (chunk * FRAMES + frame) * 8;
      buffer.writeFloatLE(wave(frequency), offset);
      buffer.writeFloatLE(wave(rightFrequency), offset + 4);
    }
  }
  sent = due;
  // Split the write so serve-sim's reader sees chunks that do not line up with frames.
  const split = Math.min(buffer.length, 1_001);
  process.stdout.write(buffer.subarray(0, split));
  if (split < buffer.length) process.stdout.write(buffer.subarray(split));
}, 10);

process.stdout.on("error", () => process.exit(0));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stubborn) return;
    clearInterval(timer);
    log("stop");
    process.exit(0);
  });
}
