import { describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  audioTapCommand,
  AUDIO_OUTPUT_ENV,
  AUDIO_TAP_BIN_ENV,
  AUDIO_TAP_FREQUENCY_ENV,
  AUDIO_TAP_LAUNCHER_ENV,
  AUDIO_TAP_SOURCE_ENV,
  resolveAudioOutputConfig,
} from "../audio-output/config";
import { AUDIO_CHUNK_BYTES } from "../audio-output/frames";
import { AudioTapProcess, parseAudioTapEvent, type AudioTapExit } from "../audio-output/helper";
import { pollUntil } from "./helpers";

const FAKE_HELPER = join(import.meta.dir, "fixtures/fake-audio-tap.child.ts");
const exists = () => true;

describe("resolveAudioOutputConfig", () => {
  test("uses the packaged helper by default", () => {
    expect(resolveAudioOutputConfig({}, () => "/pkg/dist/simaudio/serve-sim-audio-tap")).toEqual({
      enabled: true,
      helperPath: "/pkg/dist/simaudio/serve-sim-audio-tap",
    });
  });

  test("is off when the option turns it off", () => {
    for (const value of ["0", "off", "FALSE", " no "]) {
      expect(resolveAudioOutputConfig({ [AUDIO_OUTPUT_ENV]: value }, () => "/h")).toEqual({
        enabled: false,
        reason: "disabled",
      });
    }
  });

  test("is unavailable without a helper", () => {
    expect(resolveAudioOutputConfig({}, () => null)).toEqual({
      enabled: false,
      reason: "helper-missing",
    });
    expect(
      resolveAudioOutputConfig(
        { [AUDIO_TAP_BIN_ENV]: "/missing" },
        () => "/h",
        () => false,
      ),
    ).toMatchObject({ enabled: false, reason: "helper-missing" });
  });

  test("takes overrides, and refuses relative paths and bad values", () => {
    const env = {
      [AUDIO_TAP_BIN_ENV]: "/opt/tap",
      [AUDIO_TAP_LAUNCHER_ENV]: "/opt/launcher",
      [AUDIO_TAP_SOURCE_ENV]: "tone",
      [AUDIO_TAP_FREQUENCY_ENV]: "1000",
    };
    expect(resolveAudioOutputConfig(env, () => null, exists)).toEqual({
      enabled: true,
      helperPath: "/opt/tap",
      launcherPath: "/opt/launcher",
      source: "tone",
      frequencyHz: 1000,
    });
    for (const bad of [
      { [AUDIO_TAP_BIN_ENV]: "tap" },
      { [AUDIO_TAP_LAUNCHER_ENV]: "launcher" },
      { [AUDIO_TAP_SOURCE_ENV]: "mic" },
      { [AUDIO_TAP_FREQUENCY_ENV]: "-1" },
      { [AUDIO_TAP_FREQUENCY_ENV]: "abc" },
      // The helper accepts 1 to 20,000 Hz and exits with a usage error otherwise.
      { [AUDIO_TAP_FREQUENCY_ENV]: "0.5" },
      { [AUDIO_TAP_FREQUENCY_ENV]: "20001" },
    ]) {
      expect(resolveAudioOutputConfig(bad, () => "/h", exists)).toMatchObject({
        enabled: false,
        reason: "invalid-config",
      });
    }
  });
});

describe("audioTapCommand", () => {
  test("runs the helper directly, which disclaims the permission itself", () => {
    expect(audioTapCommand({ enabled: true, helperPath: "/h" }, "UDID")).toEqual({
      command: "/h",
      args: ["--udid", "UDID"],
    });
  });

  test("runs the helper through a launcher with --no-disclaim", () => {
    expect(
      audioTapCommand(
        { enabled: true, helperPath: "/h", launcherPath: "/l", source: "tone", frequencyHz: 440 },
        "UDID",
      ),
    ).toEqual({
      command: "/l",
      args: ["/h", "--udid", "UDID", "--source", "tone", "--frequency", "440", "--no-disclaim"],
    });
  });
});

