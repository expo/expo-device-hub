import {
  AUDIO_ACTIVITY_RMS_THRESHOLD,
  clampAudioVolume,
  measureTimeDomainRms,
} from "../webrtc-audio";

const ANALYSER_FFT_SIZE = 256;
const ANALYSER_POLL_MS = 120;
const AUDIO_ACTIVITY_HOLD_MS = 600;

export interface DeviceAudioControllerOptions {
  initialVolume: number;
  onMutedChange: (muted: boolean) => void;
  onActivityChange: (active: boolean) => void;
}

type AudioContextConstructor = new () => AudioContext;

function resolveAudioContextCtor(): AudioContextConstructor | null {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/**
 * Owns browser playback and muted sound-activity analysis for a single WebRTC audio track.
 *
 * Keeps `<video>` muted so LLP 0002 autoplay recovery stays intact. Routes audio through a
 * WebAudio `GainNode` so volume works on iOS Safari (where `HTMLMediaElement.volume` is
 * read-only), paired with a permanently muted `<audio>` sink to work around Chromium's
 * remote WebRTC MediaStreamAudioSource silence bug. Falls back to `<audio>` playback when
 * WebAudio is unavailable.
 *
 * @ref LLP 0032#browser-playback — muted start, gesture-driven unmute, and volume control
 */
export class DeviceAudioController {
  private muted = true;
  private volume: number;
  private active = false;
  private disposed = false;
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
    if (this.audioContext.state === "running" && this.muted) {
      this.startAnalyserPoll();
    } else {
      this.stopAnalyserPoll();
      this.setActivity(false);
    }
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

    const AudioCtx = resolveAudioContextCtor();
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
        if (ctx.state === "running" && this.muted) {
          this.startAnalyserPoll();
        }
        return;
      } catch {
        this.teardownWebAudioNodes();
        this.closeAudioContext();
      }
    }

    // Fallback when WebAudio is unavailable: direct <audio> element (note: volume is read-only on iOS Safari).
    this.usingWebAudio = false;
    this.setMutedState(true);
    if (sink) sink.muted = true;
  }

  /**
   * Starts audio playback. Must be called synchronously inside a user click gesture
   * so browser autoplay policies allow AudioContext.resume() / HTMLAudioElement.play().
   */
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
      // Keep the muted sink playing too (in case Safari Low Power Mode paused it).
      void this.sink?.play?.()?.catch?.(() => {});
      try {
        const resumeResult = this.audioContext.resume();
        if (resumeResult && typeof resumeResult.then === "function") {
          void resumeResult.then(undefined, () => {
            if (!this.disposed && attempt === this.gestureAttempt) {
              this.mute();
            }
          });
        }
      } catch {
        this.mute();
        return false;
      }
      return true;
    }

    if (this.sink) {
      this.sink.muted = false;
      try {
        this.sink.volume = this.volume;
      } catch {
        /* Read-only on iOS Safari. */
      }
      this.setMutedState(false);
      this.setActivity(false);
      const playResult = this.sink.play?.();
      if (playResult && typeof playResult.then === "function") {
        void playResult.then(undefined, (err: unknown) => {
          const name = (err as { name?: string } | null)?.name;
          if (!this.disposed && attempt === this.gestureAttempt && name !== "AbortError") {
            this.mute();
          }
        });
      }
      return true;
    }

    return false;
  }

  mute(): void {
    ++this.gestureAttempt;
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
    if (this.sink) {
      this.sink.muted = true;
    }
    this.setMutedState(true);
    if (this.usingWebAudio && this.audioContext?.state === "running") {
      this.startAnalyserPoll();
    }
  }

  setVolume(nextVolume: number): void {
    this.volume = clampAudioVolume(nextVolume);
    if (this.muted) return;
    if (this.usingWebAudio && this.gainNode) {
      this.gainNode.gain.value = this.volume;
    } else if (this.sink) {
      try {
        this.sink.volume = this.volume;
      } catch {
        /* Read-only on iOS Safari. */
      }
    }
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
    this.clearHoldTimer();
  }

  private createMutedSink(stream: MediaStream): HTMLAudioElement | null {
    if (typeof document === "undefined") return null;
    const audio = document.createElement("audio");
    audio.muted = true;
    audio.autoplay = true;
    audio.setAttribute?.("playsinline", "");
    audio.srcObject = stream;
    void audio.play?.()?.catch?.(() => {});
    return audio;
  }

  private startAnalyserPoll(): void {
    if (this.pollTimer !== null || !this.analyserNode || !this.analyserBuffer) return;
    const sample = () => {
      if (
        this.disposed ||
        !this.analyserNode ||
        !this.analyserBuffer ||
        this.audioContext?.state !== "running"
      ) {
        return;
      }
      if (!this.muted) {
        this.setActivity(false);
        return;
      }
      this.analyserNode.getFloatTimeDomainData(this.analyserBuffer);
      const rms = measureTimeDomainRms(this.analyserBuffer);
      if (rms >= AUDIO_ACTIVITY_RMS_THRESHOLD) {
        this.clearHoldTimer();
        this.setActivity(true);
      } else if (this.active && this.holdTimer === null) {
        this.holdTimer = setTimeout(() => {
          this.holdTimer = null;
          this.setActivity(false);
        }, AUDIO_ACTIVITY_HOLD_MS);
      }
    };
    this.pollTimer = setInterval(sample, ANALYSER_POLL_MS);
  }

  private stopAnalyserPoll(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.clearHoldTimer();
  }

  private clearHoldTimer(): void {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private teardownWebAudioNodes(): void {
    this.stopAnalyserPoll();
    try {
      this.sourceNode?.disconnect();
    } catch {}
    try {
      this.analyserNode?.disconnect();
    } catch {}
    try {
      this.gainNode?.disconnect();
    } catch {}
    this.sourceNode = null;
    this.analyserNode = null;
    this.gainNode = null;
    this.analyserBuffer = null;
    this.gainConnected = false;
    this.usingWebAudio = false;
  }

  private teardownTrackResources(): void {
    this.teardownWebAudioNodes();
    if (this.sink) {
      try {
        this.sink.pause?.();
      } catch {}
      this.sink.srcObject = null;
      this.sink = null;
    }
  }

  private closeAudioContext(): void {
    const ctx = this.audioContext;
    if (!ctx) return;
    this.audioContext = null;
    ctx.removeEventListener?.("statechange", this.onContextStateChange);
    try {
      void ctx.close?.()?.catch?.(() => {});
    } catch {}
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
