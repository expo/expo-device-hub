import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROME, startTestBrowser } from "./browser-e2e";
import { SERVE_SIM_CLI } from "./e2e-helpers";
import { e2eDevice, requireE2E } from "./e2e-preconditions";
import { freePortAsync, pollUntil } from "./helpers";
import { RESUME_TIMEOUT_MS } from "../client/simulator/audio-playback";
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
    window.__AUDIO_MODE__ = ${JSON.stringify(mode)};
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
      await cdp.evaluate<void>("delete window.__AUDIO_MODE__"); // a retry's old page must not match
      await cdp.send("Page.navigate", { url: `${baseUrl}/?device=${encodeURIComponent(udid!)}` });
      const videoReady = await pollUntil(
        () =>
          cdp
            .evaluate<boolean>(`(() => {
            // The mode marker proves this is the new document, not the last mode's playing page.
            const video = window.__AUDIO_MODE__ === ${JSON.stringify(mode)} && document.querySelector("video");
            return Boolean(video && video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2);
          })()`)
            .catch(() => false), // an evaluate that meets a document being replaced fails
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
      expect(accepted!.offerSdp.slice(audioIdx).split("\nm=")[0]).toContain("a=recvonly");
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
    // passthrough: proves unmodified serve-sim on this branch answers without audio and plays video.
    await verifyPreview("passthrough");
    // old-serve-sim: proves a=inactive audio m-line keeps video playing and audio controls hidden even after I2.
    await verifyPreview("old-serve-sim");
    // old-serve-emu: proves a=sendonly without a=ssrc: keeps video playing and audio controls hidden.
    await verifyPreview("old-serve-emu");
  }, 120_000);

  let loopbackRun = 0;
  test("shipped Preact bundle handles real Chrome loopback WebRTC audio RTP end-to-end", async () => {
    const raw = browser!.cdp;
    const run = ++loopbackRun;
    // A timed-out attempt may still run during the retry: its next CDP call or wait stops it.
    const live = () => {
      if (run !== loopbackRun) throw new Error("superseded by a retry");
    };
    const cdp = {
      send: (...args: Parameters<typeof raw.send>) => (live(), raw.send(...args)),
      evaluate: <T>(expr: string, session?: string) => (live(), raw.evaluate<T>(expr, session)),
    };
    const targetId = (await cdp.send("Target.createTarget", { url: "about:blank" }))
      .targetId as string;
    const senderSession = (await cdp.send("Target.attachToTarget", { targetId, flatten: true }))
      .sessionId as string;
    await cdp.send("Page.bringToFront");

    // An evaluate that meets a document being replaced fails: poll again. cdp throws on a retry first.
    const waitExpr = (expr: string, ms = 20_000) =>
      pollUntil(() => cdp.evaluate<boolean>(expr).catch(() => false), ms, 200);
    // On failure, print the control's state: CI keeps only the log.
    const expectUi = async (expr: string, ms?: number) => {
      const ok = await waitExpr(expr, ms);
      const state = `JSON.stringify({ html: document.querySelector('[data-testid="audio-controls"]')?.outerHTML ?? null, stored: localStorage.getItem("serve-sim:audio-volume"), video: document.querySelector("video")?.videoWidth, pcs: (window.__PCS__ ?? []).map((p) => [p.connectionState, p.iceConnectionState, p.getReceivers().map((r) => r.track.kind + ":" + r.track.muted)]) })`;
      expect(ok, ok ? "" : await cdp.evaluate<string>(state)).toBe(true);
    };
    const offerHook = `(() => {
      const Peer = window.RTCPeerConnection;
      window.__PCS__ = [];
      window.RTCPeerConnection = class extends Peer {
        constructor(...args) { super(...args); window.__PCS__.push(this); }
      };
      const createGain = AudioContext.prototype.createGain;
      window.__GAINS__ = [];
      AudioContext.prototype.createGain = function (...args) {
        const gain = createGain.apply(this, args);
        window.__GAINS__.push(gain);
        return gain;
      };
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (!url.includes("/webrtc/offer")) return orig(input, init);
        const sdp = JSON.parse(String(init?.body ?? "{}")).sdp ?? "";
        const answerSdp = await new Promise((resolve) => { window.__PENDING_OFFER__ = { sdp, resolve }; });
        return new Response(JSON.stringify({ type: "answer", sdp: answerSdp }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      };
    })();`;

    // "no-ssrc": old serve-emu answer while RTP flows. "no-rtp": accepted audio, capture never starts.
    const connectLoopback = async (answer: "audio" | "no-ssrc" | "no-rtp" = "audio") => {
      await cdp.evaluate<void>("window.__OLD_DOC__ = true"); // so a retry offer of the old page never counts
      await cdp.send("Page.navigate", { url: `${baseUrl}/?device=${encodeURIComponent(udid!)}` });
      const fresh = "!window.__OLD_DOC__ && Boolean(window.__PENDING_OFFER__?.sdp)";
      expect(await waitExpr(fresh), "no /webrtc/offer").toBe(true);
      const offerSdp = await cdp.evaluate<string>("window.__PENDING_OFFER__.sdp");
      const reply = await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(async () => {
            window.__TX__?.close(); window.__TX_CTX__?.close(); clearInterval(window.__TX_DRAW__);
            const tx = (window.__TX__ = new RTCPeerConnection());
            await tx.setRemoteDescription({ type: "offer", sdp: ${JSON.stringify(offerSdp)} });
            const c = Object.assign(document.createElement("canvas"), { width: 64, height: 64 });
            const ctx2d = c.getContext("2d");
            const vStream = c.captureStream(15);
            let t = 0;
            const draw = () => { ctx2d.fillStyle = t++ % 2 ? "#22c55e" : "#16a34a"; ctx2d.fillRect(0, 0, 64, 64); };
            draw(); window.__TX_DRAW__ = setInterval(draw, 100);
            tx.addTrack(vStream.getVideoTracks()[0]);
            const ctx = (window.__TX_CTX__ = new AudioContext()); await ctx.resume();
            // 440 Hz on the left, 880 Hz on the right.
            const dest = ctx.createMediaStreamDestination();
            const merger = ctx.createChannelMerger(2);
            [440, 880].forEach((hz, side) => {
              const osc = ctx.createOscillator(); osc.frequency.value = hz;
              osc.connect(merger, 0, side); osc.start();
            });
            merger.connect(dest);
            tx.addTrack(dest.stream.getAudioTracks()[0]);
            await tx.setLocalDescription(await tx.createAnswer());
            if (${JSON.stringify(answer === "no-rtp")}) {
              const sender = tx.getSenders().find((s) => s.track?.kind === "audio");
              const params = sender.getParameters();
              for (const e of params.encodings) e.active = false;
              await sender.setParameters(params);
            }
            await new Promise((r) => {
              if (tx.iceGatheringState === "complete") return r();
              const timer = setTimeout(r, 1500);
              tx.addEventListener("icegatheringstatechange", () => { if (tx.iceGatheringState === "complete") { clearTimeout(timer); r(); } });
            });
            // Answer as a server that encodes stereo does (LLP 0032 Negotiation 7).
            const lines = tx.localDescription.sdp.split("\\r\\n");
            const opus = lines.find((l) => /^a=rtpmap:\\d+ opus\\/48000\\/2$/i.test(l))?.split(/[: ]/)[1];
            let sdp = lines.map((l) => (opus && l.startsWith("a=fmtp:" + opus + " ") ? l + ";stereo=1;sprop-stereo=1" : l)).join("\\r\\n");
            if (${JSON.stringify(answer === "no-ssrc")}) {
              let inAudio = false;
              sdp = sdp.split(/\\r?\\n/).filter((l) => {
                if (l.startsWith("m=")) inAudio = l.startsWith("m=audio ");
                return !(inAudio && (l.startsWith("a=ssrc:") || l.startsWith("a=ssrc-group:") || l.startsWith("a=msid:")));
              }).join("\\r\\n");
            }
            return sdp;
          })()`,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
        },
        senderSession,
      );
      if (reply.exceptionDetails) throw new Error(JSON.stringify(reply.exceptionDetails));
      const answerSdp = (reply.result as { value: string }).value;
      await cdp.evaluate<void>(
        `(() => { const p = window.__PENDING_OFFER__; window.__PENDING_OFFER__ = null; p.resolve(${JSON.stringify(answerSdp)}); })()`,
      );
    };

    const script = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: offerHook });
    try {
      // Positive path: real Opus RTP + a=ssrc: + native unmute with zero user gesture on viewer tab.
      await connectLoopback();
      await expectUi(
        `Boolean(document.querySelector('[data-testid="audio-controls"]') && document.querySelector('[data-testid="audio-playing-indicator"]'))`,
      );

      const beforeClick = await cdp.evaluate<{
        userActivation: boolean;
        placement: string | null;
        overlapsVideo: boolean;
        pressed: string | null;
        videoMuted: boolean;
      }>(`(() => {
        const controls = document.querySelector('[data-testid="audio-controls"]');
        const btn = document.querySelector('[data-testid="audio-mute-button"]');
        const video = document.querySelector("video");
        const c = controls.getBoundingClientRect(), v = video.getBoundingClientRect();
        return {
          userActivation: Boolean(navigator.userActivation?.hasBeenActive),
          placement: controls.getAttribute("data-audio-placement"),
          overlapsVideo: !(c.right <= v.left || c.left >= v.right || c.bottom <= v.top || c.top >= v.bottom),
          pressed: btn.getAttribute("aria-pressed"),
          videoMuted: Boolean(video.muted),
        };
      })()`);
      expect(beforeClick).toMatchObject({
        userActivation: false,
        placement: "actions-row",
        overlapsVideo: false,
        pressed: "false",
        videoMuted: true,
      });

      // Real browser mouse click to unmute (exercises Chrome autoplay gesture policy) + Preact input slider.
      // Measured per click: the "playing sound" bars come and go, and the row can rewrap.
      const clickMute = async () => {
        const { x, y } = await cdp.evaluate<{ x: number; y: number }>(`(() => {
          const b = document.querySelector('[data-testid="audio-mute-button"]').getBoundingClientRect();
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"] as const) {
          await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        }
      };
      await clickMute();
      await cdp.evaluate<void>(`(() => {
        const s = document.querySelector('[data-testid="audio-volume-slider"]');
        // A retry starts with 0.6 stored; remove it so only this input can store it.
        localStorage.removeItem("serve-sim:audio-volume");
        s.value = "60"; s.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await expectUi(
        `Boolean(document.querySelector('[data-testid="audio-mute-button"]')?.getAttribute("aria-pressed") === "true" && !document.querySelector('[data-testid="audio-playing-indicator"]') && localStorage.getItem("serve-sim:audio-volume") === "0.6")`,
        5_000,
      );
      // Stereo: after the browser's decoder and the controller's gain, each tone stays on its side.
      const stereoLevels = `(() => {
        if (!window.__STEREO__) {
          const gain = window.__GAINS__.at(-1), ctx = gain.context;
          const split = ctx.createChannelSplitter(2);
          const sides = [0, 1].map((i) => {
            const a = ctx.createAnalyser(); a.fftSize = 4096; split.connect(a, i); return a;
          });
          gain.connect(split);
          window.__STEREO__ = { sides, rate: ctx.sampleRate };
        }
        const { sides, rate } = window.__STEREO__;
        return sides.map((a) => {
          const bins = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(bins);
          const dB = (hz) => { const c = Math.round((hz * a.fftSize) / rate); return Math.max(-200, ...bins.slice(c - 2, c + 3)); };
          return [dB(440), dB(880)].map(Math.round);
        });
      })()`;
      let levels: number[][] = [];
      const separated = await pollUntil(
        async () => {
          levels = await cdp.evaluate<number[][]>(stereoLevels);
          const [[left440, left880], [right440, right880]] = levels as [number[], number[]];
          // Each tone is clearly present on its side, and 20 dB above the other side's tone.
          const heard = left440! > -60 && right880! > -60;
          return heard && left440! - left880! > 20 && right880! - right440! > 20;
        },
        5_000,
        200,
      );
      expect(
        separated,
        `[[left 440, left 880], [right 440, right 880]] dB: ${JSON.stringify(levels)}`,
      ).toBe(true);

      // Mask both stats signals (sync sources and audio inbound-rtp levels), so after the re-mute
      // the indicator can only come from decoded Opus PCM: muted <audio> sink -> AnalyserNode.
      await cdp.evaluate<void>(`(() => {
        RTCRtpReceiver.prototype.getSynchronizationSources = () => [];
        const getStats = RTCPeerConnection.prototype.getStats;
        RTCPeerConnection.prototype.getStats = async function (...args) {
          const out = new Map();
          (await getStats.apply(this, args)).forEach((v, k) => out.set(k, v.type === "inbound-rtp" && v.kind === "audio" ? { ...v, audioLevel: 0, totalAudioEnergy: 0, totalSamplesDuration: 0 } : v));
          return out;
        };
      })()`);
      // Past the resume timeout and a stats tick: still unmuted, <video> still muted.
      await Bun.sleep(RESUME_TIMEOUT_MS + 250);
      expect(
        await cdp.evaluate<boolean>(
          `Boolean(document.querySelector('[data-testid="audio-mute-button"]')?.getAttribute("aria-pressed") === "true" && document.querySelector("video")?.muted === true)`,
        ),
      ).toBe(true);
      await clickMute();
      await expectUi(
        `Boolean(document.querySelector('[data-testid="audio-mute-button"]')?.getAttribute("aria-pressed") === "false" && document.querySelector('[data-testid="audio-playing-indicator"]'))`,
        5_000,
      );

      // Reload remembers volume (60%) but restarts muted.
      await connectLoopback();
      await expectUi(
        `Boolean(document.querySelector('[data-testid="audio-mute-button"]')?.getAttribute("aria-pressed") === "false" && document.querySelector('[data-testid="audio-volume-slider"]')?.value === "60")`,
      );

      // Each negative case reads the viewer's own receiver, so it fails if the wrong gate hid it.
      const viewerAudio = `(async () => {
        const pc = window.__PCS__.at(-1);
        const track = pc.getReceivers().find((r) => r.track.kind === "audio")?.track;
        let packets = 0;
        for (const s of (await pc.getStats()).values())
          if (s.type === "inbound-rtp" && s.kind === "audio") packets = s.packetsReceived;
        return { muted: track?.muted ?? null, packets,
          controls: Boolean(document.querySelector('[data-testid="audio-controls"]')) };
      })()`;
      for (const [answer, expected] of [
        ["no-ssrc", { muted: false, controls: false }],
        ["no-rtp", { muted: true, packets: 0, controls: false }],
      ] as const) {
        await connectLoopback(answer);
        expect(await waitExpr(`Boolean(document.querySelector("video")?.videoWidth > 0)`)).toBe(
          true,
        );
        await Bun.sleep(1_500);
        const seen = await cdp.evaluate<{ muted: boolean; packets: number; controls: boolean }>(
          viewerAudio,
        );
        expect(seen, answer).toMatchObject(expected);
        if (answer === "no-ssrc") expect(seen.packets).toBeGreaterThan(0);
      }
    } finally {
      if (typeof script.identifier === "string") {
        await raw
          .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script.identifier })
          .catch(() => {});
      }
      await raw.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }, 90_000);
});
