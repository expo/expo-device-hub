/**
 * Single serialized `VirtualSceneService/reloadEnvironment` queue and persistent
 * HTTP/2 gRPC client manager for one emulator serial.
 *
 * Enforces:
 * - At most one reload RPC in flight at a time (FIFO source changes ahead of live frames)
 * - Latest-frame-wins waiting slot for live browser JPEGs (rule 2)
 * - `inUse === false` live-frame pausing while holding the latest frame (rule 14)
 * - Max live-frame reload rate cap via injectable clock; source changes uncapped (rule 15)
 * - One persistent `ReloadEnvironmentClient` per serial with session-error invalidation (rule 12)
 * @ref LLP 0030#feed-engine-rules — rules 1, 2, 12, 14, and 15
 * @ref LLP 0008#reload-queue — serialized reload ordering
 */
import {
  CameraEngineError,
  type CameraEngineClock,
  type ReloadEnvironmentClient,
} from "./camera-feed-validation.ts";
import {
  EmulatorGrpcClient,
  EmulatorGrpcError,
  ensureEmulatorGrpcEndpoint,
  GRPC_STATUS_UNIMPLEMENTED,
} from "./emulator-grpc.ts";

export const MAX_PENDING_SOURCE_OPS = 32;

export type SourceOperation = {
  run: () => Promise<void>;
  rejectOnDispose: (error: CameraEngineError) => void;
};

export type LiveFrame = {
  ownerId: string;
  jpeg: Uint8Array;
};

export function isUnimplementedGrpcError(error: unknown): boolean {
  return error instanceof EmulatorGrpcError && error.grpcStatus === GRPC_STATUS_UNIMPLEMENTED;
}

export async function openDefaultGrpcClient(
  serial: string,
  signal?: AbortSignal,
): Promise<ReloadEnvironmentClient> {
  const endpoint = await ensureEmulatorGrpcEndpoint(serial, signal);
  return new EmulatorGrpcClient(endpoint);
}

type CameraReloadQueueOptions = {
  serial: string;
  clock: CameraEngineClock;
  minLiveIntervalMs: number;
  openGrpcClient: (serial: string, signal?: AbortSignal) => Promise<ReloadEnvironmentClient>;
  priorDispose: Promise<void> | null;
  isDisposed: () => boolean;
  /** Returns the terminal error when the queue is inactive (disposed or UNIMPLEMENTED), else `null`. */
  getInactiveError: () => CameraEngineError | null;
  isWaitingFrameValid: (frame: LiveFrame) => boolean;
  isInUsePaused: () => boolean;
  runLiveFrame: (frame: LiveFrame) => Promise<void>;
};

