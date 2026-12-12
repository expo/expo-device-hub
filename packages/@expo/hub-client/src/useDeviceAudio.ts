import { useCallback, useEffect, useRef, useState } from "react";

import {
  clampAudioVolume,
  readStoredAudioVolume,
  writeStoredAudioVolume,
} from "./device-audio-volume";

const ANALYSER_FFT_SIZE = 256;
const SOUND_POLL_MS = 120;
const SOUND_RMS_THRESHOLD = 0.01;
/** Keep the "playing sound" sign this long after the last loud sample, so it does not flicker. */
const SOUND_HOLD_MS = 350;

export interface UseDeviceAudioOptions {
  /** Where the volume is remembered. Default `localStorage`; null remembers nothing. */
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  /** Test seams. Each defaults to the browser API; a null result means "not available". */
  createAudioContext?: () => AudioContextLike | null;
  createAudioElement?: () => AudioElementLike | null;
  createMediaStream?: (track: MediaStreamTrack) => MediaStream | null;
}

export interface DeviceAudioState {
  /** A device audio track is playing into this page (muted or not). */
  available: boolean;
  muted: boolean;
  /** 0 to 1. Remembered for this browser. */
  volume: number;
  /** While muted: the device is playing sound. Always false while unmuted. */
  playingSound: boolean;
  /** Call only from a viewer's click or key press: unmuting starts playback in that gesture. */
  toggleMute: () => void;
  setVolume: (volume: number) => void;
  /** False when this browser cannot change the level (no Web Audio, read-only volume). */
  volumeSupported: boolean;
}

export type AudioContextLike = Pick<
  AudioContext,
  "state" | "destination" | "createMediaStreamSource" | "createAnalyser" | "createGain"
> &
  Partial<Pick<AudioContext, "resume" | "close" | "addEventListener" | "removeEventListener">>;

export type AudioElementLike = Pick<HTMLAudioElement, "muted" | "volume" | "srcObject"> &
  Partial<Pick<HTMLAudioElement, "setAttribute" | "play" | "pause">>;

interface WebAudioGraph {
  ctx: AudioContextLike;
  source: AudioNode;
  analyser: AnalyserNode;
  gain: GainNode;
  /** Whether the gain node reaches the speakers. Only while unmuted. */
  audible: boolean;
}

interface Pipeline {
  track: MediaStreamTrack;
  sink: AudioElementLike | null;
  webAudio: WebAudioGraph | null;
  volumeSupported: boolean;
}

interface TrackState {
  track: MediaStreamTrack | null;
  muted: boolean;
  playingSound: boolean;
  volumeSupported: boolean;
}

/** Runs a browser media call whose failure must not break the page, sync or async. */
function ignoreErrors(run: () => unknown): void {
  try {
    const result = run();
    if (result instanceof Promise) result.catch(() => {});
  } catch {
    // The caller already has a safe state.
  }
}

function tryCreate<T>(create: () => T | null | undefined): T | null {
  try {
    return create() ?? null;
  } catch {
    return null;
  }
}

