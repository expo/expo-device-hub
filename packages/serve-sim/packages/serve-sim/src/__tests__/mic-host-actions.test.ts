import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { InvalidHostActionError, describeHostActions, runHostActionAsync } from "../host-actions";
import { redactAbsolutePaths } from "../host-actions-utils";
import { SingleDevicePolicy } from "../single-device";
import { UDID, installShims } from "./helpers";

// The shim records the argv it was handed, so the vector itself is asserted. It writes a file:
// the stdout of a mic action is made safe for a remote viewer, which removes the staged path.
const ARGV_SHIM = `#!/bin/sh
{
  printf '%s\\n' "$(basename "$0")"
  for a in "$@"; do printf '%s\\n' "$a"; done
} > "$0.argv"
`;

// Under an allowed root so ConfinedPath accepts it; never created, so nothing is written. The
// server canonicalizes the directory, so the expected argv uses the real path.
const UPLOADS = join(tmpdir(), "serve-sim-uploads");
const STAGED = join(realpathSync(tmpdir()), "serve-sim-uploads", "serve-sim-mic-fixture.wav");
const OTHER_UDID = "11111111-2222-4333-8444-555555555555";

let shims: ReturnType<typeof installShims>;
let serveSimBin: string;

beforeAll(() => {
  shims = installShims({ "serve-sim": ARGV_SHIM });
  serveSimBin = join(shims.dir, "serve-sim");
  mkdirSync(UPLOADS, { recursive: true });
});

afterAll(() => {
  shims.restore();
});

async function argv(action: string, params: Record<string, unknown>): Promise<string[]> {
  const result = await runHostActionAsync({ action, params }, serveSimBin);
  expect(result.exitCode).toBe(0);
  return readFileSync(`${serveSimBin}.argv`, "utf8").trimEnd().split("\n");
}

function rejects(action: string, params: Record<string, unknown>) {
  return expect(runHostActionAsync({ action, params }, serveSimBin)).rejects.toBeInstanceOf(
    InvalidHostActionError,
  );
}

describe("mic action catalog", () => {
  const catalog = describeHostActions();

  test("lists enable, switch, play, status, and disable with descriptions", () => {
    expect(catalog["mic.enable"]?.description).toBe(
      "Enable the simulated microphone feed for the device.",
    );
    expect(catalog["mic.switch"]?.description).toBe(
      "Change the simulated microphone feed for the device.",
    );
    expect(catalog["mic.play"]).toMatchObject({
      description: "Start or replay the loaded simulator microphone audio file from the beginning.",
      type: "object",
      required: ["udid"],
    });
    expect(catalog["mic.status"]).toMatchObject({
      description: "Read the state of the simulated microphone feed for the device.",
      type: "object",
      required: ["udid"],
    });
    expect(catalog["mic.disable"]).toMatchObject({
      description: "Stop the simulated microphone feed for the device.",
      type: "object",
      required: ["udid"],
    });
  });

  test("labels the file upload the same way as the camera actions", () => {
    for (const name of ["mic.enable", "mic.switch"]) {
      expect(catalog[name]).toMatchObject({
        args: ["source", "target"],
        upload: "target",
        uploadWhen: { source: "file" },
        keepUpload: true,
      });
    }
    expect(catalog["mic.disable"]).not.toHaveProperty("upload");
  });

  test("offers only the silence, file, and stream sources", () => {
    for (const name of ["mic.enable", "mic.switch"]) {
      const shapes = (catalog[name] as { oneOf?: { properties?: any; required?: string[] }[] })
        .oneOf;
      expect(shapes?.map((shape) => shape.properties?.source?.const).sort()).toEqual([
        "file",
        "silence",
        "stream",
      ]);
      const file = shapes?.find((shape) => shape.properties?.source?.const === "file");
      expect(file?.required).toEqual(["udid", "source", "target"]);
      expect(file?.properties?.loop).toMatchObject({ type: "boolean" });
    }
  });
});

describe("mic action validation", () => {
  test("rejects host microphone and other unsupported sources", async () => {
    for (const action of ["mic.enable", "mic.switch"]) {
      for (const source of ["webcam", "microphone", "host", "placeholder", "none", ""]) {
        await rejects(action, { udid: UDID, source });
        await rejects(action, { udid: UDID, source, target: STAGED });
      }
      await rejects(action, { udid: UDID });
    }
  });

  test("requires a confined target for the file source", async () => {
    for (const action of ["mic.enable", "mic.switch"]) {
      await rejects(action, { udid: UDID, source: "file" });
      for (const target of [
        "/etc/passwd",
        `${UPLOADS}/../../etc/passwd`,
        "../../etc/passwd",
        "--build",
        "",
      ]) {
        await rejects(action, { udid: UDID, source: "file", target });
      }
      await expect(
        runHostActionAsync(
          { action, params: { udid: UDID, source: "file", target: "/etc/passwd" } },
          serveSimBin,
        ),
      ).rejects.toThrow(new RegExp(`^${action.replace(".", "\\.")}: target `));
    }
  });

  test("rejects a loop value that is not a boolean and a malformed device", async () => {
    for (const action of ["mic.enable", "mic.switch"]) {
      await rejects(action, { udid: UDID, source: "file", target: STAGED, loop: "1" });
      await rejects(action, { udid: "--quiet", source: "silence" });
    }
    for (const action of ["mic.play", "mic.status", "mic.disable"]) {
      await rejects(action, { udid: "-d" });
      await rejects(action, {});
    }
  });
});

