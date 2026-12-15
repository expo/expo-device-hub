import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

// Bootstrap DOM globals before loading react-dom so ChangeEventPlugin detects input/change support.
const initialDom = new Window();
Object.assign(globalThis, {
  window: initialDom,
  document: initialDom.document,
  localStorage: initialDom.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  constructor(readonly kind: "audio" | "video") {
    super();
  }
}
class FakeMediaStream extends EventTarget {
  constructor(private readonly tracks: FakeTrack[] = []) {
    super();
  }
  getAudioTracks = () => this.tracks.filter((t) => t.kind === "audio");
}
class FakeAudioNode {
  // A GainNode's defaults in browsers.
  channelCount = 2;
  channelCountMode: ChannelCountMode = "max";
  channelInterpretation: ChannelInterpretation = "speakers";
  connections = new Set<unknown>();
  disconnectCalls = 0;
  connect(dest: unknown) {
    this.connections.add(dest);
    return dest;
  }
  disconnect(dest?: unknown) {
    this.disconnectCalls += 1;
    if (dest !== undefined) this.connections.delete(dest);
    else this.connections.clear();
  }
}
class FakeGainNode extends FakeAudioNode {
  gain = { value: 1 };
}
class FakeAnalyserNode extends FakeAudioNode {
  fftSize = 256;
  sampleAmplitude = 0;
  getFloatTimeDomainData(target: Float32Array) {
    target.fill(this.sampleAmplitude);
  }
}

let audioContexts: FakeAudioContext[] = [];
let initialCtxState: AudioContextState = "suspended";
let resumeMode: "ok" | "reject" | "stay-suspended" | "hang" = "ok";

class FakeAudioContext extends EventTarget {
  state: AudioContextState = initialCtxState;
  destination = { kind: "destination" };
  resumeCalls = 0;
  closeCalls = 0;
  refuse: (err: unknown) => void = () => {};
  sources: FakeAudioNode[] = [];
  gains: FakeGainNode[] = [];
  analysers: FakeAnalyserNode[] = [];
  constructor() {
    super();
    audioContexts.push(this);
  }
  createMediaStreamSource = () => (this.sources.push(new FakeAudioNode()), this.sources.at(-1)!);
  createGain = () => (this.gains.push(new FakeGainNode()), this.gains.at(-1)!);
  createAnalyser = () => (this.analysers.push(new FakeAnalyserNode()), this.analysers.at(-1)!);
  resume() {
    this.resumeCalls += 1;
    if (resumeMode === "reject")
      return Promise.reject(Object.assign(new Error(), { name: "NotAllowedError" }));
    if (resumeMode === "stay-suspended") return Promise.resolve();
    if (resumeMode === "hang") return new Promise<void>((_, reject) => (this.refuse = reject));
    // Like a browser: in a later task, set running, resolve, then fire statechange.
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        this.state = "running";
        resolve();
        this.dispatchEvent(new Event("statechange"));
      }),
    );
  }
  close() {
    this.closeCalls += 1;
    this.state = "closed";
    return Promise.resolve();
  }
}

const input = mock(() => {});
const noop = () => {};
const noopSubscribe = () => noop;
mock.module("../../client/simulator/duo-scene", () => ({
  createDuoScene: (_h: unknown, _s: unknown, _st: unknown, cb: { ready(): void }) => (
    cb.ready(),
    { dispose: noop }
  ),
}));
const duoStreams: Record<1 | 3, FakeMediaStream> = {
  1: new FakeMediaStream([new FakeTrack("video")]),
  3: new FakeMediaStream([new FakeTrack("video")]),
};
mock.module("../../client/hooks/use-webrtc-stream", () => ({
  useWebRtcStream: ({ offerUrl }: { offerUrl: string }) => ({
    stream: duoStreams[offerUrl.includes("/panel/1/") ? 1 : 3],
    failure: null,
    error: null,
    markFrameDecoded: noop,
    peerConnection: null,
    sessionId: "panel",
    retry: noop,
    subscribeStats: noopSubscribe,
  }),
}));
mock.module("../../client/hooks/use-mjpeg-stream", () => ({ useMjpegStream: () => ({}) }));

