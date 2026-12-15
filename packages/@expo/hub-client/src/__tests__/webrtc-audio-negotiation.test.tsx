import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  type DuoPanelElement,
  type DuoPanelFeeds,
  useDuoPanelStreams,
} from "../duo/useDuoPanelStreams";
import { sessionTokenFetch } from "../session-token";
import { useWebRtcStream } from "../useWebRtcStream";
import { answerAcceptsAudio, offerStereoOpus } from "../webrtc-audio";
import { createGlobalStubs } from "./test-globals";

const SENDS_AUDIO_SDP = [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 102",
  "a=mid:0",
  "a=ssrc:1111 cname:v",
  "a=sendonly",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=mid:1",
  "a=ssrc:2222 cname:a",
  "a=sendonly",
  "",
].join("\r\n");
// The answer of serve-emu before audio support: sendonly, no a=ssrc:, no audio RTP.
const OLD_SERVE_EMU_SDP = [
  "v=0",
  "m=video 53128 UDP/TLS/RTP/SAVPF 102",
  "a=mid:0",
  "a=ssrc:1551767396 cname:serve-emu",
  "a=sendonly",
  "m=audio 53128 UDP/TLS/RTP/SAVPF 111",
  "a=mid:1",
  "a=sendonly",
  "",
].join("\r\n");
const INACTIVE_AUDIO_SDP = SENDS_AUDIO_SDP.replace(/a=sendonly\r\n$/, "a=inactive\r\n");

class FakeTrack {
  readyState: MediaStreamTrackState = "live";
  onended: (() => void) | null = null;
  readonly listeners = new Map<string, Set<() => void>>();
  constructor(
    readonly kind: "video" | "audio",
    public muted: boolean,
  ) {}
  addEventListener(type: string, listener: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
  fire(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  unmute() {
    this.muted = false;
    this.fire("unmute");
  }
  end() {
    this.readyState = "ended";
    this.fire("ended");
    this.onended?.();
  }
}

// Shaped like Chrome's offer: its Opus fmtp line has no stereo parameter.
const CHROME_OFFER_SDP = [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 102",
  "a=rtpmap:102 H264/90000",
  "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "",
].join("\r\n");

class AudioTestPeer {
  static instances: AudioTestPeer[] = [];
  /** Set to make setLocalDescription refuse an offer that differs from createOffer's. */
  static refuseChangedOffer = false;
  /** While set, setLocalDescription waits for it. */
  static gate: Promise<void> | null = null;
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription: RTCSessionDescriptionInit | null = null;
  setLocalCalls: RTCSessionDescriptionInit[] = [];
  transceivers: Array<{ kind: string; init?: RTCRtpTransceiverInit }> = [];
  closeCount = 0;
  ontrack?: (event: { streams: object[]; track: FakeTrack }) => void;
  constructor() {
    AudioTestPeer.instances.push(this);
  }
  addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
    this.transceivers.push({ kind, init });
    return {};
  }
  createOffer = async (): Promise<RTCSessionDescriptionInit> => ({
    type: "offer",
    sdp: CHROME_OFFER_SDP,
  });
  setLocalDescription = async (description: RTCSessionDescriptionInit) => {
    this.setLocalCalls.push(description);
    if (AudioTestPeer.gate) await AudioTestPeer.gate;
    if (AudioTestPeer.refuseChangedOffer && description.sdp !== CHROME_OFFER_SDP) {
      throw new DOMException(
        "The SDP does not match the previously generated SDP.",
        "InvalidModificationError",
      );
    }
    this.localDescription = description;
  };
  setRemoteDescription = async () => {};
  getStats = async () => new Map();
  close() {
    this.closeCount++;
  }
  emitTrack(track: FakeTrack, stream: object = { id: `${track.kind}-stream` }) {
    this.ontrack?.({ streams: [stream], track });
  }
}

const { stubGlobal, restoreGlobals } = createGlobalStubs();
const postedOffers: string[] = [];
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
  AudioTestPeer.instances = [];
  AudioTestPeer.refuseChangedOffer = false;
  AudioTestPeer.gate = null;
  postedOffers.length = 0;
});

function stubWebRtc(answerSdp: string) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", {
    hidden: false,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  });
  stubGlobal("RTCPeerConnection", AudioTestPeer);
  stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
  stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    postedOffers.push((JSON.parse(String(init?.body)) as { sdp: string }).sdp);
    return Response.json({ type: "answer", sdp: answerSdp });
  });
}

