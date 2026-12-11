/**
 * Per-serial registry for `CameraFeedEngine` instances, cached camera mode,
 * AVD directory cache, per-serial version support overrides, `UNIMPLEMENTED`
 * memory, instance-scoped invalidation (`pid_<PID>.ini` + `boot_id` fallback),
 * `environment.ini`-based stored-image recovery, and runtime close vs
 * file-deleting disposal.
 * @ref LLP 0030#feed-engine-rules — rule 13: per-serial state, runtime close, and clean disposal
 * @ref LLP 0008#disposal — preserve files on shutdown/external restart; delete on explicit stop
 */
import { CameraFeedEngine, type CameraFeedEngineOptions } from "./camera-feed-engine.ts";
import {
  cameraPlaceholderPath,
  readStoredCameraImage,
  removeEngineFiles,
} from "./camera-feed-files.ts";
import {
  emulatorVersionSupportsEnvironment,
  type CameraEngineClock,
  type CameraMode,
  type CameraModeReadResult,
  type DisposeCameraOptions,
  type EmulatorVersion,
  type RemoveEngineFilesOptions,
} from "./camera-feed-validation.ts";
import {
  CameraWatcher,
  readCameraUsageOnce,
  type ActiveCamera,
  type CameraMetadata,
  type CameraUsageReadResult,
  type CameraWatcherRuntime,
  type CameraWatcherSnapshot,
  type DisplayMetadata,
  type PhysicalRotation,
} from "./camera-watcher.ts";
import type { CameraFacing } from "./shared/api-contracts.ts";

export type CameraWatcherLease = {
  watcher: CameraWatcher;
  release: () => Promise<void>;
};

export type CameraActivitySnapshot = {
  inUse: boolean | null;
  activeCameraIds: readonly string[];
  activeCameras: readonly ActiveCamera[];
  activeFacing: CameraFacing | null;
  physicalRotation: PhysicalRotation | null;
  cameras: readonly CameraMetadata[];
  display: DisplayMetadata | null;
};

export type CameraEngineRegistryOptions = {
  feedRoot: () => string;
  placeholderPng: () => Uint8Array;
  openGrpcClient?: CameraFeedEngineOptions["openGrpcClient"];
  listWebcams?: CameraFeedEngineOptions["listWebcams"];
  getInUse?: (serial: string) => boolean | null;
  clock?: CameraEngineClock;
  readMode?: (serial: string) => Promise<CameraMode>;
  readModeDetailed?: (serial: string) => Promise<CameraModeReadResult>;
  /**
   * Resolve the running emulator's AVD directory (e.g. `pid_<PID>.ini`
   * `avd.dir` or `adb emu avd path`). Cached alongside the instance identity
   * so repeated status/image reads incur no extra adb calls.
   */
  readAvdDir?: (serial: string) => Promise<string | null>;
  /**
   * Cheap per-emulator-instance identity provider (e.g. `pid_<PID>.ini` qemu
   * PID + AVD path; zero adb calls). When the returned identity changes for a
   * serial, cached mode, version overrides, UNIMPLEMENTED memory, and any live
   * engine are discarded so externally restarted emulators reusing the same
   * console port never inherit stale camera state.
   */
  readInstanceId?: (serial: string) => string | null | Promise<string | null>;
  /**
   * Fallback per-boot identity provider (e.g. guest kernel `boot_id`) consulted
   * only when `readInstanceId` has not yet observed a local discovery file
   * (for example before `adb emu grpc` creates `pid_<PID>.ini` or on remote
   * emulators). Once `readInstanceId` becomes non-null on the same boot, the
   * entry upgrades to `readInstanceId` so later checks incur zero adb calls.
   */
  readFallbackInstanceId?: (serial: string) => string | null | Promise<string | null>;
  isVersionSupported?: (mode: CameraMode) => Promise<boolean>;
  removeFiles?: (serial: string, root: string, options?: RemoveEngineFilesOptions) => Promise<void>;
  /** Optional factory for per-serial `CameraWatcher` instances (tests / custom runtimes). */
  createWatcher?: (serial: string) => CameraWatcher;
  /** Optional runtime overrides passed to default `CameraWatcher` instances and one-shot reads. */
  watcherRuntime?: CameraWatcherRuntime;
  /** Optional one-shot `dumpsys media.camera` reader when no `CameraWatcher` is active. */
  readCameraUsageOnce?: (serial: string) => Promise<CameraUsageReadResult>;
};