describe("parseAudioTapEvent", () => {
  test("reads the contract's events", () => {
    expect(parseAudioTapEvent('{"event":"ready"}')).toEqual({ event: "ready" });
    expect(parseAudioTapEvent('{"event":"processes","names":["a",1,"b"]}')).toEqual({
      event: "processes",
      names: ["a", "b"],
    });
    expect(
      parseAudioTapEvent('{"event":"error","code":"permission-required","message":"m"}'),
    ).toEqual({ event: "error", code: "permission-required", message: "m" });
  });

  test("ignores unknown events and lines that are not JSON objects", () => {
    for (const line of ["", "hello", "[]", "null", '{"event":"later"}', '{"event":"error"}']) {
      expect(parseAudioTapEvent(line)).toBeNull();
    }
  });
});

function runFake(env: Record<string, string>, stopAfterMs?: number, stopTimeoutMs?: number) {
  const chunks: Buffer[] = [];
  const events: string[] = [];
  let resolveExit!: (exit: AudioTapExit) => void;
  const exited = new Promise<AudioTapExit>((resolve) => (resolveExit = resolve));
  const tap = new AudioTapProcess({
    command: process.execPath,
    args: [FAKE_HELPER, "--udid", "UDID", "--no-disclaim"],
    onChunks: (received) => chunks.push(...received),
    onEvent: (event) => events.push(event.event),
    onExit: resolveExit,
    spawn: (command, args, options) =>
      spawn(command, args, { ...options, env: { ...process.env, ...env } }),
    stopTimeoutMs,
  });
  tap.start();
  if (stopAfterMs !== undefined) setTimeout(() => void tap.stop(), stopAfterMs);
  return { tap, chunks, events, exited };
}

