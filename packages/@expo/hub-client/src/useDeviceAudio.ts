import { useCallback, useEffect, useRef, useState } from "react";

import {
  clampAudioVolume,
  readStoredAudioVolume,
  writeStoredAudioVolume,
} from "./device-audio-volume";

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
  gain: GainNode;
  /** Whether the gain node reaches the speakers. Only while unmuted. */
  audible: boolean;
}

interface Pipeline {
  track: MediaStreamTrack;
  sink: AudioElementLike | null;
  webAudio: WebAudioGraph | null;
  volumeSupported: boolean;
  /** Web Audio was tried again in an unmute gesture; do not rebuild for it again. */
  webAudioRetried: boolean;
}

/** How long a resume() may stay pending on a suspended context before it counts as refused. */
const RESUME_TIMEOUT_MS = 2_000;

/** A browser may refuse to resume a hidden page; the hook waits until the page shows again. */
const pageHidden = () => typeof document !== "undefined" && document.hidden;

interface TrackState {
  track: MediaStreamTrack | null;
  muted: boolean;
  volumeSupported: boolean;
}

/** Runs a browser media call; `onFailure` runs if it throws or its promise rejects. */
function attempt(run: () => unknown, onFailure: () => void): void {
  try {
    const result = run() as PromiseLike<unknown> | undefined;
    if (typeof result?.then === "function") result.then(undefined, onFailure);
  } catch {
    onFailure();
  }
}

/** Runs a browser media call whose failure must not break the page, sync or async. */
function ignoreErrors(run: () => unknown): void {
  // The caller already has a safe state.
  attempt(run, () => {});
}

/** Takes the pipeline off the speakers. */
function silence({ webAudio, sink }: Pipeline): void {
  if (webAudio) {
    const { ctx, gain } = webAudio;
    gain.gain.value = 0;
    if (webAudio.audible) ignoreErrors(() => gain.disconnect(ctx.destination));
    webAudio.audible = false;
  } else if (sink) {
    sink.muted = true;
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
    const gain = ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    // The gain node is connected to the speakers only while unmuted, so muted is silent
    // even if a level is set by mistake.
    return { ctx, source, gain, audible: false };
  } catch {
    ignoreErrors(() => ctx.close?.());
    return null;
  }
}

function createPipeline(
  track: MediaStreamTrack,
  options: UseDeviceAudioOptions,
  webAudioRetried: boolean,
): Pipeline {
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
    webAudioRetried,
  };
}

