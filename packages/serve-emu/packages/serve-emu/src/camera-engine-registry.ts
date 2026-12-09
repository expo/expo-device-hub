/**
 * Per-serial registry for `CameraFeedEngine` instances, cached camera mode,
 * per-serial version support overrides, `UNIMPLEMENTED` memory, and serialized
 * disposal across serial reuse.
 * @ref LLP 0030#feed-engine-rules — rule 13: per-serial state and clean disposal
 * @ref LLP 0008#disposal — serialized disposal on emulator stop or relaunch
 */
import { CameraFeedEngine, type CameraFeedEngineOptions } from "./camera-feed-engine.ts";
import { cameraPlaceholderPath, removeEngineFiles } from "./camera-feed-files.ts";
import {
  emulatorVersionSupportsEnvironment,
  type CameraEngineClock,
  type CameraMode,
  type CameraModeReadResult,
  type DisposeCameraOptions,
  type EmulatorVersion,
  type RemoveEngineFilesOptions,
} from "./camera-feed-validation.ts";
import { isEmulatorSerial } from "./device-capabilities.ts";

export type CameraEngineRegistryOptions = {
  feedRoot: () => string;
  placeholderPng: () => Uint8Array;
  openGrpcClient?: CameraFeedEngineOptions["openGrpcClient"];
  listWebcams?: CameraFeedEngineOptions["listWebcams"];
  getInUse?: (serial: string) => boolean | null;
  clock?: CameraEngineClock;
  readMode?: (serial: string) => Promise<CameraMode>;
  readModeDetailed?: (serial: string) => Promise<CameraModeReadResult>;
  isVersionSupported?: (mode: CameraMode) => Promise<boolean>;
  removeFiles?: (serial: string, root: string, options?: RemoveEngineFilesOptions) => Promise<void>;
};

/**
 * Registry holding at most one `CameraFeedEngine`, cached camera mode, per-serial
 * version support override, and `UNIMPLEMENTED` memory per emulator serial,
 * with serialized disposal on emulator stop, relaunch, or server shutdown.
 */
export class CameraEngineRegistry {
  readonly #options: CameraEngineRegistryOptions;
  readonly #engines = new Map<string, CameraFeedEngine>();
  readonly #unimplementedSerials = new Set<string>();
  readonly #modeCache = new Map<string, CameraMode>();
  readonly #versionSupportOverrides = new Map<string, boolean>();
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

  /** Whether this registry holds any live engine, cached mode, version override, or UNIMPLEMENTED flag for `serial`. */
  hasState(serial: string): boolean {
    return (
      this.#engines.has(serial) ||
      this.#unimplementedSerials.has(serial) ||
      this.#modeCache.has(serial) ||
      this.#versionSupportOverrides.has(serial)
    );
  }

  /** Resolves once any in-flight disposal for `serial` has finished removing old files. */
  waitForPendingDispose(serial: string): Promise<void> {
    return this.#pendingDisposes.get(serial) ?? Promise.resolve();
  }

