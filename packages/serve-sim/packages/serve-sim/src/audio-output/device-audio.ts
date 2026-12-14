import { redactHostPaths } from "../host-actions-utils";
import { audioTapCommand, type AudioOutputConfig } from "./config";
import {
  AudioTapProcess,
  type AudioTapExit,
  type AudioTapFailureCode,
  type AudioTapProcessOptions,
} from "./helper";

/** One native capture (the main screen or a fixed panel) whose WebRTC peers can receive audio. */
export interface AudioCaptureTarget {
  setAudioOutputEnabled(enabled: boolean): void;
  pushAudio(chunk: Uint8Array): boolean;
  /** Calls `onChange` with the number of connected peers that accepted audio. */
  subscribeAudioPeers(onChange: (count: number) => void): Promise<() => Promise<void>>;
}

export type DeviceAudioState = "off" | "idle" | "starting" | "running" | "unavailable";

export type DeviceAudioStatus = {
  state: DeviceAudioState;
  /** Why audio is off or unavailable: a config reason or a helper error code. */
  reason?: string;
  message?: string;
  /** Connected WebRTC peers that accepted audio, muted or not. */
  peers: number;
  /** When an unavailable helper may start again, in ms since the epoch. */
  retryAt?: number;
  processes?: string[];
  droppedChunks: number;
};

type Timer = { cancel(): void };
type TapProcess = Pick<AudioTapProcess, "start" | "stop" | "droppedChunks">;

const IMMEDIATE_FAILURES = new Set<string>([
  "usage",
  "permission-required",
  "device-not-found",
  "tap-failed",
]);

export type DeviceAudioOutputOptions = {
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => Timer;
  createProcess?: (options: AudioTapProcessOptions) => TapProcess;
  log?: (message: string) => void;
  /** First wait after a failure. Each failure in a row doubles it, up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** A run that sends audio at least this long resets the failure count. */
  healthyRunMs?: number;
};

const DEFAULT_RETRY_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 10 * 60_000;
const DEFAULT_HEALTHY_RUN_MS = 60_000;

/** The helper's tap-failed exit after a host output format change (helper contract, I1). */
function isFormatChange(failure: { code: string; message: string }): boolean {
  return failure.code === "tap-failed" && failure.message.startsWith("the tap's format changed");
}

/** Config problems already logged. Each screenshot makes a short session, so log each once. */
const loggedConfigProblems = new Set<string>();

/**
 * Device audio for one simulator. Every capture of the simulator shares one helper.
 * @ref LLP 0032#capture-lifetime — the helper runs only while a peer that accepted audio is connected.
 */
export class DeviceAudioOutput {
  private readonly peers = new Map<AudioCaptureTarget, number>();
  private readonly unsubscribes = new Map<AudioCaptureTarget, Promise<() => Promise<void>>>();
  /** Unsubscribes in progress, so close() also waits for a capture detached just before. */
  private readonly detaching = new Set<Promise<void>>();
  private process?: TapProcess;
  /** When the current helper first sent audio or `ready`. Only that time counts as a healthy run. */
  private runningSince?: number;
  private stopping?: Promise<void>;
  private state: DeviceAudioState;
  private failure?: { code: AudioTapFailureCode; message: string };
  private failuresInRow = 0;
  private retryAt?: number;
  private retryTimer?: Timer;
  /** A format-change restart happened, and no healthy run has followed it yet. */
  private formatRestarted = false;
  /** A failure that a retry cannot fix, such as a usage error. */
  private permanentFailure = false;
  /** True while the simulator reboots: the helper's device is gone. */
  private suspended = false;
  private processes?: string[];
  private droppedChunks = 0;
  private closed = false;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => Timer;
  private readonly log: (message: string) => void;