type CachedInstanceIdentity = {
  primary: string | null;
  fallback: string | null;
};

type ManagedWatcher = {
  watcher: CameraWatcher;
  refCount: number;
  engineUnsubscribe: (() => void) | null;
};

/**
 * Registry holding at most one `CameraFeedEngine`, cached camera mode, per-serial
 * version support override, and `UNIMPLEMENTED` memory per emulator instance,
 * with serialized disposal on emulator stop, relaunch, external replacement, or
 * server shutdown.
 */
export class CameraEngineRegistry {
  readonly #options: CameraEngineRegistryOptions;
  readonly #engines = new Map<string, CameraFeedEngine>();
  readonly #watchers = new Map<string, ManagedWatcher>();
  readonly #unimplementedSerials = new Set<string>();
  readonly #modeCache = new Map<string, CameraMode>();
  readonly #avdDirs = new Map<string, string>();
  readonly #versionSupportOverrides = new Map<string, boolean>();
  readonly #instanceIds = new Map<string, CachedInstanceIdentity>();
  readonly #pendingInstanceReads = new Map<string, Promise<void>>();
  readonly #modeGeneration = new Map<string, number>();
  readonly #modeReadsInFlight = new Map<string, number>();
  readonly #pendingDisposes = new Map<string, Promise<void>>();
  #nextGeneration = 0;

  constructor(options: CameraEngineRegistryOptions) {
    this.#options = options;
  }

  get(serial: string): CameraFeedEngine | undefined {
    return this.#engines.get(serial);
  }

  /** Return the active `CameraWatcher` for `serial`, if any consumer currently holds a lease. */
  getWatcher(serial: string): CameraWatcher | undefined {
    const entry = this.#watchers.get(serial);
    return entry && !entry.watcher.isDisposed() ? entry.watcher : undefined;
  }

  /** Return the current snapshot of `serial`'s active `CameraWatcher`, or `null` if none is running. */
  getWatcherSnapshot(serial: string): CameraWatcherSnapshot | null {
    return this.getWatcher(serial)?.getSnapshot() ?? null;
  }

  /**
   * Acquire a reference-counted `CameraWatcher` lease for `serial`. Starts the
   * on-device DEX watcher (with automatic `dumpsys` fallback) on the first
   * lease, wires its updates into `serial`'s `CameraFeedEngine` (driving rule
   * 14 pause/resume and rotation/metadata propagation), and disposes the
   * watcher when the last lease is released or when `serial` is disposed.
   * @ref LLP 0030#detection-of-an-app-that-uses-the-camera — run watcher while consumers watch the emulator
   */
  acquireWatcher(serial: string): CameraWatcherLease {
    let entry = this.#watchers.get(serial);
    if (!entry || entry.watcher.isDisposed()) {
      const watcher =
        this.#options.createWatcher?.(serial) ??
        new CameraWatcher({
          serial,
          runtime: this.#options.watcherRuntime,
        });
      entry = {
        watcher,
        refCount: 0,
        engineUnsubscribe: null,
      };
      this.#watchers.set(serial, entry);
      this.#ensureInstanceCaptured(serial);
      const engine = this.#engines.get(serial);
      if (engine && !engine.isDisposed()) {
        entry.engineUnsubscribe = engine.attachWatcher(watcher);
      }
      watcher.start();
    }

    entry.refCount += 1;
    const leasedEntry = entry;
    let released = false;
    return {
      watcher: leasedEntry.watcher,
      release: async () => {
        if (released) return;
        released = true;
        leasedEntry.refCount = Math.max(0, leasedEntry.refCount - 1);
        if (leasedEntry.refCount === 0 && this.#watchers.get(serial) === leasedEntry) {
          this.#watchers.delete(serial);
          leasedEntry.engineUnsubscribe?.();
          leasedEntry.engineUnsubscribe = null;
          const engine = this.#engines.get(serial);
          if (engine && !engine.isDisposed()) {
            engine.setInUse(null);
          }
          await leasedEntry.watcher.dispose();
        }
      },
    };
  }

