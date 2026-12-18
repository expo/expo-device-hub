import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { micActionStreamSelection } from "../capabilities/mic/preview";
import { InvalidHostActionError, describeHostActions, runHostActionAsync } from "../host-actions";
import { redactAbsolutePaths } from "../host-actions-utils";
import { UPLOAD_ROOT } from "../host-paths";
import { SingleDevicePolicy } from "../single-device";
import { createExecWebSocketHandler } from "../socket/server-control";
import { UDID, installShims, pollUntil } from "./helpers";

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
      "Enable the simulated microphone feed for the device (silence, file, or stream over a persistent /exec-ws connection).",
    );
    expect(catalog["mic.switch"]?.description).toBe(
      "Change the simulated microphone feed for the device (silence, file, or stream over a persistent /exec-ws connection).",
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

/** The server side of an exec socket: it keeps each frame that the server sends. */
class TestSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: string | Buffer): void {
    this.sent.push(data.toString());
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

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
      // The token has helperInstance in it, so no reply has the token either.
      expect(JSON.parse(result.stdout)).toEqual(reply);
      expect(JSON.stringify(result)).not.toContain(hidden.helperInstance);
    }
  });

  test("removes the process of an app from hookHealth", async () => {
    const health = {
      flags: 0x4f,
      initialized: true,
      hooksBound: true,
      fakePropRead: true,
      ioProcWrapped: true,
      inputStarted: false,
      missingSymbol: false,
      strategy: "fake",
      appCount: 1,
      fakePropReadCount: 12,
      ioProcWrapCount: 2,
    };
    for (const action of MIC_ACTIONS) {
      const result = await run(action, {
        stdout: { ok: true, udid: UDID, hookHealth: { ...health, lastHookPid: 4321, extra: 1 } },
      });
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, udid: UDID, hookHealth: health });
    }
  });

  // The CLI prints the UDID in upper case, and the status route keeps the client's spelling.
  test("keeps the client's spelling of the UDID", async () => {
    const lower = UDID.toLowerCase();
    const previous = PARAMS["mic.status"]!;
    try {
      PARAMS["mic.status"] = { udid: lower };
      const result = await run("mic.status", { stdout: { ok: true, udid: UDID } });
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, udid: lower });
      // A device name is not a spelling of the UDID: the reply has the UDID that the CLI found.
      PARAMS["mic.status"] = { udid: "iPhone 17" };
      const named = await run("mic.status", { stdout: { ok: true, udid: UDID } });
      expect(JSON.parse(named.stdout)).toEqual({ ok: true, udid: UDID });
    } finally {
      PARAMS["mic.status"] = previous;
    }
  });

  test("keeps the token of a stream selection for serve-sim, and out of every reply", async () => {
    const streamSelection = "0123456789abcdef-3";
    const reply = { ok: true, source: "stream", udid: UDID, streamSelection };
    for (const action of MIC_ACTIONS) {
      const result = await run(action, { stdout: reply });
      expect(result.exitCode).toBe(0);
      // Only an action that selects a source commits a selection. A status shows the selection
      // of another client, so serve-sim takes no token from it.
      expect(micActionStreamSelection(result)).toBe(
        action === "mic.enable" || action === "mic.switch" ? streamSelection : undefined,
      );
      // What the exec channel sends: it spreads the result into the reply.
      expect(JSON.stringify({ id: 1, ...result })).not.toContain("0123456789abcdef");
      expect(micActionStreamSelection({ ...result })).toBeUndefined();
    }
    // A failed action committed nothing.
    const failed = await run("mic.enable", { stdout: reply, exit: 1 });
    expect(micActionStreamSelection(failed)).toBeUndefined();
    for (const stdout of [
      { ...reply, streamSelection: 3 },
      { ...reply, streamSelection: "" },
    ]) {
      expect(micActionStreamSelection(await run("mic.enable", { stdout }))).toBeUndefined();
    }
  });

  test("the exec channel gives the token to the action hook and not to the client", async () => {
    const streamSelection = "0123456789abcdef-7";
    const printed = {
      udid: UDID,
      enabled: true,
      source: "stream",
      arg: null,
      loop: false,
      shm: "/serve-sim-mic-0123abcd",
      helperPid: 4321,
      helperRelaunched: true,
      streamSelection,
    };
    const { shm: _shm, helperPid: _helperPid, streamSelection: _token, ...shown } = printed;
    const seen: (string | undefined)[] = [];
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: "mic-test",
      serveSimBinPath: bin,
      onActionResult: (_action, _params, result) => seen.push(micActionStreamSelection(result)),
    });
    const socket = new TestSocket();
    handler(new Request("http://localhost/exec-ws"), socket);
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    process.env.TEST_MIC_JSON = JSON.stringify(printed);
    try {
      for (const [id, action] of [
        [1, "mic.enable"],
        [2, "mic.switch"],
      ] as const) {
        socket.emit(
          "message",
          Buffer.from(JSON.stringify({ id, action, params: { udid: UDID, source: "stream" } })),
          false,
        );
        const replied = () => socket.sent.some((frame) => frame.includes(`"id":${id}`));
        expect(await pollUntil(replied, 10_000, 10)).toBe(true);
      }
    } finally {
      delete process.env.TEST_MIC_JSON;
      socket.close();
    }
    expect(seen).toEqual([streamSelection, streamSelection]);
    const replies = socket.sent.filter((frame) => frame.includes('"id":'));
    expect(replies).toHaveLength(2);
    for (const frame of replies) {
      expect(frame).not.toContain("0123456789abcdef");
      const reply = JSON.parse(frame);
      expect(reply.exitCode).toBe(0);
      expect(JSON.parse(reply.stdout)).toEqual(shown);
    }
  });

  // The exec channel resolves the device of a queued action before the action runs. The reply
  // still has the client's spelling, as the status route and `mic.status` do.
  test("the exec channel keeps the client's spelling of the UDID in every mic reply", async () => {
    const lower = UDID.toLowerCase();
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: "mic-test",
      serveSimBinPath: bin,
    });
    const socket = new TestSocket();
    handler(new Request("http://localhost/exec-ws"), socket);
    socket.emit("message", Buffer.from('{"token":"mic-test"}'), false);
    process.env.TEST_MIC_JSON = JSON.stringify({ ok: true, udid: UDID });
    const actions = ["mic.enable", "mic.switch", "mic.play", "mic.disable", "mic.status"];
    try {
      for (const [index, action] of actions.entries()) {
        const id = index + 1;
        const params =
          action.endsWith("able") || action === "mic.switch"
            ? { udid: lower, source: "silence" }
            : { udid: lower };
        socket.emit("message", Buffer.from(JSON.stringify({ id, action, params })), false);
        const replied = () => socket.sent.some((frame) => frame.includes(`"id":${id}`));
        expect(await pollUntil(replied, 10_000, 10)).toBe(true);
      }
    } finally {
      delete process.env.TEST_MIC_JSON;
      socket.close();
    }
    for (const [index, action] of actions.entries()) {
      const frame = socket.sent.find((sent) => sent.includes(`"id":${index + 1}`))!;
      const reply = JSON.parse(frame);
      expect({ action, exitCode: reply.exitCode, error: reply.error }).toEqual({
        action,
        exitCode: 0,
        error: undefined,
      });
      expect({ action, udid: JSON.parse(reply.stdout).udid }).toEqual({ action, udid: lower });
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
    };
    expect(
      JSON.parse(
        (await run("mic.enable", { stdout: { ...stream, streamSelection: "0123456789abcdef-3" } }))
          .stdout,
      ),
    ).toEqual(stream);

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

  test("takes host process IDs out of stderr and out of the error texts", async () => {
    const messages = [
      "The mic helper (pid 4242) on X did not exit, so apps may still be receiving its audio. Stop it with `kill -9 4242`, then retry.",
      "Another mic helper (pid 4242) owns the microphone of X. Stop it with `kill 4242`, then retry.",
      "Could not check whether pid 4242 on X is the mic helper, so it was not stopped. Check it with `ps -p 4242`, stop it if it is the helper, then retry.",
      "another mic helper (pid 4242) answered on the control socket",
    ];
    for (const action of MIC_ACTIONS) {
      for (const message of messages) {
        const failed = await run(action, { stderr: message, exit: 1 });
        expect(failed.stderr).not.toContain("4242");
        expect(failed.stderr).toContain("<pid>");
      }
    }
    const reply = await run("mic.enable", {
      stdout: JSON.stringify({ ok: false, error: messages[1], initialError: messages[0] }),
    });
    expect(reply.stdout).not.toContain("4242");
    expect(JSON.parse(reply.stdout).error).toBe(
      "Another mic helper (pid <pid>) owns the microphone of X. Stop it with `kill <pid>`, then retry.",
    );
    const text = await run("mic.status", { stdout: "   helper pid: 4242  (shm /simmic-x)\n" });
    expect(text.stdout).not.toContain("4242");
  });

  test("takes host paths out of stdout that is not one JSON object", async () => {
    for (const stdout of [`File not found: ${HOST_DIR}/take-1.wav`, `["${HOST_DIR}/take-1.wav"]`]) {
      const result = await run("mic.switch", { stdout });
      expect(result.stdout).not.toContain(HOST_DIR);
      expect(result.stdout).toContain("take-1.wav");
    }
  });

  test("takes a host path with a space out of stderr and out of the error texts", async () => {
    const spaced = "/Volumes/Acme Studio/private takes";
    for (const action of MIC_ACTIONS) {
      const failed = await run(action, {
        stderr: `SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: ${spaced}/libExtra.dylib`,
        exit: 1,
      });
      expect(failed.stderr.trim()).toBe(
        "SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs: libExtra.dylib",
      );
      const result = await run(action, {
        stdout: {
          error: `File not found: ${homedir()}/Library/Application Support/Client Secret/clip.wav`,
          playbackError: `could not decode file://${encodeURI(spaced)}/take%201.wav: bad data`,
        },
      });
      expect(JSON.parse(result.stdout)).toEqual({
        error: "File not found: clip.wav",
        playbackError: "could not decode take%201.wav: bad data",
      });
    }
    const text = await run("mic.switch", { stdout: `Not a regular file: ${spaced}/take 1.wav` });
    expect(text.stdout.trim()).toBe("Not a regular file: take 1.wav");
  });

  test("finds the file of the request in a text by its exact path", async () => {
    // Apple's runtime root is an allowed root outside the home directory.
    const target = "/Library/Developer/CoreSimulator/Volumes/iOS Test/voice takes/take 1.wav";
    process.env.TEST_MIC_STDERR = `source=x${target}: not a WAVE file`;
    process.env.TEST_MIC_EXIT = "1";
    try {
      for (const action of ["mic.enable", "mic.switch"]) {
        const result = await runHostActionAsync(
          { action, params: { udid: UDID, source: "file", target } },
          bin,
        );
        expect(result.exitCode).toBe(1);
        // `x/Library/…` has the form of a relative path, so no rule finds where it starts.
        expect(result.stderr.trim()).toBe("source=xtake 1.wav: not a WAVE file");
      }
    } finally {
      delete process.env.TEST_MIC_STDERR;
      delete process.env.TEST_MIC_EXIT;
    }
  });

  test("keeps the whole path only for a file inside the upload root", async () => {
    for (const [arg, shown] of [
      [STAGED, STAGED],
      // These paths only start with the same characters as the upload root.
      [`${UPLOAD_ROOT}-evil/secret/clip.wav`, "clip.wav"],
      [`${UPLOAD_ROOT} copy/secret/clip.wav`, "clip.wav"],
      [join(UPLOAD_ROOT, "..", "serve-sim-screenshots", "shot.png"), "shot.png"],
      [UPLOAD_ROOT, "serve-sim-uploads"],
    ]) {
      const result = await run("mic.status", { stdout: { ok: true, source: "file", arg } });
      expect(JSON.parse(result.stdout).arg).toBe(shown);
      // The same path in a text keeps no directory, inside the upload root or not.
      const failed = await run("mic.enable", { stderr: `File not found: ${arg}`, exit: 1 });
      expect(failed.stderr).not.toContain("serve-sim-uploads/");
      expect(failed.stderr).not.toContain("secret/");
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

// The real enable, with a helper that exits at once: the error has the path of the helper's log,
// which is under the state directory. Here that directory has a space in its name.
describe("a failed enable of the real mic runtime", () => {
  const FAILING_CLI = join(import.meta.dir, "fixtures/mic-enable-failure.child.ts");
  let root: string;
  let previousStateDir: string | undefined;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mic host action "));
    previousStateDir = process.env.SERVE_SIM_STATE_DIR;
    process.env.SERVE_SIM_STATE_DIR = join(root, "private state");
  });

  afterAll(() => {
    if (previousStateDir === undefined) delete process.env.SERVE_SIM_STATE_DIR;
    else process.env.SERVE_SIM_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  test("names the helper's log on stderr without its directory", async () => {
    const udid = randomUUID().toUpperCase();
    const result = await runHostActionAsync(
      { action: "mic.enable", params: { udid, source: "silence" } },
      FAILING_CLI,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `mic helper exited early (status 1) — see log at ${udid}.log`,
    );
    // The enable did run: the log of the helper is where the message of the host says.
    expect(readFileSync(join(root, "private state", "simmic", `${udid}.log`), "utf8")).toBe("");
  }, 30_000);
});

describe("redactAbsolutePaths", () => {
  const home = homedir();

  test("keeps only the last part of an absolute path", () => {
    expect(redactAbsolutePaths(`audio file not found: ${HOST_DIR}/take-1.wav`)).toBe(
      "audio file not found: take-1.wav",
    );
    expect(redactAbsolutePaths(`see log at ${home}/.serve-sim/simmic/${UDID}.log`)).toBe(
      `see log at ${UDID}.log`,
    );
    expect(redactAbsolutePaths("connect ENOENT /tmp/serve-sim-mic-0123456789ab.sock")).toBe(
      "connect ENOENT serve-sim-mic-0123456789ab.sock",
    );
    expect(
      redactAbsolutePaths("/var/folders/ab/cdef/T/serve-sim-uploads/clip.wav is missing"),
    ).toBe("<tmp> is missing");
    expect(redactAbsolutePaths(`the home directory is ${home}`)).toBe("the home directory is ~");
    expect(redactAbsolutePaths("/Volumes/Studio/secret/My Clip (1).wav")).toBe("My Clip (1).wav");
    expect(redactAbsolutePaths(`    at enable (${HOST_DIR}/src/mic.ts:12:3)`)).toBe(
      "    at enable (mic.ts:12:3)",
    );
  });

  // Each row is a text that showed a directory of the host before, or that lost a part of a
  // relative path. [what, text, result]
  const rows: [string, string, string][] = [
    [
      "a space in a directory name",
      "needs absolute paths to existing dylibs: /Volumes/Acme Studio/private/libExtra.dylib",
      "needs absolute paths to existing dylibs: libExtra.dylib",
    ],
    [
      "a space in a state directory under the home directory",
      `see log at ${home}/My Project/state/simmic/${UDID}.log`,
      `see log at ${UDID}.log`,
    ],
    [
      "a space in a Simulator container",
      `File not found: ${home}/Library/Developer/CoreSimulator/Devices/${UDID}/data/Documents/Client Secret/clip.wav`,
      "File not found: clip.wav",
    ],
    ["Application Support", `${home}/Library/Application Support/SomeApp/secret.wav`, "secret.wav"],
    ["an apostrophe", "/Volumes/Alice's Mac/secret/clip.wav", "clip.wav"],
    [
      "brackets",
      "Not a regular file: /Volumes/Takes (old)/secret/clip.wav",
      "Not a regular file: clip.wav",
    ],
    ["a comma", "/Volumes/Acme, Inc/secret/clip.wav", "clip.wav"],
    ["a colon", "/Volumes/a:b/secret/clip.wav", "clip.wav"],
    ["a semicolon", "/Volumes/a;b/secret/clip.wav", "clip.wav"],
    ["a quote and a backtick", '/Volumes/a"b`c/secret/clip.wav', "clip.wav"],
    [
      "a space under the temporary directory",
      "/var/folders/xx/yy/T/My Folder/clip.wav",
      "clip.wav",
    ],
    [
      "a temporary path that redactHostPaths cut at a space",
      "File not found: <tmp> Folder/secret/clip.wav",
      "File not found: clip.wav",
    ],
    ["a file URL", "file:///Volumes/Studio/secret/clip.wav", "clip.wav"],
    ["a file URL with a host", "file://localhost/Volumes/Studio/secret/clip.wav", "clip.wav"],
    ["a file URL in the home directory", `file://${home}/Music/secret/clip.wav`, "clip.wav"],
    [
      "a file URL in the home directory, after redactHostPaths",
      "file://~/Music/secret/clip.wav",
      "clip.wav",
    ],
    [
      "a file URL with an encoded space",
      "could not open (file:///Volumes/Acme%20Studio/secret/clip.wav)",
      "could not open (clip.wav)",
    ],
    ["angle brackets", "</Volumes/Studio/secret/clip.wav>", "<clip.wav>"],
    ["the home directory of another user", "~otheruser/secret/clip.wav", "clip.wav"],
    ["a directory next to the home directory", `${home} (old)/secret/clip.wav`, "clip.wav"],
    [
      "a directory next to the home directory, after redactHostPaths",
      "File not found: ~ (old)/secret/clip.wav",
      "File not found: clip.wav",
    ],
    [
      "the home directory after a name character",
      `--log=x${home}/secret dir/helper.log`,
      "--log=xhelper.log",
    ],
    [
      "a temporary path after other directories",
      "/System/Volumes/Data/var/folders/xx/yy/T/clip.wav",
      "<tmp>",
    ],
    ["the home directory after other directories", `/System/Volumes/Data${home}`, "~"],
    [
      "the home directory after other directories, after redactHostPaths",
      "open /System/Volumes/Data~ failed",
      "open ~ failed",
    ],
    [
      "a Node error with a quoted path",
      `ENOENT: no such file or directory, open '${home}/My Files/a.wav'`,
      "ENOENT: no such file or directory, open 'a.wav'",
    ],
    [
      "an absolute path with letters that are not ASCII",
      "/Volumes/zażółć gęślą/jaźń/clip.wav",
      "clip.wav",
    ],
    [
      "a relative path that starts with a letter that is not ASCII",
      "zażółć/secret/clip.wav",
      "zażółć/secret/clip.wav",
    ],
    [
      "one path for each line",
      "a /Volumes/x y/1.wav\nb keep/this\r\n/Volumes/q r/s/2.wav",
      "a 1.wav\nb keep/this\r\n2.wav",
    ],
    [
      "more than one path in a line: only the last file name stays",
      `${home}/notes.txt and "/opt/audio/a.wav", (/etc/hosts)`,
      "hosts)",
    ],
    [
      "a path after a hyphen, and a second path",
      "--file=/opt/audio/a.wav and x-/opt/my audio/b.wav",
      "--file=b.wav",
    ],
  ];
  test.each(rows)("shows no directory: %s", (_what, text, result) => {
    expect(redactAbsolutePaths(text)).toBe(result);
  });

  test("finds a path that the caller knows, where no rule finds its start", () => {
    const file = "/opt/my takes/clip 1.wav";
    // `x/opt/…` has the form of a relative path.
    expect(redactAbsolutePaths(`source=x${file}: not a WAVE file`, [file])).toBe(
      "source=xclip 1.wav: not a WAVE file",
    );
    expect(redactAbsolutePaths(`x${file}.bak and x${file}/part 2/a.wav`, [file])).toBe("xa.wav");
    expect(redactAbsolutePaths("xfile:///opt/my%20takes/clip%201.wav", [file])).toBe(
      "xfile://clip 1.wav",
    );
    // A known path that is the end of a longer path: the directories before it do not stay.
    expect(redactAbsolutePaths("open /Volumes/Acme Studio/b/clip.wav", ["/b/clip.wav"])).toBe(
      "open clip.wav",
    );
    expect(redactAbsolutePaths(`${home} and /Volumes/Acme Studio${file}`, [file])).toBe(
      "clip 1.wav",
    );
    // A path that only starts with the same characters is not that file.
    expect(redactAbsolutePaths(`x${file}-evil/secret/b.wav`, [file])).toBe("xb.wav");
  });

  test("finds the state directory and the caller's dylibs by their exact paths", () => {
    const names = ["SERVE_SIM_STATE_DIR", "SERVE_SIM_ADDITIONAL_DYLIBS"] as const;
    const previous = names.map((name) => process.env[name]);
    process.env.SERVE_SIM_STATE_DIR = "/srv/My State";
    process.env.SERVE_SIM_ADDITIONAL_DYLIBS = "/opt/Acme Tools/libOne.dylib:/opt/b/libTwo.dylib";
    try {
      expect(redactAbsolutePaths(`log=x/srv/My State/simmic/${UDID}.log`)).toBe(`log=x${UDID}.log`);
      expect(redactAbsolutePaths("state=x/srv/My State is not a directory")).toBe(
        "state=xMy State is not a directory",
      );
      expect(redactAbsolutePaths("dylib=x/opt/Acme Tools/libOne.dylib is not signed")).toBe(
        "dylib=xlibOne.dylib is not signed",
      );
    } finally {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
    }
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
      "my takes/old (1)/clip.wav",
      "./takes/clip.wav and ../takes/clip.wav",
      "about ~3 s of audio",
      "backup~/clip.wav",
    ]) {
      expect(redactAbsolutePaths(text)).toBe(text);
    }
  });
});
