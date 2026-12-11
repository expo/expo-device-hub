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
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === "video");
  }
}
class FakeAudioNode {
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
let resumeRejects = false;

class FakeAudioContext extends EventTarget {
  state: AudioContextState = initialCtxState;
  destination = { kind: "destination" };
  resumeCalls = 0;
  closeCalls = 0;
  sources: FakeAudioNode[] = [];
  gains: FakeGainNode[] = [];
  analysers: FakeAnalyserNode[] = [];
  constructor() {
    super();
    audioContexts.push(this);
  }
  createMediaStreamSource() {
    const n = new FakeAudioNode();
    this.sources.push(n);
    return n;
  }
  createGain() {
    const n = new FakeGainNode();
    this.gains.push(n);
    return n;
  }
  createAnalyser() {
    const n = new FakeAnalyserNode();
    this.analysers.push(n);
    return n;
  }
  resume() {
    this.resumeCalls += 1;
    if (resumeRejects)
      return Promise.reject(Object.assign(new Error(), { name: "NotAllowedError" }));
    this.state = "running";
    this.dispatchEvent(new Event("statechange"));
    return Promise.resolve();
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
  createDuoScene: (_h: unknown, _s: unknown, _st: unknown, cb: { ready(): void }) => {
    cb.ready();
    return { dispose() {} };
  },
}));
const duoStreams: Record<1 | 3, { stream: FakeMediaStream; audioTrack: FakeTrack | null }> = {
  1: { stream: new FakeMediaStream([new FakeTrack("video")]), audioTrack: null },
  3: { stream: new FakeMediaStream([new FakeTrack("video")]), audioTrack: null },
};
mock.module("../../client/hooks/use-webrtc-stream", () => ({
  useWebRtcStream: ({ offerUrl }: { offerUrl: string }) => {
    const id: 1 | 3 = offerUrl.includes("/panel/1/") ? 1 : 3;
    const entry = duoStreams[id];
    return {
      stream: entry.stream,
      audioTrack: entry.audioTrack,
      audioAvailable: entry.audioTrack !== null,
      audioStatsActive: false,
      failure: null,
      error: null,
      markFrameDecoded: noop,
      peerConnection: null,
      sessionId: `panel-${id}`,
      retry: noop,
      subscribeStats: noopSubscribe,
    };
  },
}));
mock.module("../../client/hooks/use-mjpeg-stream", () => ({ useMjpegStream: () => ({}) }));

const { SimulatorView } = await import("../../client/simulator/simulator-view");
const { DuoModelView } = await import("../../client/components/duo-model-view");
const { DuoPanelStreams } = await import("../../client/components/duo-panel-streams");
const { setStreamAudioStatsActive, setStreamAudioTrack } =
  await import("../../client/webrtc-audio-stream");
const { AUDIO_VOLUME_STORAGE_KEY } = await import("../../client/webrtc-audio");

let dom: Window;
let root: Root;
let container: HTMLDivElement;
let audioElements: HTMLAudioElement[] = [];

function makeAudioStream() {
  const stream = new FakeMediaStream([new FakeTrack("video")]) as unknown as MediaStream;
  setStreamAudioTrack(stream, new FakeTrack("audio") as unknown as MediaStreamTrack);
  return stream;
}

async function renderSim(
  stream: MediaStream | null,
  mode: "webrtc" | "mjpeg" | "avcc" = "webrtc",
  url = "http://localhost:3100",
) {
  await act(async () => {
    root.render(
      <SimulatorView
        url={url}
        streamMode={mode}
        webRtcStream={stream}
        onStreamTouch={input}
        hideControls
      />,
    );
  });
}

function setSlider(slider: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(
    slider,
    value,
  );
  slider.dispatchEvent(new dom.Event("change", { bubbles: true }) as never);
}

