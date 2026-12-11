import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  type DuoPanelElement,
  type DuoPanelFeeds,
  useDuoPanelStreams,
} from "../duo/useDuoPanelStreams";
import { sessionTokenFetch } from "../session-token";
import { useWebRtcStream } from "../useWebRtcStream";
import {
  answerAcceptsAudio,
  clampAudioVolume,
  DEFAULT_DEVICE_AUDIO_VOLUME,
  DEVICE_AUDIO_VOLUME_STORAGE_KEY,
  readStoredAudioVolume,
  writeStoredAudioVolume,
} from "../webrtc-audio";
import { createGlobalStubs } from "./test-globals";

const AUDIO_OK_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=mid:0\r\na=ssrc:1111 cname:v\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=ssrc:2222 cname:a\r\na=sendonly\r\n";
const OLD_SERVE_EMU_SDP =
  "v=0\r\nm=video 53128 UDP/TLS/RTP/SAVPF 102\r\na=mid:0\r\na=ssrc:1551767396 cname:serve-emu\r\na=sendonly\r\nm=audio 53128 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=sendonly\r\n";
const INACTIVE_AUDIO_SDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=mid:0\r\na=ssrc:1111 cname:v\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=ssrc:2222 cname:a\r\na=inactive\r\n";

class FakeTrack extends EventTarget {
  readyState: MediaStreamTrackState = "live";
  onended: (() => void) | null = null;
  private counts = new Map<string, number>();
  constructor(
    readonly kind: "video" | "audio",
    public muted = true,
  ) {
    super();
  }
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
    super.addEventListener(type, listener, options);
  }
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    this.counts.set(type, Math.max(0, (this.counts.get(type) ?? 0) - 1));
    super.removeEventListener(type, listener, options);
  }
  listeners = (type: string) => this.counts.get(type) ?? 0;
  unmute() {
    this.muted = false;
    this.dispatchEvent(new Event("unmute"));
  }
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
    this.onended?.();
  }
}

class AudioTestPeer {
  static instances: AudioTestPeer[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription = { type: "offer", sdp: "v=0\r\nm=video 9\r\nm=audio 9\r\n" };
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
  createOffer = async () => this.localDescription;
  setLocalDescription = async () => {};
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
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
  AudioTestPeer.instances = [];
});

function stubWebRtcGlobals(answerSdp: string) {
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
  stubGlobal("fetch", async () => Response.json({ type: "answer", sdp: answerSdp }));
}

async function mountStream(answerSdp: string) {
  stubWebRtcGlobals(answerSdp);
  let state!: ReturnType<typeof useWebRtcStream>;
  function Harness({ enabled = true }: { enabled?: boolean }) {
    state = useWebRtcStream({
      offerUrl: "https://hub.test/webrtc/offer",
      closeUrl: "https://hub.test/webrtc/close",
      enabled,
      codec: "h264",
      allowCodecFallback: false,
    });
    return null;
  }
  await act(async () => void (renderer = create(<Harness />)));
  return {
    get state() {
      return state;
    },
    setEnabled: (enabled: boolean) =>
      act(async () => renderer!.update(<Harness enabled={enabled} />)),
  };
}