  constructor(
    private readonly udid: string,
    private readonly config: AudioOutputConfig,
    private readonly options: DeviceAudioOutputOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return { cancel: () => clearTimeout(handle) };
      });
    this.log = options.log ?? ((message) => console.error(message));
    this.state = config.enabled ? "idle" : "off";
    if (!config.enabled && config.reason === "invalid-config" && config.detail) {
      const message = `[serve-sim] Audio output is off for ${udid}: ${config.detail}`;
      if (!loggedConfigProblems.has(message)) {
        loggedConfigProblems.add(message);
        this.log(message);
      }
    }
  }

  /** Starts counting the target's audio peers and tells it whether to accept audio. */
  attach(target: AudioCaptureTarget): void {
    // Off for the whole session: a capture starts with audio off and answers it inactive.
    if (!this.config.enabled || this.closed || this.unsubscribes.has(target)) return;
    try {
      target.setAudioOutputEnabled(this.available());
    } catch (error) {
      // Audio must never stop video: this capture answers without audio.
      this.log(
        `[serve-sim] audio output unavailable for a capture of ${this.udid}: ${String(error)}`,
      );
      return;
    }
    this.peers.set(target, 0);
    let unsubscribe: Promise<() => Promise<void>>;
    try {
      unsubscribe = target.subscribeAudioPeers((count) => {
        if (!this.peers.has(target)) return;
        this.peers.set(target, count);
        this.reconcile();
      });
    } catch (error) {
      unsubscribe = Promise.reject(error);
    }
    this.unsubscribes.set(target, unsubscribe);
    unsubscribe.catch((error) => {
      this.log(`[serve-sim] audio peer watch failed for ${this.udid}: ${String(error)}`);
      if (this.unsubscribes.get(target) !== unsubscribe) return;
      // Without a peer count, serve-sim could not start the helper for this capture's peers.
      this.unsubscribes.delete(target);
      this.peers.delete(target);
      try {
        target.setAudioOutputEnabled(false);
      } catch {
        // The capture is already gone; it sends no audio either way.
      }
      this.reconcile();
    });
  }

  /** Resolves after the capture stopped reporting peers. */
  detach(target: AudioCaptureTarget): Promise<void> {
    const unsubscribe = this.unsubscribes.get(target);
    this.unsubscribes.delete(target);
    this.peers.delete(target);
    this.reconcile();
    if (!unsubscribe) return Promise.resolve();
    const detached = unsubscribe.then((stop) => stop()).catch(() => {});
    this.detaching.add(detached);
    void detached.finally(() => this.detaching.delete(detached));
    return detached;
  }

  status(): DeviceAudioStatus {
    return {
      state: this.state,
      ...(this.config.enabled
        ? {}
        : {
            reason: this.config.reason,
            ...(this.config.detail ? { message: redactHostPaths(this.config.detail) } : {}),
          }),
      // Viewers can read the status. The log keeps the full path for the operator.
      ...(this.failure && this.state === "unavailable"
        ? { reason: this.failure.code, message: redactHostPaths(this.failure.message) }
        : {}),
      peers: this.totalPeers(),
      ...(this.retryAt !== undefined && this.state === "unavailable"
        ? { retryAt: this.retryAt }
        : {}),
      ...(this.processes ? { processes: this.processes } : {}),
      droppedChunks: this.droppedChunks + (this.process?.droppedChunks ?? 0),
    };
  }

  /** The simulator reboots: stop the helper without counting a failure. */
  suspend(): Promise<void> {
    this.suspended = true;
    return this.stopProcess();
  }

  /** The simulator is back: start a new helper if peers still listen. */
  resume(): void {
    this.suspended = false;
    this.reconcile();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.retryTimer?.cancel();
    this.retryTimer = undefined;
    for (const target of this.unsubscribes.keys()) void this.detach(target);
    await Promise.all([...this.detaching, this.stopProcess()]);
    if (this.state !== "off") this.state = "idle";
  }

  private available(): boolean {
    return (
      this.config.enabled && !this.closed && !this.permanentFailure && this.retryAt === undefined
    );
  }

  private totalPeers(): number {
    let total = 0;
    for (const count of this.peers.values()) total += count;
    return total;
  }

  private reconcile(): void {
    if (this.stopping) return;
    const wanted = this.available() && !this.suspended && this.totalPeers() > 0;
    if (wanted && !this.process) this.startProcess();
    else if (!wanted && this.process) void this.stopProcess();
  }

  private startProcess(): void {
    if (!this.config.enabled) return;
    const { command, args } = audioTapCommand(this.config, this.udid);
    this.state = "starting";
    this.processes = undefined;
    this.runningSince = undefined;
    const create = this.options.createProcess ?? ((options) => new AudioTapProcess(options));
    let process: TapProcess | undefined;
    process = create({
      command,
      args,
      onChunks: (chunks) => {
        if (this.process !== process) return;
        this.markRunning();
        for (const [target, count] of this.peers) {
          if (count === 0) continue;
          try {
            for (const chunk of chunks) target.pushAudio(chunk);
          } catch {
            // A capture that is already gone; the others still get audio.
          }
        }
      },
      onEvent: (event) => {
        if (this.process !== process) return;
        if (event.event === "ready") this.markRunning();
        else if (event.event === "processes") this.processes = event.names;
        else if (event.event === "error" && IMMEDIATE_FAILURES.has(event.code)) {
          // The helper exits after this event. Do not offer audio until then.
          const failed = process!;
          // Track the stop first, so a restart waits until the old helper is gone.
          void this.trackStop(failed);
          this.handleExit({
            failure: { code: event.code as AudioTapFailureCode, message: event.message },
            exitCode: null,
            signal: null,
          });
        }
      },
      onExit: (exit) => {
        if (process && this.process === process) this.handleExit(exit);
      },
    });
    this.process = process;
    process.start();
  }

  private handleExit(exit: AudioTapExit): void {
    this.noteRunEnded();
    this.droppedChunks += this.process?.droppedChunks ?? 0;
    this.process = undefined;
    this.processes = undefined;
    // Only a helper that nobody stopped gets here, so a clean exit still counts as a failure:
    // restarting at once could loop.
    const failure = exit.failure ?? { code: "exited", message: "helper exited by itself" };
    if (isFormatChange(failure) && !this.formatRestarted) {
      // The helper contract says this exit is safe to restart. Viewers keep their audio.
      this.formatRestarted = true;
      this.log(`[serve-sim] Audio output for ${this.udid}: ${failure.message}; restarting.`);
      this.state = "idle";
      this.reconcile();
      return;
    }
    this.failure = failure;
    this.state = "unavailable";
    this.setTargetsEnabled(false);
    if (failure.code === "usage") {
      // The same arguments fail the same way.
      this.permanentFailure = true;
      this.log(
        `[serve-sim] Audio output unavailable for ${this.udid}: usage (${failure.message}); ` +
          "video continues. Not retrying: check the SERVE_SIM_AUDIO_TAP_* settings and restart.",
      );
      return;
    }
    // @ref LLP 0032#ios-capture-permission — a failed tap leaves video running and retries later.
    this.failuresInRow += 1;
    const delay = Math.min(
      (this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS) * 2 ** (this.failuresInRow - 1),
      this.options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
    );
    this.retryAt = this.now() + delay;
    this.log(
      `[serve-sim] Audio output unavailable for ${this.udid}: ${failure.code}` +
        `${failure.message ? ` (${failure.message})` : ""}; video continues. ` +
        `Retrying in ${Math.round(delay / 1000)} s.`,
    );
    this.retryTimer?.cancel();
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = undefined;
      this.retryAt = undefined;
      if (this.closed) return;
      this.state = "idle";
      this.setTargetsEnabled(true);
      this.reconcile();
    }, delay);
  }

  private setTargetsEnabled(enabled: boolean): void {
    for (const target of this.peers.keys()) {
      try {
        target.setAudioOutputEnabled(enabled);
      } catch {
        // A capture that is already gone sends no audio either way.
      }
    }
  }

  private markRunning(): void {
    if (this.state === "starting") this.state = "running";
    this.runningSince ??= this.now();
  }

  /** A run that sent audio for at least healthyRunMs, however it ended, resets the failure count. */
  private noteRunEnded(): void {
    const since = this.runningSince;
    this.runningSince = undefined;
    if (since === undefined) return;
    if (this.now() - since >= (this.options.healthyRunMs ?? DEFAULT_HEALTHY_RUN_MS)) {
      this.failuresInRow = 0;
      this.formatRestarted = false;
    }
  }

  private stopProcess(): Promise<void> {
    const process = this.process;
    if (!process) return this.stopping ?? Promise.resolve();
    this.noteRunEnded();
    this.droppedChunks += process.droppedChunks;
    this.process = undefined;
    this.processes = undefined;
    return this.trackStop(process);
  }

  /** Every stop goes through here, so close() and the next start wait for it. */
  private trackStop(process: TapProcess): Promise<void> {
    const previous = this.stopping;
    const tracked: Promise<void> = Promise.all([previous, process.stop().catch(() => {})]).then(
      () => {
        if (this.stopping !== tracked) return;
        this.stopping = undefined;
        if (this.state === "starting" || this.state === "running") this.state = "idle";
        this.reconcile();
      },
    );
    this.stopping = tracked;
    return tracked;
  }
}
