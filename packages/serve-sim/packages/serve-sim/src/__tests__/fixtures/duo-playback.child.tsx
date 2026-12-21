import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let unavailable = false;
const input = mock(() => {});
mock.module("../../client/simulator/duo-scene", () => ({
  createDuoScene: (
    _host: unknown,
    _source: unknown,
    _state: unknown,
    callbacks: { ready(): void; error(): void },
  ) => {
    if (unavailable) callbacks.error();
    else callbacks.ready();
    return { dispose() {} };
  },
}));
const stream = {} as MediaStream;
mock.module("../../client/hooks/use-webrtc-stream", () => ({
  useWebRtcStream: () => ({ stream }),
}));
let mjpegStream: object = {};
mock.module("../../client/hooks/use-mjpeg-stream", () => ({ useMjpegStream: () => mjpegStream }));
const { DuoModelView } = await import("../../client/components/duo-model-view");
const { DuoPanelStreams } = await import("../../client/components/duo-panel-streams");
const { SimulatorView } = await import("../../client/simulator/simulator-view");

let dom: Window;
let root: Root;
let container: HTMLDivElement;
let allowed: Set<HTMLVideoElement>;
let waitingForFrame: Set<HTMLVideoElement>;
let calls: HTMLVideoElement[];
beforeEach(() => {
  unavailable = false;
  mjpegStream = {};
  dom = new Window();
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.append(container as never);
  root = createRoot(container);
  allowed = new Set();
  waitingForFrame = new Set();
  calls = [];
  input.mockClear();
  Object.defineProperty(dom.HTMLVideoElement.prototype, "srcObject", {
    configurable: true,
    writable: true,
    value: null,
  });
  Object.defineProperty(dom.HTMLVideoElement.prototype, "play", {
    configurable: true,
    value(this: HTMLVideoElement) {
      calls.push(this);
      if (!allowed.has(this)) {
        return Promise.reject(Object.assign(new Error(), { name: "NotAllowedError" }));
      }
      Object.defineProperty(this, "paused", { value: false, configurable: true });
      if (waitingForFrame.has(this)) return new Promise<void>(() => {});
      this.dispatchEvent(new dom.Event("playing") as never);
      return Promise.resolve();
    },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(container.querySelector("button")).toBeNull();
  await dom.happyDOM.close();
});

async function render(screenId: 1 | 3, panels = true) {
  await act(async () =>
    root.render(
      <DuoModelView onTouch={input} onScroll={input}>
        {(target) =>
          panels ? (
            <DuoPanelStreams
              streamUrl="http://localhost/stream.avcc"
              mode="webrtc"
              activeScreenId={screenId}
              playbackOverlayTarget={target}
              codec="h264"
              onStreamingChange={input}
              onPanelLive={input}
              onAvccError={input}
              onWebRtcFailure={input}
              onWebRtcPeerChange={input}
            />
          ) : (
            <SimulatorView
              url="http://localhost"
              streamMode="webrtc"
              webRtcStream={stream}
              playbackOverlayTarget={target}
              onStreamTouch={input}
              hideControls
            />
          )
        }
      </DuoModelView>,
    ),
  );
}

function recovery() {
  const buttons = [...container.querySelectorAll("button")].filter(
    (button) => button.textContent === "Start live view",
  );
  expect(buttons).toHaveLength(1);
  const button = buttons[0]!;
  expect(button.closest("[inert]")).toBeNull();
  expect(button.closest("[data-duo-panel]")).toBeNull();
  return button;
}

test("flat playback recovery centers its message with horizontal clearance and resumes without input", async () => {
  await act(async () =>
    root.render(
      <SimulatorView
        url="http://localhost"
        streamMode="webrtc"
        webRtcStream={stream}
        onStreamTouch={input}
        hideControls
      />,
    ),
  );

  const video = container.querySelector("video")!;
  const button = recovery();
  const card = button.parentElement!;
  const overlay = card.parentElement!;
  expect(card.style.textAlign).toBe("center");
  expect(card.style.backgroundColor).toBe("");
  expect(overlay.style.boxSizing).toBe("border-box");
  expect(overlay.style.backgroundColor).toBe("rgba(0, 0, 0, 0.8)");
  expect(Number.parseFloat(overlay.style.paddingLeft)).toBeGreaterThan(0);
  expect(overlay.style.paddingRight).toBe(overlay.style.paddingLeft);

  allowed.add(video);
  input.mockClear();
  await act(async () => button.click());
  expect(input).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Start live view");
  expect(container.querySelector("video")).toBe(video);
});

test("Duo playback recovery keeps centered translucent card styling", async () => {
  const appliedPaddings: string[] = [];
  const origSetProperty = dom.CSSStyleDeclaration.prototype.setProperty;
  dom.CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
    if (name === "padding" && value) appliedPaddings.push(value);
    return origSetProperty.call(this, name, value, priority);
  };
  try {
    await render(1);
  } finally {
    dom.CSSStyleDeclaration.prototype.setProperty = origSetProperty;
  }

  const button = recovery();
  const card = button.parentElement!;
  const overlay = card.parentElement!;
  expect(card.style.textAlign).toBe("center");
  expect(card.style.boxSizing).toBe("border-box");
  expect(card.style.borderRadius).toBe("16px");
  expect(card.style.maxWidth).toBe("320px");
  expect(card.style.backgroundColor).toBe("rgba(0, 0, 0, 0.72)");
  expect(overlay.style.boxSizing).toBe("border-box");
  expect(overlay.style.backgroundColor).toBe("transparent");
  // Happy-DOM drops CSS clamp() values when parsing padding, so record the values React wrote.
  // The panels' own connecting toasts write theirs too.
  expect(appliedPaddings.filter((padding) => padding.startsWith("clamp"))).toEqual([
    "clamp(8px, 5%, 24px)",
    "clamp(8px, 5%, 24px)",
  ]);
});

test("one recovery click starts both panels before the inner panel has a frame", async () => {
  await render(1);
  const videos = [...container.querySelectorAll("video")];
  expect(videos).toHaveLength(2);
  const button = recovery();
  for (const video of videos) allowed.add(video);
  waitingForFrame.add(videos[1]!);
  calls.length = 0;
  input.mockClear();
  let startedPanels: number[] = [];
  await act(async () => {
    button.click();
    startedPanels = calls.map((video) => videos.indexOf(video));
  });
  expect(startedPanels).toEqual([0, 1]);
  expect(input).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Start live view");
  await render(3);
  expect([...container.querySelectorAll("video")]).toEqual(videos);
  expect(container.textContent).not.toContain("Start live view");
});

test("an inner panel that still rejects playback can recover after unfolding", async () => {
  await render(1);
  const [cover, inner] = container.querySelectorAll("video");
  allowed.add(cover!);
  await act(async () => recovery().click());
  expect(container.textContent).not.toContain("Start live view");
  await render(3);
  allowed.add(inner!);
  await act(async () => recovery().click());
  expect(container.textContent).not.toContain("Start live view");
});

for (const sceneUnavailable of [false, true])
  test(`single-stream recovery with unavailable scene: ${sceneUnavailable}`, async () => {
    unavailable = sceneUnavailable;
    await render(1, false);
    expect(
      container.querySelector(`[data-duo-model="${sceneUnavailable ? "unavailable" : "ready"}"]`),
    ).not.toBeNull();
    const button = recovery();
    const video = container.querySelector("video")!;
    allowed.add(video);
    await act(async () => button.click());
    expect(container.textContent).not.toContain("Start live view");
  });

test("the shown panel's MJPEG startup failure reaches the model", async () => {
  // A helper that accepts the MJPEG connection but never sends a frame.
  mjpegStream = { subscribeFrame: () => () => {} };
  const shown = mock((_status: { error: string | null }) => {});
  const originalSetTimeout = globalThis.setTimeout;
  // Run the view's 6 s startup watchdog at once. Its paint loop needs animation frames.
  globalThis.setTimeout = ((callback: () => void, delay?: number) =>
    originalSetTimeout(callback, delay === 6000 ? 0 : delay)) as typeof setTimeout;
  Object.assign(globalThis, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
  try {
    await act(async () =>
      root.render(
        <DuoModelView onTouch={input} onScroll={input}>
          {(target) => (
            <DuoPanelStreams
              streamUrl="http://localhost/stream.mjpeg"
              mode="mjpeg"
              activeScreenId={3}
              playbackOverlayTarget={target}
              codec="h264"
              onStreamingChange={input}
              onPanelLive={input}
              onShownStatusChange={shown}
              onAvccError={input}
              onWebRtcFailure={input}
              onWebRtcPeerChange={input}
            />
          )}
        </DuoModelView>,
      ),
    );
    await act(async () => Bun.sleep(10));
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  expect(shown.mock.calls.at(-1)?.[0].error).toStartWith("Stream is not producing frames.");
  await act(async () => root.unmount());
  root = createRoot(container);
  Object.assign(globalThis, { requestAnimationFrame: undefined, cancelAnimationFrame: undefined });
});
