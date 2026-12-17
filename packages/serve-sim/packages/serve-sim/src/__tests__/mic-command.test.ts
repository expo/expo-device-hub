import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import * as device from "../device";
import * as launchManager from "../capabilities/runtime/manager";
import { mic } from "../mic-command";
import * as micHelper from "../capabilities/mic/helper";
import * as micRuntime from "../capabilities/mic/runtime";
import { micCapability, micShmNameForUdid } from "../capabilities/mic/runtime";
import * as statePaths from "../state-paths";
import { UDID, installShims, simctlListShim, useTempStateDir } from "./helpers";

class ExitError extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

let state: ReturnType<typeof useTempStateDir>;
let scratch: string;
let stdout: string[];
let stderr: string[];
const restores: (() => void)[] = [];

function stub<T extends { mockRestore(): void }>(spy: T): T {
  restores.push(() => spy.mockRestore());
  return spy;
}

async function runMic(args: string[], quiet = false): Promise<number> {
  stdout = [];
  stderr = [];
  try {
    await mic(args, quiet);
    return 0;
  } catch (err) {
    if (err instanceof ExitError) return err.code;
    throw err;
  }
}

function audioFile(name = "tone.wav"): string {
  const path = join(scratch, name);
  writeFileSync(path, "RIFF");
  return path;
}

/** The enable commits and reports `result`. No helper starts. */
function enableCommits(result: Partial<micRuntime.EnsureMicHelperResult> = {}) {
  return stub(
    spyOn(micRuntime, "enableMic").mockResolvedValue({
      shmName: micShmNameForUdid(UDID),
      spawnedPid: 4321,
      ...result,
    }),
  );
}

/** The helper is running and accepts every command. */
function helperRunning(reply: micHelper.MicHelperReply = { ok: true }) {
  stub(spyOn(micHelper, "isMicHelperAlive").mockReturnValue(true));
  return stub(spyOn(micHelper, "sendMicHelperCommand").mockResolvedValue(reply));
}

beforeEach(() => {
  state = useTempStateDir();
  // The CLI resolves paths, so the expected value is the real path, not the /var symlink.
  scratch = mkdtempSync(join(realpathSync(tmpdir()), "serve-sim-mic-cmd-"));
  stdout = [];
  stderr = [];
  // A real booted simulator must never be picked up by a unit test.
  stub(spyOn(device, "findBootedDevice").mockReturnValue(UDID));
  stub(
    spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
      throw new ExitError(typeof code === "number" ? code : 1);
    }),
  );
  stub(
    spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(" "));
    }),
  );
  stub(
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    }),
  );
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  rmSync(scratch, { recursive: true, force: true });
  state.restore();
});

