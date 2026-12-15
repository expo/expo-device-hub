import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  muted = true;
  onended: (() => void) | null = null;
  listeners = { ended: 0, unmute: 0 };
  constructor(readonly kind: "audio" | "video") {
    super();
  }
  override addEventListener(
    t: string,
    l: EventListenerOrEventListenerObject | null,
    o?: boolean | AddEventListenerOptions,
  ) {
    if (t === "ended" || t === "unmute") this.listeners[t] += 1;
    super.addEventListener(t, l, o);
  }
  override removeEventListener(
    t: string,
    l: EventListenerOrEventListenerObject | null,
    o?: boolean | AddEventListenerOptions,
  ) {
    if (t === "ended" || t === "unmute") this.listeners[t] -= 1;
    super.removeEventListener(t, l, o);
  }
  receiveRtp() {
    this.muted = false;
    this.dispatchEvent(new Event("unmute"));
  }
  end() {
    this.readyState = "ended";
    this.onended?.();
    this.dispatchEvent(new Event("ended"));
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

let answerSdp = "";
let answerAudioDir: RTCRtpTransceiverDirection | null = "recvonly";
let emitAudioTrack = true;
let audioBeforeVideo = false;
let unmuteDuringSetRemote = false;
let statsAudioLevel = 0;
let peers: FakePeer[] = [];
let refuseMungedOffer = false;
let postedOffers: string[] = [];
const BROWSER_OFFER =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1";

class FakePeer {
  connectionState = "connected";
  iceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = null;
  localCalls: Array<string | undefined> = [];
  transceiverCalls: Array<{ kind: string; init?: RTCRtpTransceiverInit }> = [];
  audioTransceiver: { currentDirection: RTCRtpTransceiverDirection | null } | null = null;
  ontrack?: (event: { track: FakeTrack; streams: FakeMediaStream[] }) => void;
  videoTrack = new FakeTrack("video");
  audioTrack = new FakeTrack("audio");
  closed = false;

  constructor() {
    peers.push(this);
  }
  addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
    this.transceiverCalls.push({ kind, init });
    if (kind === "audio") {
      this.audioTransceiver = { currentDirection: null };
      return this.audioTransceiver;
    }
    return { setCodecPreferences() {} };
  }
  async createOffer() {
    return { type: "offer" as const, sdp: BROWSER_OFFER };
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localCalls.push(desc.sdp);
    // As the spec says and Firefox does: a changed offer is refused.
    if (refuseMungedOffer && desc.sdp !== BROWSER_OFFER)
      throw new Error("InvalidModificationError");
    this.localDescription = desc;
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    if (this.audioTransceiver) this.audioTransceiver.currentDirection = answerAudioDir;
    const emitVideo = () =>
      this.ontrack?.({ track: this.videoTrack, streams: [new FakeMediaStream([this.videoTrack])] });
    const emitAudio = () => {
      if (!emitAudioTrack || desc.sdp === undefined) return;
      this.ontrack?.({ track: this.audioTrack, streams: [] });
      if (unmuteDuringSetRemote) this.audioTrack.receiveRtp();
    };
    if (audioBeforeVideo) {
      emitAudio();
      emitVideo();
    } else {
      emitVideo();
      emitAudio();
    }
  }
  async getStats() {
    return new Map<string, Record<string, unknown>>([
      ["v", { id: "v", type: "inbound-rtp", kind: "video", framesReceived: 10, framesDecoded: 10 }],
      ["a", { id: "a", type: "inbound-rtp", kind: "audio", audioLevel: statsAudioLevel }],
    ]);
  }
  close() {
    this.closed = true;
  }
}

const AUDIO_ACCEPTED_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=ssrc:1 cname:v\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:2 cname:a";
const AUDIO_NO_SSRC_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=ssrc:1 cname:v\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly";
const AUDIO_INACTIVE_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive";
const AUDIO_PORT_ZERO_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:2 cname:a";

const { useWebRtcStream } = await import("../../client/hooks/use-webrtc-stream");
const { getStreamAudioState, subscribeStreamAudioState } =
  await import("../../client/webrtc-audio-stream");

