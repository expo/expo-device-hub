import { afterEach, describe, expect, jest, test } from "bun:test";
import { StrictMode, type ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import {
  clampAudioVolume,
  DEFAULT_DEVICE_AUDIO_VOLUME,
  DEVICE_AUDIO_VOLUME_STORAGE_KEY,
  readStoredAudioVolume,
  writeStoredAudioVolume,
} from "../device-audio-volume";
import {
  type AudioContextLike,
  type AudioElementLike,
  type DeviceAudioState,
  useDeviceAudio,
} from "../useDeviceAudio";
import { createGlobalStubs } from "./test-globals";

class FakeTrack {
  readonly kind = "audio";
  readyState: MediaStreamTrackState = "live";
  muted = false;
  readonly listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  end() {
    this.readyState = "ended";
    for (const listener of [...(this.listeners.get("ended") ?? [])]) listener();
  }
}
const newTrack = () => new FakeTrack() as unknown as MediaStreamTrack;

/** A fake Web Audio graph and `<audio>` element that record what would reach the speakers. */
function createFakeAudio(initialState: AudioContextState = "running") {
  const stateListeners = new Set<() => void>();
  let elementVolume = 1;
  const element = {
    muted: true,
    volumeReadOnly: false,
    playCalls: 0,
    srcObject: null as MediaProvider | null,
    get volume() {
      return elementVolume;
    },
    set volume(value: number) {
      if (!element.volumeReadOnly) elementVolume = value;
    },
    play: async () => void element.playCalls++,
    pause() {},
  };
  const audio = {
    state: initialState,
    contexts: 0,
    resumeCalls: 0,
    closeCalls: 0,
    disconnected: { source: false, analyser: false },
    gain: { value: 0, connectedToSpeakers: false },
    /** Every gain node made, with the channel settings the hook gave it. */
    gainNodes: [] as Array<Record<string, unknown>>,
    level: 0,
    webAudio: true,
    /** How the next unmute fails, if it does. */
    failure: null as "rejects" | "throws" | "cannot connect" | null,
    /** The promise the next resume() returns, to settle it from the test. */
    nextResume: null as Promise<void> | null,
    elementsCreated: 0,
    element: element as AudioElementLike & typeof element,
    /** Changes the newest context's state, as a browser does on an interruption. */
    setContextState: (_state: AudioContextState) => {},
    stateListenerCount: () => stateListeners.size,
  };
  const destination = { id: "speakers" };
  const createContext = (): AudioContextLike | null => {
    if (!audio.webAudio) return null;
    audio.contexts++;
    const context: { state: AudioContextState } = {
      state: audio.state === "closed" ? "suspended" : audio.state,
    };
    audio.setContextState = (state) => {
      context.state = audio.state = state;
      for (const listener of stateListeners) listener();
    };
    return {
      get state() {
        return context.state;
      },
      destination,
      createMediaStreamSource: () => ({
        connect() {},
        disconnect: () => void (audio.disconnected.source = true),
      }),
      createAnalyser: () => ({
        fftSize: 256,
        disconnect: () => void (audio.disconnected.analyser = true),
        getFloatTimeDomainData: (samples: Float32Array) => samples.fill(audio.level),
      }),
      createGain: () => {
        // Browser defaults: up to 2 channels, following the input's channel count.
        const node = {
          channelCount: 2,
          channelCountMode: "max",
          channelInterpretation: "speakers",
          gain: audio.gain,
          connect: (target: unknown) => {
            if (target === destination && audio.failure === "cannot connect") throw new Error("No");
            if (target === destination) audio.gain.connectedToSpeakers = true;
          },
          disconnect: (target?: unknown) => {
            if (!target || target === destination) audio.gain.connectedToSpeakers = false;
          },
        };
        audio.gainNodes.push(node);
        return node;
      },
      resume: () => {
        audio.resumeCalls++;
        if (audio.failure === "throws") throw new Error("InvalidStateError");
        const pending = audio.nextResume;
        audio.nextResume = null;
        return (
          pending ??
          (async () => {
            if (audio.failure === "rejects") throw new Error("NotAllowedError");
            context.state = audio.state = "running";
            for (const listener of stateListeners) listener();
          })()
        );
      },
      close: async () => {
        audio.closeCalls++;
        context.state = "closed";
      },
      addEventListener: (_type: string, listener: () => void) => void stateListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) =>
        void stateListeners.delete(listener),
    } as unknown as AudioContextLike;
  };
  return {
    audio,
    options: {
      createAudioContext: createContext,
      createAudioElement: () => {
        audio.elementsCreated++;
        return audio.element;
      },
      createMediaStream: (track: MediaStreamTrack) => ({ track }) as unknown as MediaStream,
    },
  };
}