describe("AudioTapProcess", () => {
  test("delivers whole 10 ms chunks and a clean stop on SIGTERM", async () => {
    const run = runFake({});
    const enough = () => run.chunks.length > 10 && run.events.includes("processes");
    expect(await pollUntil(enough, 5_000, 10)).toBe(true);
    void run.tap.stop();
    const exit = await run.exited;
    expect(exit).toMatchObject({ failure: null });
    expect(run.chunks.length).toBeGreaterThan(10);
    expect(run.chunks.every((chunk) => chunk.length === AUDIO_CHUNK_BYTES)).toBe(true);
    expect(run.events).toEqual(["ready", "processes"]);
  }, 10_000);

  test("reports the helper's error code", async () => {
    const run = runFake({ FAKE_AUDIO_TAP_FAIL: "permission-required" });
    expect((await run.exited).failure).toEqual({ code: "permission-required", message: "fake" });
    expect((await run.exited).exitCode).toBe(3);
  }, 10_000);

  test("a usage error event wins over a generic exit code", async () => {
    // The fake exits with 5 for a code it does not map, as a launcher might.
    const run = runFake({ FAKE_AUDIO_TAP_FAIL: "usage" });
    expect((await run.exited).failure).toEqual({ code: "usage", message: "fake" });
    expect((await run.exited).exitCode).toBe(5);
  }, 10_000);

  test("maps an exit code without an event", async () => {
    const run = runFake({ FAKE_AUDIO_TAP_FAIL: "unknown-code" });
    expect((await run.exited).failure?.code).toBe("tap-failed");
  }, 10_000);

  test("reports a helper that cannot start", async () => {
    let resolveExit!: (exit: AudioTapExit) => void;
    const exited = new Promise<AudioTapExit>((resolve) => (resolveExit = resolve));
    const tap = new AudioTapProcess({
      command: "/nonexistent/serve-sim-audio-tap",
      args: [],
      onChunks: () => {},
      onExit: resolveExit,
    });
    tap.start();
    expect((await exited).failure?.code).toBe("spawn-failed");
    await tap.stop();
  });

  test("a stop requested before a failed spawn reports no failure", async () => {
    let resolveExit!: (exit: AudioTapExit) => void;
    const exited = new Promise<AudioTapExit>((resolve) => (resolveExit = resolve));
    const tap = new AudioTapProcess({
      command: "/nonexistent/serve-sim-audio-tap",
      args: [],
      onChunks: () => {},
      onExit: resolveExit,
    });
    tap.start();
    await tap.stop();
    expect((await exited).failure).toBeNull();
  });

  test("a stop before start never spawns the helper", async () => {
    const exits: AudioTapExit[] = [];
    let spawned = 0;
    const tap = new AudioTapProcess({
      command: process.execPath,
      args: [FAKE_HELPER],
      onChunks: () => {},
      onExit: (exit) => exits.push(exit),
      spawn: (command, args, options) => {
        spawned += 1;
        return spawn(command, args, options);
      },
    });
    await tap.stop();
    tap.start();
    await tap.stop();
    expect(spawned).toBe(0);
    expect(exits).toEqual([{ failure: null, exitCode: null, signal: null }]);
  });

  test("a pipe error does not throw out of the helper's stream handlers", async () => {
    let child: ReturnType<typeof spawn> | undefined;
    let resolveExit!: (exit: AudioTapExit) => void;
    const exited = new Promise<AudioTapExit>((resolve) => (resolveExit = resolve));
    const tap = new AudioTapProcess({
      command: process.execPath,
      args: [FAKE_HELPER, "--udid", "UDID"],
      onChunks: () => {},
      onExit: resolveExit,
      spawn: (command, args, options) => (child = spawn(command, args, options)),
    });
    tap.start();
    expect(() => child!.stdout!.emit("error", new Error("EPIPE"))).not.toThrow();
    expect(() => child!.stderr!.emit("error", new Error("EPIPE"))).not.toThrow();
    await tap.stop();
    expect((await exited).failure).toBeNull();
  }, 10_000);

  test("stops a live helper when serve-sim exits", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "audio-tap-")), "log.ndjson");
    const helper = join(import.meta.dir, "../audio-output/helper.ts");
    // A host that exits without stopping the helper. The helper writes nothing, so no broken
    // pipe would stop it.
    const script = `
      import { AudioTapProcess } from ${JSON.stringify(helper)};
      const tap = new AudioTapProcess({
        command: process.execPath,
        args: [${JSON.stringify(FAKE_HELPER)}, "--udid", "UDID"],
        onChunks: () => {},
        // The fake handles SIGTERM from the same tick in which it writes "ready".
        onEvent: (event) => {
          if (event.event === "ready") process.exit(0);
        },
        onExit: () => {},
      });
      tap.start();
    `;
    const host = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, FAKE_AUDIO_TAP_LOG: log, FAKE_AUDIO_TAP_NO_OUTPUT: "1" },
      stdio: "ignore",
    });
    await new Promise((resolve) => host.once("exit", resolve));
    const entries = () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; pid: number })
        : [];
    expect(entries().map((entry) => entry.event)).toContain("start");
    expect(
      await pollUntil(() => entries().some((entry) => entry.event === "stop"), 3_000, 20),
    ).toBe(true);
  }, 10_000);

  test("reads a last error line that has no newline", async () => {
    const run = runFake({ FAKE_AUDIO_TAP_UNTERMINATED: "device-not-found" });
    expect((await run.exited).failure).toEqual({ code: "device-not-found", message: "fake" });
  }, 10_000);

  test("a helper that exits on SIGTERM cannot end the stop before its group is killed", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "audio-tap-")), "log.ndjson");
    // Longer than the 1 s pipe timer that follows an exit.
    const run = runFake(
      { FAKE_AUDIO_TAP_STUBBORN_CHILD: "1", FAKE_AUDIO_TAP_LOG: log },
      undefined,
      2_000,
    );
    const grandchild = async () =>
      existsSync(log) && readFileSync(log, "utf8").includes('"grandchild"');
    expect(await pollUntil(grandchild, 5_000, 20)).toBe(true);
    const pid = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; pid: number })
      .find((entry) => entry.event === "grandchild")!.pid;
    await run.tap.stop();
    expect((await run.exited).failure).toBeNull();
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(await pollUntil(() => !alive(), 2_000, 20)).toBe(true);
  }, 15_000);

  test("kills the helper's process group when SIGTERM is not enough", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "audio-tap-")), "log.ndjson");
    const run = runFake({ FAKE_AUDIO_TAP_STUBBORN: "1", FAKE_AUDIO_TAP_LOG: log }, undefined, 300);
    const grandchild = async () =>
      existsSync(log) && readFileSync(log, "utf8").includes('"grandchild"');
    expect(await pollUntil(grandchild, 5_000, 20)).toBe(true);
    const pid = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; pid: number })
      .find((entry) => entry.event === "grandchild")!.pid;
    // The grandchild holds stdout and stderr open; stop must not wait for it.
    await run.tap.stop();
    expect((await run.exited).failure).toBeNull();
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(await pollUntil(() => !alive(), 2_000, 20)).toBe(true);
  }, 10_000);
});
