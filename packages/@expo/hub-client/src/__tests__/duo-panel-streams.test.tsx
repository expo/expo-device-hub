import { afterEach, expect, test } from "bun:test";
import { useMemo, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { AVCC_FRAME_TIMEOUT_MS } from "../avcc-fallback";
import { type DuoPanelId } from "../duo/duo-fold";
import {
  DUO_PANEL_KIND,
  type DuoPanelElement,
  type DuoPanelFeeds,
  useDuoPanelStreams,
} from "../duo/useDuoPanelStreams";
import { useMjpegPanel } from "../duo/useMjpegPanel";
import { sessionTokenFetch } from "../session-token";
import { type DevicePlayback, type DeviceStreamStats } from "../types";
import { createGlobalStubs } from "./test-globals";

/** What the client reads back from both panels. */
type PanelSink = {
  playback?: DevicePlayback;
  streaming: boolean;
  error: string | null;
  stats: DeviceStreamStats | null;
};

/** A consumer of `DeviceClient.displays`: one element per panel, attached by ref. */
function DuoPanelStreams({
  feeds,
  activeScreenId,
  sink = { streaming: false, error: null, stats: null },
  elementKey = 0,
}: {
  feeds: DuoPanelFeeds;
  activeScreenId: DuoPanelId;
  sink?: PanelSink;
  /** A new key replaces both elements in one commit. */
  elementKey?: number;
}) {
  const [elements, setElements] = useState<Record<DuoPanelId, DuoPanelElement | null>>({
    1: null,
    3: null,
  });
  const kind = DUO_PANEL_KIND[feeds.mode];
  const attach = useMemo(
    () =>
      Object.fromEntries(
        ([1, 3] as const).map((id) => [
          id,
          (element: DuoPanelElement["element"] | null) =>
            setElements((previous) => ({ ...previous, [id]: element && { kind, element } })),
        ]),
      ) as Record<DuoPanelId, (element: DuoPanelElement["element"] | null) => void>,
    [kind],
  );
  Object.assign(sink, useDuoPanelStreams(feeds, elements, activeScreenId));
  return (
    <>
      {([1, 3] as const).map((id) =>
        kind === "canvas" ? (
          <canvas key={`${id}-${elementKey}`} ref={attach[id]} />
        ) : kind === "video" ? (
          <video key={id} ref={attach[id]} />
        ) : (
          <img key={id} ref={attach[id]} alt="" />
        ),
      )}
    </>
  );
}

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

async function connect(token?: string) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  stubGlobal("createImageBitmap", async () => ({ width: 1398, height: 2034, close() {} }));
  const outputs: VideoDecoderInit["output"][] = [];
  stubGlobal(
    "VideoDecoder",
    class {
      state = "configured";
      constructor({ output }: VideoDecoderInit) {
        outputs.push(output);
      }
      configure() {}
      close() {
        this.state = "closed";
      }
    },
  );
  const deadlines = new Map<number, () => void>();
  const polls = new Map<number, () => void>();
  let nextTimer = -1;
  const nativeTimeout = setTimeout;
  const nativeClearTimeout = clearTimeout;
  const nativeInterval = setInterval;
  const nativeClearInterval = clearInterval;
  stubGlobal("setInterval", (callback: () => void, ms: number) => {
    if (ms !== 1_000) return nativeInterval(callback, ms);
    const id = nextTimer--;
    polls.set(id, callback);
    return id;
  });
  stubGlobal("clearInterval", (id: ReturnType<typeof setInterval>) => {
    if (!polls.delete(Number(id))) nativeClearInterval(id);
  });
  stubGlobal("setTimeout", (callback: () => void, ms: number) => {
    if (ms !== AVCC_FRAME_TIMEOUT_MS) return nativeTimeout(callback, ms);
    const id = nextTimer--;
    deadlines.set(id, callback);
    return id;
  });
  stubGlobal("clearTimeout", (id: ReturnType<typeof setTimeout>) => {
    if (!deadlines.delete(Number(id))) nativeClearTimeout(id);
  });
  const requests: Array<{ url: string; authorization: string | null }> = [];
  stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(
      new ReadableStream({
        start(controller) {
          // A JPEG seed followed by an avcC description; no H.264 output yet.
          controller.enqueue(new Uint8Array([0, 0, 0, 2, 4, 255, 0, 0, 0, 5, 1, 1, 66, 0, 30]));
        },
      }),
    );
  });
  const events = { frames: 0, fallbacks: 0, streaming: false, error: null, stats: null };
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    fetch: sessionTokenFetch(token),
    token,
    mode: "avcc",
    codec: "h264",
    onFrame: () => events.frames++,
    onAvccError: () => events.fallbacks++,
    onWebRtcFailure() {},
  };
  await act(async () => {
    renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} sink={events} />, {
      createNodeMock: (element) =>
        element.type === "canvas"
          ? {
              width: 300,
              height: 150,
              getContext: () => ({ drawImage() {} }),
            }
          : null,
    });
  });
  expect(events.frames).toBe(1);
  expect(events.streaming).toBe(true);
  expect(deadlines.size).toBe(1);
  return {
    events,
    requests,
    decode: (panelIndex: number) =>
      act(async () =>
        outputs[panelIndex]!({
          displayWidth: 1398,
          displayHeight: 2034,
          close() {},
        } as VideoFrame),
      ),
    expire: () =>
      act(async () => {
        for (const callback of deadlines.values()) callback();
      }),
    poll: () =>
      act(async () => {
        for (const callback of polls.values()) callback();
      }),
    update: (activeScreenId: 1 | 3, url = feeds.url, nextToken = token) =>
      act(async () => {
        renderer!.update(
          <DuoPanelStreams
            activeScreenId={activeScreenId}
            feeds={{ ...feeds, url, fetch: sessionTokenFetch(nextToken), token: nextToken }}
            sink={events}
          />,
        );
      }),
    /** The consumer replaces both canvases in one commit. */
    replaceCanvases: () =>
      act(async () => {
        renderer!.update(
          <DuoPanelStreams activeScreenId={1} feeds={feeds} sink={events} elementKey={1} />,
        );
      }),
  };
}

