import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  audioSection,
  buildAudioProbe,
  connectViewer,
  descendantPids,
  expectContinuousTone,
  expectSendingAnswer,
  expectSilentAnswer,
  RIGHT_TONE_HZ,
  TONE_HZ,
  type AudioProbe,
  type Signaling,
} from "./audio-e2e";
import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { freePortAsync, pollUntil } from "./helpers";

// LLP 0032 capture lifetime: a real serve-sim on a real simulator runs a fake helper that
// speaks the helper contract with a 1 kHz tone. The fake needs no macOS permission.

const CLI = join(import.meta.dir, "../../dist/serve-sim.js");
const FAKE_HELPER = join(import.meta.dir, "fixtures/fake-audio-tap.child.ts");

/** Signaling through a serve-sim device URL, as a browser does it. */
function httpSignaling(base: string): Signaling {
  return {
    async offer(body) {
      const response = await fetch(`${base}/webrtc/offer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new Error(
          `offer rejected: ${response.status} ${(await response.text()).slice(0, 300)}`,
        );
      }
      return ((await response.json()) as { sdp: string }).sdp;
    },
    async close(sessionId) {
      await fetch(`${base}/webrtc/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId }),
      }).catch(() => {});
    },
  };
}

type AudioStats = {
  state: string;
  reason?: string;
  peers: number;
  sender: { enabled: boolean; peers: number; recording: boolean } | null;
};

class Server {
  process: ChildProcess | null = null;
  output = "";
  base = "";
  signaling!: Signaling;
  readonly logPath: string;
  /** Each server has its own state folder, so no run finds another server. */
  readonly stateDir: string;

  constructor(
    private readonly udid: string,
    dir: string,
    name: string,
  ) {
    this.logPath = join(dir, `${name}-helper.ndjson`);
    this.stateDir = join(dir, `${name}-state`);
    mkdirSync(this.stateDir);
  }