const { SimulatorView } = await import("../../client/simulator/simulator-view");
const { DuoModelView } = await import("../../client/components/duo-model-view");
const { DuoPanelStreams } = await import("../../client/components/duo-panel-streams");
const { setStreamAudioStatsActive, setStreamAudioTrack } =
  await import("../../client/webrtc-audio-stream");
const { AUDIO_VOLUME_STORAGE_KEY } = await import("../../client/audio-volume");
const { AudioControls, forgetUnmutedPreview } =
  await import("../../client/components/audio-controls");
const { RESUME_TIMEOUT_MS } = await import("../../client/simulator/audio-playback");

let dom: Window;
let root: Root;
let container: HTMLDivElement;
let audioElements: HTMLAudioElement[] = [];

const qBtn = (el: ParentNode = container) =>
  el.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]');
const qSlider = (el: ParentNode = container) =>
  el.querySelector<HTMLInputElement>('[data-testid="audio-volume-slider"]');
const qControls = (el: ParentNode = container) =>
  el.querySelector('[data-testid="audio-controls"]');
const qIndicator = (el: ParentNode = container) =>
  el.querySelector('[data-testid="audio-playing-indicator"]');
const pressed = () => qBtn()!.getAttribute("aria-pressed");
const icon = () => qBtn()!.getAttribute("data-audio-icon");
const connected = (ctx = audioContexts[0]!) => ctx.gains.at(-1)!.connections.has(ctx.destination);
const placement = (el: ParentNode = container) =>
  qControls(el)!.getAttribute("data-audio-placement");
const remount = async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
};
const mkEl = (tag: string, attrs: Record<string, string> = {}) => {
  const el = dom.document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const makeAudioStream = () => {
  const s = new FakeMediaStream([new FakeTrack("video")]) as unknown as MediaStream;
  setStreamAudioTrack(s, new FakeTrack("audio") as unknown as MediaStreamTrack);
  return s;
};
const renderSim = (
  stream: MediaStream | null,
  mode: "webrtc" | "mjpeg" | "avcc" = "webrtc",
  url = "http://localhost:3100",
  target: Root = root,
) =>
  act(async () =>
    target.render(
      <SimulatorView
        url={url}
        streamMode={mode}
        webRtcStream={stream}
        onStreamTouch={input}
        hideControls
      />,
    ),
  );
const setSlider = (slider: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set;
  set?.call(slider, value);
  // Dispatch both input (Preact compat path) and change (React path).
  slider.dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
  slider.dispatchEvent(new dom.Event("change", { bubbles: true }) as never);
};

beforeEach(() => {
  forgetUnmutedPreview();
  audioContexts = [];
  initialCtxState = "suspended";
  resumeMode = "ok";
  audioElements = [];
  input.mockClear();
  dom = new Window();
  const origCreate = dom.document.createElement.bind(dom.document);
  dom.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === "audio") {
      audioElements.push(el as unknown as HTMLAudioElement);
      // Read-only volume mimics iOS Safari so tests prove GainNode controls volume.
      Object.defineProperties(el, {
        volume: { configurable: true, get: () => 1, set: noop },
        srcObject: { configurable: true, writable: true, value: null },
        play: { configurable: true, value: () => Promise.resolve() },
        pause: { configurable: true, value: noop },
      });
    }
    return el;
  }) as typeof dom.document.createElement;
  Object.defineProperties(dom.HTMLVideoElement.prototype, {
    srcObject: { configurable: true, writable: true, value: null },
    play: { configurable: true, value: () => Promise.resolve() },
  });
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    localStorage: dom.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    MediaStream: FakeMediaStream,
    AudioContext: FakeAudioContext,
  });
  container = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.append(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
});