let dom: Window;
let root: Root;
let latest: ReturnType<typeof useWebRtcStream> | null = null;
let streamRefs: Array<MediaStream | null> = [];
let renderCount = 0;

function Harness({ enabled = true }: { enabled?: boolean }) {
  renderCount += 1;
  latest = useWebRtcStream({
    offerUrl: "http://127.0.0.1:9999/webrtc/offer",
    closeUrl: "http://127.0.0.1:9999/webrtc/close",
    enabled,
  });
  if (streamRefs.at(-1) !== latest.stream) streamRefs.push(latest.stream);
  return null;
}

const flush = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};

beforeEach(() => {
  answerSdp = AUDIO_ACCEPTED_SDP;
  answerAudioDir = "recvonly";
  emitAudioTrack = true;
  audioBeforeVideo = false;
  unmuteDuringSetRemote = false;
  statsAudioLevel = 0;
  peers = [];
  refuseMungedOffer = false;
  postedOffers = [];
  latest = null;
  streamRefs = [];
  renderCount = 0;
  dom = new Window();
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    RTCPeerConnection: FakePeer,
    RTCRtpReceiver: { getCapabilities: () => ({ codecs: [] }) },
    MediaStream: FakeMediaStream,
    fetch: async (input: string, init?: RequestInit) => {
      if (input.includes("/offer")) postedOffers.push(JSON.parse(String(init?.body)).sdp);
      return new Response(
        JSON.stringify(
          input.includes("/offer") ? { type: "answer", sdp: answerSdp } : { ok: true },
        ),
      );
    },
  });
  const container = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.append(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
});

test("offers audio recvonly AFTER video, gates on first unmute, and avoids host re-renders", async () => {
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(peers[0]!.transceiverCalls).toEqual([
    { kind: "video", init: { direction: "recvonly" } },
    { kind: "audio", init: { direction: "recvonly" } },
  ]);
  expect(latest!.stream).not.toBeNull();
  expect(getStreamAudioState(latest!.stream).track).toBeNull();

  const rendersBeforeUnmute = renderCount;
  await act(async () => {
    peers[0]!.audioTrack.receiveRtp();
    await flush();
  });
  expect(getStreamAudioState(latest!.stream).track).toBe(
    peers[0]!.audioTrack as unknown as MediaStreamTrack,
  );
  // WeakMap update does not re-render the host App component or change the video MediaStream ref.
  expect(renderCount).toBe(rendersBeforeUnmute);
  expect(streamRefs.filter(Boolean)).toHaveLength(1);
});

test("asks for stereo Opus in the offer it sets and posts, also when munging is refused", async () => {
  const stereoFmtp = "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1";
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(peers[0]!.localCalls).toHaveLength(1);
  expect(peers[0]!.localCalls[0]).toContain(stereoFmtp);
  expect(postedOffers).toHaveLength(1);
  expect(postedOffers[0]).toContain(stereoFmtp);

  await act(async () => root.unmount());
  root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as never);
  refuseMungedOffer = true;
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  const peer = peers.at(-1)!;
  expect(peer.localCalls).toEqual([expect.stringContaining(stereoFmtp), BROWSER_OFFER]);
  expect(peer.localDescription?.sdp).toBe(BROWSER_OFFER);
  // The server still reads stereo=1 and encodes 2 channels.
  expect(postedOffers.at(-1)).toContain(stereoFmtp);
  expect(latest!.stream).not.toBeNull();
});

test("handles audio ontrack arriving before video ontrack and unmute during setRemoteDescription", async () => {
  audioBeforeVideo = true;
  unmuteDuringSetRemote = true;
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(getStreamAudioState(latest!.stream).track).toBe(
    peers[0]!.audioTrack as unknown as MediaStreamTrack,
  );
});