describe("mic CLI usage", () => {
  test("--help prints usage with only the supported sources", async () => {
    for (const flag of ["--help", "-h"]) {
      expect(await runMic([flag])).toBe(0);
      const help = stdout.join("\n");
      expect(help).toContain("Usage: serve-sim mic enable");
      expect(help).toContain("serve-sim mic switch <silence|file|stream>");
      expect(help).toContain("serve-sim mic play");
      expect(help).toContain("serve-sim mic status");
      expect(help).toContain("serve-sim mic disable");
      expect(help).not.toMatch(/webcam|--host/i);
      // The capability has the scope `userApps`: Safari and system apps do not get the feed.
      expect(help).toContain("for user apps on the simulator");
      expect(help).not.toContain("all apps");
    }
  });

  test("rejects unknown subcommands, bare filenames, extra positionals, and unknown options", async () => {
    expect(await runMic(["enabel"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown mic command 'enabel'");

    expect(await runMic(["tone.wav"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown mic command 'tone.wav'");

    expect(await runMic(["enable", "extra"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unknown mic command");

    // A bare `mic` never enables anything.
    expect(await runMic([])).toBe(1);
    expect(stderr.join("\n")).toContain("Use enable, disable, switch, play, or status");

    for (const option of ["--webcam", "--microphone", "--host", "--mirror"]) {
      expect(await runMic(["enable", option])).toBe(1);
      expect(stderr.join("\n")).toContain(`Unknown mic option '${option}'`);
    }
  });

  test("handles no booted simulator across status, disable, switch, and enable", async () => {
    stub(spyOn(device, "findBootedDevice").mockReturnValue(null));

    expect(await runMic(["status"])).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual({ alive: false, error: "no booted simulator" });

    for (const args of [["disable"], ["switch", "silence"], ["play"], ["enable"]]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr.join("\n")).toContain("No booted simulator");
    }
  });
});

describe("mic status", () => {
  test("prints a stopped helper as JSON", async () => {
    expect(await runMic(["status"])).toBe(0);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toEqual({ udid: UDID, alive: false });
  });

  test("prints the helper status, including a hook-health failure", async () => {
    const status: micHelper.MicStatusReply = {
      udid: UDID,
      alive: true,
      helperPid: 4321,
      source: "silence",
      hookHealthError: "Microphone HAL hooks could not bind all CoreAudio symbols.",
    };
    const read = stub(spyOn(micHelper, "readMicStatus").mockResolvedValue(status));

    expect(await runMic(["status", "-d", UDID])).toBe(0);
    expect(read).toHaveBeenCalledWith(UDID);
    expect(JSON.parse(stdout[0]!)).toEqual(status);
  });
});

describe("mic enable", () => {
  test("defaults to silence and reports the helper", async () => {
    const enable = enableCommits({ spawnedPid: 4321 });
    const send = stub(spyOn(micHelper, "sendMicHelperCommand"));

    expect(await runMic(["enable"], true)).toBe(0);
    expect(enable.mock.calls).toEqual([
      [UDID, { source: { kind: "silence" }, forceBuild: false, ownerPid: null }],
    ]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({
      udid: UDID,
      enabled: true,
      source: "silence",
      arg: null,
      loop: false,
      shm: micShmNameForUdid(UDID),
      helperPid: 4321,
      helperRelaunched: true,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test("--file resolves the path and passes loop and build options", async () => {
    const enable = enableCommits({ spawnedPid: 4321 });
    stub(spyOn(micHelper, "sendMicHelperCommand").mockRejectedValue(new Error("helper timeout")));
    const file = audioFile();

    expect(await runMic(["enable", "--file", file, "--loop", "--build", "-q"])).toBe(0);
    expect(enable.mock.calls[0]).toEqual([
      UDID,
      { source: { kind: "file", arg: file, loop: true }, forceBuild: true, ownerPid: null },
    ]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({
      udid: UDID,
      enabled: true,
      source: "file",
      arg: file,
      loop: true,
      shm: micShmNameForUdid(UDID),
      helperPid: 4321,
      helperRelaunched: true,
    });

    // An enable that used the helper that already ran started no helper.
    enable.mockResolvedValue({ shmName: micShmNameForUdid(UDID), spawnedPid: null });
    stub(spyOn(micHelper, "readMicHelperPid").mockReturnValue(8765));
    expect(await runMic(["enable", "--file", file, "-q"])).toBe(0);
    expect(enable.mock.calls[1]![1]).toEqual({
      source: { kind: "file", arg: file, loop: false },
      forceBuild: false,
      ownerPid: null,
    });
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({
      source: "file",
      arg: file,
      loop: false,
      helperPid: 8765,
      helperRelaunched: false,
    });
  });

  // The preview panel reads these two fields to show an armed or a playing file.
  test("--file --quiet reports how the file plays", async () => {
    enableCommits();
    const file = audioFile();
    const send = stub(
      spyOn(micHelper, "sendMicHelperCommand").mockResolvedValue({
        ok: true,
        source: "file",
        arg: file,
        playbackState: "playing",
        connected: true,
        streamSelection: "0123456789abcdef-9",
      }),
    );

    expect(await runMic(["enable", "--file", file], true)).toBe(0);
    expect(send.mock.calls).toEqual([[UDID, { action: "status" }]]);
    const printed = JSON.parse(stdout.at(-1)!);
    expect(printed).toMatchObject({ source: "file", playbackState: "playing", connected: true });
    expect(printed).not.toHaveProperty("streamSelection");

    send.mockResolvedValue({ ok: true, source: "file", arg: file, playbackState: "armed" });
    expect(await runMic(["enable", "--file", file], true)).toBe(0);
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ playbackState: "armed" });
    expect(JSON.parse(stdout.at(-1)!)).not.toHaveProperty("connected");

    // Another client changed the source after this enable: its state is not this file's state.
    for (const other of [
      { ok: true, source: "silence", playbackState: "idle", connected: false },
      { ok: true, source: "file", arg: audioFile("other.wav"), playbackState: "playing" },
    ] as const) {
      send.mockResolvedValue(other);
      expect(await runMic(["enable", "--file", file], true)).toBe(0);
      expect(JSON.parse(stdout.at(-1)!)).not.toHaveProperty("playbackState");
      expect(JSON.parse(stdout.at(-1)!)).not.toHaveProperty("connected");
    }

    // A failed read does not fail an enable that committed.
    send.mockRejectedValue(new Error("helper timeout"));
    expect(await runMic(["enable", "--file", file], true)).toBe(0);
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ enabled: true, source: "file" });
    expect(JSON.parse(stdout.at(-1)!)).not.toHaveProperty("playbackState");
  });

  // A status read after the enable can give the token of a selection that another client made.
  test("--stream reports the selection token that its own enable committed", async () => {
    const enable = enableCommits({ streamSelection: "0123456789abcdef-3" });
    const send = stub(
      spyOn(micHelper, "sendMicHelperCommand").mockResolvedValue({
        ok: true,
        source: "stream",
        streamSelection: "0123456789abcdef-4",
      }),
    );

    expect(await runMic(["enable", "--stream"], true)).toBe(0);
    expect(enable.mock.calls[0]![1]).toEqual({
      source: { kind: "stream" },
      forceBuild: false,
      ownerPid: null,
    });
    expect(send).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.at(-1)!)).toEqual({
      udid: UDID,
      enabled: true,
      source: "stream",
      arg: null,
      loop: false,
      shm: micShmNameForUdid(UDID),
      helperPid: 4321,
      helperRelaunched: true,
      streamSelection: "0123456789abcdef-3",
    });
  });

  test("prints a readable summary without --quiet", async () => {
    enableCommits();
    const send = stub(spyOn(micHelper, "sendMicHelperCommand"));

    expect(await runMic(["enable"])).toBe(0);
    expect(stdout.join("\n")).toContain(`Microphone enabled for user apps on ${UDID}`);
    expect(stdout.join("\n")).toContain("source: silence");
    expect(stdout.join("\n")).toContain(`helper pid: 4321  (shm ${micShmNameForUdid(UDID)})`);

    expect(await runMic(["enable", "--file", audioFile(), "--loop"])).toBe(0);
    expect(stdout.join("\n")).toContain(`source: file (${audioFile()}, loop)`);
    expect(send).not.toHaveBeenCalled();
  });

  test("rejects --file with --stream", async () => {
    const enable = enableCommits();
    const file = audioFile();
    for (const args of [
      ["enable", "--file", file, "--stream"],
      ["enable", "--stream", "--file", file],
    ]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr).toEqual(["Choose one mic source: --file or --stream."]);
    }
    expect(enable).not.toHaveBeenCalled();
  });

  test("rejects --loop without --file", async () => {
    const enable = enableCommits();
    for (const args of [
      ["enable", "--loop"],
      ["enable", "--stream", "--loop"],
    ]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr.join("\n")).toContain("--loop requires --file");
    }
    expect(enable).not.toHaveBeenCalled();
  });

  test("rejects a missing file, directory, and flags with missing values", async () => {
    const enable = enableCommits();
    stub(spyOn(micHelper, "sendMicHelperCommand").mockRejectedValue(new Error("helper timeout")));

    expect(await runMic(["enable", "--file", join(scratch, "missing.wav")])).toBe(1);
    expect(stderr.join("\n")).toContain(`File not found: ${join(scratch, "missing.wav")}`);

    expect(await runMic(["enable", "--file", scratch])).toBe(1);
    expect(stderr.join("\n")).toContain(`Not a regular file: ${scratch}`);

    expect(await runMic(["enable", "--file"])).toBe(1);
    expect(stderr.join("\n")).toContain("--file requires a path");

    expect(await runMic(["enable", "-d", "--quiet"])).toBe(1);
    expect(stderr.join("\n")).toContain("-d requires a simulator udid or name");
    expect(enable).not.toHaveBeenCalled();

    expect(await runMic(["enable", "--file", audioFile()], true)).toBe(0);
    expect(enable.mock.calls[0]![1].source).toEqual({
      kind: "file",
      arg: audioFile(),
      loop: false,
    });
  });

  test("reports an enable failure and exits 1", async () => {
    stub(spyOn(micRuntime, "enableMic").mockRejectedValue(new Error("mic helper exited early")));

    expect(await runMic(["enable"], true)).toBe(1);
    expect(stderr).toEqual(["mic helper exited early"]);
    expect(stdout).toEqual([]);
  });

  // A host action shows stdout to a remote viewer and takes host paths out of stderr only, and
  // these two messages name paths of the host.
  test("--quiet sends a preflight error to stderr and prints nothing on stdout", async () => {
    const enable = enableCommits();
    const dylib = join(scratch, "missing", "libExtra.dylib");
    const previous = process.env.SERVE_SIM_ADDITIONAL_DYLIBS;
    process.env.SERVE_SIM_ADDITIONAL_DYLIBS = dylib;
    try {
      for (const quiet of [true, false]) {
        expect(await runMic(["enable"], quiet)).toBe(1);
        expect(stderr).toEqual([
          `SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: ${dylib}`,
        ]);
        expect(stdout).toEqual([]);
      }
    } finally {
      if (previous === undefined) delete process.env.SERVE_SIM_ADDITIONAL_DYLIBS;
      else process.env.SERVE_SIM_ADDITIONAL_DYLIBS = previous;
    }

    const stateError = `The default serve-sim state directory must be owned by this user: ${scratch}`;
    stub(
      spyOn(statePaths, "ensureStateDir").mockImplementation(() => {
        throw new Error(stateError);
      }),
    );
    expect(await runMic(["enable", "-q"])).toBe(1);
    expect(stderr).toEqual([stateError]);
    expect(stdout).toEqual([]);
    expect(enable).not.toHaveBeenCalled();
  });
});

describe("mic switch", () => {
  test("rejects host microphone and other unsupported sources", async () => {
    const send = helperRunning();
    for (const source of ["webcam", "microphone", "host", "placeholder", "bogus"]) {
      expect(await runMic(["switch", source])).toBe(1);
      expect(stderr.join("\n")).toContain(`Unsupported mic source '${source}'`);
      expect(stderr.join("\n")).toContain("silence|file|stream");
    }
    expect(await runMic(["switch"])).toBe(1);
    expect(stderr.join("\n")).toContain("Usage: serve-sim mic switch <silence|file|stream>");
    expect(send).not.toHaveBeenCalled();
  });

  test("validates the file argument and --loop", async () => {
    const send = helperRunning();

    expect(await runMic(["switch", "file"])).toBe(1);
    expect(stderr.join("\n")).toContain("mic switch file <path>");

    expect(await runMic(["switch", "file", join(scratch, "missing.wav")])).toBe(1);
    expect(stderr.join("\n")).toContain(`File not found: ${join(scratch, "missing.wav")}`);

    expect(await runMic(["switch", "file", scratch])).toBe(1);
    expect(stderr.join("\n")).toContain(`Not a regular file: ${scratch}`);

    expect(await runMic(["switch", scratch])).toBe(1);
    expect(stderr.join("\n")).toContain(`Unsupported mic source '${scratch}'`);

    for (const source of ["silence", "stream"]) {
      expect(await runMic(["switch", source, "--loop"])).toBe(1);
      expect(stderr.join("\n")).toContain("--loop requires the file source");

      expect(await runMic(["switch", source, audioFile()])).toBe(1);
      expect(stderr.join("\n")).toContain(`Mic source '${source}' does not take an argument`);
    }
    expect(send).not.toHaveBeenCalled();
  });

  test("requires a running helper", async () => {
    for (const args of [
      ["switch", "silence"],
      ["switch", "stream"],
      ["switch", "file", audioFile()],
    ]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr).toEqual([
        "mic helper not running for this device — run `serve-sim mic enable` first.",
      ]);
    }
  });

  test("sends silence and stream without a file argument or loop", async () => {
    const send = helperRunning();
    send.mockResolvedValue({ ok: true, source: "silence" });
    expect(await runMic(["switch", "silence", "-d", UDID], true)).toBe(0);
    expect(send.mock.calls).toEqual([[UDID, { action: "switch", source: "silence" }]]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({ ok: true, source: "silence", udid: UDID });

    // The CLI on the host prints the helper's reply as it is. The host action removes what a
    // remote viewer must not get (mic-host-actions.test.ts).
    send.mockClear();
    const reply: micHelper.MicHelperReply = {
      ok: true,
      source: "stream",
      streamSelection: "0123456789abcdef-12",
      helperInstance: "0123456789abcdef",
      pid: 4321,
    };
    send.mockResolvedValue(reply);
    expect(await runMic(["switch", "stream", "-d", UDID], true)).toBe(0);
    expect(send.mock.calls).toEqual([[UDID, { action: "switch", source: "stream" }]]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({ ...reply, udid: UDID });
  });

  test("sends a file with its resolved path and loop flag", async () => {
    const file = audioFile();
    const send = helperRunning({ ok: true, source: "file", arg: file, loop: true });

    expect(await runMic(["switch", "file", file, "--loop", "--quiet"])).toBe(0);
    expect(await runMic(["switch", "file", file])).toBe(0);
    expect(send.mock.calls).toEqual([
      [UDID, { action: "switch", source: "file", arg: file, loop: true }],
      [UDID, { action: "switch", source: "file", arg: file, loop: false }],
    ]);
    expect(stdout).toEqual([`Switched ${UDID} → file (${file}, loop)`]);
  });

  test("accepts an existing file path in place of the source", async () => {
    const file = audioFile("speech.wav");
    const send = helperRunning({ ok: true, source: "file", arg: file, loop: true });

    expect(await runMic(["switch", file, "--loop"], true)).toBe(0);
    expect(send.mock.calls).toEqual([
      [UDID, { action: "switch", source: "file", arg: file, loop: true }],
    ]);
  });

  test("reports a rejected switch and a helper transport error", async () => {
    const send = helperRunning({ ok: false, error: "could not decode audio file" });
    expect(await runMic(["switch", "stream"], true)).toBe(1);
    expect(stderr).toEqual(["switch failed: could not decode audio file"]);
    expect(stdout).toEqual([]);

    send.mockRejectedValue(new Error("helper timeout"));
    expect(await runMic(["switch", "stream"], true)).toBe(1);
    expect(stderr).toEqual(["switch failed: helper timeout"]);
  });
});

describe("mic play", () => {
  test("requires a running helper and rejects extra arguments or flags", async () => {
    expect(await runMic(["play"])).toBe(1);
    expect(stderr).toEqual([
      "mic helper not running for this device — run `serve-sim mic enable` first.",
    ]);

    const send = helperRunning();
    for (const args of [
      ["play", "extra"],
      ["play", "--loop"],
      ["play", "--stream"],
      ["play", "--file", audioFile()],
    ]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr.join("\n")).toContain("Usage: serve-sim mic play");
    }
    expect(send).not.toHaveBeenCalled();
  });

  test("sends action=play and prints readable or quiet JSON output", async () => {
    const file = audioFile();
    const reply: micHelper.MicHelperReply = {
      ok: true,
      source: "file",
      playbackState: "playing",
      connected: true,
      arg: file,
      loop: false,
      helperInstance: "0123456789abcdef",
      pid: 4321,
    };
    const send = helperRunning(reply);

    expect(await runMic(["play", "-d", UDID], true)).toBe(0);
    expect(send.mock.calls).toEqual([[UDID, { action: "play" }]]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({ ...reply, udid: UDID });

    expect(await runMic(["play"])).toBe(0);
    expect(stdout).toEqual([`Playing ${file} on ${UDID}`]);
  });

  test("reports rejected play and transport errors", async () => {
    const send = helperRunning({ ok: false, error: "Select an audio file before playing." });
    expect(await runMic(["play"], true)).toBe(1);
    expect(stderr).toEqual(["play failed: Select an audio file before playing."]);

    send.mockRejectedValue(new Error("helper timeout"));
    expect(await runMic(["play"], true)).toBe(1);
    expect(stderr).toEqual(["play failed: helper timeout"]);
  });
});

describe("mic -d <name>", () => {
  // simctl lists the shut-down simulator first, so a first-match lookup picks the wrong one.
  const SHUT_DOWN = "AAAAAAAA-1111-2222-3333-444444444444";
  const BOOTED = "BBBBBBBB-1111-2222-3333-444444444444";
  function twinSimulators(states: [string, string] = ["Shutdown", "Booted"]) {
    const shims = installShims({
      xcrun: simctlListShim({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
            { udid: SHUT_DOWN, name: "Twin phone", state: states[0] },
            { udid: BOOTED, name: "Twin phone", state: states[1] },
          ],
        },
      }),
    });
    restores.push(() => shims.restore());
  }

  test("disable picks the booted simulator when two share the name", async () => {
    twinSimulators();
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(true));
    expect(await runMic(["disable", "-d", "twin phone"], true)).toBe(0);
    expect(stop.mock.calls).toEqual([[BOOTED, micCapability]]);
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ udid: BOOTED });
  });

  test("switch and play target the booted simulator", async () => {
    twinSimulators();
    const send = helperRunning({ ok: true, source: "silence" });
    expect(await runMic(["switch", "silence", "-d", "Twin phone"], true)).toBe(0);
    expect(await runMic(["play", "-d", "Twin phone"], true)).toBe(0);
    expect(send.mock.calls.map(([udid]) => udid)).toEqual([BOOTED, BOOTED]);
  });

  test("disable still works by name on a simulator that is shut down", async () => {
    const shims = installShims({
      xcrun: simctlListShim({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
            { udid: SHUT_DOWN, name: "Off phone", state: "Shutdown" },
          ],
        },
      }),
    });
    restores.push(() => shims.restore());
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(false));
    expect(await runMic(["disable", "-d", "Off phone"], true)).toBe(0);
    expect(stop.mock.calls).toEqual([[SHUT_DOWN, micCapability]]);
  });

  test("refuses a name that two shut-down simulators share", async () => {
    twinSimulators(["Shutdown", "Shutdown"]);
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(true));
    expect(await runMic(["disable", "-d", "Twin phone"], true)).toBe(1);
    expect(stop).not.toHaveBeenCalled();
    expect(stderr.join("\n")).toContain("specify a simulator UDID");
  });
});