test("starts muted, unmutes synchronously on click, keeps video muted, and isolates surface events", async () => {
  await renderSim(makeAudioStream());
  const video = container.querySelector("video")!;
  const btn = qBtn()!;
  const ctx = audioContexts[0]!;
  expect(video.muted).toBe(true);
  expect(btn.getAttribute("aria-label")).toBe("Device audio");
  expect(pressed()).toBe("false");
  expect(ctx.resumeCalls).toBe(0);
  expect(connected(ctx)).toBe(false);

  let syncResumeCalls = -1;
  const types = ["pointerdown", "mousedown", "touchstart", "wheel", "click"];
  const bubbled: string[] = [];
  const onBubble = (event: Event) => bubbled.push(event.type);
  for (const type of types) dom.document.addEventListener(type, onBubble as never);
  await act(async () => {
    for (const type of types.slice(0, 4)) {
      btn.dispatchEvent(new dom.Event(type, { bubbles: true }) as never);
    }
    btn.click();
    syncResumeCalls = ctx.resumeCalls;
  });
  expect(syncResumeCalls).toBe(1);
  expect(pressed()).toBe("true");
  expect(connected(ctx)).toBe(true);
  // Stereo stays stereo: a mono source plays on both sides, and nothing mixes 2 channels to 1.
  const { channelCount, channelCountMode, channelInterpretation } = ctx.gains[0]!;
  expect([channelCount, channelCountMode, channelInterpretation]).toEqual([
    2,
    "explicit",
    "speakers",
  ]);
  expect(video.muted).toBe(true);
  // Page-level handlers (focus, gestures) never see the control's events.
  for (const type of types) dom.document.removeEventListener(type, onBubble as never);
  expect([bubbled, input.mock.calls.length]).toEqual([[], 0]);
  expect(placement()).toBe("inline");
  expect(video.parentElement!.contains(qControls()!)).toBe(false);

  await act(async () => btn.click());
  expect(pressed()).toBe("false");
  expect(connected(ctx)).toBe(false);
});

test("reverts to muted when resume rejects or resolves non-running, and resets mute on device switch", async () => {
  for (const [i, mode] of (["reject", "stay-suspended", "hang"] as const).entries()) {
    resumeMode = mode;
    await renderSim(makeAudioStream(), "webrtc", `http://localhost:310${i}`);
    await act(async () => {
      qBtn()!.click();
      await (mode === "hang" ? Bun.sleep(RESUME_TIMEOUT_MS + 50) : Promise.resolve());
      await Promise.resolve();
    });
    expect(pressed(), mode).toBe("false");
  }
  resumeMode = "ok";
  await act(async () => qBtn()!.click());
  expect(pressed()).toBe("true");
  await renderSim(makeAudioStream(), "webrtc", "http://localhost:3109");
  expect(pressed()).toBe("false");
  expect(connected()).toBe(false);
});