test("panels hold no timer or listener until an element is attached, as on every iOS client", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  const intervals: number[] = [];
  const listeners: string[] = [];
  const nativeInterval = setInterval;
  stubGlobal("setInterval", (callback: () => void, ms: number) => {
    intervals.push(ms);
    return nativeInterval(callback, ms);
  });
  stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: (type: string) => listeners.push(type),
    removeEventListener() {},
  });
  stubGlobal("fetch", async () => new Response(new ReadableStream()));
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    fetch: sessionTokenFetch(null),
    mode: "mjpeg",
    codec: "h264",
    onAvccError() {},
    onWebRtcFailure() {},
  };
  function Idle({ value }: { value: DuoPanelFeeds | null }) {
    useDuoPanelStreams(value, { 1: null, 3: null }, 1);
    return null;
  }
  await act(async () => {
    renderer = create(<Idle value={null} />);
  });
  await act(async () => renderer!.update(<Idle value={feeds} />));
  expect(intervals).toEqual([]);
  expect(listeners).toEqual([]);
  await act(async () => renderer!.unmount());
  // Attached elements start the stale-frame watch, one per panel.
  await act(async () => {
    renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} />, {
      createNodeMock: (element) => (element.type === "img" ? { removeAttribute() {} } : null),
    });
  });
  expect(intervals).toEqual([1_000, 1_000]);
  expect(listeners).toEqual(["visibilitychange", "visibilitychange"]);
});

test("both H.264 panel streams carry the connection session token", async () => {
  const { requests } = await connect("duo-token");
  expect(requests).toEqual([
    { url: "https://hub.test/helper/duo/panel/1/stream.avcc", authorization: "Bearer duo-token" },
    { url: "https://hub.test/helper/duo/panel/3/stream.avcc", authorization: "Bearer duo-token" },
  ]);
});