  async start(extraArgs: string[], env: Record<string, string>): Promise<void> {
    const port = await freePortAsync();
    this.base = `http://127.0.0.1:${port}/helper/${this.udid}`;
    this.signaling = httpSignaling(this.base);
    const args = ["--no-preview", "--port", String(port), "--transport", "webrtc"];
    this.process = spawn("node", [CLI, ...args, "--webrtc-codec", "vp8", ...extraArgs, this.udid], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // The launcher form: `<launcher> <helper> <args...> --no-disclaim`.
        SERVE_SIM_AUDIO_TAP_LAUNCHER: process.execPath,
        SERVE_SIM_AUDIO_TAP_BIN: FAKE_HELPER,
        SERVE_SIM_AUDIO_TAP_FREQUENCY: String(TONE_HZ),
        FAKE_AUDIO_TAP_RIGHT_FREQUENCY: String(RIGHT_TONE_HZ),
        FAKE_AUDIO_TAP_LOG: this.logPath,
        SERVE_SIM_STATE_DIR: this.stateDir,
        ...env,
      },
    });
    this.process.stdout?.on("data", (chunk: Buffer) => (this.output += chunk.toString()));
    this.process.stderr?.on("data", (chunk: Buffer) => (this.output += chunk.toString()));
    const healthy = async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
      } catch {
        return false;
      }
    };
    if (!(await pollUntil(healthy, 60_000, 100))) {
      throw new Error(`serve-sim never became ready:\n${this.output.slice(0, 1500)}`);
    }
  }

  helperEvents(): { event: string; args: string[] }[] {
    if (!existsSync(this.logPath)) return [];
    return readFileSync(this.logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; args: string[] });
  }

  helperStarts(): number {
    return this.helperEvents().filter((event) => event.event === "start").length;
  }

  async audio(): Promise<AudioStats> {
    const response = await fetch(`${this.base}/webrtc/stats`);
    expect(response.ok).toBe(true);
    return ((await response.json()) as { audio: AudioStats }).audio;
  }

  /** The CLI serves from a child process, which writes this file and this log. */
  servingPid(): number {
    const state = join(this.stateDir, `server-${this.udid}.json`);
    return (JSON.parse(readFileSync(state, "utf8")) as { pid: number }).pid;
  }

  serverLog(): string {
    const log = join(this.stateDir, `server-${this.udid}.log`);
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  }

  async stop(): Promise<void> {
    const child = this.process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    let serving: number | undefined;
    try {
      serving = this.servingPid();
    } catch {
      // The server never wrote its state.
    }
    child.kill("SIGTERM");
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        // e2e.sh cannot find this server: its state folder is private to this test.
        if (serving !== undefined) {
          try {
            process.kill(serving, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
        done();
      }, 30_000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  }
}

const udid = e2eDevice();
const ready = Boolean(udid && existsSync(CLI));
requireE2E("audio-output.e2e", ready);

describe.skipIf(!ready)("serve-sim device audio output", () => {
  let dir = "";
  let probe: AudioProbe;

  beforeAll(() => {
    // Under the run's state folder, which e2e.sh removes after the run.
    const parent = process.env.SERVE_SIM_STATE_DIR ?? tmpdir();
    dir = mkdtempSync(join(parent, "audio-output-"));
    probe = buildAudioProbe(dir);
  });

  describe("audio on", () => {
    let server: Server;

    beforeAll(async () => {
      server = new Server(udid!, dir, "on");
      await server.start([], { FAKE_AUDIO_TAP_PATTERN: "alternate" });
    }, 70_000);

    afterAll(() => server.stop(), 40_000);

    test("an offer without audio gets video only and starts no helper", async () => {
      const viewer = await connectViewer(server.signaling, { audio: false });
      try {
        expect(audioSection(viewer.answerSdp)).toBeNull();
        expect(await pollUntil(() => viewer.videoPackets() > 0, 20_000, 100)).toBe(true);
        expect((await server.audio()).peers).toBe(0);
        expect(server.helperEvents()).toEqual([]);
      } finally {
        await viewer.close();
      }
    }, 40_000);

    test("streams the helper's tone without opening host audio devices", async () => {
      const viewer = await connectViewer(server.signaling, { audio: true, offerDtx: true });
      try {
        expectSendingAnswer(viewer.answerSdp);
        await expectContinuousTone(viewer, probe);
        expect(viewer.videoPackets()).toBeGreaterThan(0);
        const io = probe.hostAudioIo(descendantPids(server.process!.pid!));
        expect(io.map((entry) => entry.pid)).toContain(server.servingPid());
        for (const entry of io) expect(entry).toMatchObject({ input: false, output: false });
      } finally {
        await viewer.close();
      }
    }, 60_000);

    test("one helper serves every audio peer and stops after the last one", async () => {
      // The previous test's helper must have stopped, or the next peer would reuse it.
      expect(
        await pollUntil(async () => (await server.audio()).state === "idle", 20_000, 100),
      ).toBe(true);
      const startsBefore = server.helperStarts();
      const first = await connectViewer(server.signaling, { audio: true });
      const second = await connectViewer(server.signaling, { audio: true });
      try {
        expect(await pollUntil(async () => (await server.audio()).peers === 2, 20_000, 100)).toBe(
          true,
        );
        const bothHear = () =>
          first.audioPackets().length > 20 && second.audioPackets().length > 20;
        expect(await pollUntil(bothHear, 20_000, 100)).toBe(true);
        expect(server.helperStarts()).toBe(startsBefore + 1);
        expect(server.helperEvents().at(-1)!.args).toEqual([
          "--udid",
          udid!,
          "--frequency",
          String(TONE_HZ),
          "--no-disclaim",
        ]);

        await first.close();
        expect(await pollUntil(async () => (await server.audio()).peers === 1, 20_000, 100)).toBe(
          true,
        );
        const heard = second.audioPackets().length;
        expect(await pollUntil(() => second.audioPackets().length > heard + 20, 5_000, 50)).toBe(
          true,
        );
        expect(server.helperEvents().at(-1)!.event).toBe("start");

        await second.close();
        const stopped = () => server.helperEvents().at(-1)?.event === "stop";
        expect(await pollUntil(stopped, 20_000, 100)).toBe(true);
        const idle = async () => (await server.audio()).state === "idle";
        expect(await pollUntil(idle, 10_000, 100)).toBe(true);
        expect((await server.audio()).peers).toBe(0);
      } finally {
        await first.close();
        await second.close();
      }
    }, 90_000);
  });

  describe("helper failure", () => {
    let server: Server;

    beforeAll(async () => {
      server = new Server(udid!, dir, "failing");
      await server.start([], {
        FAKE_AUDIO_TAP_FAIL: "permission-required",
        FAKE_AUDIO_TAP_FAIL_AFTER_MS: "300",
      });
    }, 70_000);

    afterAll(() => server.stop(), 40_000);

    test("reports audio unavailable, keeps video, and answers later offers inactive", async () => {
      const first = await connectViewer(server.signaling, { audio: true });
      try {
        expect(audioSection(first.answerSdp)?.direction).toBe("sendonly");
        const unavailable = async () => (await server.audio()).state === "unavailable";
        expect(await pollUntil(unavailable, 20_000, 100)).toBe(true);
        expect(await server.audio()).toMatchObject({ reason: "permission-required" });
        const video = first.videoPackets();
        expect(await pollUntil(() => first.videoPackets() > video, 10_000, 100)).toBe(true);

        const second = await connectViewer(server.signaling, { audio: true });
        try {
          expectSilentAnswer(second.answerSdp);
          expect(await pollUntil(() => second.videoPackets() > 0, 20_000, 100)).toBe(true);
        } finally {
          await second.close();
        }
        // No restart loop: one start in the retry window.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        expect(server.helperStarts()).toBe(1);
        expect(server.serverLog()).toContain("Audio output unavailable");
      } finally {
        await first.close();
      }
    }, 90_000);
  });

  describe("audio off", () => {
    let server: Server;

    beforeAll(async () => {
      server = new Server(udid!, dir, "off");
      await server.start(["--no-audio-output"], {});
    }, 70_000);

    afterAll(() => server.stop(), 40_000);

    test("answers the audio m-line inactive and still sends video", async () => {
      const viewer = await connectViewer(server.signaling, { audio: true });
      try {
        expectSilentAnswer(viewer.answerSdp);
        expect(await pollUntil(() => viewer.videoPackets() > 0, 20_000, 100)).toBe(true);
        expect(await server.audio()).toMatchObject({ state: "off", reason: "disabled" });
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(viewer.audioPackets()).toEqual([]);
        expect(server.helperEvents()).toEqual([]);
      } finally {
        await viewer.close();
      }
    }, 60_000);
  });
});