function memoryStorage(volume?: string) {
  const data = new Map<string, string>(
    volume === undefined ? [] : [[DEVICE_AUDIO_VOLUME_STORAGE_KEY, volume]],
  );
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

function stubPage() {
  const listeners = new Map<string, Set<() => void>>();
  const added = new Map<string, number>();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener: (type: string, listener: () => void) => {
      added.set(type, (added.get(type) ?? 0) + 1);
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener: (type: string, listener: () => void) =>
      void listeners.get(type)?.delete(listener),
    setTimeout,
    clearTimeout,
  });
  const document = {
    hidden: false,
    addEventListener: (type: string, listener: () => void) =>
      void listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: () => void) =>
      void listeners.get(type)?.delete(listener),
  };
  stubGlobal("document", document);
  return {
    document,
    fire: (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
    /** How many times a window listener of this type was ever added. */
    added: (type: string) => added.get(type) ?? 0,
  };
}

async function mountAudio(
  fake: ReturnType<typeof createFakeAudio>,
  storage: ReturnType<typeof memoryStorage>,
  track: MediaStreamTrack | null,
  strict = false,
) {
  let state!: DeviceAudioState;
  const renders: Array<{ available: boolean; muted: boolean }> = [];
  function Harness({ track, previewKey }: { track: MediaStreamTrack | null; previewKey?: string }) {
    state = useDeviceAudio(track, { storage, previewKey, ...fake.options });
    renders.push({ available: state.available, muted: state.muted });
    return null;
  }
  const wrap = (element: ReactElement) => (strict ? <StrictMode>{element}</StrictMode> : element);
  await act(async () => void (renderer = create(wrap(<Harness track={track} />))));
  return {
    get state() {
      return state;
    },
    renders,
    setTrack: (next: MediaStreamTrack | null, previewKey?: string) =>
      act(async () => renderer!.update(wrap(<Harness track={next} previewKey={previewKey} />))),
  };
}