test("after an interruption while unmuted, resumes without a click; shows muted only if refused; replaces a closed AudioContext", async () => {
  await renderSim(makeAudioStream());
  // Lets the click's resume() settle, as it would before the next real event.
  const click = () => act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  await click();
  const ctx = audioContexts[0]!;
  const interrupt = async (c: FakeAudioContext, state: string, mode: typeof resumeMode) => {
    resumeMode = mode;
    await act(async () => {
      c.state = state as AudioContextState;
      c.dispatchEvent(new Event("statechange"));
      await Bun.sleep(1);
    });
  };
  // A settled attempt's resume timeout does nothing, even if the state changes before its event.
  ctx.state = "suspended";
  await act(() => Bun.sleep(RESUME_TIMEOUT_MS + 50));
  expect(pressed()).toBe("true");
  await interrupt(ctx, "interrupted", "ok");
  expect([pressed(), ctx.resumeCalls, ctx.state]).toEqual(["true", 2, "running"]);
  expect(connected(ctx)).toBe(true);
  // While iOS keeps the context interrupted, a pending or resolved resume() is not a refusal.
  for (const mode of ["stay-suspended", "hang"] as const) {
    await interrupt(ctx, "interrupted", mode);
    await act(() => Bun.sleep(mode === "hang" ? RESUME_TIMEOUT_MS + 50 : 0));
    expect([pressed(), connected(ctx)], mode).toEqual(["true", true]);
  }
  // A refusal that comes after the timeout, while interrupted, still shows muted.
  await act(async () => (ctx.refuse(new Error()), await Bun.sleep(1)));
  expect(pressed()).toBe("false");
  resumeMode = "ok";
  await click();
  await interrupt(ctx, "running", "ok");
  expect(pressed()).toBe("true");
  // The interruption ends while its resume() still waits: the new state gets its own resume().
  await interrupt(ctx, "interrupted", "hang");
  const calls = ctx.resumeCalls;
  await interrupt(ctx, "suspended", "ok");
  await act(() => Bun.sleep(RESUME_TIMEOUT_MS + 50));
  expect([pressed(), ctx.resumeCalls - calls, ctx.state]).toEqual(["true", 1, "running"]);
  for (const mode of ["reject", "stay-suspended"] as const) {
    await interrupt(ctx, "suspended", mode);
    expect([pressed(), connected(ctx)], mode).toEqual(["false", false]);
    resumeMode = "ok";
    await click();
    expect(pressed()).toBe("true");
  }
  // The replacement starts running, so no statechange comes; it still counts as run.
  initialCtxState = "running";
  await interrupt(ctx, "closed", "stay-suspended");
  const next = audioContexts.at(-1)!;
  expect([audioContexts.length, next.resumeCalls, pressed()]).toEqual([2, 1, "true"]);
  expect(connected(next)).toBe(true);
  await interrupt(next, "closed", "ok");
  expect([audioContexts.length, pressed()]).toEqual([3, "true"]);
  // Closed while muted: released with its <audio> sink; the next click builds one and plays.
  await click();
  await interrupt(audioContexts.at(-1)!, "closed", "ok");
  expect([audioContexts.length, pressed()]).toEqual([3, "false"]);
  expect(audioElements.at(-1)!.srcObject).toBe(null);
  await click();
  const third = audioContexts.at(-1)!;
  expect([audioContexts.length, third.resumeCalls, pressed()]).toEqual([4, 1, "true"]);
  expect(connected(third)).toBe(true);
  // Closed with no statechange yet: the click still builds a new context.
  await click();
  third.state = "closed";
  await click();
  expect([audioContexts.length, pressed()]).toEqual([5, "true"]);
  // A replacement closed before it ran is not replaced again: no endless rebuilds.
  initialCtxState = "suspended";
  await interrupt(audioContexts.at(-1)!, "closed", "hang");
  await interrupt(audioContexts.at(-1)!, "closed", "ok");
  expect([audioContexts.length, pressed()]).toEqual([6, "false"]);
  // Closed with an ended track: released; unmute stays for the track a restart brings.
  await click();
  const sink = audioElements.at(-1)!;
  (sink.srcObject as unknown as FakeMediaStream).getAudioTracks()[0]!.readyState = "ended";
  await interrupt(audioContexts.at(-1)!, "closed", "ok");
  expect([audioContexts.length, pressed(), sink.srcObject]).toEqual([7, "true", null]);
  await renderSim(makeAudioStream());
  await act(() => Bun.sleep(1));
  expect([audioContexts.length, pressed(), connected(audioContexts.at(-1))]).toEqual([
    8,
    "true",
    true,
  ]);
});

test("keeps unmute across a restart the viewer did not ask for; a new preview starts muted", async () => {
  const click = () => act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  const settle = () => act(() => Bun.sleep(1));
  await renderSim(makeAudioStream());
  await click();
  // A peer restart (ICE retry, codec restart): the track goes, then a new one comes.
  await renderSim(null);
  await renderSim(makeAudioStream());
  await settle();
  expect([audioContexts.length, pressed(), connected()]).toEqual([1, "true", true]);
  // An error or a transport change mounts a new control; the same preview stays unmuted.
  await remount();
  await renderSim(makeAudioStream());
  await settle();
  expect([audioContexts.length, pressed(), audioContexts[1]!.resumeCalls]).toEqual([2, "true", 1]);
  expect(connected(audioContexts[1])).toBe(true);
  // The browser refuses the new track's resume: muted, also after the next remount.
  resumeMode = "reject";
  await renderSim(makeAudioStream());
  await settle();
  expect(pressed()).toBe("false");
  await remount();
  await renderSim(makeAudioStream());
  expect(pressed()).toBe("false");
  // A different device starts muted, in the same control or in a new one.
  resumeMode = "ok";
  await click();
  await renderSim(makeAudioStream(), "webrtc", "http://localhost:3200");
  expect(pressed()).toBe("false");
  await click();
  await remount();
  await renderSim(makeAudioStream());
  expect([pressed(), connected(audioContexts.at(-1))]).toEqual(["false", false]);
  // Back to the device unmuted before the switch: a new preview, so muted.
  await remount();
  await renderSim(makeAudioStream(), "webrtc", "http://localhost:3200");
  expect(pressed()).toBe("false");
});