function teardownPipeline(pipeline: Pipeline | null): void {
  if (!pipeline) return;
  const { webAudio, sink } = pipeline;
  if (webAudio) {
    ignoreErrors(() => {
      webAudio.gain.gain.value = 0;
      webAudio.source.disconnect();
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

const INITIAL_TRACK_STATE: TrackState = {
  track: null,
  muted: true,
  volumeSupported: true,
};

// @ref LLP 0032#browser-playback — start muted, unmute in the click, remember volume only
/**
 * Plays a WebRTC device audio track. Every new track starts muted. The volume uses a Web
 * Audio `GainNode`, because iOS Safari ignores `HTMLMediaElement.volume`. Without Web Audio,
 * it falls back to an `<audio>` element and reports whether its volume can change.
 *
 * Each hook keeps its own volume while mounted, so two device views can play at different
 * levels. Every change is stored, and a new hook starts at the stored volume.
 */
export function useDeviceAudio(
  track: MediaStreamTrack | null | undefined,
  options: UseDeviceAudioOptions = {},
): DeviceAudioState {
  // Renders again when the track ends, so `liveTrack` reads its new readyState.
  const [, setEndCount] = useState(0);
  const liveTrack = track && track.readyState !== "ended" ? track : null;
  const [volume, setVolumeState] = useState(() => readStoredAudioVolume(options.storage));
  const [state, setState] = useState<TrackState>(INITIAL_TRACK_STATE);
  // A new pipeline (for example, Web Audio made in an unmute click) needs the effects again.
  const [pipelineVersion, setPipelineVersion] = useState(0);

  // State belongs to one track. A new track reads as muted in the same render it appears.
  const current = liveTrack !== null && state.track === liveTrack;
  const muted = current ? state.muted : true;
  const volumeSupported = current ? state.volumeSupported : true;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const pipelineRef = useRef<Pipeline | null>(null);
  const playAttemptRef = useRef(0);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const patch = useCallback(
    (forTrack: MediaStreamTrack, next: Partial<Omit<TrackState, "track">>) =>
      setState((previous) =>
        previous.track === forTrack
          ? { ...previous, ...next }
          : { track: forTrack, muted: true, volumeSupported: true, ...next },
      ),
    [],
  );

  /**
   * The pipeline of `forTrack`. With `needWebAudio` (an unmute gesture), rebuilds one whose
   * context the browser closed, or one with no Web Audio, once: a browser may refuse a context
   * made without a gesture.
   */
  const ensurePipeline = useCallback((forTrack: MediaStreamTrack, needWebAudio = false) => {
    const existing = pipelineRef.current;
    const graph = existing?.webAudio;
    const usable = graph ? graph.ctx.state !== "closed" : existing?.webAudioRetried;
    if (existing?.track === forTrack && (!needWebAudio || usable)) return existing;
    teardownPipeline(existing);
    const created = createPipeline(forTrack, optionsRef.current, needWebAudio);
    pipelineRef.current = created;
    setPipelineVersion((version) => version + 1);
    return created;
  }, []);

  useEffect(() => {
    if (!liveTrack) {
      teardownPipeline(pipelineRef.current);
      pipelineRef.current = null;
      return;
    }
    const onEnded = () => setEndCount((count) => count + 1);
    liveTrack.addEventListener("ended", onEnded, { once: true });
    const pipeline = ensurePipeline(liveTrack);
    patch(liveTrack, { volumeSupported: pipeline.volumeSupported });
    // Start the muted element at once: Chrome gives Web Audio samples only while it plays.
    if (pipeline.webAudio && pipeline.sink) ignoreErrors(() => pipeline.sink?.play?.());
    return () => {
      liveTrack.removeEventListener("ended", onEnded);
      // A click on a newer track may already own the pipeline and its resume timer.
      if (pipelineRef.current?.track === liveTrack) {
        clearTimeout(resumeTimerRef.current);
        teardownPipeline(pipelineRef.current);
        pipelineRef.current = null;
      }
      // The pipeline is gone, so this track must start muted if it comes back.
      setState((previous) => (previous.track === liveTrack ? INITIAL_TRACK_STATE : previous));
    };
  }, [liveTrack, ensurePipeline, patch]);

  /**
   * Connects `pipeline` to the speakers and starts it. If the browser refuses, shows muted
   * again instead of a silent "unmuted"; only for this attempt, as a later one owns the state.
   */
  const startPlayback = useCallback(
    (forTrack: MediaStreamTrack, pipeline: Pipeline) => {
      const attemptId = ++playAttemptRef.current;
      clearTimeout(resumeTimerRef.current);
      const refused = () => {
        if (playAttemptRef.current !== attemptId || pipelineRef.current !== pipeline) return;
        if (pipeline.webAudio && pageHidden()) return;
        silence(pipeline);
        mutedRef.current = true;
        patch(forTrack, { muted: true });
      };
      const { webAudio, sink } = pipeline;
      if (webAudio) {
        const { ctx, gain } = webAudio;
        if (sink) ignoreErrors(() => sink.play?.());
        gain.gain.value = volumeRef.current;
        if (!webAudio.audible) {
          attempt(() => {
            gain.connect(ctx.destination);
            webAudio.audible = true;
          }, refused);
        }
        if (!mutedRef.current) {
          let settled = false;
          attempt(() => {
            const resumed = ctx.resume?.();
            const settle = () => void (settled = true);
            void Promise.resolve(resumed).then(settle, settle);
            return resumed;
          }, refused);
          // Chrome can leave a refused resume() pending (no timer if it threw at once). An
          // interrupted context waits for its next state change instead.
          if (!mutedRef.current)
            resumeTimerRef.current = setTimeout(() => {
              if (!settled && ctx.state === "suspended" && !pageHidden()) refused();
            }, RESUME_TIMEOUT_MS);
        }
      } else if (sink) {
        ignoreErrors(() => (sink.volume = volumeRef.current));
        sink.muted = false;
        attempt(() => sink.play?.(), refused);
      } else {
        refused();
      }
    },
    [patch],
  );

  const toggleMute = useCallback(() => {
    if (!liveTrack) return;
    const nextMuted = !mutedRef.current;
    // Unmuting is a gesture: a context made now, or resumed now, may play.
    const pipeline = ensurePipeline(liveTrack, !nextMuted);
    mutedRef.current = nextMuted;
    patch(liveTrack, {
      muted: nextMuted,
      volumeSupported: pipeline.volumeSupported,
    });
    if (nextMuted) {
      clearTimeout(resumeTimerRef.current);
      silence(pipeline);
    } else {
      startPlayback(liveTrack, pipeline);
    }
  }, [liveTrack, ensurePipeline, patch, startPlayback]);

  // @ref LLP 0032#browser-playback — after an interruption, resume without a click
  // While unmuted, a context that stops (iOS interrupts it, or the browser suspends or closes
  // it) plays again without a click, once the page is visible. A closed one is replaced. Only
  // a refusal shows muted.
  useEffect(() => {
    const pipeline = pipelineRef.current;
    const webAudio =
      liveTrack && !muted && pipeline?.track === liveTrack ? pipeline.webAudio : null;
    if (!liveTrack || !pipeline || !webAudio) return;
    const { ctx } = webAudio;
    const onStateChange = () => {
      if (ctx.state === "running" || mutedRef.current || pipelineRef.current !== pipeline) return;
      if (pageHidden()) return;
      startPlayback(liveTrack, ctx.state === "closed" ? ensurePipeline(liveTrack, true) : pipeline);
    };
    ctx.addEventListener?.("statechange", onStateChange);
    const page = typeof document === "undefined" ? null : document;
    page?.addEventListener("visibilitychange", onStateChange);
    return () => {
      ctx.removeEventListener?.("statechange", onStateChange);
      page?.removeEventListener("visibilitychange", onStateChange);
    };
  }, [liveTrack, muted, pipelineVersion, ensurePipeline, startPlayback]);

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
    toggleMute,
    setVolume,
    volumeSupported,
  };
}