async function mountStream(answerSdp: string) {
  stubWebRtc(answerSdp);
  let state!: ReturnType<typeof useWebRtcStream>;
  function Harness({ enabled }: { enabled: boolean }) {
    state = useWebRtcStream({
      offerUrl: "https://hub.test/webrtc/offer",
      closeUrl: "https://hub.test/webrtc/close",
      enabled,
      codec: "h264",
      allowCodecFallback: false,
    });
    return null;
  }
  await act(async () => void (renderer = create(<Harness enabled />)));
  return {
    get state() {
      return state;
    },
    get peer() {
      return AudioTestPeer.instances.at(-1)!;
    },
    setEnabled: (enabled: boolean) =>
      act(async () => renderer!.update(<Harness enabled={enabled} />)),
  };
}

const asTrack = (track: FakeTrack) => track as unknown as MediaStreamTrack;

describe("answerAcceptsAudio", () => {
  test("accepts an audio m-line that sends audio with an SSRC", () => {
    expect(answerAcceptsAudio(SENDS_AUDIO_SDP)).toBe(true);
    expect(
      answerAcceptsAudio("v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 111\na=sendrecv\na=ssrc:99 cname:a"),
    ).toBe(true);
    // A session-level direction applies when the media section has none.
    expect(
      answerAcceptsAudio("v=0\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:42 x"),
    ).toBe(true);
    // No direction at all means sendrecv (RFC 3264).
    expect(answerAcceptsAudio("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:42 x")).toBe(true);
  });

  test("rejects old serve-emu, inactive, port 0, recvonly, video-only, and missing answers", () => {
    for (const sdp of [
      OLD_SERVE_EMU_SDP,
      INACTIVE_AUDIO_SDP,
      "v=0\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 0/2 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\na=ssrc:1 cname:a",
      "v=0\r\na=inactive\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc-group:FID 1 2",
      // The video section's SSRC must not count for audio.
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\nm=video 9 X 1\r\na=ssrc:1 v",
      "v=0\nm=video 9 UDP/TLS/RTP/SAVPF 102\na=ssrc:1 cname:v",
      "",
      undefined,
    ]) {
      expect(answerAcceptsAudio(sdp)).toBe(false);
    }
  });
});

describe("offerStereoOpus", () => {
  test("adds stereo=1 to the Opus fmtp line only", () => {
    expect(offerStereoOpus(CHROME_OFFER_SDP)).toBe(
      CHROME_OFFER_SDP.replace(
        "a=fmtp:111 minptime=10;useinbandfec=1",
        "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1",
      ),
    );
  });

  test("adds an fmtp line after the rtpmap when Opus has none, and keeps LF line ends", () => {
    const sdp = "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 109\na=rtpmap:109 OPUS/48000/2\na=sendrecv\n";
    expect(offerStereoOpus(sdp)).toBe(
      "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 109\na=rtpmap:109 OPUS/48000/2\na=fmtp:109 stereo=1\na=sendrecv\n",
    );
  });

  test("writes a well-formed line for empty or trailing-semicolon params and any case", () => {
    const line = (params: string) =>
      `v=0\r\nm=audio 9 X 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 ${params}\r\n`;
    expect(offerStereoOpus(line(""))).toBe(line("stereo=1"));
    expect(offerStereoOpus(line("minptime=10;"))).toBe(line("minptime=10;stereo=1"));
    expect(offerStereoOpus(line("STEREO=0;useinbandfec=1"))).toBe(line("stereo=1;useinbandfec=1"));
  });

  test("turns stereo=0 into stereo=1 and leaves stereo=1 alone", () => {
    const mono = CHROME_OFFER_SDP.replace("useinbandfec=1", "stereo=0;useinbandfec=1");
    expect(offerStereoOpus(mono)).toBe(
      CHROME_OFFER_SDP.replace("useinbandfec=1", "stereo=1;useinbandfec=1"),
    );
    const stereo = offerStereoOpus(CHROME_OFFER_SDP);
    expect(offerStereoOpus(stereo)).toBe(stereo);
  });

  test("leaves an offer with no Opus in an audio section unchanged", () => {
    for (const sdp of [
      "",
      "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n",
      // An Opus rtpmap outside an audio section is not audio.
      "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000\r\n",
    ]) {
      expect(offerStereoOpus(sdp)).toBe(sdp);
    }
  });
});