beforeEach(() => {
  audioContexts = [];
  initialCtxState = "suspended";
  resumeRejects = false;
  audioElements = [];
  input.mockClear();
  dom = new Window();
  const origCreate = dom.document.createElement.bind(dom.document);
  dom.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === "audio") {
      audioElements.push(el as unknown as HTMLAudioElement);
      // Read-only volume mimics iOS Safari so tests prove GainNode controls volume.
      Object.defineProperty(el, "volume", { configurable: true, get: () => 1, set: () => {} });
      Object.defineProperty(el, "srcObject", { configurable: true, writable: true, value: null });
      Object.defineProperty(el, "play", { configurable: true, value: () => Promise.resolve() });
      Object.defineProperty(el, "pause", { configurable: true, value: () => {} });
    }
    return el;
  }) as typeof dom.document.createElement;
  Object.defineProperty(dom.HTMLVideoElement.prototype, "srcObject", {
    configurable: true,
    writable: true,
    value: null,
  });
  Object.defineProperty(dom.HTMLVideoElement.prototype, "play", {
    configurable: true,
    value: () => Promise.resolve(),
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

test("starts muted, never resumes before click, unmutes synchronously, and keeps video muted", async () => {
  await renderSim(makeAudioStream());
  const video = container.querySelector("video")!;
  const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]')!;
  const ctx = audioContexts[0]!;
  expect(video.muted).toBe(true);
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  expect(ctx.resumeCalls).toBe(0);
  expect(ctx.gains[0]!.connections.has(ctx.destination)).toBe(false);

  let syncResumeCalls = -1;
  await act(async () => {
    muteBtn.dispatchEvent(new dom.Event("pointerdown", { bubbles: true }) as never);
    muteBtn.dispatchEvent(new dom.Event("mousedown", { bubbles: true }) as never);
    muteBtn.dispatchEvent(new dom.Event("touchstart", { bubbles: true }) as never);
    muteBtn.dispatchEvent(new dom.Event("wheel", { bubbles: true }) as never);
    muteBtn.click();
    syncResumeCalls = ctx.resumeCalls;
  });
  expect(syncResumeCalls).toBe(1);
  expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
  expect(ctx.gains[0]!.connections.has(ctx.destination)).toBe(true);
  expect(video.muted).toBe(true);
  expect(input).not.toHaveBeenCalled();

  // Audio controls sit outside the video surface/input layer so they never cover the screen.
  const controls = container.querySelector('[data-testid="audio-controls"]')!;
  expect(controls.getAttribute("data-audio-placement")).toBe("inline");
  expect(video.parentElement!.contains(controls)).toBe(false);

  await act(async () => muteBtn.click());
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  expect(ctx.gains[0]!.connections.has(ctx.destination)).toBe(false);
});

test("portals into the Simulator actions toolbar row when present so the screen stays unobstructed", async () => {
  const row = dom.document.createElement("div");
  const toolbar = dom.document.createElement("div");
  toolbar.setAttribute("data-simulator-toolbar", "");
  toolbar.setAttribute("aria-label", "Simulator actions");
  row.append(toolbar);
  dom.document.body.append(row);
  try {
    await renderSim(makeAudioStream());
    const controls = row.querySelector('[data-testid="audio-controls"]');
    expect(controls).not.toBeNull();
    expect(controls!.getAttribute("data-audio-placement")).toBe("actions-row");
    expect(container.querySelector('[data-testid="audio-controls"]')).toBeNull();
  } finally {
    row.remove();
  }
});

test("stays muted when AudioContext.resume rejects and resets mute on device switch", async () => {
  resumeRejects = true;
  const streamA = makeAudioStream();
  await renderSim(streamA, "webrtc", "http://localhost:3100");
  const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]')!;
  await act(async () => {
    muteBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");

  resumeRejects = false;
  await act(async () => muteBtn.click());
  expect(muteBtn.getAttribute("aria-pressed")).toBe("true");

  // Switching device URL resets mute back to on before attaching the next device's track.
  await renderSim(makeAudioStream(), "webrtc", "http://localhost:3101");
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  expect(audioContexts[0]!.gains.at(-1)!.connections.has(audioContexts[0]!.destination)).toBe(
    false,
  );
});

test("slider adjusts GainNode volume, remembers volume across previews, never remembers unmuted", async () => {
  const stream = makeAudioStream();
  await renderSim(stream);
  const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]')!;
  const slider = container.querySelector<HTMLInputElement>('[data-testid="audio-volume-slider"]')!;

  await act(async () => setSlider(slider, "35"));
  expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  expect(dom.localStorage.getItem(AUDIO_VOLUME_STORAGE_KEY)).toBe("0.35");

  await act(async () => muteBtn.click());
  expect(audioContexts[0]!.gains[0]!.gain.value).toBeCloseTo(0.35, 3);

  await act(async () => setSlider(slider, "60"));
  expect(audioContexts[0]!.gains[0]!.gain.value).toBeCloseTo(0.6, 3);

  await act(async () => root.unmount());
  root = createRoot(container);
  await renderSim(stream);
  expect(
    container.querySelector('[data-testid="audio-mute-button"]')!.getAttribute("aria-pressed"),
  ).toBe("false");
  expect(
    container.querySelector<HTMLInputElement>('[data-testid="audio-volume-slider"]')!.value,
  ).toBe("60");
});

test("hidden for MJPEG/AVCC, unregistered streams, and when WebRTC has no accepted audio track", async () => {
  const withAudio = makeAudioStream();
  for (const mode of ["mjpeg", "avcc"] as const) {
    await renderSim(withAudio, mode);
    expect(container.querySelector('[data-testid="audio-mute-button"]')).toBeNull();
    expect(audioContexts).toHaveLength(0);
  }
  // An unregistered MediaStream carrying an audio track must NOT bypass LLP 0032 gating.
  const unregistered = new FakeMediaStream([
    new FakeTrack("video"),
    new FakeTrack("audio"),
  ]) as unknown as MediaStream;
  await renderSim(unregistered, "webrtc");
  expect(container.querySelector('[data-testid="audio-mute-button"]')).toBeNull();

  const videoOnly = new FakeMediaStream([new FakeTrack("video")]) as unknown as MediaStream;
  setStreamAudioTrack(videoOnly, null);
  await renderSim(videoOnly, "webrtc");
  expect(container.querySelector('[data-testid="audio-mute-button"]')).toBeNull();
});

test("shows playing-sound indicator while muted via AnalyserNode or stats fallback without playing sound", async () => {
  initialCtxState = "running";
  const stream = makeAudioStream();
  await renderSim(stream);
  const ctx = audioContexts[0]!;
  expect(ctx.analysers[0]!.connections.has(ctx.destination)).toBe(false);
  expect(ctx.gains[0]!.connections.has(ctx.destination)).toBe(false);
  expect(container.querySelector('[data-testid="audio-playing-indicator"]')).toBeNull();

  ctx.analysers[0]!.sampleAmplitude = 0.25;
  await act(async () => new Promise((r) => setTimeout(r, 180)));
  expect(container.querySelector('[data-testid="audio-playing-indicator"]')).not.toBeNull();

  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]')!.click(),
  );
  expect(container.querySelector('[data-testid="audio-playing-indicator"]')).toBeNull();

  // Suspended AudioContext degrades gracefully and honors stats fallback.
  await act(async () => root.unmount());
  audioContexts = [];
  initialCtxState = "suspended";
  root = createRoot(container);
  await renderSim(stream);
  expect(audioContexts[0]!.resumeCalls).toBe(0);
  await act(async () => setStreamAudioStatsActive(stream, true));
  expect(container.querySelector('[data-testid="audio-playing-indicator"]')).not.toBeNull();
});