  /**
   * Read and cache the running emulator's camera mode for its current process
   * (a running emulator cannot change its camera mode). Transient console
   * failures are not cached.
   */
  async readMode(
    serial: string,
    overrideReader?: (serial: string) => Promise<CameraMode>,
  ): Promise<CameraMode> {
    if (!isEmulatorSerial(serial)) {
      return null;
    }
    if (overrideReader) {
      return overrideReader(serial);
    }
    if (this.#modeCache.has(serial)) {
      return this.#modeCache.get(serial)!;
    }
    let generation = this.#modeGeneration.get(serial);
    if (generation === undefined) {
      generation = ++this.#nextGeneration;
      this.#modeGeneration.set(serial, generation);
    }
    this.#modeReadsInFlight.set(serial, (this.#modeReadsInFlight.get(serial) ?? 0) + 1);
    try {
      let mode: CameraMode;
      let authoritative: boolean;
      if (this.#options.readMode) {
        mode = await this.#options.readMode(serial);
        authoritative = mode !== null;
      } else if (this.#options.readModeDetailed) {
        ({ mode, authoritative } = await this.#options.readModeDetailed(serial));
      } else {
        mode = "environment";
        authoritative = true;
      }
      if (authoritative && this.#modeGeneration.get(serial) === generation) {
        this.#modeCache.set(serial, mode);
      }
      return mode;
    } finally {
      const remaining = (this.#modeReadsInFlight.get(serial) ?? 1) - 1;
      if (remaining <= 0) {
        this.#modeReadsInFlight.delete(serial);
        if (!this.hasState(serial)) {
          this.#modeGeneration.delete(serial);
        }
      } else {
        this.#modeReadsInFlight.set(serial, remaining);
      }
    }
  }

  /**
   * Return the active stored still-image path (or placeholder path) for
   * `serial` in `environment` mode.
   */
  async resolveStoredOrPlaceholderPath(serial: string): Promise<string> {
    const engine = this.#engines.get(serial);
    if (engine && !engine.isDisposed()) {
      return engine.resolveStoredOrPlaceholderPath();
    }
    await this.waitForPendingDispose(serial);
    return cameraPlaceholderPath(serial, this.#options.feedRoot());
  }

  /** Prime the cached camera mode for a freshly launched emulator serial. */
  setMode(serial: string, mode: CameraMode): void {
    this.#modeGeneration.set(serial, ++this.#nextGeneration);
    this.#modeCache.set(serial, mode);
  }

  /**
   * Record the emulator version capability detected for a specific launched
   * serial (e.g. from `serve-emu --emulator <path>`), keeping other serials
   * independent on the registry's default binary probe.
   */
  setVersionSupported(serial: string, supported: boolean): void {
    this.#versionSupportOverrides.set(serial, supported);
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

  getOrCreate(
    serial: string,
    overrides: Partial<Omit<CameraFeedEngineOptions, "serial">> = {},
  ): CameraFeedEngine {
    const existing = this.#engines.get(serial);
    if (existing && !existing.isDisposed()) return existing;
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
      isVersionSupported:
        overrides.isVersionSupported ?? ((mode) => this.isVersionSupported(mode, serial)),
      slotCount: overrides.slotCount,
      maxLiveFps: overrides.maxLiveFps,
      listeners: overrides.listeners,
      priorDispose: overrides.priorDispose ?? this.#pendingDisposes.get(serial),
      removeFiles: overrides.removeFiles ?? this.#options.removeFiles,
      onUnimplemented: (unimplementedSerial) => {
        if (this.#engines.get(serial) !== engine) return;
        this.#unimplementedSerials.add(unimplementedSerial);
        overrides.onUnimplemented?.(unimplementedSerial);
      },
    });
    this.#engines.set(serial, engine);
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
  }

  dispose(serial: string, options: DisposeCameraOptions = {}): Promise<void> {
    this.#unimplementedSerials.delete(serial);
    this.#modeCache.delete(serial);
    this.#versionSupportOverrides.delete(serial);
    if ((this.#modeReadsInFlight.get(serial) ?? 0) > 0) {
      this.#modeGeneration.set(serial, ++this.#nextGeneration);
    } else {
      this.#modeGeneration.delete(serial);
    }
    const engine = this.#engines.get(serial);
    this.#engines.delete(serial);
    const previous = this.#pendingDisposes.get(serial);
    const removeFiles = this.#options.removeFiles ?? removeEngineFiles;

    // If an engine exists, kick off its synchronous teardown immediately before awaiting prior cleanup.
    const work = engine
      ? engine.dispose({ ...options, waitBeforeCleanup: previous })
      : (async () => {
          if (previous) {
            await previous.catch(() => {});
          }
          if (!options.skipFileCleanup) {
            await removeFiles(serial, this.#options.feedRoot(), options);
          }
        })();

    const tracked = work.finally(() => {
      if (this.#pendingDisposes.get(serial) === tracked) {
        this.#pendingDisposes.delete(serial);
      }
    });
    this.#pendingDisposes.set(serial, tracked);
    return tracked;
  }

  async disposeAll(): Promise<void> {
    const serials = this.#trackedSerials();
    await Promise.allSettled(serials.map((serial) => this.dispose(serial)));
    for (const serial of Array.from(this.#modeGeneration.keys())) {
      if (!this.#modeReadsInFlight.has(serial) && !this.hasState(serial)) {
        this.#modeGeneration.delete(serial);
      }
    }
  }

  #trackedSerials(): string[] {
    return Array.from(
      new Set([
        ...this.#engines.keys(),
        ...this.#unimplementedSerials,
        ...this.#modeCache.keys(),
        ...this.#versionSupportOverrides.keys(),
        ...this.#pendingDisposes.keys(),
      ]),
    );
  }
}