describe("useWebRtcStream audio negotiation", () => {
  test("offers recvonly audio after video", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    expect(h.peer.transceivers).toEqual([
      { kind: "video", init: { direction: "recvonly" } },
      { kind: "audio", init: { direction: "recvonly" } },
    ]);
  });

  test("asks for stereo Opus in the local description and in the posted offer", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const stereo = offerStereoOpus(CHROME_OFFER_SDP);
    expect(stereo).not.toBe(CHROME_OFFER_SDP);
    expect(h.peer.setLocalCalls.map((call) => call.sdp)).toEqual([stereo]);
    expect(postedOffers).toEqual([stereo]);
  });

  test("a browser that refuses the changed offer gets the original offer", async () => {
    AudioTestPeer.refuseChangedOffer = true;
    const h = await mountStream(SENDS_AUDIO_SDP);
    expect(h.peer.setLocalCalls.map((call) => call.sdp)).toEqual([
      offerStereoOpus(CHROME_OFFER_SDP),
      CHROME_OFFER_SDP,
    ]);
    expect(postedOffers).toEqual([CHROME_OFFER_SDP]);
    expect(h.state.error).toBeFalsy();
    expect(h.state.failure).toBeFalsy();
  });

  test("a stop during the changed offer does not try the original offer", async () => {
    AudioTestPeer.refuseChangedOffer = true;
    let open!: () => void;
    AudioTestPeer.gate = new Promise<void>((done) => (open = done));
    const h = await mountStream(SENDS_AUDIO_SDP);
    await act(async () => renderer!.unmount());
    renderer = undefined;
    await act(async () => open());
    expect(h.peer.setLocalCalls).toHaveLength(1);
  });

  test("shows audio only after the track's first unmute, and keeps it out of the video stream", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const videoStream = { id: "video-only" };
    await act(async () => h.peer.emitTrack(new FakeTrack("video", false), videoStream));
    await act(async () => h.state.markFrameDecoded());
    expect<object | null>(h.state.stream).toBe(videoStream);

    const audio = new FakeTrack("audio", true);
    await act(async () => h.peer.emitTrack(audio));
    expect(h.state.audioTrack).toBeNull();

    await act(async () => audio.unmute());
    expect(h.state.audioTrack).toBe(asTrack(audio));
    expect<object | null>(h.state.stream).toBe(videoStream);

    // An ended audio track hides audio and does not touch video.
    await act(async () => audio.end());
    expect(h.state.audioTrack).toBeNull();
    expect<object | null>(h.state.stream).toBe(videoStream);
    expect(h.peer.closeCount).toBe(0);
    expect(audio.listenerCount("ended")).toBe(0);
  });

  test("a stream shared by video and audio gives the video element the video track only", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    class TestMediaStream {
      constructor(readonly tracks: FakeTrack[]) {}
      getAudioTracks = () => this.tracks.filter((track) => track.kind === "audio");
    }
    stubGlobal("MediaStream", TestMediaStream);
    const video = new FakeTrack("video", false);
    const audio = new FakeTrack("audio", false);
    const shared = new TestMediaStream([video, audio]);
    await act(async () => h.peer.emitTrack(video, shared));
    await act(async () => h.peer.emitTrack(audio, shared));
    const stream = h.state.stream as unknown as TestMediaStream;
    expect(stream).not.toBe(shared);
    expect(stream.tracks).toEqual([video]);
    expect(h.state.audioTrack).toBe(asTrack(audio));
  });

  test("an audio track from a peer closed for a retry is ignored", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const peer = h.peer;
    const video = new FakeTrack("video", false) as FakeTrack & { onended?: () => void };
    await act(async () => peer.emitTrack(video));
    // The video track ends: the peer closes and a retry waits, while the effect still runs.
    await act(async () => video.onended?.());
    expect(peer.closeCount).toBe(1);
    const audio = new FakeTrack("audio", false);
    await act(async () => peer.emitTrack(audio));
    expect(audio.listenerCount("ended")).toBe(0);
    expect(h.state.audioTrack).toBeNull();
  });

  test("a track that arrives already unmuted shows at once", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const audio = new FakeTrack("audio", false);
    await act(async () => h.peer.emitTrack(audio));
    expect(h.state.audioTrack).toBe(asTrack(audio));
  });

  test("a second audio track replaces the first and drops its listeners", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const first = new FakeTrack("audio", false);
    await act(async () => h.peer.emitTrack(first));
    expect(h.state.audioTrack).toBe(asTrack(first));
    const second = new FakeTrack("audio", true);
    await act(async () => h.peer.emitTrack(second));
    expect(h.state.audioTrack).toBeNull();
    expect(first.listenerCount("ended")).toBe(0);
    await act(async () => first.end());
    await act(async () => second.unmute());
    expect(h.state.audioTrack).toBe(asTrack(second));
  });

  for (const [name, sdp] of [
    ["old serve-emu (sendonly, no SSRC)", OLD_SERVE_EMU_SDP],
    ["inactive", INACTIVE_AUDIO_SDP],
  ] as const) {
    test(`never shows audio for the ${name} answer, even if the track unmutes`, async () => {
      const h = await mountStream(sdp);
      const audio = new FakeTrack("audio", true);
      await act(async () => {
        h.peer.emitTrack(new FakeTrack("video", false), { id: "video" });
        h.peer.emitTrack(audio);
      });
      expect(audio.listenerCount("unmute")).toBe(0);
      await act(async () => audio.unmute());
      expect(h.state.audioTrack).toBeNull();
      expect<object | null>(h.state.stream).toEqual({ id: "video" });
    });
  }

  test("restart and disable hide audio and remove the track's listeners", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const first = new FakeTrack("audio", true);
    await act(async () => h.peer.emitTrack(first));
    expect(first.listenerCount("unmute")).toBe(1);

    await act(async () => h.state.restart());
    expect(AudioTestPeer.instances).toHaveLength(2);
    expect(first.listenerCount("unmute")).toBe(0);
    expect(first.listenerCount("ended")).toBe(0);
    await act(async () => first.unmute());
    expect(h.state.audioTrack).toBeNull();

    const second = new FakeTrack("audio", false);
    await act(async () => h.peer.emitTrack(second));
    expect(h.state.audioTrack).toBe(asTrack(second));
    await h.setEnabled(false);
    expect(h.state.audioTrack).toBeNull();
    expect(second.listenerCount("ended")).toBe(0);
  });

  test("unmount removes the track's listeners", async () => {
    const h = await mountStream(SENDS_AUDIO_SDP);
    const audio = new FakeTrack("audio", true);
    await act(async () => h.peer.emitTrack(audio));
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(audio.listenerCount("unmute")).toBe(0);
    expect(audio.listenerCount("ended")).toBe(0);
  });
});