test("names a preview by its device, also when devices share a server URL", async () => {
  const click = () => act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  // An embedded server gives every device the same `url`; `wsUrl` names the device.
  const sim = (udid: string) =>
    act(async () =>
      root.render(
        <SimulatorView
          url="http://127.0.0.1:3100"
          wsUrl={`ws://127.0.0.1:3100/helper/${udid}/ws`}
          streamMode="webrtc"
          webRtcStream={makeAudioStream()}
          onStreamTouch={input}
          hideControls
        />,
      ),
    );
  await sim("A");
  await click();
  await remount();
  await sim("B");
  expect(pressed()).toBe("false");
  await click();
  await sim("A");
  expect(pressed()).toBe("false");
  // With no key, nothing is remembered.
  const track = new FakeTrack("audio") as unknown as MediaStreamTrack;
  await remount();
  await act(async () => root.render(<AudioControls audioTrack={track} />));
  await click();
  await remount();
  await act(async () => root.render(<AudioControls audioTrack={track} />));
  expect(pressed()).toBe("false");
});

test("while a restart has no track: a close waits for the next track; a device switch releases the context", async () => {
  const click = () => act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  const close = (ctx: FakeAudioContext) =>
    act(async () => {
      ctx.state = "closed";
      ctx.dispatchEvent(new Event("statechange"));
      await Bun.sleep(1);
    });
  await renderSim(makeAudioStream());
  await click();
  await renderSim(null);
  expect(audioContexts[0]!.closeCalls).toBe(0);
  await close(audioContexts[0]!);
  // The next track builds a context, and one replacement is still allowed for it.
  resumeMode = "hang";
  await renderSim(makeAudioStream());
  resumeMode = "ok";
  await close(audioContexts.at(-1)!);
  expect([audioContexts.length, pressed()]).toEqual([3, "true"]);
  await renderSim(null);
  const kept = audioContexts.at(-1)!;
  await renderSim(null, "webrtc", "http://localhost:3300");
  expect(kept.closeCalls).toBe(1);
});

test("a refused replacement does not block the one replacement after the next click", async () => {
  await renderSim(makeAudioStream());
  const click = () => act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  const close = (mode: typeof resumeMode) => (
    (resumeMode = mode),
    act(async () => {
      audioContexts.at(-1)!.state = "closed";
      audioContexts.at(-1)!.dispatchEvent(new Event("statechange"));
      await Bun.sleep(1);
    })
  );
  await click();
  await close("reject");
  expect([audioContexts.length, pressed()]).toEqual([2, "false"]);
  resumeMode = "hang";
  await click();
  await close("ok");
  expect([audioContexts.length, pressed()]).toEqual([3, "true"]);
});

test("slider adjusts GainNode volume, distinguishes unmuted-0 icon, remembers volume only", async () => {
  const stream = makeAudioStream();
  await renderSim(stream);
  await act(async () => setSlider(qSlider()!, "35"));
  expect(pressed()).toBe("false");
  expect(dom.localStorage.getItem(AUDIO_VOLUME_STORAGE_KEY)).toBe("0.35");

  await act(async () => qBtn()!.click());
  expect(audioContexts[0]!.gains[0]!.gain.value).toBeCloseTo(0.35, 3);
  expect(icon()).toBe("low");

  await act(async () => setSlider(qSlider()!, "0"));
  expect(icon()).toBe("zero");
  expect(audioContexts[0]!.gains[0]!.gain.value).toBe(0);

  await act(async () => setSlider(qSlider()!, "60"));
  expect(icon()).toBe("high");

  forgetUnmutedPreview(); // as a page load does
  await remount();
  await renderSim(stream);
  expect(pressed()).toBe("false");
  expect(qSlider()!.value).toBe("60");
});

