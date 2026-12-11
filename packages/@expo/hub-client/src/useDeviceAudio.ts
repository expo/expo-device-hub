import { useCallback, useEffect, useRef, useState } from "react";

import { clampAudioVolume, readStoredAudioVolume, writeStoredAudioVolume } from "./webrtc-audio";

const ANALYSER_FFT_SIZE = 256;
const SOUND_POLL_MS = 120;
const SOUND_RMS_THRESHOLD = 0.01;
const SOUND_HOLD_MS = 350;

export interface UseDeviceAudioOptions {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  createAudioContext?: () => AudioContextLike | null;
  createAudioElement?: () => AudioElementLike | null;
  createMediaStream?: (track: MediaStreamTrack) => MediaStream | null;
}

export interface DeviceAudioState {
  available: boolean;
  muted: boolean;
  volume: number;
  playingSound: boolean;
  toggleMute: () => void;
  setVolume: (volume: number) => void;
  volumeSupported: boolean;
}

export type AudioContextLike = Pick<
  AudioContext,
  "state" | "destination" | "createMediaStreamSource" | "createAnalyser" | "createGain"
> &
  Partial<Pick<AudioContext, "resume" | "close" | "addEventListener" | "removeEventListener">>;

export type AudioElementLike = Pick<HTMLAudioElement, "muted" | "volume" | "srcObject"> &
  Partial<Pick<HTMLAudioElement, "setAttribute" | "play" | "pause">>;

type Pipeline = {
  track: MediaStreamTrack;
  sink: AudioElementLike | null;
  webAudio: {
    ctx: AudioContextLike;
    source: AudioNode;
    analyser: AnalyserNode;
    gain: GainNode;
    gainConnected: boolean;
  } | null;
  volumeSupported: boolean;
};

type TrackState = {
  track: MediaStreamTrack | null;
  muted: boolean;
  playingSound: boolean;
  volumeSupported: boolean;
};

const safely = (fn: () => unknown) => {
  try {
    const r = fn();
    if (r && typeof (r as PromiseLike<unknown>).then === "function")
      void Promise.resolve(r).catch(() => {});
  } catch {}
};

const tryOrNull = <T>(fn: () => T | null | undefined): T | null => {
  try {
    return fn() ?? null;
  } catch {
    return null;
  }
};

function createPipeline(track: MediaStreamTrack, opts: UseDeviceAudioOptions): Pipeline {
  const stream =
    opts.createMediaStream?.(track) ??
    tryOrNull(() => (typeof MediaStream !== "undefined" ? new MediaStream([track]) : null));
  const sink =
    opts.createAudioElement?.() ??
    tryOrNull(() => (typeof document !== "undefined" ? document.createElement?.("audio") : null));
  if (sink) {
    sink.muted = true;
    sink.setAttribute?.("playsinline", "");
    sink.srcObject = stream;
  }
  let webAudio: Pipeline["webAudio"] = null;
  const ctx = !stream
    ? null
    : opts.createAudioContext
      ? opts.createAudioContext()
      : tryOrNull(() => {
          const Ctor =
            typeof AudioContext !== "undefined"
              ? AudioContext
              : (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          return typeof Ctor === "function" ? (new Ctor() as unknown as AudioContextLike) : null;
        });
  if (stream && ctx) {
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = ANALYSER_FFT_SIZE;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(analyser);
      source.connect(gain);
      // Keep gain disconnected from destination while muted so sound can never leak.
      webAudio = { ctx, source, analyser, gain, gainConnected: false };
    } catch {
      if (ctx.state !== "closed") safely(() => ctx.close?.());
    }
  }
  const volumeSupported =
    webAudio !== null ||
    (sink !== null &&
      (tryOrNull(() => {
        const prev = sink.volume;
        const probe = prev === 0.5 ? 0.25 : 0.5;
        sink.volume = probe;
        const ok = Math.abs(sink.volume - probe) < 0.05;
        sink.volume = prev;
        return ok;
      }) ??
        false));
  return { track, sink, webAudio, volumeSupported };
}

function teardownPipeline(p: Pipeline | null): void {
  if (!p) return;
  if (p.webAudio) {
    const { ctx, source, analyser, gain } = p.webAudio;
    safely(
      () => ((gain.gain.value = 0), source.disconnect(), analyser.disconnect(), gain.disconnect()),
    );
    if (ctx.state !== "closed") safely(() => ctx.close?.());
  }
  if (p.sink) safely(() => ((p.sink!.muted = true), p.sink!.pause?.(), (p.sink!.srcObject = null)));
}

