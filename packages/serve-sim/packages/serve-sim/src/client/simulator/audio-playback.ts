import { AUDIO_ACTIVITY_RMS_THRESHOLD } from "../webrtc-audio";

export const AUDIO_VOLUME_STORAGE_KEY = "serve-sim:audio-volume";
export const DEFAULT_AUDIO_VOLUME = 1;

const ANALYSER_FFT_SIZE = 256;
const ANALYSER_POLL_MS = 120;
const AUDIO_ACTIVITY_HOLD_MS = 600;

export function clampAudioVolume(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_AUDIO_VOLUME;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Loads the remembered volume per browser. Never reads or stores mute state.
 * @ref LLP 0032#browser-playback — remember volume per browser, never remember unmuted
 */
export function loadSavedAudioVolume(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): number {
  if (!storage) return DEFAULT_AUDIO_VOLUME;
  try {
    const raw = storage.getItem(AUDIO_VOLUME_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return DEFAULT_AUDIO_VOLUME;
    return clampAudioVolume(Number(raw));
  } catch {
    return DEFAULT_AUDIO_VOLUME;
  }
}

/** Persists volume per browser, ignoring storage errors in restricted environments. */
export function saveAudioVolume(
  volume: number,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(AUDIO_VOLUME_STORAGE_KEY, String(clampAudioVolume(volume)));
  } catch {
    /* Viewer storage is optional. */
  }
}

export function measureTimeDomainRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sumSquares += s * s;
  }
  return Math.sqrt(sumSquares / samples.length);
}

export interface DeviceAudioControllerOptions {
  initialVolume: number;
  onMutedChange: (muted: boolean) => void;
  onActivityChange: (active: boolean) => void;
}

type AudioContextConstructor = new () => AudioContext;

function ignoreError(fn: () => void): void {
  try {
    fn();
  } catch {}
}

/**
 * Owns browser playback and muted sound-activity analysis for a single WebRTC audio track.
 *
 * Keeps `<video>` muted so LLP 0002 autoplay recovery stays intact. Routes audio through a
 * WebAudio `GainNode` so volume works on iOS Safari (where `HTMLMediaElement.volume` is
 * read-only), paired with a permanently muted `<audio>` sink so Chromium decodes remote
 * WebRTC audio for `MediaStreamAudioSourceNode`. Falls back to `<audio>` when WebAudio is absent.
 *
 * @ref LLP 0032#browser-playback — muted start, synchronous gesture unmute, GainNode volume
 */
export class DeviceAudioController {
  private muted = true;
  private volume: number;
  private active = false;
  private disposed = false;
  private resuming = false;
  private gestureAttempt = 0;

  private currentTrack: MediaStreamTrack | null = null;
  private sink: HTMLAudioElement | null = null;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private gainNode: GainNode | null = null;
  private gainConnected = false;
  private usingWebAudio = false;
  private analyserBuffer: Float32Array<ArrayBuffer> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly onMutedChange: (muted: boolean) => void;
  private readonly onActivityChange: (active: boolean) => void;
  private readonly onContextStateChange = () => {
    if (this.disposed || !this.audioContext) return;
    if (this.audioContext.state === "running") {
      if (this.muted) this.startAnalyserPoll();
      return;
    }
    this.stopAnalyserPoll();
    this.setActivity(false);
    // If iOS Safari interrupts/suspends an active context, revert to muted so one click resumes.
    if (!this.muted && !this.resuming) this.mute();
  };

  constructor(options: DeviceAudioControllerOptions) {
    this.volume = clampAudioVolume(options.initialVolume);
    this.onMutedChange = options.onMutedChange;
    this.onActivityChange = options.onActivityChange;
  }