describe("mic disable", () => {
  test("stops the feed and reports whether a session keeps the microphone", async () => {
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(true));

    expect(await runMic(["disable", "-d", UDID], true)).toBe(0);
    expect(stop.mock.calls).toEqual([[UDID, micCapability]]);
    expect(JSON.parse(stdout.at(-1)!)).toEqual({
      udid: UDID,
      stopped: true,
      enabled: false,
      present: true,
    });

    stop.mockResolvedValue(false);
    expect(await runMic(["disable", "--quiet"])).toBe(0);
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ stopped: true, present: false });
  });

  test("explains that apps now record silence", async () => {
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(true));
    expect(await runMic(["disable"])).toBe(0);
    expect(stdout.join("\n")).toContain(`Microphone feed stopped on ${UDID}`);
    expect(stdout.join("\n")).toContain("silence");

    stop.mockResolvedValue(false);
    expect(await runMic(["disable"])).toBe(0);
    expect(stdout.join("\n")).toContain(`Microphone disabled on ${UDID}`);
    expect(stdout.join("\n")).toContain("silence");
  });

  test("rejects extra arguments and incompatible flags on disable and status", async () => {
    const stop = stub(spyOn(launchManager, "stopCapabilityFeed").mockResolvedValue(true));
    for (const args of [
      ["disable", "extra"],
      ["disable", "--loop"],
      ["disable", "--file", audioFile()],
      ["status", "extra"],
      ["status", "--stream"],
    ]) {
      expect(await runMic(args)).toBe(1);
      expect(stderr.join("\n")).toContain("Usage: serve-sim mic");
    }
    expect(stop).not.toHaveBeenCalled();
  });

  test("reports a helper that does not stop and exits 1", async () => {
    stub(
      spyOn(launchManager, "stopCapabilityFeed").mockRejectedValue(
        new Error("The mic helper (pid 1) did not exit"),
      ),
    );
    expect(await runMic(["disable"], true)).toBe(1);
    expect(stderr).toEqual(["The mic helper (pid 1) did not exit"]);
  });
});