test("a canvas replaced in one commit keeps the H.264 reader and its health, so no fallback", async () => {
  const { decode, expire, events, requests, replaceCanvases } = await connect();
  await decode(0);
  await replaceCanvases();
  // The reader keeps its connection and paints the next frames into the new canvas.
  expect(requests).toHaveLength(2);
  await decode(0);
  expect(events.streaming).toBe(true);
  await expire();
  expect(events.fallbacks).toBe(0);
});

test("a token change rearms H.264 fallback after the previous panel decoded", async () => {
  const { decode, update, expire, events } = await connect("first-token");
  await decode(0);
  await update(1, undefined, "next-token");
  await expire();
  expect(events.fallbacks).toBe(1);
});

test("a panel that stops producing frames loses streaming status and recovers on a new frame", async () => {
  let now = 10_000;
  stubGlobal(
    "Date",
    class extends Date {
      static now() {
        return now;
      }
    },
  );
  const { events, decode, poll } = await connect();
  await decode(0);
  expect(events.streaming).toBe(true);
  now += 2_001;
  await poll();
  expect(events.streaming).toBe(false);
  await decode(0);
  expect(events.streaming).toBe(true);
});

test("both MJPEG panels authenticate and reconnect when the token changes", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requests: Array<{ url: string; authorization: string | null }> = [];
  stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(new ReadableStream());
  });
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    fetch: sessionTokenFetch("first-token"),
    token: "first-token",
    mode: "mjpeg",
    codec: "h264",
    onAvccError() {},
    onWebRtcFailure() {},
  };
  await act(async () => {
    renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} />, {
      createNodeMock: (element) => (element.type === "img" ? { removeAttribute() {} } : null),
    });
  });
  expect(requests).toEqual(
    [1, 3].map((screenId) => ({
      url: `https://hub.test/helper/duo/panel/${screenId}/stream.mjpeg?raw=1`,
      authorization: "Bearer first-token",
    })),
  );
  requests.length = 0;
  await act(async () => {
    renderer!.update(
      <DuoPanelStreams
        activeScreenId={1}
        feeds={{ ...feeds, fetch: sessionTokenFetch("next-token"), token: "next-token" }}
      />,
    );
  });
  expect(requests).toEqual(
    [1, 3].map((screenId) => ({
      url: `https://hub.test/helper/duo/panel/${screenId}/stream.mjpeg?raw=1`,
      authorization: "Bearer next-token",
    })),
  );
});

test("a JPEG seed stays visible but cannot satisfy the H.264 startup watchdog", async () => {
  const { events, expire } = await connect();
  await expire();
  expect(events.fallbacks).toBe(1);
});

test("an actual H.264 frame satisfies the startup watchdog", async () => {
  const { events, decode, expire } = await connect();
  await decode(0);
  await expire();
  expect(events.fallbacks).toBe(0);
});

test("a seeded inactive panel still needs H.264 output after a handoff", async () => {
  const { events, decode, expire, update } = await connect();
  await decode(0);
  await expire();
  expect(events.fallbacks).toBe(0);
  await update(3);
  await expire();
  expect(events.fallbacks).toBe(1);
});

test("a new feed must decode H.264 even when the previous feed succeeded", async () => {
  const { events, decode, expire, update } = await connect();
  await decode(0);
  await update(1, "https://hub.test/helper/other-duo");
  await expire();
  expect(events.fallbacks).toBe(1);
});

/** A `<video>` whose events the test fires; it never runs frame callbacks, like a hidden tab. */
class FakeVideo {
  srcObject: unknown = null;
  listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  removeEventListener(type: string) {
    this.listeners.delete(type);
  }
  async play() {}
  fire(type: string) {
    this.listeners.get(type)?.();
  }
}