describe("answerAcceptsAudio and volume storage", () => {
  test("accepts active sendonly/sendrecv m=audio with a=ssrc: and rejects old serve-emu, inactive, and port-0 answers", () => {
    const valid = [
      AUDIO_OK_SDP,
      "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 111\na=sendrecv\na=ssrc:99 cname:a",
      "v=0\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:42 cname:a",
    ];
    const invalid = [
      OLD_SERVE_EMU_SDP,
      INACTIVE_AUDIO_SDP,
      "v=0\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 0/2 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\na=ssrc:1 cname:a",
      "v=0\nm=video 9 UDP/TLS/RTP/SAVPF 102\na=ssrc:1 cname:v",
      undefined,
    ];
    for (const sdp of valid) expect(answerAcceptsAudio(sdp)).toBe(true);
    for (const sdp of invalid) expect(answerAcceptsAudio(sdp)).toBe(false);
  });

  test("clamps, persists, and degrades safely when storage throws", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    expect(readStoredAudioVolume(storage)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    writeStoredAudioVolume(0.42, storage);
    expect(readStoredAudioVolume(storage)).toBe(0.42);
    for (const [raw, expected] of [
      ["2.5", 1],
      ["-0.5", 0],
      ["bad", DEFAULT_DEVICE_AUDIO_VOLUME],
    ] as const) {
      store.set(DEVICE_AUDIO_VOLUME_STORAGE_KEY, raw);
      expect(readStoredAudioVolume(storage)).toBe(expected);
    }
    expect(clampAudioVolume(Number.NaN)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    const throwing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readStoredAudioVolume(throwing)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    expect(() => writeStoredAudioVolume(0.5, throwing)).not.toThrow();
  });
});

describe("useWebRtcStream audio negotiation", () => {
  test("offers recvonly audio after video and reveals audio only after SDP acceptance, track arrival, and first unmute", async () => {
    const h = await mountStream(AUDIO_OK_SDP);
    const peer = AudioTestPeer.instances[0]!;
    expect(peer.transceivers).toEqual([
      { kind: "video", init: { direction: "recvonly" } },
      { kind: "audio", init: { direction: "recvonly" } },
    ]);

    const videoStream = { id: "video-only" };
    await act(async () => peer.emitTrack(new FakeTrack("video", false), videoStream));
    await act(async () => h.state.markFrameDecoded());
    expect<object | null>(h.state.stream).toBe(videoStream);
    expect(h.state.audioAvailable).toBe(false);

    const audioTrack = new FakeTrack("audio", true);
    await act(async () => peer.emitTrack(audioTrack, { id: "audio-stream" }));
    expect<object | null>(h.state.stream).toBe(videoStream);
    expect(h.state.audioAvailable).toBe(false);

    await act(async () => audioTrack.unmute());
    expect(h.state.audioAvailable).toBe(true);
    expect(h.state.audioTrack).toBe(audioTrack as unknown as MediaStreamTrack);
    await act(async () => audioTrack.end());
    expect(h.state.audioAvailable).toBe(false);
    expect(h.state.audioTrack).toBeNull();
    expect<object | null>(h.state.stream).toBe(videoStream);
    expect(peer.closeCount).toBe(0);
  });

  test("keeps audio hidden against old serve-emu/inactive answers and cleans up listeners on restart/disable", async () => {
    for (const sdp of [OLD_SERVE_EMU_SDP, INACTIVE_AUDIO_SDP]) {
      const h = await mountStream(sdp);
      const audioTrack = new FakeTrack("audio", true);
      await act(async () => {
        AudioTestPeer.instances.at(-1)!.emitTrack(new FakeTrack("video", false), { id: "video" });
        AudioTestPeer.instances.at(-1)!.emitTrack(audioTrack);
        audioTrack.unmute();
      });
      expect(h.state.audioAvailable).toBe(false);
      await act(async () => renderer?.unmount());
      renderer = undefined;
    }

    const h = await mountStream(AUDIO_OK_SDP);
    const firstAudio = new FakeTrack("audio", true);
    await act(async () => AudioTestPeer.instances.at(-1)!.emitTrack(firstAudio));
    expect(firstAudio.listeners("unmute")).toBe(1);

    await act(async () => h.state.restart());
    expect(firstAudio.listeners("unmute")).toBe(0);
    expect(firstAudio.listeners("ended")).toBe(0);
    await act(async () => firstAudio.unmute());
    expect(h.state.audioAvailable).toBe(false);

    const secondAudio = new FakeTrack("audio", false);
    await act(async () => AudioTestPeer.instances.at(-1)!.emitTrack(secondAudio));
    expect(h.state.audioAvailable).toBe(true);
    await h.setEnabled(false);
    expect(h.state.audioAvailable).toBe(false);
    expect(secondAudio.listeners("ended")).toBe(0);
  });

  test("Duo panel streams expose one live audio track across folds and clear on restart", async () => {
    stubWebRtcGlobals(AUDIO_OK_SDP);
    const videoEl = () =>
      ({
        tagName: "VIDEO",
        srcObject: null,
        addEventListener() {},
        removeEventListener() {},
        play: async () => {},
      }) as unknown as HTMLVideoElement;
    const elements: Record<1 | 3, DuoPanelElement> = {
      1: { kind: "video", element: videoEl() },
      3: { kind: "video", element: videoEl() },
    };
    const feeds: DuoPanelFeeds = {
      url: "https://hub.test/helper/duo",
      fetch: sessionTokenFetch(null),
      mode: "webrtc",
      codec: "h264",
      onAvccError() {},
      onWebRtcFailure() {},
    };
    let result!: ReturnType<typeof useDuoPanelStreams>;
    function Harness({
      activeScreenId,
      restartGeneration = 0,
    }: {
      activeScreenId: 1 | 3;
      restartGeneration?: number;
    }) {
      result = useDuoPanelStreams({ ...feeds, restartGeneration }, elements, activeScreenId);
      return null;
    }

    await act(async () => void (renderer = create(<Harness activeScreenId={1} />)));
    const coverAudio = new FakeTrack("audio", true);
    const innerAudio = new FakeTrack("audio", true);
    await act(async () => {
      AudioTestPeer.instances[0]!.emitTrack(coverAudio);
      AudioTestPeer.instances[1]!.emitTrack(innerAudio);
    });
    expect(result.audioTrack).toBeNull();
    await act(async () => (coverAudio.unmute(), innerAudio.unmute()));
    expect(result.audioTrack).toBe(coverAudio as unknown as MediaStreamTrack);
    await act(async () => renderer!.update(<Harness activeScreenId={3} />));
    expect(result.audioTrack).toBe(coverAudio as unknown as MediaStreamTrack);
    await act(async () => coverAudio.end());
    expect(result.audioTrack).toBe(innerAudio as unknown as MediaStreamTrack);
    await act(async () => renderer!.update(<Harness activeScreenId={3} restartGeneration={1} />));
    expect(result.audioTrack).toBeNull();
  });
});