// @ref LLP 0032#browser-playback — default muted, click-to-unmute in gesture, GainNode volume, AnalyserNode activity meter
/**
 * Manages WebRTC device audio playback, remembered volume, and muted sound-activity detection.
 * Uses Web Audio `GainNode` so volume works in Safari including iOS Safari (`HTMLMediaElement.volume`
 * is read-only; note iOS Safari may obey the hardware ringer/silent switch for Web Audio), plus a
 * permanently muted hidden `<audio>` sink so Chromium pulls remote WebRTC tracks without playing sound.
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

  // Every new track / preview starts muted synchronously on render.
  const same = liveTrack !== null && state.track === liveTrack;
  const muted = same ? state.muted : true;
  const playingSound = same && muted ? state.playingSound : false;
  const volumeSupported = same ? state.volumeSupported : true;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const pipelineRef = useRef<Pipeline | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const patch = useCallback(
    (t: MediaStreamTrack, next: Partial<Omit<TrackState, "track">>) =>
      setState((prev) =>
        prev.track === t
          ? { ...prev, ...next }
          : { track: t, muted: true, playingSound: false, volumeSupported: true, ...next },
      ),
    [],
  );

  const ensurePipeline = useCallback((t: MediaStreamTrack, retryWebAudio = false) => {
    const cur = pipelineRef.current;
    if (cur && cur.track === t && (!retryWebAudio || cur.webAudio)) return cur;
    teardownPipeline(cur);
    return (pipelineRef.current = createPipeline(t, optionsRef.current));
  }, []);

  useEffect(() => {
    if (!liveTrack)
      return (teardownPipeline(pipelineRef.current), void (pipelineRef.current = null));
    const onEnded = () => setEndedTrack(liveTrack);
    liveTrack.addEventListener?.("ended", onEnded, { once: true });
    const pipeline = ensurePipeline(liveTrack);
    patch(liveTrack, { volumeSupported: pipeline.volumeSupported });
    if (pipeline.webAudio && pipeline.sink)
      safely(() => ((pipeline.sink!.muted = true), pipeline.sink!.play?.()));
    return () => {
      liveTrack.removeEventListener?.("ended", onEnded);
      const cur = pipelineRef.current;
      if (cur?.track === liveTrack) {
        pipelineRef.current = null;
        teardownPipeline(cur);
      }
      if (cur !== pipeline) teardownPipeline(pipeline);
    };
  }, [liveTrack, ensurePipeline, patch]);

  useEffect(() => {
    const webAudio =
      liveTrack && muted && pipelineRef.current?.track === liveTrack
        ? pipelineRef.current.webAudio
        : null;
    if (!liveTrack || !webAudio) return;

    const { ctx, analyser } = webAudio;
    const floats = new Float32Array(new ArrayBuffer(ANALYSER_FFT_SIZE * 4));
    const bytes = new Uint8Array(new ArrayBuffer(ANALYSER_FFT_SIZE));
    let lastSoundAt = -Infinity;
    let lastReported = false;
    let disposed = false;

    const report = (playing: boolean) => {
      if (disposed || playing === lastReported) return;
      lastReported = playing;
      patch(liveTrack, { playingSound: playing });
    };
    const detachUnlock = () => {
      window.removeEventListener?.("pointerdown", unlockForMeter, true);
      window.removeEventListener?.("keydown", unlockForMeter, true);
    };
    // Any page gesture safely unlocks a suspended AudioContext for the muted level meter;
    // GainNode stays disconnected from destination so no sound can play until mute is clicked.
    const unlockForMeter = () =>
      disposed || ctx.state === "running" ? detachUnlock() : safely(() => ctx.resume?.());
    if (ctx.state !== "running" && typeof window !== "undefined") {
      window.addEventListener?.("pointerdown", unlockForMeter, { capture: true, passive: true });
      window.addEventListener?.("keydown", unlockForMeter, { capture: true, passive: true });
    }
    const sample = () => {
      if (disposed) return;
      if (ctx.state === "running" && typeof window !== "undefined") detachUnlock();
      if (ctx.state !== "running" || (typeof document !== "undefined" && document.hidden))
        return report(false);
      let rms = 0;
      try {
        let sum = 0;
        if (typeof analyser.getFloatTimeDomainData === "function") {
          analyser.getFloatTimeDomainData(floats);
          for (let i = 0; i < floats.length; i++) sum += floats[i]! * floats[i]!;
          rms = Math.sqrt(sum / floats.length);
        } else if (typeof analyser.getByteTimeDomainData === "function") {
          analyser.getByteTimeDomainData(bytes);
          for (let i = 0; i < bytes.length; i++) {
            const s = (bytes[i]! - 128) / 128;
            sum += s * s;
          }
          rms = Math.sqrt(sum / bytes.length);
        }
      } catch {}
      const now = Date.now();
      if (rms >= SOUND_RMS_THRESHOLD) {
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
      if (typeof window !== "undefined") detachUnlock();
      clearInterval(interval);
      ctx.removeEventListener?.("statechange", sample);
    };
  }, [liveTrack, muted, patch]);

  const toggleMute = useCallback(() => {
    if (!liveTrack) return;
    const p = ensurePipeline(liveTrack, mutedRef.current);
    const nextMuted = !mutedRef.current;
    if (p.webAudio) {
      const { ctx, gain } = p.webAudio;
      if (!nextMuted) {
        if (p.sink) safely(() => ((p.sink!.muted = true), p.sink!.play?.()));
        gain.gain.value = volumeRef.current;
        if (!p.webAudio.gainConnected) {
          safely(() => (gain.connect(ctx.destination), (p.webAudio!.gainConnected = true)));
        }
        safely(() => ctx.resume?.());
      } else {
        gain.gain.value = 0;
        if (p.webAudio.gainConnected) {
          safely(() => gain.disconnect(ctx.destination));
          p.webAudio.gainConnected = false;
        }
      }
    } else if (p.sink) {
      if (!nextMuted) safely(() => (p.sink!.volume = volumeRef.current));
      p.sink.muted = nextMuted;
      if (!nextMuted) safely(() => p.sink!.play?.());
    }
    mutedRef.current = nextMuted;
    patch(liveTrack, {
      muted: nextMuted,
      ...(nextMuted ? {} : { playingSound: false }),
      volumeSupported: p.volumeSupported,
    });
  }, [liveTrack, ensurePipeline, patch]);

  const setVolume = useCallback((next: number) => {
    const clamped = clampAudioVolume(next);
    volumeRef.current = clamped;
    setVolumeState(clamped);
    writeStoredAudioVolume(clamped, optionsRef.current.storage);
    const p = pipelineRef.current;
    if (!p || mutedRef.current) return;
    if (p.webAudio) p.webAudio.gain.gain.value = clamped;
    else if (p.sink) safely(() => (p.sink!.volume = clamped));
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
