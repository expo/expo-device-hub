import { clampAudioVolume, measureTimeDomainRms } from "../audio-volume";
import { AUDIO_ACTIVITY_RMS_THRESHOLD } from "../webrtc-audio";

const ANALYSER_FFT_SIZE = 256;
const ANALYSER_POLL_MS = 120;
const AUDIO_ACTIVITY_HOLD_MS = 600;
/** resume() settles in milliseconds; past this the control must not show "unmuted" in silence. */
export const RESUME_TIMEOUT_MS = 1_500;

export interface DeviceAudioControllerOptions {
  initialVolume: number;
  /** False only when the viewer had this preview unmuted before a restart. */
  startMuted?: boolean;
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
  private gestureAttempt = 0;
  private replacedNotRun = false;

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
      this.replacedNotRun = false;
      if (this.muted) this.startAnalyserPoll();
      return;
    }
    this.stopAnalyserPoll();
    this.setActivity(false);
    if (this.audioContext.state === "closed") {
      // No track yet (a restart): the next one builds a new context.
      if (!this.currentTrack) return;
      // Unmuted: one replacement, resumed. Muted, or closed again before it ran: release the
      // pipeline and keep the closed context, so the next click builds a new one.
      if (!this.muted && !this.replacedNotRun) {
        this.replacedNotRun = true;
        return this.setTrack(this.currentTrack, true);
      }
      this.teardownTrackResources();
      return this.mute();
    }
    // @ref LLP 0032#browser-playback — after an interruption, resume without a click; mute only if refused
    if (!this.muted) this.playWebAudio();
  };

  constructor(options: DeviceAudioControllerOptions) {
    this.volume = clampAudioVolume(options.initialVolume);
    this.muted = options.startMuted ?? true;
    this.onMutedChange = options.onMutedChange;
    this.onActivityChange = options.onActivityChange;
  }

  setTrack(track: MediaStreamTrack | null, rebuild = false): void {
    if (this.disposed) return;
    const liveTrack = track && track.readyState !== "ended" ? track : null;
    if (liveTrack === this.currentTrack && !rebuild) return;

    this.teardownTrackResources();
    this.setActivity(false); // the analyser that heard sound is gone
    // A pending resume() or play() belongs to the old pipeline; its result must not touch this one.
    ++this.gestureAttempt;
    this.currentTrack = liveTrack;
    // No track during a restart: unmute stays, and so does the context the viewer's click
    // started, so the next track resumes it.
    // @ref LLP 0032#browser-playback — keep unmute across a restart the viewer did not ask for
    if (!liveTrack) {
      if (this.muted) this.closeAudioContext();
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
        if (this.audioContext?.state === "closed") this.closeAudioContext();
        const ctx = this.audioContext ?? new AudioCtx();
        if (!this.audioContext) {
          this.audioContext = ctx;
          ctx.addEventListener?.("statechange", this.onContextStateChange);
        }
        const source = ctx.createMediaStreamSource(audioStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = ANALYSER_FFT_SIZE;
        const gain = ctx.createGain();
        // A mono track plays on both sides; a stereo one is never mixed down.
        // @ref LLP 0032#negotiation — stereo from capture to playback
        Object.assign(gain, {
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "speakers",
        });
        // Analyser is never connected to destination, so level detection never plays sound.
        source.connect(analyser);
        source.connect(gain);

        this.sourceNode = source;
        this.analyserNode = analyser;
        this.gainNode = gain;
        this.analyserBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        this.usingWebAudio = true;

        gain.gain.value = 0;
        // Never call ctx.resume() while muted; only analyse if already running and muted.
        if (!this.muted) this.playWebAudio();
        else if (ctx.state === "running") this.startAnalyserPoll();
        return;
      } catch {
        this.teardownWebAudioNodes();
        this.closeAudioContext();
      }
    }

    this.usingWebAudio = false;
    if (!this.muted && this.playSink()) return;
    this.setMutedState(true);
    if (sink) sink.muted = true;
  }

  /** Starts audio playback synchronously inside a user click gesture. */
  unmute(): boolean {
    if (this.disposed || !this.currentTrack) return false;
    this.replacedNotRun = false; // a click is a fresh start: a context that closes may be replaced
    // The browser closed the context, with or without a statechange yet: build a new one.
    if (this.audioContext?.state === "closed") this.setTrack(this.currentTrack, true);
    return this.usingWebAudio ? this.playWebAudio() : this.playSink();
  }

  /** Unmutes the `<audio>` fallback; mutes again if the browser refuses. */
  private playSink(): boolean {
    const attempt = ++this.gestureAttempt;
    if (!this.sink) return false;
    this.sink.muted = false;
    this.applySinkVolume();
    this.setMutedState(false);
    this.setActivity(false);
    // AbortError means a newer play() replaced this one, not that the browser refused it.
    void Promise.resolve(this.sink.play?.()).catch((err: { name?: string } | null) => {
      const stale = this.disposed || attempt !== this.gestureAttempt;
      if (!stale && err?.name !== "AbortError") this.mute();
    });
    return true;
  }

  /** Connects the gain and resumes the context; mutes again if the browser refuses. */
  private playWebAudio(): boolean {
    const { audioContext: ctx, gainNode: gain } = this;
    if (!ctx || !gain) return false;
    const attempt = ++this.gestureAttempt;
    gain.gain.value = this.volume;
    if (!this.gainConnected) gain.connect(ctx.destination);
    this.gainConnected = true;
    this.stopAnalyserPoll();
    this.setMutedState(false);
    this.setActivity(false);
    void this.sink?.play?.()?.catch?.(() => {});
    let settled = false;
    // The promise or the timeout, whichever comes first; the other one does nothing.
    const settle = (failed: boolean) => {
      if (settled || this.disposed || attempt !== this.gestureAttempt) return;
      // iOS Safari keeps an interrupted context waiting; no refusal, and a later one still counts.
      if (!failed && (this.audioContext?.state as string) === "interrupted") return;
      settled = true;
      if (failed || this.audioContext?.state !== "running") this.mute();
      // A context made after a gesture can start running, with no statechange to say so.
      else this.replacedNotRun = false;
    };
    try {
      const resumed = Promise.resolve(ctx.resume());
      void resumed.then(
        () => settle(false),
        () => settle(true),
      );
      setTimeout(() => settle(false), RESUME_TIMEOUT_MS);
    } catch {
      settle(true);
      return false;
    }
    return true;
  }

  mute(): void {
    ++this.gestureAttempt;
    if (this.gainNode) {
      this.gainNode.gain.value = 0;
      // The gain node's only output is the destination.
      if (this.gainConnected) ignoreError(() => this.gainNode!.disconnect());
      this.gainConnected = false;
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
    // A context kept open for a restart's next track is not for the new preview.
    if (!this.currentTrack) this.closeAudioContext();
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
