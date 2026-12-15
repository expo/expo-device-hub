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
  /**
   * Names the preview, for example the device id. A new track keeps the viewer's unmute
   * only while the key stays the same; another key starts muted.
   */
  previewKey?: string;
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
  /**
   * While muted: the device is playing sound. Always false while unmuted. It needs a running
   * `AudioContext`, so it stays false until the first click, tap or key press on the page
   * when the browser keeps a new context suspended.
   */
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
  playingSound: boolean;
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

/** How many hooks play unmuted, and the session type the page had before the first one. */
let playbackSessionHolders = 0;
let typeBeforePlayback: string | null = null;

/**
 * While any hook plays unmuted, asks Safari (Audio Session API) to play the page's audio as
 * media: with the default session, iOS can treat Web Audio as a UI sound that the silent switch
 * mutes. When the last one stops, the earlier type comes back, so a muted preview does not keep
 * the "playback" session that can pause other audio on the device.
 */
function holdPlaybackSession(hold: boolean): void {
  playbackSessionHolders += hold ? 1 : -1;
  ignoreErrors(() => {
    const session = (globalThis.navigator as { audioSession?: { type: string } } | undefined)
      ?.audioSession;
    if (!session) return;
    // "play-and-record" (for example, a microphone) already plays as media: keep it.
    if (hold && session.type !== "playback" && session.type !== "play-and-record") {
      typeBeforePlayback ??= session.type;
      session.type = "playback";
    } else if (!hold && playbackSessionHolders === 0 && typeBeforePlayback !== null) {
      // Other page code (for example, a microphone) may have set its own type: keep that.
      if (session.type === "playback") session.type = typeBeforePlayback;
      typeBeforePlayback = null;
    }
  });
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
    const analyser = ctx.createAnalyser();
    analyser.fftSize = ANALYSER_FFT_SIZE;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    // @ref LLP 0032#negotiation — stereo from capture to playback: the speaker path keeps 2 channels
    gain.channelCount = 2;
    gain.channelCountMode = "explicit";
    gain.channelInterpretation = "speakers";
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
function readLevel(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>) {
  try {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  } catch {
    return 0;
  }
}

const INITIAL_TRACK_STATE: TrackState = {
  track: null,
  muted: true,
  playingSound: false,
  volumeSupported: true,
};

/**
 * Events that let a page start audio (user activation). On a touch screen `pointerdown` does
 * not count: `pointerup`, `touchend` and `click` do.
 */
const ACTIVATION_EVENTS = ["pointerdown", "pointerup", "touchend", "click", "keydown"] as const;

// @ref LLP 0032#browser-playback — start muted, unmute in the click, remember volume only
/**
 * Plays a WebRTC device audio track. A new preview starts muted; a new track of the same
 * preview (a restart) plays unmuted when the viewer had it unmuted. The volume uses a Web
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
  const playingSound = current && muted ? state.playingSound : false;
  const volumeSupported = current ? state.volumeSupported : true;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const pipelineRef = useRef<Pipeline | null>(null);
  const playAttemptRef = useRef(0);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const holdsSessionRef = useRef(false);
  /** The viewer's unmute and the preview it was for; a mute or a refusal clears it. */
  const unmutedForRef = useRef<{ previewKey: string | undefined } | null>(null);
  /** The pipeline the level meter built for a closed context, until it runs. */
  const meterReplacementRef = useRef<Pipeline | null>(null);
  const setSessionHeld = useCallback((held: boolean) => {
    if (holdsSessionRef.current === held) return;
    holdsSessionRef.current = held;
    holdPlaybackSession(held);
  }, []);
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

  /**
   * The pipeline of `forTrack`. With `needWebAudio`, rebuilds one whose context the browser
   * closed, or one with no Web Audio, once: a browser may refuse a context made without a
   * gesture. Only a rebuild `inGesture` uses up that one retry; the level meter's does not.
   */
  const ensurePipeline = useCallback(
    (forTrack: MediaStreamTrack, needWebAudio = false, inGesture = needWebAudio) => {
      const existing = pipelineRef.current;
      const graph = existing?.webAudio;
      const usable = graph ? graph.ctx.state !== "closed" : existing?.webAudioRetried;
      if (existing?.track === forTrack && (!needWebAudio || usable)) return existing;
      teardownPipeline(existing);
      const created = createPipeline(forTrack, optionsRef.current, inGesture);
      pipelineRef.current = created;
      patch(forTrack, { volumeSupported: created.volumeSupported });
      setPipelineVersion((version) => version + 1);
      return created;
    },
    [patch],
  );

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
        unmutedForRef.current = null;
        silence(pipeline);
        mutedRef.current = true;
        setSessionHeld(false);
        patch(forTrack, { muted: true, playingSound: false });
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
    [patch, setSessionHeld],
  );

  // Another preview starts muted: forget the unmute, even before its track arrives, and mute
  // a track that is still playing. Before the track effect, which reads the unmute.
  const previewKey = options.previewKey;
  useEffect(() => {
    const unmutedFor = unmutedForRef.current;
    if (!unmutedFor || unmutedFor.previewKey === previewKey) return;
    unmutedForRef.current = null;
    const pipeline = pipelineRef.current;
    if (!pipeline || mutedRef.current) return;
    playAttemptRef.current++;
    clearTimeout(resumeTimerRef.current);
    silence(pipeline);
    mutedRef.current = true;
    setSessionHeld(false);
    patch(pipeline.track, { muted: true, playingSound: false });
  }, [previewKey, patch, setSessionHeld]);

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
    // @ref LLP 0032#browser-playback — keep unmute across a restart the viewer did not ask for
    if (unmutedForRef.current && mutedRef.current) {
      // Not in a gesture: if the browser refuses, the track shows muted.
      mutedRef.current = false;
      patch(liveTrack, { muted: false, playingSound: false });
      setSessionHeld(true);
      startPlayback(liveTrack, pipeline);
    } else if (pipeline.webAudio && pipeline.sink) {
      // Start the muted element at once, so Web Audio receives samples for the "playing" sign.
      ignoreErrors(() => pipeline.sink?.play?.());
    }
    return () => {
      liveTrack.removeEventListener("ended", onEnded);
      // A click on a newer track may already own the pipeline, its resume timer and the session.
      if (pipelineRef.current?.track === liveTrack) {
        clearTimeout(resumeTimerRef.current);
        setSessionHeld(false);
        if (meterReplacementRef.current === pipelineRef.current) meterReplacementRef.current = null;
        teardownPipeline(pipelineRef.current);
        pipelineRef.current = null;
      }
      // The pipeline is gone, so this track must start muted if it comes back.
      setState((previous) => (previous.track === liveTrack ? INITIAL_TRACK_STATE : previous));
    };
  }, [liveTrack, ensurePipeline, patch, setSessionHeld, startPlayback]);

  // While muted, sample the level for the "device is playing sound" sign.
  useEffect(() => {
    const pipeline = pipelineRef.current;
    // A restart that keeps the unmute renders muted once before its state says unmuted.
    const meter = liveTrack && muted && mutedRef.current && pipeline?.track === liveTrack;
    const webAudio = meter ? pipeline.webAudio : null;
    if (!liveTrack || !webAudio) return;
    const { ctx, analyser } = webAudio;
    const { sink } = pipeline!;
    const samples = new Float32Array(new ArrayBuffer(ANALYSER_FFT_SIZE * 4));
    let lastSoundAt = -Infinity;
    let reported = false;
    let disposed = false;

    const report = (playing: boolean) => {
      if (disposed || playing === reported) return;
      reported = playing;
      patch(liveTrack, { playingSound: playing });
    };
    // A browser keeps a context made without a gesture suspended, and iOS interrupts one when
    // the page goes to the background. Any click or key press on the page may resume it: the
    // gain node is not connected, so this makes no sound. The muted sink plays again too, in
    // case the browser refused to start it without a gesture.
    let resuming = false;
    const resumeForLevel = () => {
      if (ctx.state === "running") return stopResuming();
      if (sink) ignoreErrors(() => sink.play?.());
      ignoreErrors(() => ctx.resume?.());
    };
    const stopResuming = () => {
      if (!resuming) return;
      resuming = false;
      for (const type of ACTIVATION_EVENTS) window.removeEventListener(type, resumeForLevel, true);
    };
    const startResuming = () => {
      if (resuming || typeof window === "undefined") return;
      resuming = true;
      for (const type of ACTIVATION_EVENTS)
        window.addEventListener(type, resumeForLevel, { capture: true, passive: true });
    };
    const sample = () => {
      if (disposed) return;
      if (ctx.state === "closed") {
        // A new context lets the sign work again. It cannot play: the gain stays disconnected.
        report(false);
        stopResuming();
        // In a hidden page, the interval replaces it once the page shows.
        if (pageHidden() || pipelineRef.current !== pipeline) return;
        // A replacement must run before it is replaced again: no loop if every context closes.
        if (meterReplacementRef.current === pipeline) {
          clearInterval(interval);
          ctx.removeEventListener?.("statechange", sample);
          return;
        }
        // Not in a gesture: the next unmute click may still try Web Audio.
        const rebuilt = ensurePipeline(liveTrack, true, false);
        meterReplacementRef.current = rebuilt;
        if (rebuilt.webAudio && rebuilt.sink) ignoreErrors(() => rebuilt.sink?.play?.());
        return;
      }
      if (ctx.state === "running") {
        stopResuming();
        if (meterReplacementRef.current === pipeline) meterReplacementRef.current = null;
      } else startResuming();
      if (ctx.state !== "running" || (typeof document !== "undefined" && document.hidden)) {
        report(false);
        return;
      }
      const now = Date.now();
      if (readLevel(analyser, samples) >= SOUND_RMS_THRESHOLD) {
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
  }, [liveTrack, muted, ensurePipeline, patch, pipelineVersion]);

  const toggleMute = useCallback(() => {
    if (!liveTrack) return;
    const nextMuted = !mutedRef.current;
    // Unmuting is a gesture: a context made now, or resumed now, may play.
    const pipeline = ensurePipeline(liveTrack, !nextMuted);
    mutedRef.current = nextMuted;
    unmutedForRef.current = nextMuted ? null : { previewKey: optionsRef.current.previewKey };
    patch(liveTrack, {
      muted: nextMuted,
      playingSound: false,
      volumeSupported: pipeline.volumeSupported,
    });
    setSessionHeld(!nextMuted);
    if (nextMuted) {
      // A refusal from the cancelled unmute must not change the muted state or its sign.
      playAttemptRef.current++;
      clearTimeout(resumeTimerRef.current);
      silence(pipeline);
    } else {
      startPlayback(liveTrack, pipeline);
    }
  }, [liveTrack, ensurePipeline, patch, setSessionHeld, startPlayback]);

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
      // Not in a gesture: a later unmute click may still try Web Audio.
      const closed = ctx.state === "closed";
      startPlayback(liveTrack, closed ? ensurePipeline(liveTrack, true, false) : pipeline);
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
    playingSound,
    toggleMute,
    setVolume,
    volumeSupported,
  };
}