test("cleans up audio nodes, sink, and AudioContext on stream restart and unmount", async () => {
  await renderSim(makeAudioStream());
  const ctxA = audioContexts[0]!;
  const sinkA = audioElements[0]!;
  expect(sinkA.srcObject).not.toBeNull();

  await renderSim(null);
  expect(ctxA.sources[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(ctxA.analysers[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(ctxA.gains[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(ctxA.closeCalls).toBe(1);
  expect(sinkA.srcObject).toBeNull();

  await renderSim(makeAudioStream());
  const ctxB = audioContexts[1]!;
  await act(async () => root.unmount());
  expect(ctxB.sources[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(ctxB.closeCalls).toBe(1);
});

test("falls back to <audio> element when AudioContext is unavailable", async () => {
  Object.assign(globalThis, { AudioContext: undefined, webkitAudioContext: undefined });
  await renderSim(makeAudioStream());
  const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="audio-mute-button"]')!;
  expect(audioElements[0]!.muted).toBe(true);
  await act(async () => muteBtn.click());
  expect(audioElements[0]!.muted).toBe(false);
  await act(async () => muteBtn.click());
  expect(audioElements[0]!.muted).toBe(true);
});

test("DuoPanelStreams renders one visible audio control outside hidden sources and switches panels cleanly", async () => {
  const track1 = new FakeTrack("audio");
  const track3 = new FakeTrack("audio");
  duoStreams[1] = { stream: new FakeMediaStream([new FakeTrack("video")]), audioTrack: track1 };
  duoStreams[3] = { stream: new FakeMediaStream([new FakeTrack("video")]), audioTrack: track3 };
  setStreamAudioTrack(
    duoStreams[1].stream as unknown as MediaStream,
    track1 as unknown as MediaStreamTrack,
  );
  setStreamAudioTrack(
    duoStreams[3].stream as unknown as MediaStream,
    track3 as unknown as MediaStreamTrack,
  );
  const renderDuo = async (activeScreenId: 1 | 3) => {
    await act(async () => {
      root.render(
        <DuoModelView onTouch={input} onScroll={input}>
          {(target) => (
            <DuoPanelStreams
              streamUrl="http://localhost:3100/stream.avcc"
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
      );
    });
  };
  await renderDuo(1);
  const buttons = container.querySelectorAll('[data-testid="audio-mute-button"]');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.closest('[aria-hidden="true"]')).toBeNull();
  expect(buttons[0]!.closest("[data-duo-panel]")).toBeNull();
  expect(audioContexts).toHaveLength(1);

  await act(async () => (buttons[0] as HTMLButtonElement).click());
  await renderDuo(3);
  expect(container.querySelectorAll('[data-testid="audio-mute-button"]')).toHaveLength(1);
  expect(audioContexts).toHaveLength(1);
  expect(audioContexts[0]!.sources).toHaveLength(2);
  expect(audioContexts[0]!.sources[0]!.disconnectCalls).toBeGreaterThan(0);
  expect(audioContexts[0]!.gains[1]!.connections.has(audioContexts[0]!.destination)).toBe(true);
});
