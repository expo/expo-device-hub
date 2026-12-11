import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROME, startTestBrowser } from "./browser-e2e";
import { SERVE_SIM_CLI } from "./e2e-helpers";
import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { freePortAsync, pollUntil } from "./helpers";
import { sdpAnswerAcceptsAudio } from "../client/webrtc-audio";

const udid = e2eDevice();
const ready = Boolean(udid && existsSync(SERVE_SIM_CLI) && existsSync(CHROME));
requireE2E("webrtc-audio-version-skew.e2e (requires Chrome)", ready);

describe.skipIf(!ready)(
  "WebRTC audio transceiver version skew against server without audio",
  () => {
    let stateDir = "";
    let server: ChildProcess | null = null;
    let browser: Awaited<ReturnType<typeof startTestBrowser>> | null = null;
    let baseUrl = "";
    let serverOutput = "";

    beforeAll(async () => {
      stateDir = mkdtempSync(join(tmpdir(), "serve-sim-audio-skew-"));
      const port = await freePortAsync();
      baseUrl = `http://127.0.0.1:${port}`;
      server = spawn(
        "node",
        [
          SERVE_SIM_CLI,
          "--no-preview",
          "--port",
          String(port),
          "--transport",
          "webrtc",
          "--webrtc-codec",
          "vp8",
          udid!,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, SERVE_SIM_STATE_DIR: stateDir },
        },
      );
      server.stdout?.on("data", (chunk: Buffer) => {
        serverOutput = (serverOutput + chunk.toString()).slice(-4000);
      });
      server.stderr?.on("data", (chunk: Buffer) => {
        serverOutput = (serverOutput + chunk.toString()).slice(-4000);
      });

      const serverReady = await pollUntil(
        async () => {
          try {
            return (await fetch(`${baseUrl}/healthz`)).ok;
          } catch {
            return false;
          }
        },
        60_000,
        100,
      );
      if (!serverReady) {
        throw new Error(`serve-sim never became ready\noutput:\n${serverOutput}`);
      }
      browser = await startTestBrowser();
    }, 90_000);

    afterAll(async () => {
      await browser?.close();
      if (server && server.exitCode === null && server.signalCode === null) {
        const exited = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
        server.kill("SIGTERM");
        const timer = setTimeout(() => server?.kill("SIGKILL"), 5_000);
        await exited;
        clearTimeout(timer);
      }
      if (stateDir) rmSync(stateDir, { recursive: true, force: true });
    }, 20_000);

    test("video plays with audio recvonly transceiver offered and audio controls stay hidden", async () => {
      const cdp = browser!.cdp;
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
        const log = [];
        window.__AUDIO_NEGOTIATION__ = log;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          const response = await origFetch(input, init);
          if (url.includes("/webrtc/offer")) {
            let offerSdp = "";
            try {
              offerSdp = JSON.parse(String(init?.body ?? "{}")).sdp ?? "";
            } catch {}
            let answerSdp = "";
            try {
              answerSdp = (await response.clone().json()).sdp ?? "";
            } catch {}
            log.push({ status: response.status, offerSdp, answerSdp });
          }
          return response;
        };
      })();`,
      });

      await cdp.send("Page.navigate", { url: `${baseUrl}/?device=${encodeURIComponent(udid!)}` });

      const videoReady = await pollUntil(
        () =>
          cdp.evaluate<boolean>(`(() => {
          const video = document.querySelector("video");
          return Boolean(video && video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2);
        })()`),
        30_000,
        200,
      );
      expect(videoReady, `WebRTC video never played\nserver output:\n${serverOutput}`).toBe(true);

      const state = await cdp.evaluate<{
        negotiations: Array<{ status: number; offerSdp: string; answerSdp: string }>;
        videoMuted: boolean;
        videoWidth: number;
        videoHeight: number;
        hasAudioControls: boolean;
        hasAudioMuteButton: boolean;
      }>(`(() => {
      const video = document.querySelector("video");
      return {
        negotiations: window.__AUDIO_NEGOTIATION__ ?? [],
        videoMuted: Boolean(video?.muted),
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
        hasAudioControls: Boolean(document.querySelector('[data-testid="audio-controls"]')),
        hasAudioMuteButton: Boolean(document.querySelector('[data-testid="audio-mute-button"]')),
      };
    })()`);

      expect(state.videoWidth).toBeGreaterThan(0);
      expect(state.videoHeight).toBeGreaterThan(0);
      expect(state.videoMuted).toBe(true);
      expect(state.hasAudioControls).toBe(false);
      expect(state.hasAudioMuteButton).toBe(false);

      const accepted = state.negotiations.find((entry) => entry.status === 200);
      expect(
        accepted,
        `expected a 200 /webrtc/offer response: ${JSON.stringify(state.negotiations)}`,
      ).toBeDefined();
      const videoIndex = accepted!.offerSdp.indexOf("m=video ");
      const audioIndex = accepted!.offerSdp.indexOf("m=audio ");
      expect(videoIndex).toBeGreaterThan(-1);
      expect(audioIndex).toBeGreaterThan(videoIndex);
      // Real serve-sim without audio support does not accept audio for playback.
      expect(sdpAnswerAcceptsAudio(accepted!.answerSdp)).toBe(false);

      const screenshotPath = process.env.SERVE_SIM_AUDIO_E2E_SCREENSHOT;
      if (screenshotPath) {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(screenshotPath, Buffer.from(shot.data as string, "base64"));
      }
    }, 60_000);
  },
);
