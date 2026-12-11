import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { InvalidHostActionError, describeHostActions, runHostActionAsync } from "../host-actions";
import { SingleDevicePolicy } from "../single-device";
import { UDID, installShims } from "./helpers";

// The shim prints the argv it was handed, so the vector itself is asserted.
const ARGV_SHIM = `#!/bin/sh
printf '%s\\n' "$(basename "$0")"
for a in "$@"; do printf '%s\\n' "$a"; done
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
  return result.stdout.trimEnd().split("\n");
}

function rejects(action: string, params: Record<string, unknown>) {
  return expect(runHostActionAsync({ action, params }, serveSimBin)).rejects.toBeInstanceOf(
    InvalidHostActionError,
  );
}

describe("mic action catalog", () => {
  const catalog = describeHostActions();

  test("lists enable, switch, play, and disable with descriptions", () => {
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
    await rejects("mic.play", { udid: "-d" });
    await rejects("mic.play", {});
    await rejects("mic.disable", { udid: "-d" });
    await rejects("mic.disable", {});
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

  test("builds mic play and mic disable", async () => {
    expect(await argv("mic.play", { udid: UDID })).toEqual([
      "serve-sim",
      "mic",
      "play",
      "-d",
      UDID,
      "--quiet",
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
    for (const action of ["mic.enable", "mic.switch", "mic.play", "mic.disable"]) {
      expect(() => policy.scopeAction(action, { udid: OTHER_UDID, source: "silence" })).toThrow(
        "This single-device session cannot access another device.",
      );
    }
  });
});

describe("mic action stdout sanitization", () => {
  test("sanitizes non-upload file paths in mic.play, mic.enable, and mic.switch JSON output", async () => {
    const jsonShim = `#!/bin/sh
printf '%s\\n' "$TEST_MIC_JSON"
`;
    const localShims = installShims({ "serve-sim": jsonShim });
    const bin = join(localShims.dir, "serve-sim");
    const orig = process.env.TEST_MIC_JSON;
    try {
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
      process.env.TEST_MIC_JSON = JSON.stringify({
        ok: true,
        source: "file",
        playbackState: "playing",
        arg: "/Users/example/Music/private-clip.wav",
        udid: UDID,
      });
      const playRes = await runHostActionAsync({ action: "mic.play", params: { udid: UDID } }, bin);
      expect(playRes.exitCode).toBe(0);
      expect(JSON.parse(playRes.stdout)).toMatchObject({ arg: "private-clip.wav" });

      process.env.TEST_MIC_JSON = JSON.stringify({
        ok: true,
        source: "file",
        arg: simPath,
        udid: UDID,
      });
      const simRes = await runHostActionAsync(
        { action: "mic.switch", params: { udid: UDID, source: "file", target: STAGED } },
        bin,
      );
      expect(simRes.exitCode).toBe(0);
      expect(JSON.parse(simRes.stdout)).toMatchObject({ arg: "secret.wav" });

      process.env.TEST_MIC_JSON = JSON.stringify({
        ok: true,
        source: "file",
        arg: STAGED,
        udid: UDID,
      });
      const stagedRes = await runHostActionAsync(
        { action: "mic.enable", params: { udid: UDID, source: "file", target: STAGED } },
        bin,
      );
      expect(stagedRes.exitCode).toBe(0);
      expect(JSON.parse(stagedRes.stdout)).toMatchObject({ arg: STAGED });
    } finally {
      if (orig === undefined) delete process.env.TEST_MIC_JSON;
      else process.env.TEST_MIC_JSON = orig;
      localShims.restore();
    }
  });
});