test("scoped placement portals to Simulator actions row, corner without one (full screen, ?embed=1), late-mounted toolbar, and avoids multi-view collisions", async () => {
  const previewRoot = mkEl("div", { "data-input-socket-open": "true" });
  const column = mkEl("div");
  const simSlot = mkEl("div");
  column.append(simSlot);
  previewRoot.append(column);
  dom.document.body.append(previewRoot);
  const scopedRoot = createRoot(simSlot as unknown as HTMLElement);
  try {
    await renderSim(makeAudioStream(), "webrtc", "http://localhost:3100", scopedRoot);
    // ?embed=1 renders neither the actions row nor the full screen controls.
    expect(placement(dom.document.body as unknown as ParentNode)).toBe("presentation");
    expect(qControls(simSlot as unknown as ParentNode)).toBeNull();

    const actionsRow = mkEl("div");
    const toolbar = { "data-simulator-toolbar": "", "aria-label": "Simulator actions" };
    actionsRow.append(mkEl("div", toolbar));
    await act(async () => {
      column.append(actionsRow);
      await Promise.resolve();
    });
    expect(placement(actionsRow as unknown as ParentNode)).toBe("actions-row");

    // The row goes while a peer restart has no track: the new control never goes into it.
    await renderSim(null, "webrtc", "http://localhost:3100", scopedRoot);
    actionsRow.remove();
    const intoOldRow: unknown[] = [];
    new dom.MutationObserver((records) => intoOldRow.push(...records)).observe(
      actionsRow as never,
      { childList: true },
    );
    await renderSim(makeAudioStream(), "webrtc", "http://localhost:3100", scopedRoot);
    expect([intoOldRow.length, placement(dom.document.body as never)]).toEqual([0, "presentation"]);
    await act(async () => {
      column.append(actionsRow);
      await Promise.resolve();
    });

    await renderSim(makeAudioStream());
    expect(placement()).toBe("inline");

    await act(async () => {
      actionsRow.remove();
      await Promise.resolve();
    });
    expect(dom.document.body.querySelector('[data-audio-placement="presentation"]')).not.toBeNull();
  } finally {
    await act(async () => scopedRoot.unmount());
    previewRoot.remove();
  }
});

test("hidden for MJPEG/AVCC, unregistered streams, and when WebRTC has no accepted audio track", async () => {
  const withAudio = makeAudioStream();
  for (const mode of ["mjpeg", "avcc"] as const) {
    await renderSim(withAudio, mode);
    expect(qBtn()).toBeNull();
    expect(audioContexts).toHaveLength(0);
  }
  await renderSim(
    new FakeMediaStream([new FakeTrack("video"), new FakeTrack("audio")]) as unknown as MediaStream,
  );
  expect(qBtn()).toBeNull();

  const videoOnly = new FakeMediaStream([new FakeTrack("video")]) as unknown as MediaStream;
  setStreamAudioTrack(videoOnly, null);
  await renderSim(videoOnly);
  expect(qBtn()).toBeNull();
});

test("shows playing-sound indicator while muted via AnalyserNode or stats fallback without playing sound", async () => {
  initialCtxState = "running";
  const stream = makeAudioStream();
  await renderSim(stream);
  const ctx = audioContexts[0]!;
  expect(ctx.analysers[0]!.connections.has(ctx.destination)).toBe(false);
  expect(ctx.gains[0]!.connections.has(ctx.destination)).toBe(false);
  expect(qIndicator()).toBeNull();

  ctx.analysers[0]!.sampleAmplitude = 0.25;
  await act(async () => new Promise((r) => setTimeout(r, 180)));
  // A labelled image, not a live region: screen readers must not announce every sound.
  expect(qIndicator()!.getAttribute("role")).toBe("img");
  // A new track whose WebAudio setup fails falls back to <audio>: the bars must not stay on.
  ctx.createMediaStreamSource = () => {
    throw new Error("no source");
  };
  await renderSim(makeAudioStream());
  expect(qIndicator()).toBeNull();
  await act(async () => qBtn()!.click());
  expect(qIndicator()).toBeNull();

  forgetUnmutedPreview(); // as a page load does
  await remount();
  audioContexts = [];
  initialCtxState = "suspended";
  await renderSim(stream);
  expect(audioContexts[0]!.resumeCalls).toBe(0);
  await act(async () => setStreamAudioStatsActive(stream, true));
  expect(qIndicator()).not.toBeNull();
});

