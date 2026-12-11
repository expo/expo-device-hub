import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { AudioControls } from "../AudioControls";
import { DeviceScreen } from "../DeviceScreen";
import {
  type DuoPanelElement,
  type DuoPanelFeeds,
  useDuoPanelStreams,
} from "../duo/useDuoPanelStreams";
import { DEVICE_MODELS } from "../models/device-models";
import { DeviceModelScreen } from "../models/DeviceModelScreen";
import { sessionTokenFetch } from "../session-token";
import { type DeviceScreenClient } from "../types";
import {
  type AudioContextLike,
  type AudioElementLike,
  type DeviceAudioState,
  useDeviceAudio,
} from "../useDeviceAudio";
import { NOOP_DEVICE_CLIENT } from "../useNoopDeviceClient";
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

class FakeTrack {
  readyState: MediaStreamTrackState = "live";
  onended: (() => void) | null = null;
  listeners = new Map<string, Set<() => void>>();
  constructor(
    readonly kind: "video" | "audio" = "audio",
    public muted = true,
  ) {}
  addEventListener = (t: string, fn: () => void) =>
    void this.listeners.set(t, (this.listeners.get(t) ?? new Set()).add(fn));
  removeEventListener = (t: string, fn: () => void) => void this.listeners.get(t)?.delete(fn);
  count = (t: string) => this.listeners.get(t)?.size ?? 0;
  unmute = () => {
    this.muted = false;
    for (const fn of [...(this.listeners.get("unmute") ?? [])]) fn();
  };
  end = () => {
    this.readyState = "ended";
    for (const fn of [...(this.listeners.get("ended") ?? [])]) fn();
    this.onended?.();
  };
}

class AudioTestPeer {
  static instances: AudioTestPeer[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription = { type: "offer", sdp: "v=0\r\nm=video 9\r\nm=audio 9\r\n" };
  transceivers: Array<{ kind: string; init?: RTCRtpTransceiverInit }> = [];
  closeCount = 0;
  ontrack?: (e: { streams: object[]; track: FakeTrack }) => void;
  constructor() {
    AudioTestPeer.instances.push(this);
  }
  addTransceiver = (kind: string, init?: RTCRtpTransceiverInit) => (
    this.transceivers.push({ kind, init }),
    {}
  );
  createOffer = async () => this.localDescription;
  setLocalDescription = async () => {};
  setRemoteDescription = async () => {};
  getStats = async () => new Map();
  close = () => void this.closeCount++;
  emitTrack = (track: FakeTrack, stream: object = { id: `${track.kind}-stream` }) =>
    this.ontrack?.({ streams: [stream], track });
}

function createFakeAudioEnv() {
  const listeners = new Map<string, Set<() => void>>();
  let sinkVol = 1;
  const sink = {
    muted: true,
    readOnlyVolume: false,
    playCalls: 0,
    srcObject: null as MediaProvider | null,
    get volume() {
      return sinkVol;
    },
    set volume(v: number) {
      if (!sink.readOnlyVolume) sinkVol = v;
    },
    play: async () => void sink.playCalls++,
    pause() {},
  };
  const env = {
    state: "running" as AudioContextState,
    destination: { id: "dest" },
    resumeCalls: 0,
    closeCalls: 0,
    disconnected: { source: false, analyser: false },
    gain: { value: 0, connected: false },
    sink: sink as AudioElementLike & typeof sink,
    pcmAmplitude: 0,
    byteOnly: false,
    createContext: () => {
      const rec = { state: env.state };
      return {
        get state() {
          return rec.state;
        },
        destination: env.destination,
        createMediaStreamSource: () => ({
          connect() {},
          disconnect: () => void (env.disconnected.source = true),
        }),
        createAnalyser: () => ({
          fftSize: 256,
          disconnect: () => void (env.disconnected.analyser = true),
          getFloatTimeDomainData: env.byteOnly
            ? undefined
            : (b: Float32Array<ArrayBuffer>) => b.fill(env.pcmAmplitude),
          getByteTimeDomainData: (b: Uint8Array<ArrayBuffer>) =>
            b.fill(Math.round(128 + env.pcmAmplitude * 127)),
        }),
        createGain: () => ({
          gain: env.gain,
          connect: (d: unknown) => void (d === env.destination && (env.gain.connected = true)),
          disconnect: (d?: unknown) =>
            void ((!d || d === env.destination) && (env.gain.connected = false)),
        }),
        resume: async () => {
          env.resumeCalls++;
          rec.state = env.state = "running";
          for (const fn of listeners.get("statechange") ?? []) fn();
        },
        close: async () => void (env.closeCalls++, (rec.state = "closed")),
        addEventListener: (t: string, fn: () => void) =>
          void listeners.set(t, (listeners.get(t) ?? new Set()).add(fn)),
        removeEventListener: (t: string, fn: () => void) => void listeners.get(t)?.delete(fn),
      } as unknown as AudioContextLike;
    },
    createElement: () => env.sink,
    createStream: (t: MediaStreamTrack) => ({ id: "stream", t }) as unknown as MediaStream,
  };
  return env;
}

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
  AudioTestPeer.instances = [];
});