class Peer {
  static instances: Peer[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription = { type: "offer", sdp: "offer" };
  ontrack?: (event: { streams: object[]; track: object }) => void;
  onconnectionstatechange?: () => void;
  constructor() {
    Peer.instances.push(this);
  }
  addTransceiver() {
    return {};
  }
  async createOffer() {
    return this.localDescription;
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async getStats() {
    return new Map([
      [
        "video",
        {
          id: "video",
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: 100,
          framesReceived: 10,
          framesDecoded: 10,
        },
      ],
    ]);
  }
  close() {}
}

test("WebRTC statistics follow the shown panel and stop when collection is disabled", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    location: { href: "https://hub.test/" },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });
  stubGlobal("RTCPeerConnection", Peer);
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  const requests: Array<{ panel: number; token: string | null }> = [];
  stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/webrtc/stats")) {
      const panel = Number(url.pathname.match(/panel\/(\d)/)?.[1]);
      requests.push({ panel, token: new Headers(init?.headers).get("authorization") });
      return Response.json({ serverFps: panel });
    }
    return Response.json({ type: "answer", sdp: "answer" });
  });
  const sink: PanelSink = { streaming: false, error: null, stats: null };
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    fetch: sessionTokenFetch("stats-token"),
    token: "stats-token",
    mode: "webrtc",
    codec: "h264",
    statsEnabled: true,
    onAvccError() {},
    onWebRtcFailure() {},
  };
  Peer.instances = [];
  await act(async () => {
    renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} sink={sink} />, {
      createNodeMock: (element) => (element.type === "video" ? new FakeVideo() : null),
    });
  });
  await act(async () => {});
  expect(requests).toEqual([{ panel: 1, token: "Bearer stats-token" }]);
  // Client samples come from the stall watchdog's shared one-second poll.
  const waitForServerFps = async (fps: number) => {
    const deadline = Date.now() + 3000;
    while (sink.stats?.samples.at(-1)?.serverFps !== fps && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
  };
  await waitForServerFps(1);
  expect(sink.stats!.samples.at(-1)?.serverFps).toBe(1);
  await act(async () =>
    renderer!.update(<DuoPanelStreams activeScreenId={3} feeds={feeds} sink={sink} />),
  );
  await act(async () => {});
  expect(requests.at(-1)?.panel).toBe(3);
  await waitForServerFps(3);
  expect(sink.stats!.samples.at(-1)?.serverFps).toBe(3);
  expect(Peer.instances).toHaveLength(2);
  await act(async () =>
    renderer!.update(
      <DuoPanelStreams activeScreenId={3} feeds={{ ...feeds, statsEnabled: false }} sink={sink} />,
    ),
  );
  expect(sink.stats).toBeNull();
}, 10_000);

test("a WebRTC panel's first loaded frame counts without frame callbacks, as in serve-sim", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });
  stubGlobal("RTCPeerConnection", Peer);
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  const requests: Array<{ url: string; authorization: string | null }> = [];
  stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Response.json({ type: "answer", sdp: "answer" });
  });
  Peer.instances = [];
  const videos: FakeVideo[] = [];
  const events = { frames: 0, streaming: false, error: null, stats: null };
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    mode: "webrtc",
    fetch: sessionTokenFetch("duo-token"),
    token: "duo-token",
    codec: "h264",
    onFrame: () => events.frames++,
    onAvccError() {},
    onWebRtcFailure() {},
  };
  await act(async () => {
    renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} sink={events} />, {
      createNodeMock: (element) => {
        if (element.type !== "video") return null;
        const video = new FakeVideo();
        videos.push(video);
        return video;
      },
    });
  });
  await act(async () => {});
  expect(requests.filter(({ url }) => url.endsWith("/webrtc/offer"))).toEqual(
    [1, 3].map((screenId) => ({
      url: `https://hub.test/helper/duo/panel/${screenId}/webrtc/offer`,
      authorization: "Bearer duo-token",
    })),
  );
  for (const peer of Peer.instances) {
    await act(async () => {
      peer.onconnectionstatechange?.();
      peer.ontrack?.({ streams: [{}], track: {} });
    });
  }
  expect(events.streaming).toBe(false);
  // Panel 1 is shown; its first frame loads while frame callbacks stay quiet.
  await act(async () => videos[0]!.fire("loadeddata"));
  expect(events.streaming).toBe(true);
  expect(events.frames).toBe(1);
});

