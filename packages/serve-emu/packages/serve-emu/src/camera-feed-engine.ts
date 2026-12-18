/**
 * Live camera feed engine for Android Emulator `environment` mode.
 *
 * Composes `CameraReloadQueue` and `LiveSlotWriter` to manage one serialized
 * `VirtualSceneService/reloadEnvironment` queue and one persistent HTTP/2 gRPC
 * client per emulator serial.
 * @ref LLP 0030#feed-engine-rules — rules 1–16 governing reload serialization, slots, and caps
 * @ref LLP 0008#reload-queue — queue ordering, owner eviction, failure fallback, and UNIMPLEMENTED
 */
import { access } from "node:fs/promises";
import {
  cameraPlaceholderPath,
  LiveSlotWriter,
  removeEngineFiles,
  writeFileAtomic,
  type WrittenLiveSlot,
} from "./camera-feed-files.ts";
import {
  buildEnvironmentIni,
  CAMERA_STREAMING_STALE_MS,
  CameraEngineError,
  DEFAULT_LIVE_CAMERA_MAX_FPS,
  DEFAULT_LIVE_SLOT_COUNT,
  hasControlCharacters,
  isValidJpegFrame,
  MAX_CAMERA_WS_FRAME_BYTES,
  SYSTEM_ENGINE_CLOCK,
  type CameraEngineClock,
  type CameraEngineListeners,
  type CameraEngineState,
  type CameraErrorCode,
  type CameraMode,
  type CameraMutationOptions,
  type CameraSourceKind,
  type CameraSourceSpec,
  type CameraStoppedReason,
  type DisposeCameraOptions,
  type HostWebcam,
  type ReloadEnvironmentClient,
  type RemoveEngineFilesOptions,
} from "./camera-feed-validation.ts";
import {
  CameraReloadQueue,
  isUnimplementedGrpcError,
  openDefaultGrpcClient,
  type LiveFrame,
  type SourceOperation,
} from "./camera-reload-queue.ts";
import { isEmulatorSerial } from "./device-capabilities.ts";

export type CameraFeedEngineOptions = {
  serial: string;
  /** Feed root directory provider. */
  feedRoot: () => string;
  /** Placeholder PNG bytes provider. */
  placeholderPng: () => Uint8Array;
  /** Whether a guest app currently has camera 10 or 11 open (`null` = unknown). */
  getInUse?: () => boolean | null;
  /** Host webcam list provider for rule 11 validation. */
  listWebcams?: () => Promise<readonly HostWebcam[]>;
  /** Open the persistent gRPC client for this serial (rule 12). */
  openGrpcClient?: (serial: string, signal?: AbortSignal) => Promise<ReloadEnvironmentClient>;
  /** Injectable clock for rate limiting (rule 15) and 2s streaming status. */
  clock?: CameraEngineClock;
  /** Number of rotating live JPEG slots (must be >= 3; defaults to 3). */
  slotCount?: number;
  /** Max live-frame reloads per second (defaults to 15; rule 15). */
  maxLiveFps?: number;
  /** Mode resolver; defaults to assuming `"environment"` when constructed directly. */
  readMode?: (serial: string) => Promise<CameraMode>;
  /** Host emulator version support check. */
  isVersionSupported?: (mode: CameraMode) => Promise<boolean>;
  /** Optional callback when `UNIMPLEMENTED` (gRPC 12) is observed for this serial. */
  onUnimplemented?: (serial: string) => void;
  /** Optional pending disposal from an earlier engine on this serial to await before I/O. */
  priorDispose?: Promise<void>;
  /** Injectable file cleanup helper (defaults to `removeEngineFiles`). */
  removeFiles?: (serial: string, root: string, options?: RemoveEngineFilesOptions) => Promise<void>;
  /** Initial listener hooks. */
  listeners?: CameraEngineListeners;
};

type PendingStartClaim = {
  ownerId: string;
  cancelled: boolean;
  promise: Promise<CameraEngineState>;
};

/**
 * Per-serial camera feed engine implementing LLP 0030 rules 1–16 and LLP 0008
 * reload queue semantics.
 */
