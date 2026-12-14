import { answerAcceptsAudio } from "../../../@expo/hub-client/src/webrtc-audio";

import type { InputMode, WireEvent } from "./proxy";

declare global {
  interface Window {
    __hubE2E: { peers: RTCPeerConnection[]; errors: string[]; statsReads: number };
    __hubE2EResult?: {
      ok: boolean;
      cases: Array<{ name: string; durationMs: number }>;
      error?: string;
    };
  }
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function until<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<T> {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const value = await read();
    if (accept(value)) return value;
    await pause(100);
  }
  throw new Error(`Timed out: ${description}`);
}
let runId: string | undefined;
async function post(path: string, body: object = {}, headers: Record<string, string> = {}) {
  const response = await fetch("/_e2e/" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(runId ? { "x-hub-e2e-run": runId } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<{ runId?: string }>;
}
const state = async () =>
  (await (await fetch("/_e2e/state")).json()) as {
    mode: InputMode;
    controlConnections: number;
    events: WireEvent[];
    inputAttempts: Array<{ at: number; mode: InputMode; connection: number }>;
  };
const fixture = async () => await (await fetch("/_e2e/fixture")).text();
/** Match an exact event from this launch, excluding receipts from an earlier process. */
export function nativeFixtureEvent(log: string, event: string, after = 0): boolean {
  return log
    .slice(after)
    .split("\n")
    .some((line) => line.startsWith(event + "\t"));
}
/** Readiness notifications share the fixture log but are not typed input. */
export function nativeTextEdits(log: string): string {
  return log
    .split("\n")
    .filter((line) => line.startsWith("text\t"))
    .join("\n");
}
const refusal = () =>
  [...document.querySelectorAll('[data-testid="device-screen-frame"] [role="status"]')].some(
    (element) => element.textContent?.includes("Simulator input unavailable"),
  );
const video = () => document.querySelector("video");
const frames = () => video()?.getVideoPlaybackQuality().totalVideoFrames ?? 0;
async function advancingVideo() {
  await until(
    () => video(),
    (element) => !!element && element.videoWidth > 0,
    "dashboard video has decoded dimensions",
    30_000,
  );
  const before = frames();
  await until(frames, (count) => count > before + 3, "dashboard presents later video frames");
}
function screen() {
  const element = document.querySelector<HTMLElement>('[role="application"]');
  assert(element, "Production DeviceScreen is mounted");
  return element;
}
function key(code: string, value: string, shiftKey = false) {
  const target = screen();
  target.focus();
  if (shiftKey)
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ShiftLeft",
        key: "Shift",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  target.dispatchEvent(
    new KeyboardEvent("keydown", { code, key: value, shiftKey, bubbles: true, cancelable: true }),
  );
  target.dispatchEvent(
    new KeyboardEvent("keyup", { code, key: value, shiftKey, bubbles: true, cancelable: true }),
  );
  if (shiftKey)
    target.dispatchEvent(
      new KeyboardEvent("keyup", {
        code: "ShiftLeft",
        key: "Shift",
        shiftKey: false,
        bubbles: true,
        cancelable: true,
      }),
    );
}
function pointer(phase: "down" | "move" | "up", x: number, y: number, altKey = false) {
  const target = screen(),
    bounds = target.getBoundingClientRect();
  target.dispatchEvent(
    new PointerEvent("pointer" + phase, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: phase === "up" ? 0 : 1,
      altKey,
      bubbles: true,
      cancelable: true,
      clientX: bounds.left + bounds.width * x,
      clientY: bounds.top + bounds.height * y,
    }),
  );
}
function button(label: string) {
  const element = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert(element, `Dashboard ${label} control exists`);
  return element;
}
function activitySampleTime(): number | null {
  const activity = document.querySelector<HTMLElement>('[data-testid="activity-charts"]');
  const raw = activity?.getAttribute("data-sample-time");
  if (!raw || activity?.textContent?.match(/unavailable|Waiting for activity|paused/)) return null;
  if (activity?.querySelectorAll('svg[role="img"]').length !== 3) return null;
  const time = Number(raw);
  return Number.isFinite(time) ? time : null;
}

function latestControlConnection(events: readonly WireEvent[]): number {
  return Math.max(
    0,
    ...events.filter((event) => event.channel === "control").map((event) => event.connection),
  );
}

/** Require a new native sample from the replacement connection to reach the rendered charts. */
export async function waitForActivityRecovery(
  afterConnection = 0,
  previousSample: number | null = null,
  timeoutMs = 20_000,
) {
  await until(
    async () => {
      const { events } = await state();
      const rendered = activitySampleTime();
      return (
        rendered !== null &&
        rendered !== previousSample &&
        events.some(
          (subscription) =>
            subscription.channel === "control" &&
            subscription.connection > afterConnection &&
            subscription.path?.startsWith("/metrics") &&
            events.some(
              (reply) =>
                reply.connection === subscription.connection &&
                reply.subscriptionId === subscription.subscriptionId &&
                reply.sampleTime === rendered,
            ),
        )
      );
    },
    Boolean,
    "Activity renders a fresh native sample from the current control subscription",
    timeoutMs,
  );
}

/** Keep the movement baseline before the queued RAF and the native end wait. */
export async function runBlurScenario() {
  await post("launch", { keyboard: false });
  await until(fixture, (text) => text.includes("input-ready"), "native touch fixture ready");
  const before = (await fixture()).length;
  pointer("down", 0.5, 0.4);
  await until(
    fixture,
    (text) => text.slice(before).includes("touch-began"),
    "native drag begins before blur",
  );
  const moves = (await state()).events.filter(
    (event) => event.tag === 3 && event.type === "move",
  ).length;
  pointer("move", 0.5, 0.5);
  window.dispatchEvent(new Event("blur"));
  await until(
    fixture,
    (text) => text.slice(before).includes("touch-ended"),
    "native drag ends on blur",
  );
  const log = (await fixture()).slice(before);
  assert(log.includes("touch-began"), "Native app received the gesture");
  await pause(100);
  assert(
    (await state()).events.filter((event) => event.tag === 3 && event.type === "move").length ===
      moves,
    "Cancelled animation frame did not send later drag movement",
  );
  pointer("up", 0.5, 0.5);
}

/** Executes in the real browser, through production DOM handlers and native input.
 * Synthetic DOM events make the same cases runnable in the collaborative browser
 * and headless runner. OS focus/trusted-event delivery is a separate acceptance check.
 */
export async function runScenarios(mountDashboard: () => void, bootstrapKey = "") {
  const cases: Array<{ name: string; durationMs: number }> = [];
  async function check(name: string, run: () => Promise<void>) {
    const started = performance.now();
    await run();
    cases.push({ name, durationMs: Math.round(performance.now() - started) });
  }
  // Claim before mounting: rejected mirrored pages must not create extra device/control sockets.
  try {
    runId = (await post("start", {}, { "x-hub-e2e-bootstrap": bootstrapKey })).runId;
    assert(runId, "Proxy granted this runner ownership");
  } catch (error) {
    window.__hubE2EResult = { ok: false, cases, error: String(error) };
    document.getElementById("root")!.textContent = String(error);
    return;
  }
  try {
    mountDashboard();
    await check("Dashboard decodes advancing H264 frames", async () => {
      await advancingVideo();
      assert(
        document.body.textContent?.includes("E2E iPhone"),
        "Test device appears in real sidebar",
      );
      const peer = window.__hubE2E.peers.at(-1);
      assert(peer?.connectionState === "connected", "Actual WebRTC peer is connected");
      const report = await peer.getStats();
      const inbound = [...report.values()].find(
        (item) => item.type === "inbound-rtp" && item.kind === "video",
      );
      const codec = inbound?.codecId ? report.get(inbound.codecId) : undefined;
      assert(codec?.mimeType?.toLowerCase() === "video/h264", "Actual inbound codec is H264");
      // LLP 0032: the offer always has a recvonly audio m-line, after the video m-line.
      const offer = peer.localDescription?.sdp ?? "";
      const videoAt = offer.indexOf("m=video");
      const audioAt = offer.indexOf("m=audio");
      assert(videoAt >= 0 && audioAt > videoAt, "WebRTC offer places m=video before m=audio");
      assert(video()?.muted === true, "Video element stays muted");
      const audioControls = () =>
        document.querySelector<HTMLElement>('[data-testid="device-audio-controls"]');
      if (answerAcceptsAudio(peer.remoteDescription?.sdp)) {
        // The control waits for audio RTP, then starts muted.
        const controls = await until(
          audioControls,
          (element) => element !== null,
          "Audio control appears while serve-sim sends audio",
        );
        assert(controls?.dataset.audioMuted === "true", "The audio control starts muted");
      } else {
        assert(audioControls() === null, "No audio control while serve-sim sends no audio");
      }
    });
    await check("Visibility handler resumes paused video on the same peer", async () => {
      const element = video();
      const peer = window.__hubE2E.peers.at(-1);
      assert(element && peer?.connectionState === "connected", "Live video is mounted");
      element.pause();
      assert(element.paused, "The actual video element pauses");
      document.dispatchEvent(new Event("visibilitychange"));
      await until(
        () => element.paused,
        (paused) => !paused,
        "Foreground video resumes",
      );
      await advancingVideo();
      assert(window.__hubE2E.peers.at(-1) === peer, "Resume preserves the healthy peer");
    });
    await check("Keyboard reaches native UIKit through DeviceScreen", async () => {
      await until(
        state,
        (value) => value.events.some((event) => event.channel === "input" && event.tag === 14),
        "separate input connection is admitted",
      );
      await until(
        fixture,
        (text) => nativeFixtureEvent(text, "keyboard-ready"),
        "native fixture field ready",
      );
      await until(
        fixture,
        (text) => nativeFixtureEvent(text, "software-keyboard-ready"),
        "UIKit confirms software keyboard appeared after hardware keyboard disconnect",
      );
      key("KeyH", "h");
      key("KeyU", "u");
      key("KeyB", "b");
      await until(
        fixture,
        (text) => /text\t\d+\thub\n/.test(text),
        "native field contains exact hub text",
      );
      key("Digit1", "!", true);
      await until(
        fixture,
        (text) => /text\t\d+\thub!\n/.test(text),
        "native field receives shifted punctuation",
      );
    });
    await check(
      "Refusal stays visible through unadmitted OPEN; admission recovers input",
      async () => {
        const healthyPeer = window.__hubE2E.peers.at(-1);
        await post("input", { mode: "refuse" });
        await until(refusal, Boolean, "persistent input refusal is announced", 25_000);
        const before = nativeTextEdits(await fixture());
        const transition = Date.now();
        await post("input", { mode: "delay-refuse" });
        await until(
          state,
          (value) =>
            value.inputAttempts.some(
              (item) => item.mode === "delay-refuse" && item.at >= transition,
            ),
          "retry handshake completes before delayed refusal",
        );
        key("KeyX", "x");
        await pause(1_200);
        assert(refusal(), "OPEN did not clear refusal after one second");
        assert(
          !(await state()).events.some(
            (event) => event.channel === "input" && event.mode === "delay-refuse",
          ),
          "No input flushed before server admission",
        );
        await advancingVideo();
        assert(
          window.__hubE2E.peers.at(-1) === healthyPeer,
          "Input refusal preserves the healthy peer",
        );
        await pause(1_600); // The queued x expires before later recovery.
        await post("input", { mode: "normal" });
        await until(refusal, (value) => !value, "native admission clears refusal");
        assert(
          nativeTextEdits(await fixture()) === before,
          "Expired unadmitted key was not replayed into native app",
        );
        key("KeyY", "y");
        await until(
          fixture,
          (text) => /text\t\d+\thub!y\n/.test(text),
          "native input works after admission",
        );
      },
    );
    await check("Blur ends a live native drag and cancels queued movement", runBlurScenario);
    await check(
      "Dashboard controls and reconnecting subscriptions share the control pool",
      async () => {
        const before = await state();
        const themeBefore = button("Theme").getAttribute("aria-checked");
        button("Theme").click();
        await until(
          () => button("Theme").getAttribute("aria-checked"),
          (value) => value !== themeBefore,
          "pooled theme action succeeds",
        );
        await until(
          state,
          (value) => {
            const request = value.events.findLast(
              (event) =>
                event.option === "appearance" &&
                event.sequence > (before.events.at(-1)?.sequence ?? 0),
            );
            return (
              !!request &&
              value.events.some(
                (event) =>
                  event.connection === request.connection &&
                  event.requestId === request.requestId &&
                  event.ok === true,
              )
            );
          },
          "native appearance write is acknowledged by server",
        );
        assert(
          (await state()).controlConnections === before.controlConnections,
          "Theme action uses existing control connection",
        );
        const paths = new Set(
          before.events.filter((event) => event.channel === "control").map((event) => event.path),
        );
        assert(
          [...paths].some((path) => path?.startsWith("/metrics")),
          "Real dashboard subscribes to metrics",
        );
        await waitForActivityRecovery();
        const previousSample = activitySampleTime();
        await post("control-drop");
        await until(
          state,
          (value) => value.controlConnections === before.controlConnections + 1,
          "control reconnect",
        );
        await waitForActivityRecovery(latestControlConnection(before.events), previousSample);
        await advancingVideo();
      },
    );
    await check("A silent OPEN control channel heals dashboard subscriptions", async () => {
      const before = await state();
      const lastConnection = latestControlConnection(before.events);
      const previousSample = activitySampleTime();
      await post("control-stall");
      await until(
        state,
        (value) => value.controlConnections === before.controlConnections + 1,
        "health probe retires the silent OPEN channel",
        20_000,
      );
      await waitForActivityRecovery(lastConnection, previousSample);
      await advancingVideo();
    });
    await check(
      "Backend restart restores video and native input through the dashboard",
      async () => {
        const previous = window.__hubE2E.peers.at(-1);
        const restartedAt = Date.now();
        await post("restart");
        await until(
          () => window.__hubE2E.peers.at(-1),
          (peer) => !!peer && peer !== previous && peer.connectionState === "connected",
          "replacement WebRTC peer connects after real backend restart",
          45_000,
        );
        await advancingVideo();
        await until(
          state,
          (value) =>
            value.events.some(
              (event) => event.channel === "input" && event.tag === 14 && event.at >= restartedAt,
            ),
          "replacement input socket is admitted",
        );
        const beforeLaunch = (await fixture()).length;
        await post("launch", { keyboard: true });
        await until(
          fixture,
          (text) => nativeFixtureEvent(text, "software-keyboard-ready", beforeLaunch),
          "UIKit confirms the relaunched fixture keyboard is ready",
        );
        key("KeyZ", "z");
        await until(
          fixture,
          (text) => /text\t\d+\tz\n/.test(text.slice(beforeLaunch)),
          "new native field receives input after restart",
        );
      },
    );
    assert(
      window.__hubE2E.errors.length === 0,
      `Browser errors: ${window.__hubE2E.errors.join("; ")}`,
    );
    window.__hubE2EResult = { ok: true, cases };
  } catch (error) {
    window.__hubE2EResult = {
      ok: false,
      cases,
      error: String(error instanceof Error ? error.stack : error),
    };
  } finally {
    // Retire any held keys or gestures even when a native assertion fails.
    window.dispatchEvent(new Event("blur"));
  }
  await post("result", window.__hubE2EResult);
  return window.__hubE2EResult;
}