  setTrack(track: MediaStreamTrack | null): void {
    if (this.disposed) return;
    const liveTrack = track && track.readyState !== "ended" ? track : null;
    if (liveTrack === this.currentTrack) return;

    this.teardownTrackResources();
    this.currentTrack = liveTrack;
    if (!liveTrack) {
      this.closeAudioContext();
      this.setMutedState(true);
      this.setActivity(false);
      return;
    }

    const audioStream = new MediaStream([liveTrack]);
    const sink = this.createMutedSink(audioStream);
    this.sink = sink;

    const g = globalThis as unknown as {
      AudioContext?: AudioContextConstructor;
      webkitAudioContext?: AudioContextConstructor;
    };
    const AudioCtx = g.AudioContext ?? g.webkitAudioContext ?? null;
    if (AudioCtx) {
      try {
        const ctx = this.audioContext ?? new AudioCtx();
        if (!this.audioContext) {
          this.audioContext = ctx;
          ctx.addEventListener?.("statechange", this.onContextStateChange);
        }
        const source = ctx.createMediaStreamSource(audioStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = ANALYSER_FFT_SIZE;
        const gain = ctx.createGain();
        // Analyser is never connected to destination, so level detection never plays sound.
        source.connect(analyser);
        source.connect(gain);

        this.sourceNode = source;
        this.analyserNode = analyser;
        this.gainNode = gain;
        this.analyserBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        this.usingWebAudio = true;

        if (!this.muted && ctx.state === "running") {
          gain.gain.value = this.volume;
          gain.connect(ctx.destination);
          this.gainConnected = true;
        } else {
          gain.gain.value = 0;
          this.gainConnected = false;
          if (!this.muted) this.setMutedState(true);
        }
        // Never call ctx.resume() while muted; only analyse if already running and muted.
        if (ctx.state === "running" && this.muted) this.startAnalyserPoll();
        return;
      } catch {
        this.teardownWebAudioNodes();
        this.closeAudioContext();
      }
    }

    this.usingWebAudio = false;
    this.setMutedState(true);
    if (sink) sink.muted = true;
  }

  /** Starts audio playback synchronously inside a user click gesture. */
  unmute(): boolean {
    if (this.disposed || !this.currentTrack) return false;
    const attempt = ++this.gestureAttempt;

    if (this.usingWebAudio && this.audioContext && this.gainNode) {
      this.gainNode.gain.value = this.volume;
      if (!this.gainConnected) {
        this.gainNode.connect(this.audioContext.destination);
        this.gainConnected = true;
      }
      this.stopAnalyserPoll();
      this.setMutedState(false);
      this.setActivity(false);
      void this.sink?.play?.()?.catch?.(() => {});
      this.resuming = true;
      try {
        const resumeResult = this.audioContext.resume();
        if (resumeResult && typeof resumeResult.then === "function") {
          const revertIfStale = () => {
            if (attempt === this.gestureAttempt) this.resuming = false;
            if (!this.disposed && attempt === this.gestureAttempt) this.mute();
          };
          void resumeResult.then(() => {
            if (attempt === this.gestureAttempt) this.resuming = false;
            if (this.audioContext?.state !== "running") revertIfStale();
          }, revertIfStale);
        } else {
          this.resuming = false;
        }
      } catch {
        this.resuming = false;
        this.mute();
        return false;
      }
      return true;
    }

    if (!this.sink) return false;
    this.sink.muted = false;
    this.applySinkVolume();
    this.setMutedState(false);
    this.setActivity(false);
    const playResult = this.sink.play?.();
    if (playResult && typeof playResult.then === "function") {
      void playResult.then(undefined, (err: unknown) => {
        if (
          !this.disposed &&
          attempt === this.gestureAttempt &&
          (err as { name?: string } | null)?.name !== "AbortError"
        ) {
          this.mute();
        }
      });
    }
    return true;
  }

  mute(): void {
    ++this.gestureAttempt;
    this.resuming = false;
    if (this.gainNode) {
      this.gainNode.gain.value = 0;
      if (this.gainConnected && this.audioContext) {
        try {
          this.gainNode.disconnect(this.audioContext.destination);
        } catch {
          try {
            this.gainNode.disconnect();
          } catch {}
        }
        this.gainConnected = false;
      }
    }
    if (this.sink) this.sink.muted = true;
    this.setMutedState(true);
    if (this.usingWebAudio && this.audioContext?.state === "running") this.startAnalyserPoll();
  }

  setVolume(nextVolume: number): void {
    this.volume = clampAudioVolume(nextVolume);
    if (this.muted) return;
    if (this.usingWebAudio && this.gainNode) this.gainNode.gain.value = this.volume;
    else this.applySinkVolume();
  }

  private applySinkVolume(): void {
    if (this.sink) ignoreError(() => (this.sink!.volume = this.volume));
  }

  resetForNewPreview(): void {
    this.mute();
    this.setActivity(false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.gestureAttempt;
    this.teardownTrackResources();
    this.closeAudioContext();
  }

  private createMutedSink(stream: MediaStream): HTMLAudioElement | null {
    if (typeof document === "undefined") return null;
    const audio = Object.assign(document.createElement("audio"), {
      muted: true,
      autoplay: true,
      srcObject: stream,
    });
    audio.setAttribute?.("playsinline", "");
    void audio.play?.()?.catch?.(() => {});
    return audio;
  }

  private startAnalyserPoll(): void {
    if (this.pollTimer !== null || !this.analyserNode || !this.analyserBuffer) return;
    this.pollTimer = setInterval(() => {
      if (this.disposed || !this.analyserNode || !this.analyserBuffer) return;
      if (this.audioContext?.state !== "running") return;
      if (!this.muted) return this.setActivity(false);
      this.analyserNode.getFloatTimeDomainData(this.analyserBuffer);
      if (measureTimeDomainRms(this.analyserBuffer) >= AUDIO_ACTIVITY_RMS_THRESHOLD) {
        if (this.holdTimer !== null) clearTimeout(this.holdTimer);
        this.holdTimer = null;
        this.setActivity(true);
      } else if (this.active && this.holdTimer === null) {
        this.holdTimer = setTimeout(() => {
          this.holdTimer = null;
          this.setActivity(false);
        }, AUDIO_ACTIVITY_HOLD_MS);
      }
    }, ANALYSER_POLL_MS);
  }

  private stopAnalyserPoll(): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    if (this.holdTimer !== null) clearTimeout(this.holdTimer);
    this.pollTimer = null;
    this.holdTimer = null;
  }

  private teardownWebAudioNodes(): void {
    this.stopAnalyserPoll();
    for (const node of [this.sourceNode, this.analyserNode, this.gainNode]) {
      ignoreError(() => node?.disconnect());
    }
    this.sourceNode = this.analyserNode = this.gainNode = this.analyserBuffer = null;
    this.gainConnected = this.usingWebAudio = false;
  }

  private teardownTrackResources(): void {
    this.teardownWebAudioNodes();
    if (!this.sink) return;
    ignoreError(() => this.sink?.pause?.());
    this.sink.srcObject = null;
    this.sink = null;
  }

  private closeAudioContext(): void {
    const ctx = this.audioContext;
    if (!ctx) return;
    this.audioContext = null;
    ctx.removeEventListener?.("statechange", this.onContextStateChange);
    ignoreError(() => void ctx.close?.()?.catch?.(() => {}));
  }

  private setMutedState(next: boolean): void {
    if (this.muted === next) return;
    this.muted = next;
    this.onMutedChange(next);
  }

  private setActivity(next: boolean): void {
    if (this.active === next) return;
    this.active = next;
    this.onActivityChange(next);
  }
}