export class CameraFeedEngine {
  readonly serial: string;
  readonly #feedRoot: () => string;
  readonly #placeholderPng: () => Uint8Array;
  readonly #getInUseOverride: (() => boolean | null) | undefined;
  readonly #clock: CameraEngineClock;
  readonly #readMode: (serial: string) => Promise<CameraMode>;
  readonly #isVersionSupported: (mode: CameraMode) => Promise<boolean>;
  readonly #onUnimplemented: ((serial: string) => void) | undefined;
  readonly #removeFiles: (
    serial: string,
    root: string,
    options?: RemoveEngineFilesOptions,
  ) => Promise<void>;
  readonly #listeners = new Set<CameraEngineListeners>();
  readonly #pendingDiskWrites = new Set<Promise<unknown>>();
  readonly #slotWriter: LiveSlotWriter;
  readonly #queue: CameraReloadQueue;

  #disposed = false;
  #disposePromise: Promise<void> | null = null;
  #unimplemented = false;
  #source: CameraSourceKind = "placeholder";
  #webcamId: string | null = null;
  #ownerId: string | null = null;
  #pendingClaim: PendingStartClaim | null = null;
  #lastFrameAppliedAt: number | null = null;
  #streamingTimer: unknown = null;
  #inUse: boolean | null = null;
  #storedImagePath: string | null = null;
  #storedVideoPath: string | null = null;

  constructor(options: CameraFeedEngineOptions) {
    const slotCount = options.slotCount ?? DEFAULT_LIVE_SLOT_COUNT;
    if (!Number.isInteger(slotCount) || slotCount < 3) {
      throw new RangeError("slotCount must be an integer >= 3");
    }
    const maxLiveFps = options.maxLiveFps ?? DEFAULT_LIVE_CAMERA_MAX_FPS;
    if (!Number.isFinite(maxLiveFps) || maxLiveFps <= 0) {
      throw new RangeError("maxLiveFps must be a positive number");
    }

    this.serial = options.serial;
    this.#feedRoot = options.feedRoot;
    this.#placeholderPng = options.placeholderPng;
    this.#getInUseOverride = options.getInUse;
    this.#clock = options.clock ?? SYSTEM_ENGINE_CLOCK;
    this.#readMode = options.readMode ?? (async () => "environment");
    this.#isVersionSupported = options.isVersionSupported ?? (async () => true);
    this.#onUnimplemented = options.onUnimplemented;
    this.#removeFiles = options.removeFiles ?? removeEngineFiles;
    this.#slotWriter = new LiveSlotWriter(this.serial, slotCount);
    this.#queue = new CameraReloadQueue({
      serial: this.serial,
      clock: this.#clock,
      minLiveIntervalMs: 1_000 / maxLiveFps,
      openGrpcClient: options.openGrpcClient ?? openDefaultGrpcClient,
      priorDispose: options.priorDispose ?? null,
      isDisposed: () => this.#disposed,
      getInactiveError: () => this.#inactiveError(),
      isWaitingFrameValid: (frame) => this.#source === "browser" && this.#ownerId === frame.ownerId,
      isInUsePaused: () => this.#currentInUse() === false,
      runLiveFrame: (frame) => this.#runLiveFrameReload(frame),
    });
    if (options.listeners) this.#listeners.add(options.listeners);
  }

  subscribe(listener: CameraEngineListeners): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  isDisposed(): boolean {
    return this.#disposed;
  }

  isUnimplemented(): boolean {
    return this.#unimplemented;
  }

  isStreaming(): boolean {
    return (
      !this.#disposed &&
      this.#source === "browser" &&
      this.#ownerId !== null &&
      this.#lastFrameAppliedAt !== null &&
      this.#clock.now() - this.#lastFrameAppliedAt < CAMERA_STREAMING_STALE_MS
    );
  }

  /**
   * Update `inUse` when no external `getInUse` provider was passed, and wake
   * the reload pump if a live frame is waiting (rule 14).
   */
  setInUse(inUse: boolean | null): void {
    const previous = this.#currentInUse();
    this.#inUse = inUse;
    const next = this.#currentInUse();
    if (previous !== next) {
      this.#emitStateChange();
    }
    this.notifyInUseChange();
  }

  /**
   * Notify the engine that the external `getInUse` provider's value may have
   * changed, waking the reload pump so a waiting frame is applied immediately
   * when `inUse` transitions from `false` to `true` or `null` (rule 14).
   */
  notifyInUseChange(): void {
    if (this.#disposed) return;
    if (this.#currentInUse() === false) {
      this.#queue.clearRateTimer();
    } else {
      this.#queue.pump();
    }
  }

  getState(): CameraEngineState {
    return {
      serial: this.serial,
      source: this.#source,
      webcamId: this.#webcamId,
      ownerId: this.#ownerId,
      streaming: this.isStreaming(),
      liveSupported: !this.#unimplemented && isEmulatorSerial(this.serial),
      inUse: this.#currentInUse(),
      storedImagePath: this.#storedImagePath,
      storedVideoPath: this.#storedVideoPath,
    };
  }

  /**
   * Resolves once no reload is in flight, the source queue is empty, and no
   * frame is eligible to send immediately (ignoring frames paused by `inUse === false`
   * or waiting on a rate-limit timer).
   */
  whenIdle(): Promise<void> {
    return this.#queue.whenIdle();
  }

  /**
   * Claim the live browser camera feed for `ownerId`, serialized through the
   * reload queue. If the applied scene is `image`, `video`, or `webcam`, sends
   * a detach reload to `placeholder` before committing ownership; otherwise acts
   * as a queue barrier after any earlier queued source change. If `ownerId`
   * already owns the feed, this is a no-op.
   * @ref LLP 0008#reload-queue — start is serialized through the reload queue
   */
  async start(ownerId: string, options: CameraMutationOptions = {}): Promise<CameraEngineState> {
    const outcome = await this.#queue.serializeAcceptance<
      | { kind: "ready"; state: CameraEngineState }
      | { kind: "queued"; promise: Promise<CameraEngineState> }
    >(async () => {
      options.beforeCommit?.();
      await this.#assertEnvironmentReady();
      options.beforeCommit?.();
      this.#assertActive();
      if (this.#ownerId === ownerId && this.#source === "browser" && this.#pendingClaim === null) {
        return { kind: "ready", state: this.getState() };
      }
      if (this.#pendingClaim !== null && this.#pendingClaim.ownerId === ownerId) {
        return { kind: "queued", promise: this.#pendingClaim.promise };
      }
      if (!this.#queue.hasSourceQueueCapacity()) {
        throw new CameraEngineError("unavailable", "camera reload queue is full");
      }
      const evictedOwner = this.#evictBrowserOwner("replaced");
      this.#assertActive();

      let resolveStart!: (state: CameraEngineState) => void;
      let rejectStart!: (error: unknown) => void;
      const promise = new Promise<CameraEngineState>((resolve, reject) => {
        resolveStart = resolve;
        rejectStart = reject;
      });
      const claim: PendingStartClaim = { ownerId, cancelled: false, promise };
      this.#pendingClaim = claim;

      const rejectAndSync = (error: unknown) => {
        if (this.#pendingClaim === claim) this.#pendingClaim = null;
        if (evictedOwner && !this.#disposed && !this.#unimplemented) {
          this.#emitStateChange();
        }
        rejectStart(error);
      };

      const op: SourceOperation = {
        rejectOnDispose: (error) => {
          claim.cancelled = true;
          rejectAndSync(error);
        },
        run: async () => {
          if (claim.cancelled) {
            if (this.#pendingClaim === claim) this.#pendingClaim = null;
            resolveStart(this.getState());
            return;
          }
          try {
            options.beforeCommit?.();
          } catch (error) {
            rejectAndSync(error);
            return;
          }
          if (claim.cancelled) {
            if (this.#pendingClaim === claim) this.#pendingClaim = null;
            resolveStart(this.getState());
            return;
          }

          if (this.#source !== "placeholder" && this.#source !== "browser") {
            let placeholderPath: string;
            try {
              placeholderPath = await this.#ensurePlaceholderFile();
            } catch (error) {
              rejectAndSync(
                error instanceof CameraEngineError
                  ? error
                  : new CameraEngineError(
                      "unavailable",
                      error instanceof Error ? error.message : String(error),
                    ),
              );
              return;
            }

            try {
              options.beforeCommit?.();
            } catch (error) {
              rejectAndSync(error);
              return;
            }
            if (claim.cancelled) {
              if (this.#pendingClaim === claim) this.#pendingClaim = null;
              resolveStart(this.getState());
              return;
            }

            let iniText: string;
            try {
              iniText = buildEnvironmentIni(`imagefile:${placeholderPath}`);
            } catch (error) {
              rejectAndSync(error);
              return;
            }

            try {
              const ok = await this.#queue.sendReload(iniText);
              if (this.#disposed) {
                if (this.#pendingClaim === claim) this.#pendingClaim = null;
                rejectStart(
                  new CameraEngineError("unavailable", "camera feed engine was disposed"),
                );
                return;
              }
              if (!ok) {
                throw new CameraEngineError(
                  "reload-failed",
                  "emulator refused detach reload to placeholder",
                );
              }
            } catch (error) {
              if (this.#disposed) {
                if (this.#pendingClaim === claim) this.#pendingClaim = null;
                rejectStart(
                  new CameraEngineError("unavailable", "camera feed engine was disposed"),
                );
                return;
              }
              if (isUnimplementedGrpcError(error)) {
                this.#handleUnimplemented();
                rejectStart(
                  new CameraEngineError(
                    "live-unsupported",
                    "emulator does not implement VirtualSceneService/reloadEnvironment",
                  ),
                );
                return;
              }
              rejectAndSync(
                error instanceof CameraEngineError
                  ? error
                  : new CameraEngineError(
                      "reload-failed",
                      `camera reload failed: ${error instanceof Error ? error.message : String(error)}`,
                    ),
              );
              return;
            }

            this.#slotWriter.clearActive();
            if (claim.cancelled) {
              if (this.#pendingClaim === claim) this.#pendingClaim = null;
              this.#source = "placeholder";
              this.#webcamId = null;
              this.#lastFrameAppliedAt = null;
              this.#clearStreamingTimer();
              this.#emitStateChange();
              resolveStart(this.getState());
              return;
            }
          }

          if (this.#pendingClaim === claim) this.#pendingClaim = null;
          this.#ownerId = ownerId;
          this.#source = "browser";
          this.#webcamId = null;
          this.#lastFrameAppliedAt = null;
          this.#clearStreamingTimer();
          this.#emitStateChange();
          resolveStart(this.getState());
        },
      };

      this.#queue.enqueueSource(op);
      return { kind: "queued", promise };
    });
    return outcome.kind === "ready" ? outcome.state : outcome.promise;
  }

  /**
   * Submit a live browser JPEG frame from `ownerId`. Validates ownership and
   * JPEG SOI/EOI markers synchronously without decoding, replaces any waiting
   * frame (latest wins), and wakes the reload queue.
   * @ref LLP 0030#feed-engine-rules — rules 2, 5, 7, 14, 15
   */
  submitFrame(ownerId: string, jpeg: Uint8Array): void {
    if (this.#disposed) {
      throw new CameraEngineError("unavailable", "camera feed engine is disposed");
    }
    if (this.#unimplemented) {
      throw new CameraEngineError(
        "live-unsupported",
        "emulator does not implement VirtualSceneService/reloadEnvironment",
      );
    }
    if (this.#source !== "browser" || this.#ownerId !== ownerId) {
      throw new CameraEngineError("not-owner", "socket does not own the camera feed");
    }
    if (jpeg.byteLength > MAX_CAMERA_WS_FRAME_BYTES) {
      throw new CameraEngineError(
        "bad-frame",
        `camera frame exceeds ${MAX_CAMERA_WS_FRAME_BYTES} byte limit`,
      );
    }
    if (!isValidJpegFrame(jpeg)) {
      throw new CameraEngineError(
        "bad-frame",
        "camera frame must be a complete JPEG starting with FF D8 and ending with FF D9",
      );
    }
    this.#queue.setWaitingFrame({ ownerId, jpeg });
  }

  /** Disable the live feed and switch to the placeholder source. */
  async stop(): Promise<CameraEngineState> {
    return this.#selectSource({ kind: "placeholder" }, {}, true);
  }

  /**
   * Handle the owner socket closing: immediately drop any waiting live frame if
   * `ownerId` currently owns the feed, then serialize eviction and placeholder
   * reload through acceptance order so disconnecting during an async `start()`
   * never leaves a zombie owner.
   */
  async ownerDisconnected(ownerId: string): Promise<void> {
    if (this.#disposed || this.#unimplemented) return;
    if (this.#ownerId === ownerId) {
      this.#queue.clearWaitingFrame();
    }
    const queued = await this.#queue.serializeAcceptance(async () => {
      if (this.#disposed || this.#unimplemented) return null;
      const wasActiveOwner = this.#ownerId === ownerId;
      const wasPendingOwner = this.#pendingClaim?.ownerId === ownerId;
      if (!wasActiveOwner && !wasPendingOwner) return null;
      if (wasActiveOwner) {
        this.#ownerId = null;
        this.#lastFrameAppliedAt = null;
        this.#clearStreamingTimer();
        this.#queue.clearWaitingFrame();
      }
      if (wasPendingOwner && this.#pendingClaim !== null) {
        this.#pendingClaim.cancelled = true;
        this.#pendingClaim = null;
      }
      return {
        reload: this.#enqueueSourceReload({
          targetSource: "placeholder",
          webcamId: null,
          evictedOwner: true,
          bypassCapacity: true,
          prepareSceneMode: async () => {
            const path = await this.#ensurePlaceholderFile();
            return `imagefile:${path}`;
          },
        }),
      };
    });
    if (queued) {
      await queued.reload;
    }
  }

  /** Switch to `placeholder` through the reload queue. */
  async selectSource(
    spec: CameraSourceSpec,
    options: CameraMutationOptions = {},
  ): Promise<CameraEngineState> {
    return this.#selectSource(spec, options, false);
  }

  async #selectSource(
    spec: CameraSourceSpec,
    options: CameraMutationOptions,
    bypassCapacity: boolean,
  ): Promise<CameraEngineState> {
    const queued = await this.#queue.serializeAcceptance(async () => {
      options.beforeCommit?.();
      await this.#assertEnvironmentReady();
      options.beforeCommit?.();

      if (spec.kind !== "placeholder") {
        throw new CameraEngineError("bad-message", "unknown camera source kind");
      }
      const placeholderPath = cameraPlaceholderPath(this.serial, this.#feedRoot());
      if (hasControlCharacters(placeholderPath)) {
        throw new CameraEngineError("unavailable", "camera feed path contains a control character");
      }

      this.#assertActive();
      if (!bypassCapacity && !this.#queue.hasSourceQueueCapacity()) {
        throw new CameraEngineError("unavailable", "camera reload queue is full");
      }

      const evictedOwner = this.#ownerId !== null || this.#pendingClaim !== null;
      this.#evictBrowserOwner("stopped");

      return {
        reload: this.#enqueueSourceReload({
          targetSource: "placeholder",
          webcamId: null,
          evictedOwner,
          bypassCapacity,
          beforeCommit: options.beforeCommit,
          prepareSceneMode: async () => {
            const path = await this.#ensurePlaceholderFile();
            return `imagefile:${path}`;
          },
        }),
      };
    });
    return queued.reload;
  }

  /**
   * Dispose this engine: notify any active owner with `shutdown`, abort any
   * in-flight RPC, close the gRPC client, reject queued source changes, wait
   * for any in-flight write/reload to settle, and delete this serial's slot and
   * image files unless `skipFileCleanup` is set.
   * @ref LLP 0030#feed-engine-rules — rule 13: clean disposal for serial reuse
   * @ref LLP 0008#disposal — shutdown notification and file cleanup
   */
  dispose(options: DisposeCameraOptions = {}): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposed = true;
    const disposedError = new CameraEngineError("unavailable", "camera feed engine was disposed");
    let resolveDispose!: () => void;
    let rejectDispose!: (error: unknown) => void;
    const disposePromise = new Promise<void>((resolve, reject) => {
      resolveDispose = resolve;
      rejectDispose = reject;
    });
    this.#disposePromise = disposePromise;
    void (async () => {
      try {
        try {
          this.#queue.clearWaitingFrame();
          this.#clearStreamingTimer();
          this.#storedImagePath = null;
          this.#slotWriter.reset();

          const owner = this.#ownerId;
          this.#ownerId = null;
          if (this.#pendingClaim !== null) {
            this.#pendingClaim.cancelled = true;
            this.#pendingClaim = null;
          }
          this.#lastFrameAppliedAt = null;
          if (owner !== null) {
            this.#emitOwnerStopped(owner, "shutdown");
          }
        } finally {
          this.#queue.abortAndClose(disposedError);
          this.#listeners.clear();
          this.#queue.notifyIdleWaiters();
          await this.#queue.whenIdle();
          while (this.#pendingDiskWrites.size > 0) {
            await Promise.allSettled(Array.from(this.#pendingDiskWrites));
          }
          if (options.waitBeforeCleanup) {
            await options.waitBeforeCleanup.catch(() => {});
          }
          if (!options.skipFileCleanup) {
            await this.#removeFiles(this.serial, this.#feedRoot(), options);
          }
        }
        resolveDispose();
      } catch (error) {
        rejectDispose(error);
      }
    })();
    return disposePromise;
  }

  #currentInUse(): boolean | null {
    return this.#getInUseOverride ? this.#getInUseOverride() : this.#inUse;
  }

  #inactiveError(): CameraEngineError | null {
    if (this.#disposed) {
      return new CameraEngineError("unavailable", "camera feed engine is disposed");
    }
    if (this.#unimplemented) {
      return new CameraEngineError(
        "live-unsupported",
        "emulator does not implement VirtualSceneService/reloadEnvironment",
      );
    }
    return null;
  }

  #assertActive(): void {
    const error = this.#inactiveError();
    if (error) throw error;
  }

  async #assertEnvironmentReady(): Promise<void> {
    if (this.#disposed) {
      throw new CameraEngineError("unavailable", "camera feed engine is disposed");
    }
    if (!isEmulatorSerial(this.serial)) {
      throw new CameraEngineError(
        "live-unsupported",
        "camera live feed is supported for Android Emulator serials only",
      );
    }
    this.#assertActive();
    const mode = await this.#readMode(this.serial);
    this.#assertActive();
    const versionSupported = await this.#isVersionSupported(mode);
    this.#assertActive();
    if (!versionSupported) {
      throw new CameraEngineError(
        "live-unsupported",
        "emulator version does not support live camera environment mode (requires 36.6.11 or later)",
      );
    }
    if (mode !== "environment") {
      throw new CameraEngineError(
        "emulator-restart-required",
        "emulator was not launched in environment camera mode; restart it to enable live camera sources",
      );
    }
  }

  #evictBrowserOwner(reason: Exclude<CameraStoppedReason, "shutdown">): boolean {
    const wasBrowser =
      this.#source === "browser" || this.#ownerId !== null || this.#pendingClaim !== null;
    if (this.#ownerId !== null) {
      const oldOwner = this.#ownerId;
      this.#ownerId = null;
      this.#lastFrameAppliedAt = null;
      this.#clearStreamingTimer();
      this.#queue.clearWaitingFrame();
      this.#emitOwnerStopped(oldOwner, reason);
    } else {
      this.#clearStreamingTimer();
      this.#queue.clearWaitingFrame();
    }
    if (this.#pendingClaim !== null) {
      const pending = this.#pendingClaim;
      pending.cancelled = true;
      this.#pendingClaim = null;
      this.#emitOwnerStopped(pending.ownerId, reason);
    }
    return wasBrowser;
  }

  #scheduleStreamingStaleCheck(delayMs: number): void {
    if (this.#streamingTimer !== null) return;
    this.#streamingTimer = this.#clock.setTimeout(() => {
      this.#streamingTimer = null;
      if (
        this.#disposed ||
        this.#unimplemented ||
        this.#source !== "browser" ||
        this.#ownerId === null ||
        this.#lastFrameAppliedAt === null
      ) {
        return;
      }
      const remaining = CAMERA_STREAMING_STALE_MS - (this.#clock.now() - this.#lastFrameAppliedAt);
      if (remaining > 0) {
        this.#scheduleStreamingStaleCheck(remaining);
        return;
      }
      this.#emitStateChange();
    }, delayMs);
  }

  #clearStreamingTimer(): void {
    if (this.#streamingTimer !== null) {
      this.#clock.clearTimeout(this.#streamingTimer);
      this.#streamingTimer = null;
    }
  }

  #trackDiskWrite<T>(work: Promise<T>): Promise<T> {
    this.#pendingDiskWrites.add(work);
    const cleanup = () => {
      this.#pendingDiskWrites.delete(work);
    };
    work.then(cleanup, cleanup);
    return work;
  }

  async #ensurePlaceholderFile(): Promise<string> {
    if (this.#queue.hasPriorDispose()) await this.#queue.waitBeforeIo();
    this.#assertActive();
    const root = this.#feedRoot();
    const path = cameraPlaceholderPath(this.serial, root);
    if (hasControlCharacters(path)) {
      throw new CameraEngineError("unavailable", "camera feed path contains a control character");
    }
    try {
      await access(path);
    } catch {
      this.#assertActive();
      await this.#trackDiskWrite(writeFileAtomic(path, root, this.#placeholderPng()));
    }
    return path;
  }

  #enqueueSourceReload(params: {
    targetSource: Exclude<CameraSourceKind, "browser">;
    webcamId: string | null;
    evictedOwner?: boolean;
    bypassCapacity?: boolean;
    beforeCommit?: () => void;
    prepareSceneMode: () => Promise<string>;
  }): Promise<CameraEngineState> {
    return new Promise<CameraEngineState>((resolve, reject) => {
      const rejectAndSync = (error: unknown) => {
        if (params.evictedOwner && !this.#disposed && !this.#unimplemented) {
          this.#emitStateChange();
        }
        reject(error);
      };
      const op: SourceOperation = {
        rejectOnDispose: rejectAndSync,
        run: async () => {
          try {
            params.beforeCommit?.();
          } catch (error) {
            rejectAndSync(error);
            return;
          }

          let sceneMode: string;
          try {
            sceneMode = await params.prepareSceneMode();
          } catch (error) {
            rejectAndSync(
              error instanceof CameraEngineError
                ? error
                : new CameraEngineError(
                    "unavailable",
                    error instanceof Error ? error.message : String(error),
                  ),
            );
            return;
          }

          try {
            params.beforeCommit?.();
          } catch (error) {
            rejectAndSync(error);
            return;
          }

          let iniText: string;
          try {
            iniText = buildEnvironmentIni(sceneMode);
          } catch (error) {
            rejectAndSync(error);
            return;
          }

          try {
            const ok = await this.#queue.sendReload(iniText);
            if (this.#disposed) {
              reject(new CameraEngineError("unavailable", "camera feed engine was disposed"));
              return;
            }
            if (!ok) {
              throw new CameraEngineError(
                "reload-failed",
                `emulator refused reload for ${params.targetSource} source`,
              );
            }
          } catch (error) {
            if (this.#disposed) {
              reject(new CameraEngineError("unavailable", "camera feed engine was disposed"));
              return;
            }
            if (isUnimplementedGrpcError(error)) {
              this.#handleUnimplemented();
              reject(
                new CameraEngineError(
                  "live-unsupported",
                  "emulator does not implement VirtualSceneService/reloadEnvironment",
                ),
              );
              return;
            }
            rejectAndSync(
              error instanceof CameraEngineError
                ? error
                : new CameraEngineError(
                    "reload-failed",
                    `camera reload failed: ${error instanceof Error ? error.message : String(error)}`,
                  ),
            );
            return;
          }

          this.#slotWriter.clearActive();
          if (this.#ownerId === null) {
            this.#source = params.targetSource;
            this.#webcamId = params.webcamId;
            this.#lastFrameAppliedAt = null;
            this.#clearStreamingTimer();
          }
          this.#emitStateChange();
          resolve(this.getState());
        },
      };
      this.#queue.enqueueSource(op, { bypassCapacity: params.bypassCapacity });
    });
  }

  async #runLiveFrameReload(frame: LiveFrame): Promise<void> {
    if (this.#queue.hasPriorDispose()) await this.#queue.waitBeforeIo();
    if (this.#disposed || this.#source !== "browser" || this.#ownerId !== frame.ownerId) {
      return;
    }

    let written: WrittenLiveSlot;
    try {
      written = await this.#slotWriter.writeFrame(this.#feedRoot(), frame.jpeg);
    } catch (error) {
      if (!this.#disposed && this.#ownerId === frame.ownerId) {
        const code = error instanceof CameraEngineError ? error.code : "unavailable";
        this.#emitOwnerError(
          frame.ownerId,
          code,
          error instanceof Error ? error.message : String(error),
        );
      }
      return;
    }

    if (this.#disposed || this.#source !== "browser" || this.#ownerId !== frame.ownerId) {
      return;
    }

    try {
      const ok = await this.#queue.sendReload(written.iniText);
      if (this.#disposed) return;
      if (!ok) {
        if (this.#ownerId === frame.ownerId) {
          this.#emitOwnerError(
            frame.ownerId,
            "reload-failed",
            "emulator refused live frame reload",
          );
        }
        return;
      }
      this.#slotWriter.markActive(written.slotIndex);
      if (this.#source === "browser" && this.#ownerId === frame.ownerId) {
        const wasStreaming = this.isStreaming() || this.#streamingTimer !== null;
        this.#lastFrameAppliedAt = this.#clock.now();
        this.#scheduleStreamingStaleCheck(CAMERA_STREAMING_STALE_MS);
        if (!wasStreaming) {
          this.#emitStateChange();
        }
      }
    } catch (error) {
      if (this.#disposed) return;
      if (isUnimplementedGrpcError(error)) {
        this.#handleUnimplemented();
        return;
      }
      if (this.#ownerId === frame.ownerId) {
        this.#emitOwnerError(
          frame.ownerId,
          "reload-failed",
          `live frame reload failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * Handle gRPC status `UNIMPLEMENTED` (12): finish all internal state
   * mutations and close the gRPC client before invoking callbacks.
   * @ref LLP 0030#emulator-version-and-fallback — UNIMPLEMENTED downgrade order
   */
  #handleUnimplemented(): void {
    if (this.#unimplemented) return;
    this.#unimplemented = true;
    this.#queue.clearWaitingFrame();
    this.#clearStreamingTimer();
    this.#slotWriter.clearActive();

    const owner = this.#ownerId;
    this.#ownerId = null;
    if (this.#pendingClaim !== null) {
      this.#pendingClaim.cancelled = true;
      this.#pendingClaim = null;
    }
    this.#lastFrameAppliedAt = null;
    if (this.#source === "browser") {
      this.#source = "placeholder";
      this.#webcamId = null;
    }

    const error = new CameraEngineError(
      "live-unsupported",
      "emulator does not implement VirtualSceneService/reloadEnvironment",
    );
    this.#queue.closeGrpcClient();
    this.#queue.rejectQueuedSources(error);

    // Snapshot listeners before callbacks so a re-entrant dispose() inside onUnimplemented or
    // onOwnerError does not drop the owner's stopped or state-change notifications.
    const listeners = Array.from(this.#listeners);
    try {
      this.#onUnimplemented?.(this.serial);
    } catch {}
    if (owner !== null) {
      this.#emitOwnerErrorTo(listeners, owner, "live-unsupported", error.message);
      this.#emitOwnerStoppedTo(listeners, owner, "stopped");
    }
    this.#emitStateChangeTo(listeners);
  }

  #emitOwnerStopped(ownerId: string, reason: CameraStoppedReason): void {
    this.#emitOwnerStoppedTo(Array.from(this.#listeners), ownerId, reason);
  }

  #emitOwnerStoppedTo(
    listeners: readonly CameraEngineListeners[],
    ownerId: string,
    reason: CameraStoppedReason,
  ): void {
    for (const listener of listeners) {
      try {
        listener.onOwnerStopped?.(ownerId, reason);
      } catch {}
    }
  }

  #emitOwnerError(ownerId: string, code: CameraErrorCode, message: string): void {
    this.#emitOwnerErrorTo(Array.from(this.#listeners), ownerId, code, message);
  }

  #emitOwnerErrorTo(
    listeners: readonly CameraEngineListeners[],
    ownerId: string,
    code: CameraErrorCode,
    message: string,
  ): void {
    for (const listener of listeners) {
      try {
        listener.onOwnerError?.(ownerId, code, message);
      } catch {}
    }
  }

  #emitStateChange(): void {
    this.#emitStateChangeTo(Array.from(this.#listeners));
  }

  #emitStateChangeTo(listeners: readonly CameraEngineListeners[]): void {
    const state = this.getState();
    for (const listener of listeners) {
      try {
        listener.onStateChange?.(state);
      } catch {}
    }
  }
}