  /**
   * Read current camera usage, active cameras, physical rotation, and camera
   * metadata for `serial`. Uses the active `CameraWatcher` snapshot with zero
   * adb calls when running; otherwise performs a one-shot `dumpsys media.camera`
   * read (and runs zero adb commands for non-emulator serials).
   * @ref LLP 0030#detection-of-an-app-that-uses-the-camera — live watcher or one-shot read
   */
  async readCameraActivity(serial: string): Promise<CameraActivitySnapshot> {
    await this.syncInstance(serial);
    const snapshot = this.getWatcherSnapshot(serial);
    if (snapshot) {
      return {
        inUse: snapshot.inUse,
        activeCameraIds: snapshot.activeCameraIds,
        activeCameras: snapshot.activeCameras,
        activeFacing: snapshot.activeFacing,
        physicalRotation: snapshot.physicalRotation,
        cameras: snapshot.cameras,
        display: snapshot.display,
      };
    }
    const usage = this.#options.readCameraUsageOnce
      ? await this.#options.readCameraUsageOnce(serial)
      : await readCameraUsageOnce(serial, this.#options.watcherRuntime);
    return {
      inUse: usage.inUse,
      activeCameraIds: usage.activeCameraIds,
      activeCameras: usage.activeCameras,
      activeFacing: usage.activeFacing,
      physicalRotation: null,
      cameras: [],
      display: null,
    };
  }

  /** Whether this registry holds any live engine, watcher, cached mode/AVD dir, version override, or UNIMPLEMENTED flag for `serial`. */
  hasState(serial: string): boolean {
    return (
      this.#engines.has(serial) ||
      this.#watchers.has(serial) ||
      this.#unimplementedSerials.has(serial) ||
      this.#modeCache.has(serial) ||
      this.#avdDirs.has(serial) ||
      this.#versionSupportOverrides.has(serial) ||
      this.#instanceIds.has(serial)
    );
  }

  /** Resolves once any in-flight disposal for `serial` has finished removing old files. */
  waitForPendingDispose(serial: string): Promise<void> {
    return this.#pendingDisposes.get(serial) ?? Promise.resolve();
  }

  /**
   * Verify that the emulator process currently bound to `serial` still matches
   * the instance that populated cached state. If the emulator was replaced on
   * the same port outside serve-emu, close runtime resources and clear cached
   * state without deleting feed files on disk (leaving cleanup to the next
   * replacement reload or an explicit `dispose`).
   * @ref LLP 0030#feed-engine-rules — rule 13: preserve files on external replacement
   * @ref LLP 0008#disposal — external restart closes runtime resources without deleting backing files
   */
  async syncInstance(serial: string): Promise<CachedInstanceIdentity | null> {
    if (!this.#options.readInstanceId && !this.#options.readFallbackInstanceId) return null;
    const pendingCapture = this.#pendingInstanceReads.get(serial);
    if (pendingCapture) {
      await pendingCapture.catch(() => {});
    }
    const syncGeneration = this.#beginGenerationRead(serial);
    try {
      const currentPrimary = this.#options.readInstanceId
        ? await this.#options.readInstanceId(serial)
        : null;
      if (this.#modeGeneration.get(serial) !== syncGeneration) {
        return null;
      }
      if (this.#instanceIds.has(serial)) {
        const cached = this.#instanceIds.get(serial)!;
        if (cached.primary !== null) {
          if (currentPrimary !== cached.primary) {
            const closePromise = this.close(serial);
            const postCloseGeneration = this.#modeGeneration.get(serial);
            await closePromise;
            if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
              return null;
            }
            const fallback =
              currentPrimary === null && this.#options.readFallbackInstanceId
                ? await this.#options.readFallbackInstanceId(serial)
                : null;
            if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
              return null;
            }
            return { primary: currentPrimary, fallback };
          }
          return cached;
        }
        if (this.#options.readFallbackInstanceId) {
          const currentFallback = await this.#options.readFallbackInstanceId(serial);
          if (this.#modeGeneration.get(serial) !== syncGeneration) {
            return null;
          }
          // Only upgrade cached.primary when same-boot is proven via matching non-null fallback IDs.
          if (currentPrimary !== null) {
            if (cached.fallback !== null && currentFallback === cached.fallback) {
              const upgraded: CachedInstanceIdentity = {
                primary: currentPrimary,
                fallback: cached.fallback,
              };
              this.#instanceIds.set(serial, upgraded);
              return upgraded;
            }
            const closePromise = this.close(serial);
            const postCloseGeneration = this.#modeGeneration.get(serial);
            await closePromise;
            if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
              return null;
            }
            return { primary: currentPrimary, fallback: currentFallback };
          }
          const changed =
            (cached.fallback !== null &&
              currentFallback !== null &&
              currentFallback !== cached.fallback) ||
            (cached.fallback === null && currentFallback !== null);
          if (changed) {
            const closePromise = this.close(serial);
            const postCloseGeneration = this.#modeGeneration.get(serial);
            await closePromise;
            if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
              return null;
            }
            return { primary: null, fallback: currentFallback };
          }
          return cached;
        }
        if (currentPrimary !== null) {
          const closePromise = this.close(serial);
          const postCloseGeneration = this.#modeGeneration.get(serial);
          await closePromise;
          if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
            return null;
          }
        }
        return { primary: currentPrimary, fallback: null };
      }

      const fallback =
        currentPrimary === null && this.#options.readFallbackInstanceId
          ? await this.#options.readFallbackInstanceId(serial)
          : null;
      if (this.#modeGeneration.get(serial) !== syncGeneration) {
        return null;
      }
      // Untracked state without a recorded instance identity cannot be trusted across restarts.
      if (
        this.hasState(serial) &&
        !this.#instanceIds.has(serial) &&
        !this.#pendingInstanceReads.has(serial)
      ) {
        const closePromise = this.close(serial);
        const postCloseGeneration = this.#modeGeneration.get(serial);
        await closePromise;
        if (this.#modeGeneration.get(serial) !== postCloseGeneration) {
          return null;
        }
      }
      return { primary: currentPrimary, fallback };
    } finally {
      this.#endGenerationRead(serial);
    }
  }

  /**
   * Read and cache the running emulator's camera mode (and AVD directory when
   * available) for its current process instance (a running emulator cannot
   * change its camera mode). Transient console failures are not cached; an
   * instance identity change invalidates stale state immediately.
   */
  async readMode(
    serial: string,
    overrideReader?: (serial: string) => Promise<CameraMode>,
  ): Promise<CameraMode> {
    const currentIdentity = await this.syncInstance(serial);
    if (this.#modeCache.has(serial)) {
      return this.#modeCache.get(serial)!;
    }
    const generation = this.#beginGenerationRead(serial);
    try {
      let mode: CameraMode;
      let authoritative: boolean;
      let avdDir: string | null | undefined;
      if (overrideReader) {
        mode = await overrideReader(serial);
        authoritative = mode !== null;
      } else if (this.#options.readMode) {
        mode = await this.#options.readMode(serial);
        authoritative = mode !== null;
      } else if (this.#options.readModeDetailed) {
        ({ mode, authoritative, avdDir } = await this.#options.readModeDetailed(serial));
      } else {
        mode = "environment";
        authoritative = true;
      }
      const canCache =
        currentIdentity !== null ||
        (!this.#options.readInstanceId && !this.#options.readFallbackInstanceId);
      if (canCache && authoritative && this.#modeGeneration.get(serial) === generation) {
        this.#modeCache.set(serial, mode);
        if (avdDir) {
          this.#avdDirs.set(serial, avdDir);
        }
        if (currentIdentity !== null) {
          this.#instanceIds.set(serial, currentIdentity);
        }
      }
      return mode;
    } finally {
      this.#endGenerationRead(serial);
    }
  }

  /**
   * Resolve and cache the running emulator's AVD directory alongside its
   * instance identity so status, image reads, and engine hydration incur no
   * extra adb call per request.
   */
  async readAvdDir(serial: string): Promise<string | null> {
    const currentIdentity = await this.syncInstance(serial);
    return this.#readAvdDirWithIdentity(serial, currentIdentity);
  }

  /**
   * Return the active stored still-image path (or placeholder path) for
   * `serial` in `environment` mode, syncing instance identity first so a
   * restarted emulator never observes a stale engine.
   */
  async resolveStoredOrPlaceholderPath(serial: string): Promise<string> {
    const currentIdentity = await this.syncInstance(serial);
    const engine = this.#engines.get(serial);
    if (engine && !engine.isDisposed()) {
      return engine.resolveStoredOrPlaceholderPath();
    }
    await this.waitForPendingDispose(serial);
    const avdDir = await this.#readAvdDirWithIdentity(serial, currentIdentity);
    const found = await readStoredCameraImage(serial, this.#options.feedRoot(), avdDir);
    return found?.path ?? cameraPlaceholderPath(serial, this.#options.feedRoot());
  }

  /** Prime the cached camera mode (and optional AVD directory) for a freshly launched emulator serial. */
  setMode(
    serial: string,
    mode: CameraMode,
    instanceId?: string | null,
    avdDir?: string | null,
  ): void {
    const generation = ++this.#nextGeneration;
    this.#modeGeneration.set(serial, generation);
    this.#modeCache.set(serial, mode);
    if (avdDir) {
      this.#avdDirs.set(serial, avdDir);
    } else {
      this.#avdDirs.delete(serial);
    }
    if (instanceId !== undefined) {
      this.#instanceIds.set(serial, { primary: instanceId, fallback: null });
      return;
    }
    this.#captureInstanceId(serial, generation);
  }

  /**
   * Record the emulator version capability detected for a specific launched
   * serial (e.g. from `serve-emu --emulator <path>`), keeping other serials
   * independent on the registry's default binary probe.
   */
  setVersionSupported(serial: string, supported: boolean): void {
    this.#versionSupportOverrides.set(serial, supported);
    this.#ensureInstanceCaptured(serial);
  }

  async isVersionSupported(
    mode: CameraMode,
    serial?: string,
    fallbackReadVersion?: () => Promise<EmulatorVersion | null>,
  ): Promise<boolean> {
    if (serial !== undefined && this.#versionSupportOverrides.has(serial)) {
      return this.#versionSupportOverrides.get(serial)!;
    }
    if (fallbackReadVersion) {
      if (mode === "environment") return true;
      const version = await fallbackReadVersion();
      return version !== null && emulatorVersionSupportsEnvironment(version);
    }
    return this.#options.isVersionSupported ? this.#options.isVersionSupported(mode) : true;
  }

  async getOrCreateSynced(
    serial: string,
    overrides: Partial<Omit<CameraFeedEngineOptions, "serial">> = {},
  ): Promise<CameraFeedEngine> {
    const identity = await this.syncInstance(serial);
    return this.#getOrCreate(serial, overrides, identity);
  }

  getOrCreate(
    serial: string,
    overrides: Partial<Omit<CameraFeedEngineOptions, "serial">> = {},
  ): CameraFeedEngine {
    return this.#getOrCreate(serial, overrides, null);
  }

  #getOrCreate(
    serial: string,
    overrides: Partial<Omit<CameraFeedEngineOptions, "serial">>,
    knownIdentity: CachedInstanceIdentity | null,
  ): CameraFeedEngine {
    const existing = this.#engines.get(serial);
    if (existing && !existing.isDisposed()) return existing;
    if (knownIdentity !== null && !this.#instanceIds.has(serial)) {
      this.#instanceIds.set(serial, knownIdentity);
    }
    this.#ensureInstanceCaptured(serial);
    const engine = new CameraFeedEngine({
      serial,
      feedRoot: overrides.feedRoot ?? this.#options.feedRoot,
      placeholderPng: overrides.placeholderPng ?? this.#options.placeholderPng,
      openGrpcClient: overrides.openGrpcClient ?? this.#options.openGrpcClient,
      listWebcams: overrides.listWebcams ?? this.#options.listWebcams,
      getInUse:
        overrides.getInUse ??
        (this.#options.getInUse ? () => this.#options.getInUse!(serial) : undefined),
      clock: overrides.clock ?? this.#options.clock,
      readMode: overrides.readMode ?? ((target) => this.readMode(target)),
      readAvdDir: overrides.readAvdDir ?? ((target) => this.readAvdDir(target)),
      isVersionSupported:
        overrides.isVersionSupported ?? ((mode) => this.isVersionSupported(mode, serial)),
      slotCount: overrides.slotCount,
      maxLiveFps: overrides.maxLiveFps,
      listeners: overrides.listeners,
      priorDispose: overrides.priorDispose ?? this.#pendingDisposes.get(serial),
      removeFiles: overrides.removeFiles ?? this.#options.removeFiles,
      onUnimplemented: (unimplementedSerial) => {
        this.#unimplementedSerials.add(unimplementedSerial);
        this.#ensureInstanceCaptured(unimplementedSerial);
        overrides.onUnimplemented?.(unimplementedSerial);
      },
    });
    this.#engines.set(serial, engine);
    const watcherEntry = this.#watchers.get(serial);
    if (watcherEntry && !watcherEntry.watcher.isDisposed()) {
      watcherEntry.engineUnsubscribe?.();
      watcherEntry.engineUnsubscribe = engine.attachWatcher(watcherEntry.watcher);
    }
    return engine;
  }

  isUnimplemented(serial: string): boolean {
    return (
      this.#unimplementedSerials.has(serial) ||
      (this.#engines.get(serial)?.isUnimplemented() ?? false)
    );
  }

  markUnimplemented(serial: string): void {
    this.#unimplementedSerials.add(serial);
    this.#ensureInstanceCaptured(serial);
  }

  /**
   * Close runtime resources (gRPC client, timers, queue, owner notification)
   * and clear cached state for `serial` without deleting feed files on disk.
   * Use when serve-emu detaches or shuts down while the emulator keeps running.
   */
  close(serial: string): Promise<void> {
    return this.dispose(serial, { skipFileCleanup: true });
  }

  dispose(serial: string, options: DisposeCameraOptions = {}): Promise<void> {
    this.#unimplementedSerials.delete(serial);
    this.#modeCache.delete(serial);
    this.#avdDirs.delete(serial);
    this.#versionSupportOverrides.delete(serial);
    this.#instanceIds.delete(serial);
    this.#pendingInstanceReads.delete(serial);
    if ((this.#modeReadsInFlight.get(serial) ?? 0) > 0) {
      this.#modeGeneration.set(serial, ++this.#nextGeneration);
    } else {
      this.#modeGeneration.delete(serial);
    }
    const engine = this.#engines.get(serial);
    this.#engines.delete(serial);
    const watcherEntry = this.#watchers.get(serial);
    this.#watchers.delete(serial);
    watcherEntry?.engineUnsubscribe?.();
    const watcherDispose = watcherEntry
      ? watcherEntry.watcher.dispose().catch(() => {})
      : Promise.resolve();
    const previous = this.#pendingDisposes.get(serial);
    const removeFiles = this.#options.removeFiles ?? removeEngineFiles;

    // If an engine exists, kick off its synchronous teardown immediately before awaiting prior cleanup.
    const engineWork = engine
      ? engine.dispose({ ...options, waitBeforeCleanup: previous })
      : (async () => {
          if (previous) {
            await previous.catch(() => {});
          }
          if (!options.skipFileCleanup) {
            await removeFiles(serial, this.#options.feedRoot(), options);
          }
        })();
    const work = Promise.all([engineWork, watcherDispose]).then(() => {});

    const tracked = work.finally(() => {
      if (this.#pendingDisposes.get(serial) === tracked) {
        this.#pendingDisposes.delete(serial);
      }
    });
    this.#pendingDisposes.set(serial, tracked);
    return tracked;
  }

  /**
   * Close runtime resources and clear cached state for every tracked serial
   * without deleting feed files on disk. Used on server/router shutdown so
   * emulators that keep running retain their active camera backing files.
   */
  async closeAll(): Promise<void> {
    const serials = this.#trackedSerials();
    await Promise.allSettled(serials.map((serial) => this.close(serial)));
    this.#pruneGenerations();
  }

  async disposeAll(): Promise<void> {
    const serials = this.#trackedSerials();
    await Promise.allSettled(serials.map((serial) => this.dispose(serial)));
    this.#pruneGenerations();
  }

  #beginGenerationRead(serial: string): number {
    let generation = this.#modeGeneration.get(serial);
    if (generation === undefined) {
      generation = ++this.#nextGeneration;
      this.#modeGeneration.set(serial, generation);
    }
    this.#modeReadsInFlight.set(serial, (this.#modeReadsInFlight.get(serial) ?? 0) + 1);
    return generation;
  }

  #endGenerationRead(serial: string): void {
    const remaining = (this.#modeReadsInFlight.get(serial) ?? 1) - 1;
    if (remaining <= 0) {
      this.#modeReadsInFlight.delete(serial);
      if (!this.hasState(serial) && !this.#pendingInstanceReads.has(serial)) {
        this.#modeGeneration.delete(serial);
      }
    } else {
      this.#modeReadsInFlight.set(serial, remaining);
    }
  }

  #pruneGenerations(): void {
    for (const serial of Array.from(this.#modeGeneration.keys())) {
      if (
        !this.#modeReadsInFlight.has(serial) &&
        !this.#pendingInstanceReads.has(serial) &&
        !this.hasState(serial)
      ) {
        this.#modeGeneration.delete(serial);
      }
    }
  }

  #ensureInstanceCaptured(serial: string): void {
    if (
      (!this.#options.readInstanceId && !this.#options.readFallbackInstanceId) ||
      this.#instanceIds.has(serial) ||
      this.#pendingInstanceReads.has(serial)
    ) {
      return;
    }
    let generation = this.#modeGeneration.get(serial);
    if (generation === undefined) {
      generation = ++this.#nextGeneration;
      this.#modeGeneration.set(serial, generation);
    }
    this.#captureInstanceId(serial, generation);
  }

  #trackedSerials(): string[] {
    return Array.from(
      new Set([
        ...this.#engines.keys(),
        ...this.#watchers.keys(),
        ...this.#unimplementedSerials,
        ...this.#modeCache.keys(),
        ...this.#avdDirs.keys(),
        ...this.#versionSupportOverrides.keys(),
        ...this.#instanceIds.keys(),
        ...this.#pendingDisposes.keys(),
      ]),
    );
  }

  async #readAvdDirWithIdentity(
    serial: string,
    currentIdentity: CachedInstanceIdentity | null,
  ): Promise<string | null> {
    if (this.#avdDirs.has(serial)) {
      return this.#avdDirs.get(serial)!;
    }
    const readAvdDir = this.#options.readAvdDir;
    if (!readAvdDir) return null;
    const generation = this.#beginGenerationRead(serial);
    try {
      const avdDir = await readAvdDir(serial);
      const canCache =
        currentIdentity !== null ||
        (!this.#options.readInstanceId && !this.#options.readFallbackInstanceId);
      if (canCache && avdDir && this.#modeGeneration.get(serial) === generation) {
        this.#avdDirs.set(serial, avdDir);
        if (currentIdentity !== null && !this.#instanceIds.has(serial)) {
          this.#instanceIds.set(serial, currentIdentity);
        }
      }
      return avdDir;
    } finally {
      this.#endGenerationRead(serial);
    }
  }

  #captureInstanceId(serial: string, generation: number): void {
    const readInstanceId = this.#options.readInstanceId;
    const readFallback = this.#options.readFallbackInstanceId;
    if (!readInstanceId && !readFallback) return;

    const finishWithPrimary = (primary: string | null) => {
      if (primary !== null || !readFallback) {
        if (this.#modeGeneration.get(serial) === generation) {
          this.#instanceIds.set(serial, { primary, fallback: null });
        }
        return;
      }
      const capture = Promise.resolve()
        .then(() => readFallback(serial))
        .then((fallback) => {
          if (this.#modeGeneration.get(serial) === generation) {
            this.#instanceIds.set(serial, { primary: null, fallback });
          }
        })
        .catch(() => {})
        .finally(() => {
          if (this.#pendingInstanceReads.get(serial) === capture) {
            this.#pendingInstanceReads.delete(serial);
          }
          if (!this.#modeReadsInFlight.has(serial) && !this.hasState(serial)) {
            this.#modeGeneration.delete(serial);
          }
        });
      this.#pendingInstanceReads.set(serial, capture);
    };

    if (!readInstanceId) {
      finishWithPrimary(null);
      return;
    }

    let result: string | null | Promise<string | null>;
    try {
      result = readInstanceId(serial);
    } catch {
      finishWithPrimary(null);
      return;
    }
    if (result === null || typeof result === "string") {
      finishWithPrimary(result);
      return;
    }
    const capture = result
      .then(async (primary) => {
        const fallback = primary === null && readFallback ? await readFallback(serial) : null;
        if (this.#modeGeneration.get(serial) === generation) {
          this.#instanceIds.set(serial, { primary, fallback });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.#pendingInstanceReads.get(serial) === capture) {
          this.#pendingInstanceReads.delete(serial);
        }
        if (!this.#modeReadsInFlight.has(serial) && !this.hasState(serial)) {
          this.#modeGeneration.delete(serial);
        }
      });
    this.#pendingInstanceReads.set(serial, capture);
  }
}