async function connectWebRtc(feedsOverride: Partial<DuoPanelFeeds> = {}, blockPlayback = false) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  const visibility = new Set<() => void>();
  const page = {
    hidden: false,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") visibility.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") visibility.delete(listener);
    },
  };
  stubGlobal("document", page);
  stubGlobal("RTCPeerConnection", Peer);
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  const offers: string[] = [];
  stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/webrtc/offer")) offers.push(String(input));
    return Response.json({ type: "answer", sdp: "answer" });
  });
  Peer.instances = [];
  const videos: PausableVideo[] = [];
  const feeds: DuoPanelFeeds = {
    url: "https://hub.test/helper/duo",
    fetch: sessionTokenFetch(null),
    mode: "webrtc",
    codec: "h264",
    onAvccError() {},
    onWebRtcFailure() {},
    ...feedsOverride,
  };
  const sink: PanelSink = { streaming: false, error: null, stats: null };
  const render = (activeScreenId: 1 | 3, next: DuoPanelFeeds) => (
    <DuoPanelStreams activeScreenId={activeScreenId} feeds={next} sink={sink} />
  );
  await act(async () => {
    renderer = create(render(1, feeds), {
      createNodeMock: (element) => {
        if (element.type !== "video") return null;
        const video = new PausableVideo();
        video.allowed = !blockPlayback;
        video.paused = blockPlayback;
        videos.push(video);
        return video;
      },
    });
  });
  await act(async () => {});
  for (const peer of Peer.instances) {
    await act(async () => peer.ontrack?.({ streams: [{}], track: {} }));
  }
  return {
    sink,
    offers,
    videos,
    visibility,
    setHidden: (hidden: boolean) =>
      act(async () => {
        page.hidden = hidden;
        for (const listener of [...visibility]) listener();
      }),
    update: (activeScreenId: 1 | 3, next: Partial<DuoPanelFeeds> = {}) =>
      act(async () => renderer!.update(render(activeScreenId, { ...feeds, ...next }))),
  };
}

class PausableVideo extends FakeVideo {
  paused = false;
  plays = 0;
  allowed = true;
  firstFrame?: Promise<void>;
  override async play() {
    this.plays++;
    if (!this.allowed) throw new DOMException("Playback denied", "NotAllowedError");
    this.paused = false;
    await this.firstFrame;
  }
}

for (const allowInner of [true, false]) {
  test(`one Duo recovery click starts both panels (inner accepts: ${allowInner})`, async () => {
    const { videos, sink, update, offers } = await connectWebRtc({}, true);
    expect(sink.playback?.state).toBe("blocked");
    const [cover, inner] = videos;
    cover!.allowed = true;
    inner!.allowed = allowInner;
    let showInnerFrame!: () => void;
    if (allowInner) inner!.firstFrame = new Promise((resolve) => (showInnerFrame = resolve));
    const resume = sink.playback!.resume;
    await act(async () => {
      const resumed = resume();
      expect(videos.map((video) => video.plays)).toEqual([2, 2]);
      await resumed;
    });
    expect(sink.playback?.state).toBe("playing");
    expect(sink.playback?.resume).toBe(resume);
    await update(3);
    expect(sink.playback?.state).toBe(allowInner ? "starting" : "blocked");
    if (allowInner) {
      await act(async () => showInnerFrame());
    } else {
      inner!.allowed = true;
      await act(async () => sink.playback!.resume());
    }
    expect(sink.playback?.state).toBe("playing");
    expect(offers).toHaveLength(2);
  });
}

test("a panel video that the browser paused in a background tab plays again on return", async () => {
  const { videos, setHidden, offers } = await connectWebRtc();
  const [cover, inner] = videos;
  const playsBefore = cover!.plays;
  await setHidden(true);
  cover!.paused = true;
  await setHidden(false);
  expect(cover!.plays).toBe(playsBefore + 1);
  expect(cover!.paused).toBe(false);
  // A playing video is left alone, and the peer is not replaced.
  expect(inner!.plays).toBe(playsBefore);
  expect(offers).toHaveLength(2);
  expect(Peer.instances).toHaveLength(2);
});

