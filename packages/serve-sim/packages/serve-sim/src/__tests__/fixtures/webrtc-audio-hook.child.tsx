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
let unmuteDuringSetRemote = false;
let peers: FakePeer[] = [];

class FakePeer {
  connectionState = "connected";
  iceGatheringState = "complete";
  localDescription = { type: "offer" as const, sdp: "v=0\r\nm=video 9\r\nm=audio 9" };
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
    return this.localDescription;
  }
  async setLocalDescription() {}
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    if (this.audioTransceiver) this.audioTransceiver.currentDirection = answerAudioDir;
    this.ontrack?.({ track: this.videoTrack, streams: [new FakeMediaStream([this.videoTrack])] });
    if (emitAudioTrack && desc.sdp !== undefined) {
      this.ontrack?.({ track: this.audioTrack, streams: [] });
      if (unmuteDuringSetRemote) this.audioTrack.receiveRtp();
    }
  }
  async getStats() {
    return new Map();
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
const { getStreamAudioState } = await import("../../client/webrtc-audio-stream");

let dom: Window;
let root: Root;
let latest: ReturnType<typeof useWebRtcStream> | null = null;
let streamRefs: Array<MediaStream | null> = [];

function Harness({ enabled = true }: { enabled?: boolean }) {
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
  unmuteDuringSetRemote = false;
  peers = [];
  latest = null;
  streamRefs = [];
  dom = new Window();
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    RTCPeerConnection: FakePeer,
    RTCRtpReceiver: { getCapabilities: () => ({ codecs: [] }) },
    MediaStream: FakeMediaStream,
    fetch: async (input: string) =>
      new Response(
        JSON.stringify(
          input.includes("/offer") ? { type: "answer", sdp: answerSdp } : { ok: true },
        ),
      ),
  });
  const container = dom.document.createElement("div") as unknown as HTMLDivElement;
  dom.document.body.append(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
});

test("offers audio recvonly AFTER video and exposes audio only after first unmute (RTP)", async () => {
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(peers[0]!.transceiverCalls).toEqual([
    { kind: "video", init: { direction: "recvonly" } },
    { kind: "audio", init: { direction: "recvonly" } },
  ]);
  expect(latest!.stream).not.toBeNull();
  expect(latest!.audioAvailable).toBe(false);
  expect(getStreamAudioState(latest!.stream).track).toBeNull();

  await act(async () => {
    peers[0]!.audioTrack.receiveRtp();
    await flush();
  });
  expect(latest!.audioAvailable).toBe(true);
  expect(latest!.audioTrack).toBe(peers[0]!.audioTrack as unknown as MediaStreamTrack);
  expect(streamRefs.filter(Boolean)).toHaveLength(1);
  expect(getStreamAudioState(latest!.stream).track).toBe(latest!.audioTrack);
});

test("exposes audio when first unmute fires during setRemoteDescription", async () => {
  unmuteDuringSetRemote = true;
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(latest!.audioAvailable).toBe(true);
});

test("rejects audio from SDP alone (no a=ssrc:, inactive, port 0) and from transceiver direction alone", async () => {
  // Keep transceiver direction accepted so SDP checks are exercised independently.
  for (const [sdp, dir] of [
    [AUDIO_NO_SSRC_SDP, "recvonly"],
    [AUDIO_INACTIVE_SDP, "recvonly"],
    [AUDIO_PORT_ZERO_SDP, "recvonly"],
    // Accepted SDP paired with inactive transceiver exercises transceiverAcceptsAudio independently.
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
    expect(latest!.audioAvailable).toBe(false);
    expect(getStreamAudioState(latest!.stream).track).toBeNull();
  }
});

test("waits for an actual unmute event even if track.muted starts false", async () => {
  const origSetRemote = FakePeer.prototype.setRemoteDescription;
  FakePeer.prototype.setRemoteDescription = async function (desc: RTCSessionDescriptionInit) {
    this.audioTrack.muted = false;
    return origSetRemote.call(this, desc);
  };
  try {
    await act(async () => {
      root.render(<Harness />);
      await flush();
    });
    expect(latest!.audioAvailable).toBe(false);
    await act(async () => {
      peers[0]!.audioTrack.receiveRtp();
      await flush();
    });
    expect(latest!.audioAvailable).toBe(true);
  } finally {
    FakePeer.prototype.setRemoteDescription = origSetRemote;
  }
});

test("keeps audio unavailable when accepted answer emits no audio track", async () => {
  emitAudioTrack = false;
  await act(async () => {
    root.render(<Harness />);
    await flush();
  });
  expect(latest!.stream).not.toBeNull();
  expect(latest!.audioAvailable).toBe(false);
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
  expect(latest!.audioAvailable).toBe(true);
  const firstStream = latest!.stream!;

  // Peer restart hides audio until new peer receives RTP.
  await act(async () => {
    latest!.retry();
    await flush();
  });
  expect(peers[0]!.closed).toBe(true);
  expect(getStreamAudioState(firstStream).track).toBeNull();
  expect(latest!.audioAvailable).toBe(false);

  await act(async () => {
    peers[1]!.audioTrack.receiveRtp();
    await flush();
  });
  expect(latest!.audioAvailable).toBe(true);
  const secondStream = latest!.stream!;

  // Audio track ending clears audio without retrying video.
  await act(async () => {
    peers[1]!.audioTrack.end();
    await flush();
  });
  expect(latest!.audioAvailable).toBe(false);
  expect(latest!.stream).toBe(secondStream);
  expect(peers[1]!.closed).toBe(false);
  expect(peers[1]!.audioTrack.listeners).toEqual({ ended: 0, unmute: 0 });

  // Unmount closes peer and cleans up listeners.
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
