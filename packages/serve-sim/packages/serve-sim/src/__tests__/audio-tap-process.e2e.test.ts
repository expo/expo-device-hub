import { describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { audioTapCommand, resolveAudioOutputConfig } from "../audio-output/config";
import { AUDIO_CHUNK_BYTES } from "../audio-output/frames";
import { AudioTapProcess, type AudioTapExit } from "../audio-output/helper";
import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { pollUntil } from "./helpers";

// The helper process layer on a real simulator: config from the environment, a launcher
// script, and a fake helper that checks the UDID with simctl, as the real helper does.

const FAKE_HELPER = join(import.meta.dir, "fixtures/fake-audio-tap.child.ts");
const udid = e2eDevice();
requireE2E("audio tap helper process", Boolean(udid));

function scripts() {
  // Under the run's state folder, which e2e.sh removes after the run.
  const dir = mkdtempSync(join(process.env.SERVE_SIM_STATE_DIR ?? tmpdir(), "audio-tap-"));
  const helper = join(dir, "serve-sim-audio-tap");
  const launcher = join(dir, "launcher");
  writeFileSync(helper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HELPER}" "$@"\n`);
  writeFileSync(launcher, '#!/bin/sh\nexec "$@"\n');
  chmodSync(helper, 0o755);
  chmodSync(launcher, 0o755);
  return { helper, launcher, log: join(dir, "helper.log") };
}

function run(device: string) {
  const { helper, launcher, log } = scripts();
  const config = resolveAudioOutputConfig({
    SERVE_SIM_AUDIO_TAP_BIN: helper,
    SERVE_SIM_AUDIO_TAP_LAUNCHER: launcher,
  });
  if (!config.enabled) throw new Error(`audio output config: ${JSON.stringify(config)}`);
  const { command, args } = audioTapCommand(config, device);
  const chunks: Buffer[] = [];
  const events: string[] = [];
  let resolveExit!: (exit: AudioTapExit) => void;
  const exited = new Promise<AudioTapExit>((resolve) => (resolveExit = resolve));
  const tap = new AudioTapProcess({
    command,
    args,
    onChunks: (received) => chunks.push(...received),
    onEvent: (event) => events.push(event.event),
    onExit: resolveExit,
    spawn: (cmd, argv, options) =>
      spawn(cmd, argv, {
        ...options,
        env: { ...process.env, FAKE_AUDIO_TAP_CHECK_DEVICE: "1", FAKE_AUDIO_TAP_LOG: log },
      }),
  });
  tap.start();
  const logged = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; pid: number; args: string[] });
  return { tap, chunks, events, exited, logged };
}

describe.skipIf(!udid)("audio tap helper process on a simulator", () => {
  test("streams PCM through the launcher for a booted simulator and stops cleanly", async () => {
    const helper = run(udid!);
    expect(await pollUntil(() => helper.chunks.length > 20, 10_000, 20)).toBe(true);
    expect(helper.chunks.every((chunk) => chunk.length === AUDIO_CHUNK_BYTES)).toBe(true);
    expect(helper.events).toEqual(["ready", "processes"]);
    const [start] = helper.logged();
    expect(start?.args).toEqual(["--udid", udid!, "--no-disclaim"]);
    await helper.tap.stop();
    expect(await helper.exited).toMatchObject({ failure: null });
    expect(() => process.kill(start!.pid, 0)).toThrow();
  }, 30_000);

  test("reports device-not-found for a simulator that is not booted", async () => {
    const helper = run("00000000-0000-4000-8000-000000000000");
    const exit = await helper.exited;
    expect(exit.failure?.code).toBe("device-not-found");
    expect(exit.exitCode).toBe(4);
    expect(helper.chunks).toEqual([]);
  }, 30_000);
});
