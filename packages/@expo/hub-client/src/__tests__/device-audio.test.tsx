import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { AudioControls } from "../AudioControls";
import { DeviceScreen } from "../DeviceScreen";
import { DEVICE_MODELS } from "../models/device-models";
import { DeviceModelScreen } from "../models/DeviceModelScreen";
import { type DeviceClient, type DeviceScreenClient } from "../types";
import {
  type AudioContextLike,
  type AudioElementLike,
  type DeviceAudioState,
  useDeviceAudio,
} from "../useDeviceAudio";
import { NOOP_DEVICE_CLIENT } from "../useNoopDeviceClient";
import { DEVICE_AUDIO_VOLUME_STORAGE_KEY } from "../webrtc-audio";
import { createGlobalStubs } from "./test-globals";

class FakeTrack extends EventTarget {
  readyState: MediaStreamTrackState = "live";
  constructor(
    readonly kind: "audio" | "video" = "audio",
    public muted = false,
  ) {
    super();
  }
  unmute = () => ((this.muted = false), this.dispatchEvent(new Event("unmute")));
  end = () => ((this.readyState = "ended"), this.dispatchEvent(new Event("ended")));
}

function createFakeAudioEnv() {
  const listeners = new Map<string, Set<() => void>>();
  const ctxStates: Array<{ state: AudioContextState }> = [];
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
    destination: { id: "destination" },
    resumeCalls: 0,
    closeCalls: 0,
    disconnected: { source: false, analyser: false },
    gain: { value: 0, connected: false },
    sink: sink as AudioElementLike & typeof sink,
    pcmAmplitude: 0,
    byteOnly: false,
    setRunning() {
      env.state = "running";
      const latest = ctxStates.at(-1);
      if (latest) latest.state = "running";
      for (const fn of listeners.get("statechange") ?? []) fn();
    },
    createContext: (): AudioContextLike => {
      const rec = { state: env.state };
      ctxStates.push(rec);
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
          ...(env.byteOnly
            ? {
                getByteTimeDomainData: (b: Uint8Array<ArrayBuffer>) =>
                  b.fill(Math.round(128 + env.pcmAmplitude * 127)),
              }
            : {
                getFloatTimeDomainData: (b: Float32Array<ArrayBuffer>) => b.fill(env.pcmAmplitude),
              }),
        }),
        createGain: () => ({
          gain: env.gain,
          connect: (d: unknown) => void (d === env.destination && (env.gain.connected = true)),
          disconnect: (d?: unknown) =>
            void ((!d || d === env.destination) && (env.gain.connected = false)),
        }),
        resume: async () => void (env.resumeCalls++, (rec.state = env.state = "running")),
        close: async () => void (env.closeCalls++, (rec.state = "closed")),
        addEventListener: (t: string, fn: () => void) =>
          void listeners.set(t, (listeners.get(t) ?? new Set()).add(fn)),
        removeEventListener: (t: string, fn: () => void) => void listeners.get(t)?.delete(fn),
      };
    },
    createElement: () => env.sink,
    createStream: (track: MediaStreamTrack) => ({ id: "stream", track }) as unknown as MediaStream,
  };
  return env;
}

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

const memoryStorage = (initial?: Record<string, string>) => {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
};

