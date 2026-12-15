/**
 * LLP 0032 browser playback E2E in real Chrome, with the autoplay rule that needs a gesture:
 * the controls appear only after audio RTP arrives, start muted with no path to the speakers,
 * show the "playing sound" sign after a click elsewhere, unmute from a real click on the
 * button, play again without a click when the browser suspends or closes the context, remember
 * the volume but not the unmute, keep the unmute across a restart, keep each tone of a stereo
 * sender on its own channel, and stay hidden when the answer accepts audio but no audio arrives.
 *
 *   bun run --filter expo-device-hub test:e2e:audio-playback
 *
 * It needs Chrome (set HUB_E2E_BROWSER when it is not at the default macOS path) and no device.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { answerAcceptsAudio } from "../../../@expo/hub-client/src/webrtc-audio";
import { openBrowser } from "./browser-driver";

type Browser = Awaited<ReturnType<typeof openBrowser>>;
type ControlsState = {
  muted: string;
  playing: string;
  volume: string;
  stored: string | null;
  context: string | null;
  speakers: number;
  gain: number | null;
  videoMuted: boolean | null;
  touches: number;
} | null;

const READ_CONTROLS = `(() => {
  const controls = document.querySelector('[data-testid="device-audio-controls"]');
  if (!controls) return null;
  const probe = window.__audioE2E;
  const gain = probe.gains.at(-1);
  return {
    muted: controls.dataset.audioMuted,
    playing: controls.dataset.audioPlaying,
    volume: controls.querySelector('input[type="range"]').value,
    stored: localStorage.getItem("expo-device-hub:audio-volume"),
    context: probe.contexts.at(-1)?.state ?? null,
    speakers: probe.speakerConnections - probe.speakerDisconnections,
    gain: gain ? gain.gain.value : null,
    videoMuted: document.querySelector("video")?.muted ?? null,
    touches: probe.touches,
  };
})()`;

const SET_VOLUME = (value: number) => `(() => {
  const slider = document.querySelector('[data-testid="device-audio-volume-slider"]');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setValue.call(slider, "${value}");
  slider.dispatchEvent(new Event("input", { bubbles: true }));
})()`;

const MUTE_BUTTON_CENTER = `(() => {
  const rect = document.querySelector('[data-testid="device-audio-mute-button"]').getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
})()`;

/** The sender's tone on each channel, left then right, as in audio-playback-page.tsx. */
const CHANNEL_TONES_HZ = [440, 1000];

/**
 * Splits the newest gain node's output, the sound that goes to the speakers, into its 2
 * channels, and reads the level of each sender tone in each channel, in dB.
 */
const READ_CHANNEL_TONES = `(async () => {
  const gain = window.__audioE2E.gains.at(-1);
  const ctx = gain.context;
  const splitter = ctx.createChannelSplitter(2);
  gain.connect(splitter);
  const analysers = [0, 1].map((channel) => {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0;
    splitter.connect(analyser, channel);
    return analyser;
  });
  await new Promise((done) => setTimeout(done, 600));
  const levels = analysers.map((analyser) => {
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    const at = (hz) => {
      const bin = Math.round((hz * analyser.fftSize) / ctx.sampleRate);
      return Math.round(Math.max(bins[bin - 1], bins[bin], bins[bin + 1]));
    };
    return ${JSON.stringify(CHANNEL_TONES_HZ)}.map(at);
  });
  gain.disconnect(splitter);
  return { channelCount: gain.channelCount, levels };
})()`;

/** How far below its own tone the other channel's tone must be in each channel. */
const CHANNEL_SEPARATION_DB = 30;

function check(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (!condition)
    throw new Error(`${message}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
}

async function waitFor<T>(
  browser: Browser,
  expression: string,
  done: (value: T) => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await browser.evaluate<T>(expression);
  while (!done(value)) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}: ${JSON.stringify(value)}`);
    await pause(100);
    value = await browser.evaluate<T>(expression);
  }
  return value;
}

/** Loads `url` and waits until the new page runs: Page.navigate does not wait for it. */
async function load(browser: Browser, url: string, mode: string) {
  const previous = await browser.evaluate<string | null>("window.__audioE2E?.loadId ?? null");
  await browser.navigate(url);
  await waitFor<{ loadId: string; mode: string } | null>(
    browser,
    "window.__audioE2E ? { loadId: window.__audioE2E.loadId, mode: window.__audioE2E.mode } : null",
    (page) => page !== null && page.loadId !== previous && page.mode === mode,
    `load ${url}`,
  );
}

async function clickMute(browser: Browser) {
  const { x, y } = await browser.evaluate<{ x: number; y: number }>(MUTE_BUTTON_CENTER);
  await browser.click(x, y);
}