test("rejects audio from SDP alone (no a=ssrc:, inactive, port 0) and from transceiver direction alone", async () => {
  for (const [sdp, dir] of [
    [AUDIO_NO_SSRC_SDP, "recvonly"],
    [AUDIO_INACTIVE_SDP, "recvonly"],
    [AUDIO_PORT_ZERO_SDP, "recvonly"],
    [AUDIO_ACCEPTED_SDP, "inactive"],
  ] as const) {
    answerSdp = sdp;
    answerAudioDir = dir;
    await act(async () => {
      root.render(<Harness enabled={false} />);
      await flush();
    });
    await act(async () => {
      root.render(<Harness enabled />);
      await flush();
    });
    await act(async () => {
      peers.at(-1)!.audioTrack.receiveRtp();
      await flush();
    });
    expect(latest!.stream).not.toBeNull();
    expect(getStreamAudioState(latest!.stream).track).toBeNull();
  }
});

test("waits for an actual unmute event even if track.muted starts false, and keeps hidden without track", async () => {
  emitAudioTrack = false;
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(getStreamAudioState(latest!.stream).track).toBeNull();

  emitAudioTrack = true;
  const origSetRemote = FakePeer.prototype.setRemoteDescription;
  FakePeer.prototype.setRemoteDescription = async function (desc: RTCSessionDescriptionInit) {
    this.audioTrack.muted = false;
    return origSetRemote.call(this, desc);
  };
  try {
    await act(async () => {
      latest!.retry();
      await flush();
    });
    expect(getStreamAudioState(latest!.stream).track).toBeNull();
    await act(async () => {
      peers.at(-1)!.audioTrack.receiveRtp();
      await flush();
    });
    expect(getStreamAudioState(latest!.stream).track).toBe(
      peers.at(-1)!.audioTrack as unknown as MediaStreamTrack,
    );
  } finally {
    FakePeer.prototype.setRemoteDescription = origSetRemote;
  }
});

test("publishes inbound-rtp audio stats activity to WeakMap without re-rendering host", async () => {
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  await act(async () => {
    peers[0]!.audioTrack.receiveRtp();
    await flush();
  });
  const rendersBefore = renderCount;
  statsAudioLevel = 0.3;
  // Wait for the stall watchdog's 1s stats tick to poll getStats() and publish audio activity.
  await act(async () => new Promise((r) => setTimeout(r, 1150)));
  expect(getStreamAudioState(latest!.stream).statsActive).toBe(true);
  expect(renderCount).toBe(rendersBefore);
});

test("hides audio on peer restart, audio track end (without retrying video), and unmount", async () => {
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  await act(async () => {
    peers[0]!.audioTrack.receiveRtp();
    await flush();
  });
  const firstStream = latest!.stream!;
  expect(getStreamAudioState(firstStream).track).not.toBeNull();
  const seen: Array<MediaStreamTrack | null> = [];
  const unsubscribe = subscribeStreamAudioState(firstStream, (state) => seen.push(state.track));

  await act(async () => {
    latest!.retry();
    await flush();
  });
  expect(peers[0]!.closed).toBe(true);
  expect(getStreamAudioState(firstStream).track).toBeNull();
  expect(getStreamAudioState(latest!.stream).track).toBeNull();
  // Subscribers (SimulatorView, Duo) learn of the restart without polling.
  expect(seen).toEqual([null]);
  unsubscribe();

  await act(async () => {
    peers[1]!.audioTrack.receiveRtp();
    await flush();
  });
  const secondStream = latest!.stream!;
  expect(getStreamAudioState(secondStream).track).not.toBeNull();

  await act(async () => {
    peers[1]!.audioTrack.end();
    await flush();
  });
  expect(getStreamAudioState(secondStream).track).toBeNull();
  expect(latest!.stream).toBe(secondStream);
  expect(peers[1]!.closed).toBe(false);
  expect(peers[1]!.audioTrack.listeners).toEqual({ ended: 0, unmute: 0 });

  await act(async () => {
    latest!.retry();
    await flush();
  });
  const third = peers[2]!;
  expect(third.audioTrack.listeners).toEqual({ ended: 1, unmute: 1 });
  await act(async () => {
    root.unmount();
    await flush();
  });
  expect(third.closed).toBe(true);
  expect(third.audioTrack.listeners).toEqual({ ended: 0, unmute: 0 });
});