function browserAudioContext(): AudioContextLike | null {
  const Context =
    typeof AudioContext === "function"
      ? AudioContext
      : (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return typeof Context === "function" ? new Context() : null;
}

/** Whether `volume` can be set: iOS Safari keeps `HTMLMediaElement.volume` at 1. */
function canSetVolume(element: AudioElementLike): boolean {
  return (
    tryCreate(() => {
      const previous = element.volume;
      const probe = previous === 0.5 ? 0.25 : 0.5;
      element.volume = probe;
      const settable = Math.abs(element.volume - probe) < 0.05;
      element.volume = previous;
      return settable;
    }) ?? false
  );
}

function createWebAudio(stream: MediaStream, options: UseDeviceAudioOptions): WebAudioGraph | null {
  const ctx = tryCreate(options.createAudioContext ?? browserAudioContext);
  if (!ctx) return null;
  try {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = ANALYSER_FFT_SIZE;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    source.connect(analyser);
    source.connect(gain);
    // The gain node is connected to the speakers only while unmuted, so muted is silent
    // even if a level is set by mistake.
    return { ctx, source, analyser, gain, audible: false };
  } catch {
    ignoreErrors(() => ctx.close?.());
    return null;
  }
}

function createPipeline(track: MediaStreamTrack, options: UseDeviceAudioOptions): Pipeline {
  const stream = tryCreate(() =>
    options.createMediaStream
      ? options.createMediaStream(track)
      : typeof MediaStream === "function"
        ? new MediaStream([track])
        : null,
  );
  // Chrome gives Web Audio the samples of a remote WebRTC track only while a media element
  // plays that track. This element plays it, always muted; Web Audio makes the sound.
  const sink = tryCreate(() =>
    options.createAudioElement
      ? options.createAudioElement()
      : typeof document === "undefined"
        ? null
        : document.createElement("audio"),
  );
  if (sink) {
    sink.muted = true;
    sink.setAttribute?.("playsinline", "");
    sink.srcObject = stream;
  }
  const webAudio = stream ? createWebAudio(stream, options) : null;
  return {
    track,
    sink,
    webAudio,
    volumeSupported: webAudio !== null || (sink !== null && canSetVolume(sink)),
  };
}

function teardownPipeline(pipeline: Pipeline | null): void {
  if (!pipeline) return;
  const { webAudio, sink } = pipeline;
  if (webAudio) {
    ignoreErrors(() => {
      webAudio.gain.gain.value = 0;
      webAudio.source.disconnect();
      webAudio.analyser.disconnect();
      webAudio.gain.disconnect();
    });
    if (webAudio.ctx.state !== "closed") ignoreErrors(() => webAudio.ctx.close?.());
  }
  if (sink) {
    ignoreErrors(() => {
      sink.muted = true;
      sink.pause?.();
      sink.srcObject = null;
    });
  }
}

/** Root-mean-square level of the analyser's current samples, 0 when it cannot be read. */
function readLevel(
  analyser: AnalyserNode,
  floats: Float32Array<ArrayBuffer>,
  bytes: Uint8Array<ArrayBuffer>,
) {
  try {
    let sum = 0;
    if (typeof analyser.getFloatTimeDomainData === "function") {
      analyser.getFloatTimeDomainData(floats);
      for (const sample of floats) sum += sample * sample;
      return Math.sqrt(sum / floats.length);
    }
    analyser.getByteTimeDomainData(bytes);
    for (const byte of bytes) {
      const sample = (byte - 128) / 128;
      sum += sample * sample;
    }
    return Math.sqrt(sum / bytes.length);
  } catch {
    return 0;
  }
}

// @ref LLP 0032#browser-playback — start muted, unmute in the click, remember volume only
/**
 * Plays a WebRTC device audio track. Every new track starts muted. The volume uses a Web
 * Audio `GainNode`, because iOS Safari ignores `HTMLMediaElement.volume`. Without Web Audio,
 * it falls back to an `<audio>` element and reports whether its volume can change.
 */
export function useDeviceAudio(
  track: MediaStreamTrack | null | undefined,
  options: UseDeviceAudioOptions = {},
): DeviceAudioState {
  const [endedTrack, setEndedTrack] = useState<MediaStreamTrack | null>(null);
  const liveTrack = track && track.readyState !== "ended" && track !== endedTrack ? track : null;
  const [volume, setVolumeState] = useState(() => readStoredAudioVolume(options.storage));
  const [state, setState] = useState<TrackState>({
    track: null,
    muted: true,
    playingSound: false,
    volumeSupported: true,
  });

  // State belongs to one track. A new track reads as muted in the same render it appears.
  const current = liveTrack !== null && state.track === liveTrack;
  const muted = current ? state.muted : true;
  const playingSound = current && muted ? state.playingSound : false;
  const volumeSupported = current ? state.volumeSupported : true;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const pipelineRef = useRef<Pipeline | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const patch = useCallback(
    (forTrack: MediaStreamTrack, next: Partial<Omit<TrackState, "track">>) =>
      setState((previous) =>
        previous.track === forTrack
          ? { ...previous, ...next }
          : { track: forTrack, muted: true, playingSound: false, volumeSupported: true, ...next },
      ),
    [],
  );

  /** The pipeline of `forTrack`. With `needWebAudio`, rebuilds one that has no Web Audio. */
  const ensurePipeline = useCallback((forTrack: MediaStreamTrack, needWebAudio = false) => {
    const existing = pipelineRef.current;
    if (existing?.track === forTrack && (!needWebAudio || existing.webAudio)) return existing;
    teardownPipeline(existing);
    const created = createPipeline(forTrack, optionsRef.current);
    pipelineRef.current = created;
    return created;
  }, []);

  useEffect(() => {
    if (!liveTrack) {
      teardownPipeline(pipelineRef.current);
      pipelineRef.current = null;
      return;
    }
    const onEnded = () => setEndedTrack(liveTrack);
    liveTrack.addEventListener("ended", onEnded, { once: true });
    const pipeline = ensurePipeline(liveTrack);
    patch(liveTrack, { volumeSupported: pipeline.volumeSupported });
    // Start the muted element at once, so Web Audio receives samples for the "playing" sign.
    if (pipeline.webAudio && pipeline.sink) ignoreErrors(() => pipeline.sink?.play?.());
    return () => {
      liveTrack.removeEventListener("ended", onEnded);
      if (pipelineRef.current?.track === liveTrack) {
        teardownPipeline(pipelineRef.current);
        pipelineRef.current = null;
      }
    };
  }, [liveTrack, ensurePipeline, patch]);

  // While muted, sample the level for the "device is playing sound" sign.
  useEffect(() => {
    const pipeline = pipelineRef.current;
    const webAudio = liveTrack && muted && pipeline?.track === liveTrack ? pipeline.webAudio : null;
    if (!liveTrack || !webAudio) return;
    const { ctx, analyser } = webAudio;
    const floats = new Float32Array(new ArrayBuffer(ANALYSER_FFT_SIZE * 4));
    const bytes = new Uint8Array(new ArrayBuffer(ANALYSER_FFT_SIZE));
    let lastSoundAt = -Infinity;
    let reported = false;
    let disposed = false;

    const report = (playing: boolean) => {
      if (disposed || playing === reported) return;
      reported = playing;
      patch(liveTrack, { playingSound: playing });
    };
    // A browser keeps a context made without a gesture suspended. Any click or key press
    // on the page may resume it: the gain node is not connected, so this makes no sound.
    const resumeForLevel = () => {
      if (ctx.state === "running") stopResuming();
      else ignoreErrors(() => ctx.resume?.());
    };
    const stopResuming = () => {
      if (typeof window === "undefined") return;
      window.removeEventListener("pointerdown", resumeForLevel, true);
      window.removeEventListener("keydown", resumeForLevel, true);
    };
    if (ctx.state !== "running" && typeof window !== "undefined") {
      window.addEventListener("pointerdown", resumeForLevel, { capture: true, passive: true });
      window.addEventListener("keydown", resumeForLevel, { capture: true, passive: true });
    }
    const sample = () => {
      if (disposed) return;
      if (ctx.state === "running") stopResuming();
      if (ctx.state !== "running" || (typeof document !== "undefined" && document.hidden)) {
        report(false);
        return;
      }
      const now = Date.now();
      if (readLevel(analyser, floats, bytes) >= SOUND_RMS_THRESHOLD) {
        lastSoundAt = now;
        report(true);
      } else if (now - lastSoundAt >= SOUND_HOLD_MS) {
        report(false);
      }
    };

    ctx.addEventListener?.("statechange", sample);
    const interval = setInterval(sample, SOUND_POLL_MS);
    sample();
    return () => {
      disposed = true;
      stopResuming();
      clearInterval(interval);
      ctx.removeEventListener?.("statechange", sample);
    };
  }, [liveTrack, muted, patch]);

  const toggleMute = useCallback(() => {
    if (!liveTrack) return;
    const nextMuted = !mutedRef.current;
    // Unmuting is a gesture: a context made now, or resumed now, may play.
    const pipeline = ensurePipeline(liveTrack, !nextMuted);
    const { webAudio, sink } = pipeline;
    if (webAudio) {
      const { ctx, gain } = webAudio;
      if (nextMuted) {
        gain.gain.value = 0;
        if (webAudio.audible) ignoreErrors(() => gain.disconnect(ctx.destination));
        webAudio.audible = false;
      } else {
        if (sink) ignoreErrors(() => sink.play?.());
        gain.gain.value = volumeRef.current;
        if (!webAudio.audible) {
          ignoreErrors(() => {
            gain.connect(ctx.destination);
            webAudio.audible = true;
          });
        }
        ignoreErrors(() => ctx.resume?.());
      }
    } else if (sink) {
      if (!nextMuted) ignoreErrors(() => (sink.volume = volumeRef.current));
      sink.muted = nextMuted;
      if (!nextMuted) ignoreErrors(() => sink.play?.());
    }
    mutedRef.current = nextMuted;
    patch(liveTrack, {
      muted: nextMuted,
      playingSound: false,
      volumeSupported: pipeline.volumeSupported,
    });
  }, [liveTrack, ensurePipeline, patch]);

  const setVolume = useCallback((next: number) => {
    const clamped = clampAudioVolume(next);
    volumeRef.current = clamped;
    setVolumeState(clamped);
    writeStoredAudioVolume(clamped, optionsRef.current.storage);
    const pipeline = pipelineRef.current;
    if (!pipeline || mutedRef.current) return;
    if (pipeline.webAudio) pipeline.webAudio.gain.gain.value = clamped;
    else if (pipeline.sink) ignoreErrors(() => (pipeline.sink!.volume = clamped));
  }, []);

  return {
    available: liveTrack !== null,
    muted,
    volume,
    playingSound,
    toggleMute,
    setVolume,
    volumeSupported,
  };
}