test("a retired panel video stays paused when the tab returns, and no listener stays", async () => {
  const { videos, visibility, setHidden, update } = await connectWebRtc();
  const [cover] = videos;
  await update(1, { mode: "mjpeg" });
  const plays = cover!.plays;
  await setHidden(true);
  cover!.paused = true;
  await setHidden(false);
  expect(cover!.plays).toBe(plays);
  await act(async () => renderer!.unmount());
  renderer = undefined;
  expect(visibility.size).toBe(0);
});

test("a replaced helper at the same URL gives both WebRTC panels new offers; a handoff does not", async () => {
  const { offers, update } = await connectWebRtc();
  expect(offers).toEqual([
    "https://hub.test/helper/duo/panel/1/webrtc/offer",
    "https://hub.test/helper/duo/panel/3/webrtc/offer",
  ]);
  await update(3);
  await act(async () => {});
  expect(offers).toHaveLength(2);
  // The client's fetch for a new helper session is a new function.
  await update(3, { fetch: sessionTokenFetch(null) });
  await act(async () => {});
  expect(offers.slice(2).sort()).toEqual([
    "https://hub.test/helper/duo/panel/1/webrtc/offer",
    "https://hub.test/helper/duo/panel/3/webrtc/offer",
  ]);
});

test("stopping an MJPEG panel mid-decode revokes the frame it was decoding", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  const created: string[] = [];
  const revoked: string[] = [];
  stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL() {
        const url = `blob:frame-${created.length}`;
        created.push(url);
        return url;
      }
      static revokeObjectURL(url: string) {
        revoked.push(url);
      }
    },
  );
  const jpeg = [0xff, 0xd8, 0xff, 0xd9];
  const part = new Uint8Array([
    ...new TextEncoder().encode(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
    ),
    ...jpeg,
  ]);
  stubGlobal(
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(part);
          },
        }),
      ),
  );
  // The <img> never finishes decoding the frame before the panel stops.
  const img = {
    src: "",
    onload: null,
    onerror: null,
    removeAttribute(name: string) {
      if (name === "src") this.src = "";
    },
  };
  function Harness({ url }: { url: string | null }) {
    useMjpegPanel(url, img as unknown as HTMLImageElement);
    return null;
  }
  await act(async () => {
    renderer = create(<Harness url="https://hub.test/helper/duo/panel/1/stream.mjpeg" />);
  });
  await act(async () => {});
  expect(img.src).toBe("blob:frame-0");
  await act(async () => renderer!.update(<Harness url={null} />));
  expect(img.src).toBe("");
  expect(revoked).toEqual(["blob:frame-0"]);
});

for (const [offerStatus, reported] of [
  [503, null],
  [403, "WebRTC offer failed: HTTP 403."],
] as const) {
  test(`a shown WebRTC panel reports ${reported ? "a refused offer" : "no error for a transport retry"}`, async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubGlobal("window", {
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    });
    stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });
    stubGlobal("RTCPeerConnection", Peer);
    stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
    stubGlobal("fetch", async () => new Response(null, { status: offerStatus }));
    Peer.instances = [];
    const sink: PanelSink = { streaming: false, error: null, stats: null };
    const feeds: DuoPanelFeeds = {
      url: "https://hub.test/helper/duo",
      fetch: sessionTokenFetch(null),
      mode: "webrtc",
      codec: "h264",
      onAvccError() {},
      onWebRtcFailure() {},
    };
    await act(async () => {
      renderer = create(<DuoPanelStreams activeScreenId={1} feeds={feeds} sink={sink} />, {
        createNodeMock: (element) => (element.type === "video" ? new FakeVideo() : null),
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // A retry reconnects by itself, so the client keeps loading or reconnecting.
    expect(sink.error).toBe(reported);
    expect(sink.streaming).toBe(false);
  });
}
