import { useCallback, useEffect, useRef, useState } from "react";

import { clampAudioVolume, readStoredAudioVolume, writeStoredAudioVolume } from "./webrtc-audio";

const ANALYSER_FFT_SIZE = 256;
const SOUND_POLL_INTERVAL_MS = 120;
const SOUND_RMS_THRESHOLD = 0.01;
const SOUND_HOLD_MS = 350;

export interface AudioContextLike {
  state: AudioContextState | string;
  destination: unknown;
  createMediaStreamSource: (stream: MediaStream) => {
    connect(d: unknown): void;
    disconnect(): void;
  };
  createAnalyser: () => {
    fftSize: number;
    getFloatTimeDomainData?: (array: Float32Array<ArrayBuffer>) => void;
    getByteTimeDomainData?: (array: Uint8Array<ArrayBuffer>) => void;
    disconnect(): void;
  };
  createGain: () => {
    gain: { value: number };
    connect(d: unknown): void;
    disconnect(d?: unknown): void;
  };
  resume?: () => Promise<void>;
  close?: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface AudioElementLike {
  muted: boolean;
  volume: number;
  srcObject: MediaProvider | null;
  setAttribute?: (name: string, value: string) => void;
  play?: () => Promise<void> | void;
  pause?: () => void;
}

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

type AudioPipeline = {
  track: MediaStreamTrack;
  sink: AudioElementLike | null;
  webAudio: {
    ctx: AudioContextLike;
    source: ReturnType<AudioContextLike["createMediaStreamSource"]>;
    analyser: ReturnType<AudioContextLike["createAnalyser"]>;
    gain: ReturnType<AudioContextLike["createGain"]>;
    gainConnected: boolean;
  } | null;
  volumeSupported: boolean;
};

type TrackAudioState = {
  track: MediaStreamTrack | null;
  muted: boolean;
  playingSound: boolean;
  volumeSupported: boolean;
};

function safely(fn: () => unknown): void {
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {}
}

/** Compute RMS amplitude in `[0, 1]` from an `AnalyserNode` (float or byte fallback). */
function readAnalyserRms(
  analyser: ReturnType<AudioContextLike["createAnalyser"]>,
  floats: Float32Array<ArrayBuffer>,
  bytes: Uint8Array<ArrayBuffer>,
): number {
  let sum = 0;
  if (typeof analyser.getFloatTimeDomainData === "function") {
    analyser.getFloatTimeDomainData(floats);
    for (let i = 0; i < floats.length; i++) sum += floats[i]! * floats[i]!;
    return floats.length > 0 ? Math.sqrt(sum / floats.length) : 0;
  }
  if (typeof analyser.getByteTimeDomainData === "function") {
    analyser.getByteTimeDomainData(bytes);
    for (let i = 0; i < bytes.length; i++) {
      const s = (bytes[i]! - 128) / 128;
      sum += s * s;
    }
    return bytes.length > 0 ? Math.sqrt(sum / bytes.length) : 0;
  }
  return 0;
}

function tryOrNull<T>(fn: () => T | null | undefined): T | null {
  try {
    return fn() ?? null;
  } catch {
    return null;
  }
}

function defaultCreateAudioContext(): AudioContextLike | null {
  const Ctor =
    typeof AudioContext !== "undefined"
      ? AudioContext
      : (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return tryOrNull(() =>
    typeof Ctor === "function" ? (new Ctor() as unknown as AudioContextLike) : null,
  );
}

function defaultCreateAudioElement(): AudioElementLike | null {
  return tryOrNull(() => {
    const el = typeof document !== "undefined" ? document.createElement?.("audio") : null;
    el?.setAttribute("playsinline", "");
    return el;
  });
}

function defaultCreateMediaStream(track: MediaStreamTrack): MediaStream | null {
  return tryOrNull(() => (typeof MediaStream !== "undefined" ? new MediaStream([track]) : null));
}

function probeElementVolumeWritable(el: AudioElementLike): boolean {
  return (
    tryOrNull(() => {
      const prev = el.volume;
      const probe = prev === 0.5 ? 0.25 : 0.5;
      el.volume = probe;
      const writable = Math.abs(el.volume - probe) < 0.05;
      el.volume = prev;
      return writable;
    }) ?? false
  );
}

function createPipeline(activeTrack: MediaStreamTrack, opts: UseDeviceAudioOptions): AudioPipeline {
  const stream = (opts.createMediaStream ?? defaultCreateMediaStream)(activeTrack);
  const sink = (opts.createAudioElement ?? defaultCreateAudioElement)();
  if (sink) {
    sink.muted = true;
    sink.setAttribute?.("playsinline", "");
    sink.srcObject = stream;
  }
  let webAudio: AudioPipeline["webAudio"] = null;
  const ctx = stream ? (opts.createAudioContext ?? defaultCreateAudioContext)() : null;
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
    webAudio !== null ? true : sink ? probeElementVolumeWritable(sink) : false;
  return { track: activeTrack, sink, webAudio, volumeSupported };
}

function teardownPipeline(pipeline: AudioPipeline | null): void {
  if (!pipeline) return;
  if (pipeline.webAudio) {
    const { ctx, source, analyser, gain } = pipeline.webAudio;
    safely(() => ((gain.gain.value = 0), source.disconnect()));
    safely(() => analyser.disconnect());
    safely(() => gain.disconnect());
    if (ctx.state !== "closed") safely(() => ctx.close?.());
  }
  const sink = pipeline.sink;
  if (sink) safely(() => ((sink.muted = true), sink.pause?.(), (sink.srcObject = null)));
}

// @ref LLP 0032#browser-playback — default muted, click-to-unmute in gesture, GainNode volume, AnalyserNode activity meter
/**
 * Manages browser playback, volume persistence, and muted sound-activity detection
 * for one WebRTC device audio track. Uses a Web Audio `GainNode` so volume works on
 * Safari including iOS Safari (where `HTMLMediaElement.volume` is read-only), plus a
 * permanently muted hidden `<audio>` sink so Chromium pulls remote WebRTC tracks into
 * the Web Audio graph without emitting sound before a viewer click.
 */
export function useDeviceAudio(
  track: MediaStreamTrack | null | undefined,
  options: UseDeviceAudioOptions = {},
): DeviceAudioState {
  const [endedTrack, setEndedTrack] = useState<MediaStreamTrack | null>(null);
  const liveTrack = track && track.readyState !== "ended" && track !== endedTrack ? track : null;
  const [volume, setVolumeState] = useState(() => readStoredAudioVolume(options.storage));
  const [trackState, setTrackState] = useState<TrackAudioState>({
    track: null,
    muted: true,
    playingSound: false,
    volumeSupported: true,
  });

  // Every new track / preview starts muted synchronously on render.
  const sameTrack = liveTrack !== null && trackState.track === liveTrack;
  const muted = sameTrack ? trackState.muted : true;
  const playingSound = sameTrack && muted ? trackState.playingSound : false;
  const volumeSupported = sameTrack ? trackState.volumeSupported : true;

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const pipelineRef = useRef<AudioPipeline | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const patchTrackState = useCallback(
    (activeTrack: MediaStreamTrack, patch: Partial<Omit<TrackAudioState, "track">>) => {
      setTrackState((prev) =>
        prev.track === activeTrack
          ? { ...prev, ...patch }
          : {
              track: activeTrack,
              muted: true,
              playingSound: false,
              volumeSupported: true,
              ...patch,
            },
      );
    },
    [],
  );

  const ensurePipeline = useCallback((activeTrack: MediaStreamTrack, retryWebAudio = false) => {
    const existing = pipelineRef.current;
    if (existing && existing.track === activeTrack && (!retryWebAudio || existing.webAudio)) {
      return existing;
    }
    teardownPipeline(existing);
    return (pipelineRef.current = createPipeline(activeTrack, optionsRef.current));
  }, []);

  useEffect(() => {
    if (!liveTrack) {
      teardownPipeline(pipelineRef.current);
      pipelineRef.current = null;
      return;
    }
    const onTrackEnded = () => setEndedTrack(liveTrack);
    liveTrack.addEventListener?.("ended", onTrackEnded, { once: true });
    const pipeline = ensurePipeline(liveTrack);
    patchTrackState(liveTrack, { volumeSupported: pipeline.volumeSupported });
    if (pipeline.webAudio && pipeline.sink) {
      pipeline.sink.muted = true;
      safely(() => pipeline.sink!.play?.());
    }
    return () => {
      liveTrack.removeEventListener?.("ended", onTrackEnded);
      const current = pipelineRef.current;
      if (current?.track === liveTrack) {
        pipelineRef.current = null;
        teardownPipeline(current);
      }
      if (current !== pipeline) teardownPipeline(pipeline);
    };
  }, [liveTrack, ensurePipeline, patchTrackState]);

  useEffect(() => {
    if (!liveTrack || !muted) return;
    const webAudio = pipelineRef.current?.track === liveTrack ? pipelineRef.current.webAudio : null;
    if (!webAudio) return;

    const { ctx, analyser } = webAudio;
    const floats = new Float32Array(new ArrayBuffer(ANALYSER_FFT_SIZE * 4));
    const bytes = new Uint8Array(new ArrayBuffer(ANALYSER_FFT_SIZE));
    let lastSoundAt = -Infinity;
    let lastReported = false;
    let disposed = false;

    const report = (playing: boolean) => {
      if (disposed || playing === lastReported) return;
      lastReported = playing;
      patchTrackState(liveTrack, { playingSound: playing });
    };
    const sample = () => {
      if (disposed) return;
      if (ctx.state !== "running" || (typeof document !== "undefined" && document.hidden)) {
        return report(false);
      }
      let rms = 0;
      try {
        rms = readAnalyserRms(analyser, floats, bytes);
      } catch {
        return report(false);
      }
      const now = Date.now();
      if (rms >= SOUND_RMS_THRESHOLD) {
        lastSoundAt = now;
        report(true);
      } else if (now - lastSoundAt >= SOUND_HOLD_MS) {
        report(false);
      }
    };

    ctx.addEventListener?.("statechange", sample);
    const interval = setInterval(sample, SOUND_POLL_INTERVAL_MS);
    sample();
    return () => {
      disposed = true;
      clearInterval(interval);
      ctx.removeEventListener?.("statechange", sample);
    };
  }, [liveTrack, muted, patchTrackState]);

  const toggleMute = useCallback(() => {
    if (!liveTrack) return;
    const pipeline = ensurePipeline(liveTrack, mutedRef.current);
    const nextMuted = !mutedRef.current;
    if (pipeline.webAudio) {
      const { ctx, gain } = pipeline.webAudio;
      if (!nextMuted) {
        if (pipeline.sink) {
          pipeline.sink.muted = true;
          safely(() => pipeline.sink!.play?.());
        }
        gain.gain.value = volumeRef.current;
        if (!pipeline.webAudio.gainConnected) {
          safely(() => {
            gain.connect(ctx.destination);
            pipeline.webAudio!.gainConnected = true;
          });
        }
        safely(() => ctx.resume?.());
      } else {
        gain.gain.value = 0;
        if (pipeline.webAudio.gainConnected) {
          safely(() => gain.disconnect(ctx.destination));
          pipeline.webAudio.gainConnected = false;
        }
      }
    } else if (pipeline.sink) {
      if (!nextMuted) safely(() => (pipeline.sink!.volume = volumeRef.current));
      pipeline.sink.muted = nextMuted;
      if (!nextMuted) safely(() => pipeline.sink!.play?.());
    }
    mutedRef.current = nextMuted;
    patchTrackState(liveTrack, {
      muted: nextMuted,
      ...(nextMuted ? {} : { playingSound: false }),
      volumeSupported: pipeline.volumeSupported,
    });
  }, [liveTrack, ensurePipeline, patchTrackState]);

  const setVolume = useCallback((next: number) => {
    const clamped = clampAudioVolume(next);
    volumeRef.current = clamped;
    setVolumeState(clamped);
    writeStoredAudioVolume(clamped, optionsRef.current.storage);
    const pipeline = pipelineRef.current;
    if (!pipeline || mutedRef.current) return;
    if (pipeline.webAudio) pipeline.webAudio.gain.gain.value = clamped;
    else if (pipeline.sink) safely(() => (pipeline.sink!.volume = clamped));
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