describe("mic action argv", () => {
  test("builds mic enable for each source", async () => {
    expect(await argv("mic.enable", { udid: UDID, source: "silence" })).toEqual([
      "serve-sim",
      "mic",
      "enable",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("mic.enable", { udid: UDID, source: "stream" })).toEqual([
      "serve-sim",
      "mic",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--stream",
    ]);
    expect(await argv("mic.enable", { udid: UDID, source: "file", target: STAGED })).toEqual([
      "serve-sim",
      "mic",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--file",
      STAGED,
    ]);
    expect(
      await argv("mic.enable", { udid: UDID, source: "file", target: STAGED, loop: true }),
    ).toEqual(["serve-sim", "mic", "enable", "-d", UDID, "--quiet", "--file", STAGED, "--loop"]);
    expect(
      await argv("mic.enable", { udid: UDID, source: "file", target: STAGED, loop: false }),
    ).toEqual(["serve-sim", "mic", "enable", "-d", UDID, "--quiet", "--file", STAGED]);
  });

  test("builds mic switch for each source", async () => {
    for (const source of ["silence", "stream"]) {
      expect(await argv("mic.switch", { udid: UDID, source })).toEqual([
        "serve-sim",
        "mic",
        "switch",
        source,
        "-d",
        UDID,
        "--quiet",
      ]);
    }
    expect(await argv("mic.switch", { udid: UDID, source: "file", target: STAGED })).toEqual([
      "serve-sim",
      "mic",
      "switch",
      "file",
      STAGED,
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(
      await argv("mic.switch", { udid: UDID, source: "file", target: STAGED, loop: true }),
    ).toEqual(["serve-sim", "mic", "switch", "file", STAGED, "--loop", "-d", UDID, "--quiet"]);
  });

  test("drops a target or loop sent with a source that takes none", async () => {
    // zod strips unknown keys, so a stale target from the client never reaches the CLI.
    expect(
      await argv("mic.switch", { udid: UDID, source: "silence", target: STAGED, loop: true }),
    ).toEqual(["serve-sim", "mic", "switch", "silence", "-d", UDID, "--quiet"]);
    expect(
      await argv("mic.enable", { udid: UDID, source: "stream", target: STAGED, loop: true }),
    ).toEqual(["serve-sim", "mic", "enable", "-d", UDID, "--quiet", "--stream"]);
  });

  test("builds mic play, mic status, and mic disable", async () => {
    expect(await argv("mic.play", { udid: UDID })).toEqual([
      "serve-sim",
      "mic",
      "play",
      "-d",
      UDID,
      "--quiet",
    ]);
    // `mic status` prints JSON only, so it takes no --quiet.
    expect(await argv("mic.status", { udid: UDID })).toEqual([
      "serve-sim",
      "mic",
      "status",
      "-d",
      UDID,
    ]);
    expect(await argv("mic.disable", { udid: UDID })).toEqual([
      "serve-sim",
      "mic",
      "disable",
      "-d",
      UDID,
      "--quiet",
    ]);
  });
});

describe("mic actions in a single-device session", () => {
  const policy = new SingleDevicePolicy(UDID);

  test("targets the session device when the client names none", async () => {
    expect(
      await argv("mic.enable", policy.scopeAction("mic.enable", { source: "silence" })),
    ).toEqual(["serve-sim", "mic", "enable", "-d", UDID, "--quiet"]);
    expect(
      await argv(
        "mic.switch",
        policy.scopeAction("mic.switch", { udid: UDID.toLowerCase(), source: "stream" }),
      ),
    ).toEqual(["serve-sim", "mic", "switch", "stream", "-d", UDID, "--quiet"]);
    expect(await argv("mic.play", policy.scopeAction("mic.play"))).toEqual([
      "serve-sim",
      "mic",
      "play",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("mic.status", policy.scopeAction("mic.status"))).toEqual([
      "serve-sim",
      "mic",
      "status",
      "-d",
      UDID,
    ]);
    expect(await argv("mic.disable", policy.scopeAction("mic.disable"))).toEqual([
      "serve-sim",
      "mic",
      "disable",
      "-d",
      UDID,
      "--quiet",
    ]);
  });

  test("refuses another device", () => {
    for (const action of ["mic.enable", "mic.switch", "mic.play", "mic.status", "mic.disable"]) {
      expect(() => policy.scopeAction(action, { udid: OTHER_UDID, source: "silence" })).toThrow(
        "This single-device session cannot access another device.",
      );
    }
  });
});

// The shim prints TEST_MIC_JSON on stdout and TEST_MIC_STDERR on stderr, and exits with
// TEST_MIC_EXIT: what the `mic` CLI child of a host action printed.
const OUTPUT_SHIM = `#!/bin/sh
[ -n "$TEST_MIC_JSON" ] && printf '%s\\n' "$TEST_MIC_JSON"
[ -n "$TEST_MIC_STDERR" ] && printf '%s\\n' "$TEST_MIC_STDERR" >&2
exit "\${TEST_MIC_EXIT:-0}"
`;
const PARAMS: Record<string, Record<string, unknown>> = {
  "mic.enable": { udid: UDID, source: "file", target: STAGED },
  "mic.switch": { udid: UDID, source: "file", target: STAGED },
  "mic.play": { udid: UDID },
  "mic.status": { udid: UDID },
  "mic.disable": { udid: UDID },
};
const MIC_ACTIONS = Object.keys(PARAMS);
// Not in the home directory, so the stderr redaction of every host action does not change it.
const HOST_DIR = "/Volumes/Studio/voice-takes";
const HOME_FILE = join(homedir(), "Music", "private-clip.wav");

describe("mic action output for a remote viewer", () => {
  let outputShims: ReturnType<typeof installShims>;
  let bin: string;

  beforeAll(() => {
    outputShims = installShims({ "serve-sim": OUTPUT_SHIM });
    bin = join(outputShims.dir, "serve-sim");
  });

  afterAll(() => {
    outputShims.restore();
  });

  async function run(action: string, output: { stdout?: unknown; stderr?: string; exit?: number }) {
    const names = ["TEST_MIC_JSON", "TEST_MIC_STDERR", "TEST_MIC_EXIT"] as const;
    const previous = names.map((name) => process.env[name]);
    const values = [
      output.stdout === undefined
        ? undefined
        : typeof output.stdout === "string"
          ? output.stdout
          : JSON.stringify(output.stdout),
      output.stderr,
      output.exit === undefined ? undefined : String(output.exit),
    ];
    names.forEach((name, index) => {
      if (values[index] === undefined) delete process.env[name];
      else process.env[name] = values[index];
    });
    try {
      return await runHostActionAsync({ action, params: PARAMS[action] }, bin);
    } finally {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
    }
  }

  test("reduces a file path outside the upload root to the file name", async () => {
    const simPath = join(
      homedir(),
      "Library",
      "Developer",
      "CoreSimulator",
      "Devices",
      UDID,
      "data",
      "secret.wav",
    );
    for (const action of MIC_ACTIONS) {
      for (const [arg, shown] of [
        ["/Users/example/Music/private-clip.wav", "private-clip.wav"],
        [simPath, "secret.wav"],
        // The client staged this file and sent this path itself.
        [STAGED, STAGED],
      ]) {
        const result = await run(action, { stdout: { ok: true, source: "file", arg, udid: UDID } });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          ok: true,
          source: "file",
          arg: shown,
          udid: UDID,
        });
        expect(result.stdout.endsWith("\n")).toBe(true);
      }
    }
  });

  // `mic.enable` always runs the CLI with --quiet. An error on stdout is not expected after the
  // CLI fix, so this is the second barrier.
  test("takes host paths out of every error text on stdout", async () => {
    for (const action of MIC_ACTIONS) {
      const result = await run(action, {
        stdout: {
          error: `The default serve-sim state directory must be owned by this user: ${homedir()}/.serve-sim`,
          initialError: `audio file not found: ${HOST_DIR}/take-1.wav`,
          playbackError: `could not decode ${HOME_FILE}: bad data`,
        },
      });
      expect(result.stdout).not.toContain(homedir());
      expect(result.stdout).not.toContain(HOST_DIR);
      expect(result.stdout).not.toContain("Music");
      const printed = JSON.parse(result.stdout);
      expect(printed.error).toBe(
        "The default serve-sim state directory must be owned by this user: .serve-sim",
      );
      expect(printed.playbackError).toBe("could not decode private-clip.wav: bad data");
      // Only serve-sim reads initialError of a status. An action reply keeps it, without the path.
      if (action === "mic.status") expect(printed).not.toHaveProperty("initialError");
      else expect(printed.initialError).toBe("audio file not found: take-1.wav");
    }
  });

  test("removes the helper's process and instance, and every field it does not know", async () => {
    const reply = {
      ok: true,
      connected: false,
      source: "stream",
      playbackState: "idle",
      loop: false,
      writeFrame: 4800,
      protocol: 2,
      helperRevision: 2,
      udid: UDID,
    };
    const hidden = {
      pid: 4321,
      helperPid: 4321,
      helperInstance: "0123456789abcdef",
      shm: "/serve-sim-mic-0123abcd",
      logPath: `${HOST_DIR}/helper.log`,
    };
    const streamSelection = "0123456789abcdef-3";
    for (const action of MIC_ACTIONS) {
      const result = await run(action, { stdout: { ...reply, ...hidden, streamSelection } });
      expect(result.exitCode).toBe(0);
      // Only the client whose action selected the stream gets the token of that selection. A
      // status is for every viewer.
      expect(JSON.parse(result.stdout)).toEqual(
        action === "mic.status" ? reply : { ...reply, streamSelection },
      );
    }
  });

  test("keeps what the preview panel reads from mic enable and mic disable", async () => {
    const enabled = {
      udid: UDID,
      enabled: true,
      source: "file",
      arg: STAGED,
      loop: true,
      helperRelaunched: false,
      playbackState: "armed",
      connected: false,
    };
    const enableResult = await run("mic.enable", {
      stdout: { ...enabled, shm: "/serve-sim-mic-0123abcd", helperPid: 4321 },
    });
    expect(JSON.parse(enableResult.stdout)).toEqual(enabled);

    const stream = {
      udid: UDID,
      enabled: true,
      source: "stream",
      arg: null,
      loop: false,
      helperRelaunched: true,
      streamSelection: "0123456789abcdef-3",
    };
    expect(JSON.parse((await run("mic.enable", { stdout: stream })).stdout)).toEqual(stream);

    const disabled = { udid: UDID, stopped: true, enabled: false, present: true };
    expect(JSON.parse((await run("mic.disable", { stdout: disabled })).stdout)).toEqual(disabled);
  });

  test("takes host paths out of stderr, also outside the home directory", async () => {
    for (const action of MIC_ACTIONS) {
      const result = await run(action, {
        stderr: `SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: ${HOST_DIR}/libExtra.dylib`,
        exit: 1,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: libExtra.dylib",
      );
    }
  });

  test("takes host paths out of stdout that is not one JSON object", async () => {
    for (const stdout of [`File not found: ${HOST_DIR}/take-1.wav`, `["${HOST_DIR}/take-1.wav"]`]) {
      const result = await run("mic.switch", { stdout });
      expect(result.stdout).not.toContain(HOST_DIR);
      expect(result.stdout).toContain("take-1.wav");
    }
  });

  test("leaves the output of other actions as it is", async () => {
    const stdout = JSON.stringify({ arg: `${HOST_DIR}/take-1.wav`, pid: 4321 });
    process.env.TEST_MIC_JSON = stdout;
    try {
      const camera = await runHostActionAsync(
        { action: "camera.mirror", params: { udid: UDID, value: "on" } },
        bin,
      );
      expect(camera.exitCode).toBe(0);
      expect(camera.stdout.trim()).toBe(stdout);
    } finally {
      delete process.env.TEST_MIC_JSON;
    }
  });
});

describe("redactAbsolutePaths", () => {
  test("keeps only the last part of an absolute path", () => {
    expect(redactAbsolutePaths(`audio file not found: ${HOST_DIR}/take-1.wav`)).toBe(
      "audio file not found: take-1.wav",
    );
    expect(redactAbsolutePaths(`see log at ${homedir()}/.serve-sim/simmic/${UDID}.log`)).toBe(
      `see log at ${UDID}.log`,
    );
    expect(redactAbsolutePaths(`${homedir()}/notes.txt and "/opt/audio/a.wav", (/etc/hosts)`)).toBe(
      'notes.txt and "a.wav", (hosts)',
    );
    expect(redactAbsolutePaths("--file=/opt/audio/a.wav and x-/opt/audio/b.wav")).toBe(
      "--file=a.wav and x-b.wav",
    );
    expect(redactAbsolutePaths("connect ENOENT /tmp/serve-sim-mic-0123456789ab.sock")).toBe(
      "connect ENOENT serve-sim-mic-0123456789ab.sock",
    );
    expect(
      redactAbsolutePaths("/var/folders/ab/cdef/T/serve-sim-uploads/clip.wav is missing"),
    ).toBe("<tmp> is missing");
  });

  test("leaves text that is not an absolute path", () => {
    for (const text of [
      "",
      "helper timeout",
      "switch failed: superseded by a newer source selection",
      "Use silence|file|stream; n/a and/or 44.1 kHz/48 kHz",
      "ring /serve-sim-mic-0123abcd",
      "see http://127.0.0.1:3100/helper/status",
      "relative/path/clip.wav",
    ]) {
      expect(redactAbsolutePaths(text)).toBe(text);
    }
  });
});
