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

/**
 * Rewrites only the m=audio section of a real serve-sim SDP answer to simulate pre-audio
 * servers (`a=inactive` for old serve-sim; `a=sendonly` without `a=ssrc:` for old serve-emu),
 * so version-skew coverage remains valid even after Layer I2 adds server-side audio.
 */
function buildSkewAnswerInterceptor(
  mode: "passthrough" | "old-serve-sim" | "old-serve-emu",
): string {
  return `(() => {
    const log = [];
    window.__AUDIO_NEGOTIATION__ = log;
    const mode = ${JSON.stringify(mode)};
    const rewriteAudioSection = (sdp) => {
      if (mode === "passthrough") return sdp;
      const lines = sdp.split(/\\r?\\n/);
      const out = [];
      let inAudio = false;
      for (const line of lines) {
        if (line.startsWith("m=")) inAudio = line.startsWith("m=audio ");
        if (!inAudio) {
          out.push(line);
          continue;
        }
        if (line.startsWith("a=ssrc:") || line.startsWith("a=msid:")) continue;
        if (/^a=(sendonly|sendrecv|recvonly|inactive)$/.test(line)) {
          out.push(mode === "old-serve-sim" ? "a=inactive" : "a=sendonly");
          continue;
        }
        out.push(line);
      }
      return out.join("\\r\\n");
    };
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      const response = await origFetch(input, init);
      if (!url.includes("/webrtc/offer")) return response;
      let offerSdp = "";
      try {
        offerSdp = JSON.parse(String(init?.body ?? "{}")).sdp ?? "";
      } catch {}
      const rawBody = await response.clone().text();
      let parsed = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {}
      const rawAnswerSdp = typeof parsed?.sdp === "string" ? parsed.sdp : "";
      const answerSdp = rawAnswerSdp ? rewriteAudioSection(rawAnswerSdp) : "";
      log.push({ status: response.status, offerSdp, rawAnswerSdp, answerSdp });
      if (mode === "passthrough" || !parsed || !answerSdp) return response;
      return new Response(JSON.stringify({ ...parsed, sdp: answerSdp }), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    };
  })();`;
}

describe.skipIf(!ready)("WebRTC audio transceiver version skew", () => {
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

  async function verifyPreview(mode: "passthrough" | "old-serve-sim" | "old-serve-emu") {
    const cdp = browser!.cdp;
    const script = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildSkewAnswerInterceptor(mode),
    });
    try {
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
      expect(videoReady, `WebRTC video never played (${mode})\nserver:\n${serverOutput}`).toBe(
        true,
      );
      // Wait briefly past first video frame so any delayed audio negotiation or stats tick settles.
      await Bun.sleep(1_500);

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
      const accepted = state.negotiations.find((entry) => entry.status === 200);
      expect(accepted, `expected 200 /webrtc/offer (${mode})`).toBeDefined();
      const videoIdx = accepted!.offerSdp.indexOf("m=video ");
      const audioIdx = accepted!.offerSdp.indexOf("m=audio ");
      expect(videoIdx).toBeGreaterThan(-1);
      expect(audioIdx).toBeGreaterThan(videoIdx);
      if (mode !== "passthrough") {
        expect(sdpAnswerAcceptsAudio(accepted!.answerSdp)).toBe(false);
        expect(state.hasAudioControls).toBe(false);
        expect(state.hasAudioMuteButton).toBe(false);
      } else if (!sdpAnswerAcceptsAudio(accepted!.answerSdp)) {
        expect(state.hasAudioControls).toBe(false);
        expect(state.hasAudioMuteButton).toBe(false);
      }

      const screenshotPath =
        mode === "passthrough" ? process.env.SERVE_SIM_AUDIO_E2E_SCREENSHOT : undefined;
      if (screenshotPath) {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(screenshotPath, Buffer.from(shot.data as string, "base64"));
      }
    } finally {
      if (typeof script.identifier === "string") {
        await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
          identifier: script.identifier,
        });
      }
    }
  }

  test("video plays with unmodified serve-sim and with old-server answers (inactive / no a=ssrc:)", async () => {
    await verifyPreview("passthrough");
    await verifyPreview("old-serve-sim");
    await verifyPreview("old-serve-emu");
  }, 120_000);
});