describe("device audio volume storage", () => {
  test("remembers a clamped volume and ignores bad values", () => {
    const storage = memoryStorage();
    expect(readStoredAudioVolume(storage)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    writeStoredAudioVolume(0.42, storage);
    expect(readStoredAudioVolume(storage)).toBe(0.42);
    writeStoredAudioVolume(7, storage);
    expect(storage.data.get(DEVICE_AUDIO_VOLUME_STORAGE_KEY)).toBe("1");
    for (const [raw, expected] of [
      ["2.5", 1],
      ["-0.5", 0],
      ["", 1],
      ["   ", 1],
      ["loud", 1],
    ] as const) {
      storage.data.set(DEVICE_AUDIO_VOLUME_STORAGE_KEY, raw);
      expect(readStoredAudioVolume(storage)).toBe(expected);
    }
    expect(clampAudioVolume(Number.NaN)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
  });

  test("blocked storage reads the default and never throws", () => {
    const blocked = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readStoredAudioVolume(blocked)).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
    expect(() => writeStoredAudioVolume(0.5, blocked)).not.toThrow();
    stubGlobal("localStorage", undefined);
    expect(readStoredAudioVolume()).toBe(DEFAULT_DEVICE_AUDIO_VOLUME);
  });
});

describe("useDeviceAudio", () => {
  test("a new track reads as muted from its first render, before any effect", async () => {
    stubPage();
    const h = await mountAudio(createFakeAudio(), memoryStorage(), newTrack());
    expect(h.renders[0]).toEqual({ available: true, muted: true });
    await act(async () => h.state.toggleMute());
    await act(async () => h.state.toggleMute());
    h.renders.length = 0;
    await h.setTrack(newTrack());
    expect(h.renders.length).toBeGreaterThan(0);
    expect(h.renders.every((render) => render.muted)).toBe(true);
  });

  test("an unmuted hook holds Safari's playback audio session; mute, refusal and unmount release it", async () => {
    stubPage();
    const audioSession = { type: "ambient" };
    stubGlobal("navigator", { audioSession });
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    expect(audioSession.type).toBe("ambient");
    await act(async () => h.state.toggleMute());
    expect(audioSession.type).toBe("playback");
    await act(async () => h.state.toggleMute());
    expect(audioSession.type).toBe("ambient");
    fake.audio.failure = "rejects";
    await act(async () => h.state.toggleMute());
    expect([h.state.muted, audioSession.type]).toEqual([true, "ambient"]);
    fake.audio.failure = null;
    await act(async () => h.state.toggleMute());
    expect(audioSession.type).toBe("playback");
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(audioSession.type).toBe("ambient");
  });

  test("the playback session stays while another device view plays unmuted", async () => {
    stubPage();
    const audioSession = { type: "auto" };
    stubGlobal("navigator", { audioSession });
    const views: DeviceAudioState[] = [];
    const [fakeA, fakeB] = [createFakeAudio(), createFakeAudio()];
    const [trackA, trackB] = [newTrack(), newTrack()];
    function TwoViews() {
      views[0] = useDeviceAudio(trackA, { storage: null, ...fakeA.options });
      views[1] = useDeviceAudio(trackB, { storage: null, ...fakeB.options });
      return null;
    }
    await act(async () => void (renderer = create(<TwoViews />)));
    await act(async () => views[0].toggleMute());
    await act(async () => views[1].toggleMute());
    await act(async () => views[0].toggleMute());
    expect(audioSession.type).toBe("playback");
    await act(async () => views[1].toggleMute());
    expect(audioSession.type).toBe("auto");
    // A type that other page code sets during the hold (for example, for a microphone) stays.
    await act(async () => views[0].toggleMute());
    audioSession.type = "play-and-record";
    await act(async () => views[0].toggleMute());
    expect(audioSession.type).toBe("play-and-record");
    // An unmute keeps it too: "play-and-record" already plays as media.
    await act(async () => views[0].toggleMute());
    expect(audioSession.type).toBe("play-and-record");
    // When that code goes back to "auto", the next unmute asks for "playback" again.
    audioSession.type = "auto";
    await act(async () => views[1].toggleMute());
    expect(audioSession.type).toBe("playback");
    for (const view of [0, 1]) await act(async () => views[view].toggleMute());
    expect(audioSession.type).toBe("auto");
  });

  test("starts muted with no path to the speakers, and restores the remembered volume", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage("0.4"), newTrack());
    expect(h.state).toMatchObject({ available: true, muted: true, volume: 0.4 });
    expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });
    expect(fake.audio.element.muted).toBe(true);
    // The muted element plays so Web Audio receives samples for the "playing" sign.
    expect(fake.audio.element.playCalls).toBe(1);
  });

  test("no track means no audio and no audio context", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), null);
    expect(h.state.available).toBe(false);
    expect(fake.audio.contexts).toBe(0);
  });

  test("unmute connects the gain node at the remembered volume and resumes in the click", async () => {
    stubPage();
    const fake = createFakeAudio("suspended");
    const storage = memoryStorage();
    const h = await mountAudio(fake, storage, newTrack());
    await act(async () => h.state.setVolume(0.65));
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    expect(storage.data.get(DEVICE_AUDIO_VOLUME_STORAGE_KEY)).toBe("0.65");

    await act(async () => h.state.toggleMute());
    expect(h.state.muted).toBe(false);
    expect(fake.audio.resumeCalls).toBe(1);
    expect(fake.audio.gain).toEqual({ value: 0.65, connectedToSpeakers: true });
    // The element plays again in the click, but never makes sound itself: Web Audio does.
    expect(fake.audio.element).toMatchObject({ muted: true, playCalls: 2 });

    await act(async () => h.state.toggleMute());
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });
    // Mute is never remembered, only the volume.
    expect([...storage.data.keys()]).toEqual([DEVICE_AUDIO_VOLUME_STORAGE_KEY]);
  });

  test("works when the browser keeps HTMLMediaElement.volume read-only (iOS Safari)", async () => {
    stubPage();
    const fake = createFakeAudio();
    fake.audio.element.volumeReadOnly = true;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    expect(h.state.volumeSupported).toBe(true);
    await act(async () => h.state.toggleMute());
    await act(async () => h.state.setVolume(0.3));
    expect(fake.audio.gain.value).toBe(0.3);
  });

  test("the speaker path keeps 2 channels: the gain node never mixes stereo to mono", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    expect(fake.audio.gainNodes).toHaveLength(1);
    // "explicit" 2 channels: stereo stays stereo, and mono plays on both channels.
    expect(fake.audio.gainNodes[0]).toMatchObject({
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
  });

  test("a restart's new track plays unmuted when the viewer had it unmuted, and the old graph is closed", async () => {
    stubPage();
    const audioSession = { type: "ambient" };
    stubGlobal("navigator", { audioSession });
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.setVolume(0.5));
    await act(async () => h.state.toggleMute());
    expect(h.state.muted).toBe(false);

    fake.audio.state = "suspended";
    await h.setTrack(newTrack());
    expect(h.state.muted).toBe(false);
    expect(fake.audio.closeCalls).toBe(1);
    expect(fake.audio.disconnected).toEqual({ source: true, analyser: true });
    // The new graph plays at the same volume, resumed without a click.
    expect([fake.audio.contexts, fake.audio.resumeCalls]).toEqual([2, 2]);
    expect(fake.audio.gain).toEqual({ value: 0.5, connectedToSpeakers: true });
    expect(audioSession.type).toBe("playback");

    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(fake.audio.closeCalls).toBe(2);
    expect(fake.audio.element.srcObject).toBeNull();
  });

  test("in StrictMode, one graph stays open, starts muted, and closes on unmount", async () => {
    stubPage();
    const fake = createFakeAudio("suspended");
    const h = await mountAudio(fake, memoryStorage(), newTrack(), true);
    // StrictMode runs the effects twice, so the first graph is closed.
    expect([fake.audio.contexts, fake.audio.closeCalls]).toEqual([2, 1]);
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    await act(async () => h.state.toggleMute());
    expect(h.state.muted).toBe(false);
    expect(fake.audio.gain.connectedToSpeakers).toBe(true);
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect([fake.audio.contexts, fake.audio.closeCalls]).toEqual([2, 2]);
  });

  test("audio that goes away for a restart comes back unmuted; a muted viewer's comes back muted", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());

    await h.setTrack(null);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    await h.setTrack(newTrack());
    expect(h.state).toMatchObject({ available: true, muted: false });
    expect(fake.audio.gain.connectedToSpeakers).toBe(true);
    expect(fake.audio.contexts).toBe(2);

    await act(async () => h.state.toggleMute());
    await h.setTrack(newTrack());
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
  });

  test("a refused resume on the restart's track shows muted, and the next track starts muted", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());

    fake.audio.failure = "rejects";
    await h.setTrack(newTrack());
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });

    fake.audio.failure = null;
    const resumes = fake.audio.resumeCalls;
    await h.setTrack(newTrack());
    expect(h.state.muted).toBe(true);
    expect(fake.audio.resumeCalls).toBe(resumes);
  });

  test("a new preview key starts muted, even if the viewer had audio unmuted", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), null);
    await h.setTrack(newTrack(), "device-a");
    await act(async () => h.state.toggleMute());

    await h.setTrack(newTrack(), "device-a");
    expect(h.state.muted).toBe(false);
    await h.setTrack(newTrack(), "device-b");
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    // The unmute belonged to device A: coming back to it starts muted too.
    await h.setTrack(newTrack(), "device-a");
    expect(h.state.muted).toBe(true);
  });

  test("another preview key with no track yet still forgets the unmute", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), null);
    await h.setTrack(newTrack(), "device-a");
    await act(async () => h.state.toggleMute());
    // Device B is still connecting, or has no audio.
    await h.setTrack(null, "device-b");
    await h.setTrack(newTrack(), "device-a");
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
  });

  test("another preview key on the same track mutes it at once", async () => {
    stubPage();
    const audioSession = { type: "ambient" };
    stubGlobal("navigator", { audioSession });
    const fake = createFakeAudio();
    const track = newTrack();
    const h = await mountAudio(fake, memoryStorage(), null);
    await h.setTrack(track, "device-a");
    await act(async () => h.state.toggleMute());
    await h.setTrack(track, "device-b");
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });
    expect(audioSession.type).toBe("ambient");
  });

  test("a restart that keeps the unmute never starts the muted level meter", async () => {
    const page = stubPage();
    const fake = createFakeAudio("suspended");
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    const before = page.added("pointerdown");
    // The restart's context stays suspended while its resume is pending.
    fake.audio.state = "suspended";
    fake.audio.nextResume = new Promise<void>(() => {});
    await h.setTrack(newTrack());
    expect(h.state.muted).toBe(false);
    expect(page.added("pointerdown")).toBe(before);
  });

  test.each(["rejects", "throws", "cannot connect"] as const)(
    "if the unmute click %s, it shows muted again",
    async (failure) => {
      stubPage();
      const fake = createFakeAudio("suspended");
      fake.audio.failure = failure;
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      await act(async () => h.state.toggleMute());
      expect(h.state.muted).toBe(true);
      expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });
      // A failed connection stops the attempt: the context is not woken for it.
      if (failure === "cannot connect") expect(fake.audio.resumeCalls).toBe(0);
    },
  );

  test("a refusal from an earlier click does not mute a later unmute", async () => {
    stubPage();
    const fake = createFakeAudio("suspended");
    let rejectFirst!: (error: Error) => void;
    fake.audio.nextResume = new Promise<void>((_, reject) => (rejectFirst = reject));
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    for (let click = 0; click < 3; click++) await act(async () => h.state.toggleMute());
    await act(async () => rejectFirst(new Error("AbortError")));
    expect(h.state.muted).toBe(false);
    expect(fake.audio.gain.connectedToSpeakers).toBe(true);
  });

  // @ref LLP 0032#browser-playback — after an interruption, resume without a click
  test.each(["interrupted", "suspended"])(
    "an unmuted %s context resumes, still unmuted",
    async (state) => {
      stubPage();
      const fake = createFakeAudio();
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      await act(async () => h.state.toggleMute());
      await act(async () => fake.audio.setContextState(state as AudioContextState));
      expect(fake.audio.resumeCalls).toBe(2);
      expect(fake.audio.state).toBe("running");
      expect(h.state.muted).toBe(false);
      expect(fake.audio.gain.connectedToSpeakers).toBe(true);
    },
  );

  test.each(["interrupted", "suspended", "closed"])(
    "after a mute, a context that becomes %s is not resumed or connected",
    async (state) => {
      stubPage();
      const fake = createFakeAudio();
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      for (let click = 0; click < 2; click++) await act(async () => h.state.toggleMute());
      await act(async () => fake.audio.setContextState(state as AudioContextState));
      // A closed context is replaced for the playing sign, but is not resumed or connected.
      expect(fake.audio).toMatchObject({ resumeCalls: 1, contexts: state === "closed" ? 2 : 1 });
      expect([h.state.muted, fake.audio.gain.connectedToSpeakers]).toEqual([true, false]);
    },
  );

  test("a hidden page resumes when it is shown again, and a pending resume is not refused while hidden", async () => {
    jest.useFakeTimers();
    try {
      const page = stubPage();
      const fake = createFakeAudio("suspended");
      fake.audio.nextResume = new Promise<void>(() => {});
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      await act(async () => h.state.toggleMute());
      page.document.hidden = true;
      await act(async () => void jest.advanceTimersByTime(10_000));
      await act(async () => fake.audio.setContextState("interrupted" as AudioContextState));
      expect([fake.audio.resumeCalls, h.state.muted]).toEqual([1, false]);
      page.document.hidden = false;
      await act(async () => page.fire("visibilitychange"));
      expect([fake.audio.resumeCalls, fake.audio.state, h.state.muted]).toEqual([
        2,
        "running",
        false,
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a context replaced without Web Audio reports the element's read-only volume", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    Object.assign(fake.audio, { webAudio: false });
    fake.audio.element.volumeReadOnly = true;
    await act(async () => fake.audio.setContextState("closed"));
    expect(h.state).toMatchObject({ muted: false, volumeSupported: false });
  });

  test("a resume refused while the page is hidden is tried again when it shows", async () => {
    const page = stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    let rejectResume!: (error: Error) => void;
    fake.audio.nextResume = new Promise<void>((_, reject) => (rejectResume = reject));
    await act(async () => fake.audio.setContextState("suspended"));
    page.document.hidden = true;
    await act(async () => rejectResume(new Error("NotAllowedError")));
    expect(h.state.muted).toBe(false);
    page.document.hidden = false;
    await act(async () => page.fire("visibilitychange"));
    expect([fake.audio.state, h.state.muted, fake.audio.gain.connectedToSpeakers]).toEqual([
      "running",
      false,
      true,
    ]);
  });

  test("a resume that throws at once leaves no resume timer", async () => {
    jest.useFakeTimers();
    try {
      stubPage();
      const fake = createFakeAudio("suspended");
      fake.audio.failure = "throws";
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      const idle = jest.getTimerCount();
      await act(async () => h.state.toggleMute());
      expect([h.state.muted, jest.getTimerCount() - idle]).toEqual([true, 0]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("an unmuted close replaced without Web Audio still lets a click try Web Audio", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    fake.audio.webAudio = false;
    await act(async () => fake.audio.setContextState("closed"));
    fake.audio.webAudio = true;
    for (let click = 0; click < 2; click++) await act(async () => h.state.toggleMute());
    expect([fake.audio.contexts, fake.audio.gain.connectedToSpeakers]).toEqual([2, true]);
  });

  test("if the browser refuses to resume after an interruption, it shows muted", async () => {
    stubPage();
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    await act(async () => h.state.toggleMute());
    fake.audio.failure = "rejects";
    await act(async () => fake.audio.setContextState("interrupted" as AudioContextState));
    expect(h.state.muted).toBe(true);
    expect(fake.audio.gain).toEqual({ value: 0, connectedToSpeakers: false });
  });

  // Chrome can leave resume() pending, not rejected, when it refuses.
  test.each([
    ["suspended", true],
    ["interrupted", false],
  ] as const)("a %s context with a pending resume shows muted: %p", async (state, shown) => {
    jest.useFakeTimers();
    try {
      stubPage();
      const fake = createFakeAudio();
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      await act(async () => h.state.toggleMute());
      fake.audio.nextResume = new Promise<void>(() => {});
      await act(async () => fake.audio.setContextState(state as AudioContextState));
      expect(h.state.muted).toBe(false);
      // An interrupted context waits for its next state change instead.
      await act(async () => void jest.advanceTimersByTime(10_000));
      expect(h.state.muted).toBe(shown);
      expect(fake.audio.gain.connectedToSpeakers).toBe(!shown);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a resume that resolved is not refused, even if the context stays suspended", async () => {
    jest.useFakeTimers();
    try {
      stubPage();
      const fake = createFakeAudio("suspended");
      fake.audio.nextResume = Promise.resolve();
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      await act(async () => h.state.toggleMute());
      await act(async () => void jest.advanceTimersByTime(10_000));
      expect(h.state.muted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a context the browser closes while unmuted is replaced and resumed", async () => {
    stubPage();
    const fake = createFakeAudio("suspended");
    const h = await mountAudio(fake, memoryStorage("0.4"), newTrack());
    await act(async () => h.state.toggleMute());
    await act(async () => fake.audio.setContextState("closed"));
    expect(fake.audio.contexts).toBe(2);
    expect(fake.audio.state).toBe("running");
    expect(h.state.muted).toBe(false);
    expect(fake.audio.gain).toEqual({ value: 0.4, connectedToSpeakers: true });
    // The new context is watched too.
    await act(async () => fake.audio.setContextState("interrupted" as AudioContextState));
    expect(fake.audio.resumeCalls).toBe(3);
  });

  test("Web Audio made in a refused unmute still drives the playing sign", async () => {
    const page = stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio("suspended");
    fake.audio.webAudio = false;
    fake.audio.level = 0.5;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    Object.assign(fake.audio, { webAudio: true, failure: "rejects" });
    await act(async () => h.state.toggleMute());
    expect(h.state.muted).toBe(true);
    fake.audio.failure = null;
    await act(async () => page.fire("click"));
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
  });

  test("mute, a new track, and unmount leave no timer and no listeners", async () => {
    jest.useFakeTimers();
    try {
      const page = stubPage();
      const fake = createFakeAudio("suspended");
      const [first, second] = [new FakeTrack(), new FakeTrack()];
      const idle = jest.getTimerCount();
      const h = await mountAudio(fake, memoryStorage(), first as unknown as MediaStreamTrack);
      // Muted: the level meter has one interval and one listener. Unmuted: the pending resume
      // has one timer, and the interruption watch one context and one page listener.
      const left = () => [
        jest.getTimerCount() - idle,
        fake.audio.stateListenerCount(),
        page.count("visibilitychange"),
      ];
      expect(left()).toEqual([1, 1, 0]);
      const unmuteWithPendingResume = async () => {
        fake.audio.nextResume = new Promise<void>(() => {});
        await act(async () => h.state.toggleMute());
        expect(left()).toEqual([1, 1, 1]);
      };
      await unmuteWithPendingResume();
      await act(async () => h.state.toggleMute());
      expect(left()).toEqual([1, 1, 0]);
      await unmuteWithPendingResume();
      // The new track keeps the unmute, so it has its own resume timer and listeners.
      await h.setTrack(second as unknown as MediaStreamTrack);
      expect([...left(), first.listeners.get("ended")!.size]).toEqual([1, 1, 1, 0]);
      await act(async () => h.state.toggleMute());
      expect(left()).toEqual([1, 1, 0]);
      await unmuteWithPendingResume();
      await act(async () => renderer!.unmount());
      renderer = undefined;
      expect([...left(), second.listeners.get("ended")!.size]).toEqual([0, 0, 0, 0]);
      expect([page.count("pointerdown"), page.count("click")]).toEqual([0, 0]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a track that ends between the render and the effect is not played", async () => {
    stubPage();
    const fake = createFakeAudio();
    const track = new FakeTrack();
    let reads = 0;
    Object.defineProperty(track, "readyState", { get: () => (reads++ === 0 ? "live" : "ended") });
    const h = await mountAudio(fake, memoryStorage(), track as unknown as MediaStreamTrack);
    expect(h.state.available).toBe(false);
    expect(fake.audio.closeCalls).toBe(fake.audio.contexts);
  });

  test("an ended track hides the controls and closes the graph", async () => {
    stubPage();
    const fake = createFakeAudio();
    const track = new FakeTrack();
    const h = await mountAudio(fake, memoryStorage(), track as unknown as MediaStreamTrack);
    await act(async () => track.end());
    expect(h.state.available).toBe(false);
    expect(fake.audio.closeCalls).toBe(1);
  });

  test("shows that the device plays sound while muted, and only while muted", async () => {
    stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio();
    fake.audio.level = 0.5;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
    await act(async () => h.state.toggleMute());
    expect(h.state.playingSound).toBe(false);
  });

  test("the sign needs a level above the threshold, holds through short gaps, and stops in a hidden tab", async () => {
    jest.useFakeTimers();
    try {
      stubPage();
      const fake = createFakeAudio();
      fake.audio.level = 0.005;
      const h = await mountAudio(fake, memoryStorage(), newTrack());
      const tick = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
      await tick(120);
      expect(h.state.playingSound).toBe(false);
      fake.audio.level = 0.5;
      await tick(120);
      expect(h.state.playingSound).toBe(true);
      // Silence shorter than the hold time keeps the sign; longer silence clears it.
      fake.audio.level = 0;
      await tick(240);
      expect(h.state.playingSound).toBe(true);
      await tick(240);
      expect(h.state.playingSound).toBe(false);
      fake.audio.level = 0.5;
      (globalThis.document as { hidden: boolean }).hidden = true;
      await tick(240);
      expect(h.state.playingSound).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("while muted, a context the browser closes is replaced, so the sign works again", async () => {
    const page = stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio();
    fake.audio.level = 0.5;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    expect(h.state.playingSound).toBe(true);
    await act(async () => fake.audio.setContextState("closed"));
    expect(fake.audio.contexts).toBe(2);
    expect(h.state).toMatchObject({ muted: true, playingSound: false });
    // The new context starts suspended; the next page gesture resumes it, still without sound.
    await act(async () => page.fire("click"));
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    // A replacement that ran is replaced again; one closed before it ran is not, so a browser
    // that closes every new context does not make the hook loop.
    await act(async () => fake.audio.setContextState("closed"));
    await act(async () => fake.audio.setContextState("closed"));
    expect(fake.audio.contexts).toBe(3);
    // The meter then stops: no gesture listeners and no context listener stay.
    expect([page.count("click"), fake.audio.stateListenerCount()]).toEqual([0, 0]);
  });

  test("while muted, a context closed in a hidden page is replaced when the page shows", async () => {
    jest.useFakeTimers();
    try {
      const page = stubPage();
      const fake = createFakeAudio();
      await mountAudio(fake, memoryStorage(), newTrack());
      page.document.hidden = true;
      await act(async () => fake.audio.setContextState("closed"));
      expect(fake.audio.contexts).toBe(1);
      page.document.hidden = false;
      await act(async () => void jest.advanceTimersByTime(120));
      expect(fake.audio.contexts).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("while muted, a replacement without Web Audio does not play the element", async () => {
    stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio();
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    const playsBefore = fake.audio.element.playCalls;
    fake.audio.webAudio = false;
    await act(async () => fake.audio.setContextState("closed"));
    expect([fake.audio.elementsCreated, fake.audio.element.playCalls]).toEqual([2, playsBefore]);
    // That rebuild was not in a gesture, so the unmute click still tries Web Audio.
    fake.audio.webAudio = true;
    await act(async () => h.state.toggleMute());
    expect([fake.audio.contexts, fake.audio.gain.connectedToSpeakers]).toEqual([2, true]);
  });

  test("a refusal from an unmute that the viewer already muted does not hide the sign", async () => {
    stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio();
    fake.audio.level = 0.5;
    let rejectResume!: (error: Error) => void;
    fake.audio.nextResume = new Promise<void>((_, reject) => (rejectResume = reject));
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    for (let click = 0; click < 2; click++) await act(async () => h.state.toggleMute());
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
    await act(async () => rejectResume(new Error("AbortError")));
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
  });

  test("a page gesture resumes a suspended context for the sign, still without sound", async () => {
    const page = stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio("suspended");
    fake.audio.level = 0.5;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    expect(h.state.playingSound).toBe(false);
    expect(page.count("pointerdown")).toBe(1);

    await act(async () => page.fire("pointerdown"));
    expect(fake.audio.resumeCalls).toBe(1);
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
    expect(page.count("pointerdown")).toBe(0);
    expect(page.count("keydown")).toBe(0);
  });

  test("a tap, or a gesture after an interruption, resumes the context and the muted sink", async () => {
    const page = stubPage();
    stubGlobal("setInterval", () => 1);
    stubGlobal("clearInterval", () => {});
    const fake = createFakeAudio("suspended");
    fake.audio.level = 0.5;
    const h = await mountAudio(fake, memoryStorage(), newTrack());
    const playsBefore = fake.audio.element.playCalls;
    // On a touch screen, pointerdown is not a user activation: touchend is.
    await act(async () => page.fire("touchend"));
    expect(fake.audio.resumeCalls).toBe(1);
    expect(fake.audio.element.playCalls).toBe(playsBefore + 1);
    expect(h.state.playingSound).toBe(true);
    expect(page.count("touchend")).toBe(0);

    // iOS interrupts the context in the background; the next gesture resumes it again.
    await act(async () => fake.audio.setContextState("interrupted" as AudioContextState));
    expect(h.state.playingSound).toBe(false);
    expect(page.count("click")).toBe(1);
    await act(async () => page.fire("click"));
    expect(fake.audio.resumeCalls).toBe(2);
    expect(h.state).toMatchObject({ muted: true, playingSound: true });
    expect(fake.audio.gain.connectedToSpeakers).toBe(false);
  });

  test("without Web Audio, falls back to the element and reports a read-only volume", async () => {
    stubPage();
    const fake = createFakeAudio();
    fake.audio.webAudio = false;
    fake.audio.element.volumeReadOnly = true;
    const h = await mountAudio(fake, memoryStorage("0.5"), newTrack());
    expect(h.state).toMatchObject({ muted: true, volumeSupported: false });
    expect(fake.audio.element.playCalls).toBe(0);
    await act(async () => h.state.toggleMute());
    expect(fake.audio.element).toMatchObject({ muted: false, playCalls: 1 });
    await act(async () => h.state.toggleMute());
    expect(fake.audio.element.muted).toBe(true);
    // Web Audio is tried again in the first unmute only; later unmutes keep the element.
    const created = fake.audio.elementsCreated;
    await act(async () => h.state.toggleMute());
    await act(async () => h.state.toggleMute());
    await act(async () => h.state.toggleMute());
    expect(fake.audio.elementsCreated).toBe(created);
    expect(fake.audio.element.muted).toBe(false);
  });
});