export async function runPlaybackChecks(
  browser: Browser,
  pageUrl: string,
  log: (step: string) => void,
) {
  const visible = (state: ControlsState) => state !== null;

  let state = await waitFor<ControlsState>(browser, READ_CONTROLS, visible, "controls appear");
  check(state!.muted === "true", "A new preview starts muted", state);
  check(state!.speakers === 0, "Muted audio has no path to the speakers", state);
  check(
    state!.context !== "running",
    "Before any gesture the browser keeps audio suspended",
    state,
  );
  log(`controls appeared muted; context ${state!.context}`);

  // Any click on the page wakes the level meter; the speakers stay disconnected.
  await browser.click(700, 600);
  state = await waitFor<ControlsState>(
    browser,
    READ_CONTROLS,
    (next) => next?.playing === "true",
    "playing-sound sign while muted",
  );
  check(state!.muted === "true" && state!.speakers === 0, "The sign plays no sound", state);
  log("playing-sound sign shown while muted, no speaker connection");

  await clickMute(browser);
  state = await waitFor<ControlsState>(
    browser,
    READ_CONTROLS,
    // resume() settles after the muted state flips.
    (next) => next?.muted === "false" && next.context === "running",
    "unmute runs the audio context",
  );
  check(state!.speakers === 1, "Unmute connects the gain node to the speakers once", state);
  check(state!.gain === 1, "Unmute plays at the default volume", state);
  check(state!.playing === "false", "No playing sign while unmuted", state);
  check(state!.videoMuted === true, "The video element stays muted", state);
  check(state!.touches === 0, "A click on the controls sends no touch to the device", state);
  log("unmuted by a real click: speakers connected, context running");

  await browser.evaluate(SET_VOLUME(0.3));
  state = await waitFor<ControlsState>(
    browser,
    READ_CONTROLS,
    (next) => next?.volume === "0.3",
    "volume",
  );
  check(Math.abs((state!.gain ?? 0) - 0.3) < 1e-6, "The slider sets the gain", state);
  check(state!.stored === "0.3", "The volume is remembered", state);

  // The browser stops the context while unmuted: it plays again without a click.
  const contexts = await browser.evaluate<number>("window.__audioE2E.contexts.length");
  for (const stop of ["suspend", "close"]) {
    await browser.evaluate(`window.__audioE2E.contexts.at(-1).${stop}()`);
    state = await waitFor<ControlsState>(
      browser,
      READ_CONTROLS,
      (next) => next?.muted === "false" && next.context === "running",
      `resume after ${stop}`,
    );
    check(Math.abs((state!.gain ?? 0) - 0.3) < 1e-6, `The volume stays after ${stop}`, state);
  }
  const replaced = await browser.evaluate<number>("window.__audioE2E.contexts.length");
  check(replaced === contexts + 1, "A closed context is replaced once", { contexts, replaced });
  // The closed context's speaker connection still counts here, but it ended with the context.
  check(state!.speakers === 2, "The new context is connected to the speakers once", state);
  await browser.evaluate("void window.__audioE2E.speakerDisconnections++");
  log("a suspended context resumed and a closed one was replaced, both without a click");

  // A restart the viewer did not ask for (an ICE retry) gives a new track: it plays unmuted.
  const beforeRestart = await browser.evaluate<number>("window.__audioE2E.contexts.length");
  await browser.evaluate("window.__audioE2E.restart()");
  state = await waitFor<ControlsState>(
    browser,
    `(() => window.__audioE2E.contexts.length > ${beforeRestart} ? ${READ_CONTROLS} : null)()`,
    (next) => next?.muted === "false" && next.context === "running",
    "unmuted after a restart",
  );
  check(Math.abs((state!.gain ?? 0) - 0.3) < 1e-6, "The volume stays after a restart", state);
  // As above, the old context's connection ended when the restart closed it.
  check(state!.speakers === 2, "The restart's context is connected to the speakers once", state);
  await browser.evaluate("void window.__audioE2E.speakerDisconnections++");
  log("restart: the new track plays unmuted, without a click");

  // @ref LLP 0032#negotiation — each tone arrives on its own channel
  const tones = await browser.evaluate<{ channelCount: number; levels: number[][] }>(
    READ_CHANNEL_TONES,
  );
  check(tones.channelCount === 2, "The gain node has 2 channels", tones);
  const [[leftOwn, leftOther], [rightOther, rightOwn]] = tones.levels as [
    [number, number],
    [number, number],
  ];
  check(
    leftOwn - leftOther >= CHANNEL_SEPARATION_DB && rightOwn - rightOther >= CHANNEL_SEPARATION_DB,
    `Each tone stays on its own channel, ${CHANNEL_SEPARATION_DB} dB above the other tone`,
    tones,
  );
  log(`stereo: left ${leftOwn}/${leftOther} dB, right ${rightOwn}/${rightOther} dB (own/other)`);

  await clickMute(browser);
  state = await waitFor<ControlsState>(
    browser,
    READ_CONTROLS,
    (next) => next?.muted === "true",
    "mute",
  );
  check(state!.speakers === 0 && state!.gain === 0, "Mute disconnects the speakers", state);
  log("volume 30% stored; mute disconnected the speakers");

  // Unmute, then reload: the new page starts muted with the remembered volume.
  await clickMute(browser);
  await waitFor<ControlsState>(browser, READ_CONTROLS, (next) => next?.muted === "false", "unmute");
  await load(browser, pageUrl, "tone");
  state = await waitFor<ControlsState>(browser, READ_CONTROLS, visible, "controls after reload");
  check(state!.muted === "true" && state!.speakers === 0, "A reload starts muted", state);
  check(state!.volume === "0.3", "A reload restores the volume", state);
  log("reload: muted, volume 30%");

  const errors = await browser.evaluate<string[]>("window.__audioE2E.errors");
  check(errors.length === 0, "No page errors", errors);
}