export class CameraReloadQueue {
  readonly #serial: string;
  readonly #clock: CameraEngineClock;
  readonly #minLiveIntervalMs: number;
  readonly #openGrpcClient: (
    serial: string,
    signal?: AbortSignal,
  ) => Promise<ReloadEnvironmentClient>;
  readonly #isDisposed: () => boolean;
  readonly #getInactiveError: () => CameraEngineError | null;
  readonly #isWaitingFrameValid: (frame: LiveFrame) => boolean;
  readonly #isInUsePaused: () => boolean;
  readonly #runLiveFrame: (frame: LiveFrame) => Promise<void>;

  #priorDispose: Promise<void> | null;
  #inFlight = false;
  #acceptTail: Promise<void> = Promise.resolve();
  readonly #sourceQueue: SourceOperation[] = [];
  #waitingFrame: LiveFrame | null = null;
  #lastLiveReloadStartedAt: number | null = null;
  #rateTimer: unknown = null;

  #grpcClient: ReloadEnvironmentClient | null = null;
  #removeSessionErrorListener: (() => void) | null = null;
  readonly #disposeAbort = new AbortController();
  readonly #idleWaiters: Array<() => void> = [];

  constructor(options: CameraReloadQueueOptions) {
    this.#serial = options.serial;
    this.#clock = options.clock;
    this.#minLiveIntervalMs = options.minLiveIntervalMs;
    this.#openGrpcClient = options.openGrpcClient;
    this.#priorDispose = options.priorDispose;
    this.#isDisposed = options.isDisposed;
    this.#getInactiveError = options.getInactiveError;
    this.#isWaitingFrameValid = options.isWaitingFrameValid;
    this.#isInUsePaused = options.isInUsePaused;
    this.#runLiveFrame = options.runLiveFrame;
  }

  get disposeSignal(): AbortSignal {
    return this.#disposeAbort.signal;
  }

  hasSourceQueueCapacity(): boolean {
    return this.#sourceQueue.length < MAX_PENDING_SOURCE_OPS;
  }

  /** Wait for any earlier engine's file-deleting disposal on this serial before doing I/O. */
  async waitBeforeIo(): Promise<void> {
    const prior = this.#priorDispose;
    if (prior === null) return;
    try {
      await prior.catch(() => {});
    } finally {
      if (this.#priorDispose === prior) {
        this.#priorDispose = null;
      }
    }
  }

  hasPriorDispose(): boolean {
    return this.#priorDispose !== null;
  }

  /** Serialize source-change validation & enqueueing so FIFO acceptance order holds across async checks (e.g. listWebcams). */
  serializeAcceptance<T>(step: () => Promise<T>): Promise<T> {
    const run = this.#acceptTail.then(
      async () => {
        if (this.#priorDispose !== null) await this.waitBeforeIo();
        return step();
      },
      async () => {
        if (this.#priorDispose !== null) await this.waitBeforeIo();
        return step();
      },
    );
    this.#acceptTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  enqueueSource(op: SourceOperation, options?: { bypassCapacity?: boolean }): void {
    const inactiveError = this.#getInactiveError();
    if (inactiveError) {
      op.rejectOnDispose(inactiveError);
      return;
    }
    if (!options?.bypassCapacity && this.#sourceQueue.length >= MAX_PENDING_SOURCE_OPS) {
      op.rejectOnDispose(new CameraEngineError("unavailable", "camera reload queue is full"));
      return;
    }
    this.#sourceQueue.push(op);
    this.pump();
  }

  setWaitingFrame(frame: LiveFrame): void {
    this.#waitingFrame = frame;
    this.pump();
  }

  clearWaitingFrame(): void {
    this.#waitingFrame = null;
    this.clearRateTimer();
  }

  clearRateTimer(): void {
    if (this.#rateTimer !== null) {
      this.#clock.clearTimeout(this.#rateTimer);
      this.#rateTimer = null;
    }
  }

  /**
   * Resolves once no reload is in flight, the source queue is empty, and no
   * frame is eligible to send immediately (ignoring frames paused by `inUse === false`
   * or waiting on a rate-limit timer).
   */
  whenIdle(): Promise<void> {
    if (!this.#inFlight && this.#sourceQueue.length === 0 && !this.#hasImmediateWork()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  pump(): void {
    if (this.#inFlight || this.#getInactiveError() !== null) {
      this.notifyIdleWaiters();
      return;
    }

    // Source changes run first (FIFO) and are never rate-limited by rule 15.
    const nextOp = this.#sourceQueue.shift();
    if (nextOp) {
      this.#inFlight = true;
      void nextOp
        .run()
        .catch(() => {})
        .finally(() => {
          this.#inFlight = false;
          this.pump();
        });
      return;
    }

    // Live browser frame (rules 2, 14, 15).
    if (this.#waitingFrame === null) {
      this.notifyIdleWaiters();
      return;
    }
    if (!this.#isWaitingFrameValid(this.#waitingFrame)) {
      this.#waitingFrame = null;
      this.clearRateTimer();
      this.notifyIdleWaiters();
      return;
    }

    // @ref LLP 0030#feed-engine-rules — rule 14: pause live-frame reloads while no app uses the camera
    if (this.#isInUsePaused()) {
      this.clearRateTimer();
      this.notifyIdleWaiters();
      return;
    }

    // @ref LLP 0030#feed-engine-rules — rule 15: at most 15 live-frame reloads per second
    const now = this.#clock.now();
    if (this.#lastLiveReloadStartedAt !== null) {
      const remainingMs = this.#lastLiveReloadStartedAt + this.#minLiveIntervalMs - now;
      if (remainingMs > 0) {
        this.#scheduleRateTimer(remainingMs);
        this.notifyIdleWaiters();
        return;
      }
    }

    const frame = this.#waitingFrame;
    this.#waitingFrame = null;
    this.clearRateTimer();
    this.#lastLiveReloadStartedAt = now;
    this.#inFlight = true;

    void this.#runLiveFrame(frame)
      .catch(() => {})
      .finally(() => {
        this.#inFlight = false;
        this.pump();
      });
  }

  async sendReload(environmentConfig: string): Promise<boolean> {
    if (this.#isDisposed()) {
      throw new CameraEngineError("unavailable", "camera feed engine is disposed");
    }
    try {
      const client = this.#grpcClient ?? (await this.#ensureGrpcClient());
      if (this.#isDisposed()) {
        throw new CameraEngineError("unavailable", "camera feed engine is disposed");
      }
      return await client.reloadEnvironment(environmentConfig);
    } catch (error) {
      // Transport/session failures invalidate the cached client; gRPC status errors keep the session alive.
      if (!(error instanceof EmulatorGrpcError)) {
        this.closeGrpcClient();
      }
      throw error;
    }
  }

  rejectQueuedSources(error: CameraEngineError): void {
    while (this.#sourceQueue.length > 0) {
      const op = this.#sourceQueue.shift()!;
      op.rejectOnDispose(error);
    }
  }

  abortAndClose(error: CameraEngineError): void {
    if (!this.#disposeAbort.signal.aborted) {
      this.#disposeAbort.abort(new Error("camera disposed"));
    }
    this.closeGrpcClient();
    this.rejectQueuedSources(error);
  }

  notifyIdleWaiters(): void {
    if (this.#inFlight || this.#sourceQueue.length > 0 || this.#hasImmediateWork()) return;
    while (this.#idleWaiters.length > 0) {
      const waiter = this.#idleWaiters.shift()!;
      waiter();
    }
  }

  closeGrpcClient(): void {
    this.#removeSessionErrorListener?.();
    this.#removeSessionErrorListener = null;
    const client = this.#grpcClient;
    this.#grpcClient = null;
    if (client) {
      try {
        client.close();
      } catch {}
    }
  }

  async #ensureGrpcClient(): Promise<ReloadEnvironmentClient> {
    if (this.#grpcClient) return this.#grpcClient;
    const signal = this.#disposeAbort.signal;
    const client = await this.#openGrpcClient(this.#serial, signal);
    if (this.#isDisposed() || signal.aborted) {
      client.close();
      throw new CameraEngineError("unavailable", "camera feed engine is disposed");
    }
    this.#grpcClient = client;
    this.#removeSessionErrorListener =
      client.onSessionError?.(() => {
        if (this.#grpcClient === client) {
          this.closeGrpcClient();
        }
      }) ?? null;
    return client;
  }

  #hasImmediateWork(): boolean {
    if (this.#getInactiveError() !== null) return false;
    if (this.#sourceQueue.length > 0) return true;
    if (this.#waitingFrame === null) return false;
    if (this.#isInUsePaused()) return false;
    if (this.#rateTimer !== null) return false;
    return true;
  }

  #scheduleRateTimer(delayMs: number): void {
    if (this.#rateTimer !== null) return;
    this.#rateTimer = this.#clock.setTimeout(() => {
      this.#rateTimer = null;
      this.pump();
    }, delayMs);
  }
}