describe("useDuoPanelStreams audio", () => {
  test("keeps one audio track across folds and clears it on restart", async () => {
    stubWebRtc(SENDS_AUDIO_SDP);
    const panel = (): DuoPanelElement => ({
      kind: "video",
      element: {
        tagName: "VIDEO",
        srcObject: null,
        addEventListener() {},
        removeEventListener() {},
        play: async () => {},
      } as unknown as HTMLVideoElement,
    });
    const elements: Record<1 | 3, DuoPanelElement> = { 1: panel(), 3: panel() };
    const feeds: DuoPanelFeeds = {
      url: "https://hub.test/helper/duo",
      fetch: sessionTokenFetch(null),
      mode: "webrtc",
      codec: "h264",
      onAvccError() {},
      onWebRtcFailure() {},
    };
    let result!: ReturnType<typeof useDuoPanelStreams>;
    function Harness({ active, generation = 0 }: { active: 1 | 3; generation?: number }) {
      result = useDuoPanelStreams({ ...feeds, restartGeneration: generation }, elements, active);
      return null;
    }

    await act(async () => void (renderer = create(<Harness active={1} />)));
    expect(AudioTestPeer.instances).toHaveLength(2);
    // Both panels ask for stereo.
    for (const peer of AudioTestPeer.instances) {
      expect(peer.localDescription?.sdp).toBe(offerStereoOpus(CHROME_OFFER_SDP));
    }
    const coverAudio = new FakeTrack("audio", true);
    const innerAudio = new FakeTrack("audio", true);
    await act(async () => {
      AudioTestPeer.instances[0]!.emitTrack(coverAudio);
      AudioTestPeer.instances[1]!.emitTrack(innerAudio);
    });
    expect(result.audioTrack).toBeNull();

    await act(async () => {
      coverAudio.unmute();
      innerAudio.unmute();
    });
    expect(result.audioTrack).toBe(asTrack(coverAudio));

    // A fold keeps the playing track, so the viewer's unmute survives it.
    await act(async () => renderer!.update(<Harness active={3} />));
    expect(result.audioTrack).toBe(asTrack(coverAudio));

    await act(async () => coverAudio.end());
    expect(result.audioTrack).toBe(asTrack(innerAudio));

    await act(async () => renderer!.update(<Harness active={3} generation={1} />));
    expect(result.audioTrack).toBeNull();
  });
});