describe("useDeviceAudio", () => {
  test("starts muted, unmutes on click via GainNode (iOS Safari safe), remembers volume not mute, and cleans up on track swap/unmount", async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const env = createFakeAudioEnv();
    env.sink.readOnlyVolume = true;
    const storage = memoryStorage({ [DEVICE_AUDIO_VOLUME_STORAGE_KEY]: "0.4" });
    const track = new FakeTrack("audio", false) as unknown as MediaStreamTrack;
    let audio!: DeviceAudioState;
    function Harness({ activeTrack }: { activeTrack: MediaStreamTrack | null }) {
      audio = useDeviceAudio(activeTrack, {
        storage,
        createAudioContext: env.createContext,
        createAudioElement: env.createElement,
        createMediaStream: env.createStream,
      });
      return null;
    }

    await act(async () => void (renderer = create(<Harness activeTrack={track} />)));
    expect(audio).toMatchObject({
      available: true,
      muted: true,
      volume: 0.4,
      volumeSupported: true,
    });
    expect(env.gain).toEqual({ value: 0, connected: false });
    expect(env.sink.muted).toBe(true);
    expect(env.resumeCalls).toBe(0);

    await act(async () => audio.setVolume(0.65));
    expect(audio.muted).toBe(true);
    expect(storage.data.get(DEVICE_AUDIO_VOLUME_STORAGE_KEY)).toBe("0.65");
    expect(env.gain.connected).toBe(false);

    await act(async () => audio.toggleMute());
    expect(audio.muted).toBe(false);
    expect(env.resumeCalls).toBe(1);
    expect(env.gain).toEqual({ value: 0.65, connected: true });
    expect(env.sink.muted).toBe(true);

    await act(async () => audio.setVolume(0.25));
    expect(env.gain.value).toBe(0.25);

    const nextTrack = new FakeTrack("audio", false) as unknown as MediaStreamTrack;
    await act(async () => renderer!.update(<Harness activeTrack={nextTrack} />));
    expect(env.closeCalls).toBe(1);
    expect(env.disconnected).toEqual({ source: true, analyser: true });
    expect(env.gain.connected).toBe(false);
    expect(audio).toMatchObject({ muted: true, volume: 0.25 });

    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(env.closeCalls).toBe(2);
    expect(env.sink.srcObject).toBeNull();
  });

  test("detects sound while muted without playing audio, degrades when suspended, and handles AudioContext fallback", async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const env = createFakeAudioEnv();
    env.state = "suspended";
    env.pcmAmplitude = 0.5;
    env.byteOnly = true;
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});

    const track = new FakeTrack("audio", false) as unknown as MediaStreamTrack;
    let audio!: DeviceAudioState;
    function Harness({ useWebAudio = true }: { useWebAudio?: boolean }) {
      audio = useDeviceAudio(track, {
        storage: memoryStorage({ [DEVICE_AUDIO_VOLUME_STORAGE_KEY]: "0.5" }),
        createAudioContext: useWebAudio ? env.createContext : () => null,
        createAudioElement: env.createElement,
        createMediaStream: env.createStream,
      });
      return null;
    }

    await act(async () => void (renderer = create(<Harness />)));
    expect(audio.playingSound).toBe(false);
    expect(env.resumeCalls).toBe(0);
    expect(env.gain.connected).toBe(false);

    await act(async () => env.setRunning());
    expect(audio).toMatchObject({ muted: true, playingSound: true });
    expect(env.gain.connected).toBe(false);
    await act(async () => audio.toggleMute());
    expect(audio.playingSound).toBe(false);
    await act(async () => renderer!.unmount());
    renderer = undefined;

    env.sink.muted = true;
    env.sink.playCalls = 0;
    env.sink.readOnlyVolume = true;
    await act(async () => void (renderer = create(<Harness useWebAudio={false} />)));
    expect(audio).toMatchObject({ muted: true, volumeSupported: false });
    expect(env.sink.playCalls).toBe(0);
    await act(async () => audio.toggleMute());
    expect(env.sink).toMatchObject({ muted: false, playCalls: 1 });
  });
});

describe("AudioControls, DeviceScreen, and DeviceModelScreen", () => {
  test("shows controls only for WebRTC with audio, keeps <video muted>, stops event propagation, and renders playing indicator", async () => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });

    const touches: unknown[] = [];
    const track = new FakeTrack("audio", false) as unknown as MediaStreamTrack;
    const base: DeviceScreenClient = {
      ...NOOP_DEVICE_CLIENT,
      status: "streaming",
      framePresented: true,
      sendTouch: (s) => touches.push(s),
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
    const controls = byId("device-audio-controls")[0]!;
    expect(controls.props["data-audio-muted"]).toBe("true");

    let stopped = false;
    controls.props.onPointerDown({ stopPropagation: () => (stopped = true) });
    expect(stopped).toBe(true);
    expect(touches).toHaveLength(0);

    await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
    expect(renderer!.root.findByType("video").props.muted).toBe(true);
    expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");
    await act(async () =>
      byId("device-audio-volume-slider")[0]!.props.onChange({ target: { value: "0.3" } }),
    );
    expect(byId("device-audio-volume-slider")[0]!.props.value).toBe(0.3);

    const state: DeviceAudioState = {
      available: true,
      muted: true,
      volume: 0.8,
      playingSound: true,
      toggleMute() {},
      setVolume() {},
      volumeSupported: true,
    };
    await act(async () => renderer!.update(<AudioControls audio={state} />));
    expect(byId("device-audio-playing-indicator")).toHaveLength(1);
    await act(async () => renderer!.update(<AudioControls audio={{ ...state, muted: false }} />));
    expect(byId("device-audio-playing-indicator")).toHaveLength(0);

    const modelClient: DeviceClient = {
      ...NOOP_DEVICE_CLIENT,
      status: "streaming",
      framePresented: true,
      videoKind: "video",
      audioTrack: track,
      screen: { width: 1206, height: 2622, orientation: "portrait" },
      orientation: "portrait",
    };
    await act(async () =>
      renderer!.update(
        <DeviceModelScreen
          client={modelClient}
          model={DEVICE_MODELS["ios:iphone-18-pro"]}
          modelUrl="https://hub.test/phone.glb"
        />,
      ),
    );
    expect(byId("device-audio-controls")).toHaveLength(1);
  });
});