test("cleans up nodes/sink/AudioContext on stream restart and unmount, and falls back to <audio>", async () => {
  await renderSim(makeAudioStream());
  const ctxA = audioContexts[0]!;
  const sinkA = audioElements[0]!;
  await renderSim(null);
  expect(
    [ctxA.sources[0]!, ctxA.analysers[0]!, ctxA.gains[0]!].every((n) => n.disconnectCalls > 0),
  ).toBe(true);
  expect([ctxA.closeCalls, sinkA.srcObject]).toEqual([1, null]);

  await renderSim(makeAudioStream());
  const ctxB = audioContexts[1]!;
  // A context the browser closed is replaced; reusing it would drop to <audio> with no volume.
  ctxB.state = "closed";
  await renderSim(makeAudioStream());
  expect([audioContexts.length, audioContexts[2]!.sources.length]).toEqual([3, 1]);
  Object.assign(globalThis, { AudioContext: undefined, webkitAudioContext: undefined });
  await remount();
  expect([ctxB.sources[0]!.disconnectCalls > 0, ctxB.closeCalls]).toEqual([true, 1]);

  await renderSim(makeAudioStream());
  expect(audioElements.at(-1)!.muted).toBe(true);
  await act(async () => qBtn()!.click());
  expect(audioElements.at(-1)!.muted).toBe(false);
  // A restart while unmuted: the new track's <audio> plays unmuted.
  await renderSim(makeAudioStream());
  expect([pressed(), audioElements.at(-1)!.muted]).toEqual(["true", false]);
  await act(async () => qBtn()!.click());
  expect(audioElements.at(-1)!.muted).toBe(true);
  // A refused play() goes back to muted; AbortError (a newer play() replaced it) does not.
  for (const [name, after] of [
    ["NotAllowedError", "false"],
    ["AbortError", "true"],
  ] as const) {
    const fail = () => Promise.reject(Object.assign(new Error(), { name }));
    Object.defineProperty(audioElements.at(-1)!, "play", { value: fail });
    await act(async () => qBtn()!.click());
    expect(pressed(), name).toBe(after);
  }
});

test("DuoPanelStreams renders one visible audio control outside hidden sources and switches panels cleanly", async () => {
  for (const id of [1, 3] as const) {
    duoStreams[id] = makeAudioStream() as unknown as FakeMediaStream;
  }
  const renderDuo = (activeScreenId: 1 | 3) =>
    act(async () =>
      root.render(
        <DuoModelView onTouch={input} onScroll={input}>
          {(target) => (
            <DuoPanelStreams
              streamUrl="http://localhost:3100/helper/A/stream.avcc"
              mode="webrtc"
              activeScreenId={activeScreenId}
              playbackOverlayTarget={target}
              codec="h264"
              onStreamingChange={input}
              onAvccError={input}
              onWebRtcFailure={input}
              onWebRtcPeerChange={input}
            />
          )}
        </DuoModelView>,
      ),
    );
  // Unmuted in the single view of the same device (an embedded server's URLs): Duo stays unmuted.
  await act(async () =>
    root.render(
      <SimulatorView
        url="http://localhost:3100"
        wsUrl="ws://localhost:3100/helper/A/ws"
        streamMode="webrtc"
        webRtcStream={makeAudioStream()}
        onStreamTouch={input}
        hideControls
      />,
    ),
  );
  await act(async () => (qBtn()!.click(), await Bun.sleep(1)));
  await remount();
  await renderDuo(1);
  await act(() => Bun.sleep(1));
  const buttons = container.querySelectorAll('[data-testid="audio-mute-button"]');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.closest('[aria-hidden="true"], [data-duo-panel]')).toBeNull();
  expect([audioContexts.length, pressed(), connected(audioContexts[1])]).toEqual([2, "true", true]);

  await renderDuo(3);
  const ctx = audioContexts[1]!;
  expect(container.querySelectorAll('[data-testid="audio-mute-button"]')).toHaveLength(1);
  expect([audioContexts.length, ctx.sources.length, pressed()]).toEqual([2, 2, "true"]);
  expect(ctx.sources[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(ctx.gains[1]!.connections.has(ctx.destination)).toBe(true);
});