const memoryStorage = (vol?: string) => {
  const data = new Map<string, string>(
    vol !== undefined ? [[DEVICE_AUDIO_VOLUME_STORAGE_KEY, vol]] : [],
  );
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
};

function stubBrowserGlobals(answerSdp?: string) {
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
  if (answerSdp !== undefined) {
    stubGlobal("RTCPeerConnection", AudioTestPeer);
    stubGlobal("RTCRtpReceiver", { getCapabilities: () => null });
    stubGlobal("fetch", async () => Response.json({ type: "answer", sdp: answerSdp }));
  }
}

async function mountStream(answerSdp: string) {
  stubBrowserGlobals(answerSdp);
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

async function mountAudio(
  env: ReturnType<typeof createFakeAudioEnv>,
  storage: ReturnType<typeof memoryStorage>,
  initialTrack: MediaStreamTrack,
  useWebAudio = true,
) {
  let audio!: DeviceAudioState;
  function Harness({ track }: { track: MediaStreamTrack | null }) {
    audio = useDeviceAudio(track, {
      storage,
      createAudioContext: useWebAudio ? env.createContext : () => null,
      createAudioElement: env.createElement,
      createMediaStream: env.createStream,
    });
    return null;
  }
  await act(async () => void (renderer = create(<Harness track={initialTrack} />)));
  return {
    get audio() {
      return audio;
    },
    setTrack: (track: MediaStreamTrack | null) =>
      act(async () => renderer!.update(<Harness track={track} />)),
  };
}

describe("answerAcceptsAudio and volume storage", () => {
  test("accepts active sendonly/sendrecv m=audio with a=ssrc: and rejects old serve-emu, inactive, and port-0", () => {
    const ok = [
      AUDIO_OK_SDP,
      "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 111\na=sendrecv\na=ssrc:99 cname:a",
      "v=0\r\na=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ssrc:42 cname:a",
    ];
    const bad = [
      OLD_SERVE_EMU_SDP,
      INACTIVE_AUDIO_SDP,
      "v=0\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 0/2 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\na=ssrc:1 cname:a",
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\na=ssrc:1 cname:a",
      "v=0\nm=video 9 UDP/TLS/RTP/SAVPF 102\na=ssrc:1 cname:v",
      undefined,
    ];
    expect(ok.map(answerAcceptsAudio)).toEqual(ok.map(() => true));
    expect(bad.map(answerAcceptsAudio)).toEqual(bad.map(() => false));
  });

  test("clamps, persists, ignores empty strings, and degrades safely when storage throws", () => {
    const storage = memoryStorage();
    expect(readStoredAudioVolume(storage)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    writeStoredAudioVolume(0.42, storage);
    expect(readStoredAudioVolume(storage)).toBe(0.42);
    for (const [raw, expected] of [
      ["2.5", 1],
      ["-0.5", 0],
      ["", 1],
      ["   ", 1],
      ["bad", 1],
    ] as const) {
      storage.data.set(DEVICE_AUDIO_VOLUME_STORAGE_KEY, raw);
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

describe("useWebRtcStream audio negotiation and Duo panels", () => {
  test("offers recvonly audio after video and reveals audio only after SDP, track, and first unmute", async () => {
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

  test("rejects old serve-emu/inactive answers and cleans up listeners on restart/disable", async () => {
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
    expect(firstAudio.count("unmute")).toBe(1);

    await act(async () => h.state.restart());
    expect(firstAudio.count("unmute")).toBe(0);
    expect(firstAudio.count("ended")).toBe(0);
    await act(async () => firstAudio.unmute());
    expect(h.state.audioAvailable).toBe(false);

    const secondAudio = new FakeTrack("audio", false);
    await act(async () => AudioTestPeer.instances.at(-1)!.emitTrack(secondAudio));
    expect(h.state.audioAvailable).toBe(true);
    await h.setEnabled(false);
    expect(h.state.audioAvailable).toBe(false);
    expect(secondAudio.count("ended")).toBe(0);
  });

  test("Duo panel streams expose one live audio track across folds and clear on restart", async () => {
    stubBrowserGlobals(AUDIO_OK_SDP);
    const el = (): DuoPanelElement => ({
      kind: "video",
      element: {
        tagName: "VIDEO",
        srcObject: null,
        addEventListener() {},
        removeEventListener() {},
        play: async () => {},
      } as unknown as HTMLVideoElement,
    });
    const elements: Record<1 | 3, DuoPanelElement> = { 1: el(), 3: el() };
    const feeds: DuoPanelFeeds = {
      url: "https://hub.test/helper/duo",
      fetch: sessionTokenFetch(null),
      mode: "webrtc",
      codec: "h264",
      onAvccError() {},
      onWebRtcFailure() {},
    };
    let result!: ReturnType<typeof useDuoPanelStreams>;
    function Harness({ active, gen = 0 }: { active: 1 | 3; gen?: number }) {
      result = useDuoPanelStreams({ ...feeds, restartGeneration: gen }, elements, active);
      return null;
    }

    await act(async () => void (renderer = create(<Harness active={1} />)));
    const coverAudio = new FakeTrack("audio", true);
    const innerAudio = new FakeTrack("audio", true);
    await act(async () => {
      AudioTestPeer.instances[0]!.emitTrack(coverAudio);
      AudioTestPeer.instances[1]!.emitTrack(innerAudio);
    });
    expect(result.audioTrack).toBeNull();
    await act(async () => (coverAudio.unmute(), innerAudio.unmute()));
    expect(result.audioTrack).toBe(coverAudio as unknown as MediaStreamTrack);
    await act(async () => renderer!.update(<Harness active={3} />));
    expect(result.audioTrack).toBe(coverAudio as unknown as MediaStreamTrack);
    await act(async () => coverAudio.end());
    expect(result.audioTrack).toBe(innerAudio as unknown as MediaStreamTrack);
    await act(async () => renderer!.update(<Harness active={3} gen={1} />));
    expect(result.audioTrack).toBeNull();
  });
});

describe("useDeviceAudio", () => {
  test("starts muted, unmutes/re-mutes via GainNode (iOS Safari safe), remembers volume not mute, and cleans up", async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const env = createFakeAudioEnv();
    env.sink.readOnlyVolume = true;
    const storage = memoryStorage("0.4");
    const h = await mountAudio(env, storage, new FakeTrack() as unknown as MediaStreamTrack);
    expect(h.audio).toMatchObject({
      available: true,
      muted: true,
      volume: 0.4,
      volumeSupported: true,
    });
    expect(env.gain).toEqual({ value: 0, connected: false });
    expect(env.sink.muted).toBe(true);
    expect(env.resumeCalls).toBe(0);
    await act(async () => h.audio.setVolume(0.65));
    expect(h.audio.muted).toBe(true);
    expect(storage.data.get(DEVICE_AUDIO_VOLUME_STORAGE_KEY)).toBe("0.65");
    expect(env.gain.connected).toBe(false);
    await act(async () => h.audio.toggleMute());
    expect(h.audio.muted).toBe(false);
    expect(env.resumeCalls).toBe(1);
    expect(env.gain).toEqual({ value: 0.65, connected: true });
    expect(env.sink.muted).toBe(true);
    await act(async () => h.audio.setVolume(0.25));
    expect(env.gain.value).toBe(0.25);
    await act(async () => h.audio.toggleMute());
    expect(h.audio.muted).toBe(true);
    expect(env.gain).toEqual({ value: 0, connected: false });
    await h.setTrack(new FakeTrack() as unknown as MediaStreamTrack);
    expect(env.closeCalls).toBe(1);
    expect(env.disconnected).toEqual({ source: true, analyser: true });
    expect(h.audio).toMatchObject({ muted: true, volume: 0.25 });
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(env.closeCalls).toBe(2);
    expect(env.sink.srcObject).toBeNull();
  });

  test("unlocks suspended AudioContext on any page gesture without leaking sound, and handles fallback", async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const winListeners = new Map<string, Set<() => void>>();
    stubGlobal("window", {
      addEventListener: (t: string, fn: () => void) =>
        void winListeners.set(t, (winListeners.get(t) ?? new Set()).add(fn)),
      removeEventListener: (t: string, fn: () => void) => void winListeners.get(t)?.delete(fn),
    });
    const env = createFakeAudioEnv();
    env.state = "suspended";
    env.pcmAmplitude = 0.5;
    env.byteOnly = true;
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});

    const track = new FakeTrack() as unknown as MediaStreamTrack;
    const h = await mountAudio(env, memoryStorage("0.5"), track, true);
    expect(h.audio.playingSound).toBe(false);
    expect(env.resumeCalls).toBe(0);
    expect(env.gain.connected).toBe(false);
    await act(async () => {
      for (const fn of winListeners.get("pointerdown") ?? []) fn();
    });
    expect(env.resumeCalls).toBe(1);
    expect(h.audio).toMatchObject({ muted: true, playingSound: true });
    expect(env.gain.connected).toBe(false);
    expect(winListeners.get("pointerdown")?.size ?? 0).toBe(0);
    await act(async () => h.audio.toggleMute());
    expect(h.audio.playingSound).toBe(false);
    await act(async () => renderer!.unmount());
    renderer = undefined;
    env.sink.muted = true;
    env.sink.playCalls = 0;
    env.sink.readOnlyVolume = true;
    const fb = await mountAudio(env, memoryStorage("0.5"), track, false);
    expect(fb.audio).toMatchObject({ muted: true, volumeSupported: false });
    expect(env.sink.playCalls).toBe(0);
    await act(async () => fb.audio.toggleMute());
    expect(env.sink).toMatchObject({ muted: false, playCalls: 1 });
  });
});

describe("AudioControls, DeviceScreen, and DeviceModelScreen", () => {
  test("shows controls only for WebRTC with audio, isolates input/focus, and renders accessible controls", async () => {
    stubBrowserGlobals();
    const track = new FakeTrack("audio", false) as unknown as MediaStreamTrack;
    const base: DeviceScreenClient = {
      ...NOOP_DEVICE_CLIENT,
      status: "streaming",
      framePresented: true,
    };
    const byId = (id: string) => renderer!.root.findAllByProps({ "data-testid": id });

    for (const [videoKind, audioTrack] of [
      ["img", track],
      ["canvas", track],
      ["video", null],
    ] as const) {
      await act(
        async () =>
          void (renderer = create(<DeviceScreen client={{ ...base, videoKind, audioTrack }} />)),
      );
      expect(byId("device-audio-controls")).toHaveLength(0);
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }

    await act(
      async () =>
        void (renderer = create(
          <DeviceScreen client={{ ...base, videoKind: "video", audioTrack: track }} />,
        )),
    );
    expect(renderer!.root.findByType("video").props.muted).toBe(true);
    expect(
      renderer!.root
        .findByProps({ role: "application" })
        .findAllByProps({ "data-testid": "device-audio-controls" }),
    ).toHaveLength(0);
    const controls = byId("device-audio-controls")[0]!;
    for (const h of ["onPointerDown", "onKeyDown", "onWheel"] as const) {
      let stopped = false;
      controls.props[h]({ stopPropagation: () => (stopped = true) });
      expect(stopped).toBe(true);
    }

    const muteBtn = byId("device-audio-mute-button")[0]!;
    expect(muteBtn.props["aria-pressed"]).toBeUndefined();
    expect(muteBtn.props["aria-label"]).toBe("Unmute device audio");
    await act(async () => muteBtn.props.onClick());
    expect(renderer!.root.findByType("video").props.muted).toBe(true);
    expect(byId("device-audio-mute-button")[0]!.props["aria-label"]).toBe("Mute device audio");
    await act(async () =>
      byId("device-audio-volume-slider")[0]!.props.onChange({ target: { value: "0.3" } }),
    );
    expect(byId("device-audio-volume-slider")[0]!.props.value).toBe(0.3);

    const playingState: DeviceAudioState = {
      available: true,
      muted: true,
      volume: 0.8,
      playingSound: true,
      toggleMute() {},
      setVolume() {},
      volumeSupported: true,
    };
    await act(async () => renderer!.update(<AudioControls audio={playingState} />));
    expect(byId("device-audio-playing-indicator")).toHaveLength(1);
    await act(async () =>
      renderer!.update(<AudioControls audio={{ ...playingState, muted: false }} />),
    );
    expect(byId("device-audio-playing-indicator")).toHaveLength(0);

    let hostFocusCalls = 0;
    await act(async () => renderer!.unmount());
    await act(async () => {
      renderer = create(
        <DeviceModelScreen
          client={{
            ...NOOP_DEVICE_CLIENT,
            status: "streaming",
            framePresented: true,
            videoKind: "video",
            audioTrack: track,
            screen: { width: 1206, height: 2622, orientation: "portrait" },
            orientation: "portrait",
          }}
          model={DEVICE_MODELS["ios:iphone-18-pro"]}
          modelUrl="https://hub.test/phone.glb"
        />,
        {
          createNodeMock: (el) =>
            el.type === "div" && (el.props as { role?: string }).role === "application"
              ? { focus: () => hostFocusCalls++ }
              : {},
        },
      );
    });
    expect(byId("device-audio-controls")).toHaveLength(1);
    const modelHost = renderer!.root.findByProps({ role: "application" });
    modelHost.props.onPointerDownCapture({ target: { closest: () => ({}) } });
    expect(hostFocusCalls).toBe(0);
    modelHost.props.onPointerDownCapture({ target: { closest: () => null } });
    expect(hostFocusCalls).toBe(1);
  });
});