export async function runNoRtpCheck(
  browser: Browser,
  pageUrl: string,
  log: (step: string) => void,
) {
  await load(browser, `${pageUrl}?mode=no-rtp`, "no-rtp");
  const answer = await waitFor<string>(
    browser,
    "window.__audioE2E.answer",
    (sdp) => sdp.length > 0,
    "no-rtp answer",
  );
  check(answerAcceptsAudio(answer), "The no-rtp answer accepts audio (sendonly with an SSRC)");
  // The peer connected: video from the same answer decodes.
  await waitFor<number>(
    browser,
    "window.__audioE2E.framesDecoded",
    (frames) => frames > 0,
    "no-rtp video",
  );
  await pause(4_000);
  const state = await browser.evaluate<ControlsState>(READ_CONTROLS);
  check(state === null, "No control without audio RTP", state);
  const errors = await browser.evaluate<string[]>("window.__audioE2E.errors");
  check(errors.length === 0, "No page errors", errors);
  log("answer accepted audio but no RTP arrived: no control");
}

/**
 * Serves the viewer page and the sender page, and relays one offer at a time from the viewer
 * to the sender and the answer back.
 */
function startRelayServer(assets: string) {
  let queuedOffer: string | null = null;
  let senderWaiting: ((offer: string) => void) | null = null;
  let viewerWaiting: ((answer: string) => void) | null = null;
  const html =
    '<!doctype html><body style="margin:0"><div id="root"></div><script type="module" src="/audio-playback-page.js"></script></body>';
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/audio-playback-page.js")
        return new Response(Bun.file(join(assets, "audio-playback-page.js")), {
          headers: { "content-type": "text/javascript" },
        });
      if (path === "/signal/offer") {
        const offer = await request.text();
        const answer = new Promise<string>((done) => (viewerWaiting = done));
        if (senderWaiting) senderWaiting(offer);
        else queuedOffer = offer;
        senderWaiting = null;
        return new Response(await answer, { headers: { "content-type": "application/json" } });
      }
      if (path === "/signal/next") {
        if (queuedOffer) {
          const offer = queuedOffer;
          queuedOffer = null;
          return new Response(offer);
        }
        let waiter: ((offer: string) => void) | null = null;
        const offer = await Promise.race([
          new Promise<string>((done) => (senderWaiting = waiter = done)),
          pause(30_000).then(() => null),
        ]);
        // After a timeout, the next offer waits in the queue for the sender's next poll.
        if (senderWaiting === waiter) senderWaiting = null;
        return offer ? new Response(offer) : new Response(null, { status: 204 });
      }
      if (path === "/signal/answer") {
        viewerWaiting?.(await request.text());
        viewerWaiting = null;
        return new Response(null, { status: 204 });
      }
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
}

if (import.meta.main) {
  const artifacts = await mkdtemp(join(tmpdir(), "hub-audio-playback-e2e-"));
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "audio-playback-page.tsx")],
    outdir: artifacts,
    target: "browser",
    format: "esm",
    naming: "[name].[ext]",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));

  const server = startRelayServer(artifacts);
  const pageUrl = `http://127.0.0.1:${server.port}/`;
  let browser: Browser | undefined;
  let failed = false;
  try {
    browser = await openBrowser(pageUrl, artifacts, {
      requireUserGesture: true,
      extraArgs: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
    });
    // Another origin, so the sender's media capture does not lift the viewer's autoplay rule.
    await browser.openTab(`http://localhost:${server.port}/sender`);
    const log = (step: string) => console.log(`ok: ${step}`);
    await runPlaybackChecks(browser, pageUrl, log);
    await writeFile(
      join(artifacts, "controls.png"),
      Buffer.from(await browser.screenshot(), "base64"),
    );
    await runNoRtpCheck(browser, pageUrl, log);
  } catch (error) {
    failed = true;
    console.error(String(error));
  } finally {
    await browser?.close();
    await server.stop(true);
  }
  console.log(`E2E evidence: ${artifacts}`);
  process.exit(failed ? 1 : 0);
}
