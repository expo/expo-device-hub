import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";

import { claimCaptureDirectory, releaseCaptureDirectory } from "./artifact-owner";
import { appendFileNoFollow, appendFileNoFollowSync, replaceFilesNoFollow } from "./no-follow";
import { MAX_HAR_ENTRIES, toHarEntry, type HarEntry } from "./har";
import { compactNdjsonAndStreamHar, emptyHarText, removeLeftoverTemps } from "./har-stream";
import type { CapturedBody, CapturedRequest, CaptureEvent, CaptureStore } from "./store";
import { stateDir } from "../../state-paths";

export { CAPTURE_OWNER_FILENAME, sweepAbandonedCaptureDirs } from "./artifact-owner";

export const NETWORK_CAPTURE_FILENAME = "network-capture.json";
export const CAPTURE_HAR_FILENAME = "capture.har";
export const CAPTURE_ENTRIES_FILENAME = "capture.entries.ndjson";

export function captureDirForDevice(udid: string): string {
  return join(stateDir(), `capture-${udid}`);
}

export function captureArtifactPaths(udid: string): {
  dir: string;
  networkCapturePath: string;
  harPath: string;
  entriesPath: string;
} {
  const dir = captureDirForDevice(udid);
  return {
    dir,
    networkCapturePath: join(dir, NETWORK_CAPTURE_FILENAME),
    harPath: join(dir, CAPTURE_HAR_FILENAME),
    entriesPath: join(dir, CAPTURE_ENTRIES_FILENAME),
  };
}

export interface CaptureDiskAccumulatorOptions {
  dir: string;
  networkCapturePath?: string;
  harPath?: string;
  entriesPath?: string;
  ownerFile?: string;
  creatorVersion?: string;
  flushIntervalMs?: number;
  /**
   * How often the timer may rebuild the HAR, which rewrites the whole file. Defaults to every flush,
   * for a HAR someone reads while it records (`capture har -o`). A session writer whose HAR is read
   * only through the download route, which rebuilds on demand, sets a longer interval. Pending
   * entries are still appended on every flush.
   */
  harRebuildIntervalMs?: number;
  maxEntries?: number;
  /** Rebuilds the HAR from the entry log; replaceable in tests. */
  compact?: typeof compactNdjsonAndStreamHar;
}

export class CaptureDiskAccumulator {
  readonly dir: string;
  readonly networkCapturePath: string;
  readonly harPath: string;
  readonly entriesPath: string;
  private readonly ownerFile: string | undefined;
  private readonly creatorVersion: string;
  private readonly maxEntries: number;
  private readonly flushMs: number;
  private readonly harRebuildMs: number;
  private lastTimedRebuild = 0;
  private readonly compact: typeof compactNdjsonAndStreamHar;
  private diskEntryCount = 0;
  private harDirty = false;
  private lastWriteError: unknown = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private pendingEventLines: string[] = [];
  private pendingEntryLines: string[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private started = false;
  private owner: string | null = null;
  private ending: Promise<Error | null> | null = null;

  constructor(opts: CaptureDiskAccumulatorOptions) {
    this.dir = opts.dir;
    this.networkCapturePath = opts.networkCapturePath ?? join(opts.dir, NETWORK_CAPTURE_FILENAME);
    this.harPath = opts.harPath ?? join(opts.dir, CAPTURE_HAR_FILENAME);
    this.entriesPath = opts.entriesPath ?? join(opts.dir, CAPTURE_ENTRIES_FILENAME);
    this.ownerFile = opts.ownerFile;
    this.creatorVersion = opts.creatorVersion ?? "0.0.0";
    this.maxEntries = opts.maxEntries ?? MAX_HAR_ENTRIES;
    this.flushMs = opts.flushIntervalMs ?? 5_000;
    this.harRebuildMs = opts.harRebuildIntervalMs ?? this.flushMs;
    this.compact = opts.compact ?? compactNdjsonAndStreamHar;
  }

  get size(): number {
    return this.diskEntryCount + this.pendingEntryLines.length;
  }

  begin(): void {
    if (this.started) return;
    const owner = claimCaptureDirectory(this.dir, this.ownerFile);
    try {
      // A writer killed mid-rebuild leaves its temp file; this recording now owns the paths.
      removeLeftoverTemps([this.harPath, this.entriesPath, this.networkCapturePath]);
      replaceFilesNoFollow([
        { path: this.networkCapturePath, data: "" },
        { path: this.entriesPath, data: "" },
        { path: this.harPath, data: emptyHarText(this.creatorVersion) },
      ]);
      this.owner = owner;
    } catch (error) {
      releaseCaptureDirectory(this.dir, owner, false, this.ownerFile);
      throw error;
    }
    this.startRecording(0);
  }

  /**
   * Begin with entries another recording already holds: `seedPath`, an entry log written in full
   * beside this recording's files. Its HAR is built into a temp file too, and only then are all three
   * files renamed into place, so a failure while building (a full disk) leaves an existing recording
   * as it was. `seedPath` becomes the entry log.
   */
  async beginFrom(seedPath: string): Promise<void> {
    if (this.started) return;
    const owner = claimCaptureDirectory(this.dir, this.ownerFile);
    const harTemp = `${this.harPath}.${randomUUID()}.seed.tmp`;
    let count: number;
    try {
      removeLeftoverTemps([this.harPath, this.entriesPath, this.networkCapturePath], [seedPath]);
      count = await this.compact(seedPath, harTemp, this.creatorVersion, this.maxEntries);
      replaceFilesNoFollow([
        { path: this.networkCapturePath, data: "" },
        { path: this.entriesPath, staged: seedPath },
        { path: this.harPath, staged: harTemp },
      ]);
      this.owner = owner;
    } catch (error) {
      await unlink(harTemp).catch(() => {});
      releaseCaptureDirectory(this.dir, owner, false, this.ownerFile);
      throw error;
    }
    this.startRecording(count);
  }

  private startRecording(diskEntryCount: number): void {
    this.ending = null;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pendingEventLines = [];
    this.pendingEntryLines = [];
    this.writeChain = Promise.resolve();
    this.diskEntryCount = diskEntryCount;
    this.harDirty = false;
    this.lastWriteError = null;

    this.lastTimedRebuild = Date.now();
    this.timer = setInterval(() => {
      if (Date.now() - this.lastTimedRebuild >= this.harRebuildMs) {
        this.lastTimedRebuild = Date.now();
        void this.rebuildHarIfDirty();
      } else {
        void this.flushEntries().catch(() => {});
      }
    }, this.flushMs);
    this.timer.unref?.();
    this.started = true;
  }

  attach(store: CaptureStore): () => Promise<void> {
    this.begin();
    this.unsubscribe = store.subscribe((event) => this.onStoreEvent(store, event));
    this.recordEvent({ type: "session", startedAt: new Date().toISOString() });
    return async () => {
      // A failed final flush is reported, not swallowed; the caller can stop again to retry it.
      const failure = await this.end({ removeDir: true });
      if (failure) throw failure;
    };
  }

  recordEvent(event: unknown): void {
    if (!this.started) this.begin();
    this.pendingEventLines.push(typeof event === "string" ? event : JSON.stringify(event));
    this.enqueue(() => this.flushPendingEvents());
  }

  recordFinished(request: CapturedRequest, body: CapturedBody | null = null): void {
    this.recordHarEntry(toHarEntry(request, body));
  }

  /** Append an entry already in HAR form, such as one copied from another recording. */
  recordHarEntry(entry: HarEntry): void {
    if (!this.started) this.begin();
    this.pendingEntryLines.push(JSON.stringify(entry));
    this.harDirty = true;
    this.enqueue(() => this.flushPendingEntries());
  }

  /** Write every recorded entry to the entry log, without rebuilding the HAR. */
  async flushEntries(): Promise<void> {
    await this.drainPending();
  }

  async flush(): Promise<void> {
    await this.drainPending();
    // A request that finishes while the HAR is being rebuilt marks it dirty again after the rebuild
    // has read the entry log. Rebuild once more so a download includes it; a busy stream cannot
    // hold the caller forever, so the HAR may still be one such request behind after two passes.
    for (let pass = 0; pass < 2 && this.harDirty; pass++) {
      await this.rebuildHarIfDirty();
      await this.writeChain;
    }
    await this.writeChain;
    if (this.lastWriteError) {
      const err = this.lastWriteError;
      this.lastWriteError = null;
      throw err;
    }
  }

  end(opts: { removeDir?: boolean } = {}): Promise<Error | null> {
    // A failed finish is not cached, so ending again retries the flush.
    this.ending ??= this.finish(opts).then((failure) => {
      if (failure) this.ending = null;
      return failure;
    });
    return this.ending;
  }

  private async finish(opts: { removeDir?: boolean }): Promise<Error | null> {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
    let failure: Error | null = null;
    try {
      await this.flush();
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      console.warn(
        `Network capture: flush before end (${this.dir}) failed, so its files were kept:`,
        failure.message,
      );
    }
    // After a failed flush the recording stays claimed, so a retry can finish and remove it.
    if (failure) return failure;
    if (this.owner) {
      try {
        releaseCaptureDirectory(
          this.dir,
          this.owner,
          this.removesDir(opts.removeDir),
          this.ownerFile,
        );
      } catch (error) {
        // Same as a failed flush: the recording stays claimed and end() does not cache this result,
        // so a later cleanup can retry the release instead of reporting a clean stop over kept files.
        const release = error instanceof Error ? error : new Error(String(error));
        console.warn(
          `Network capture: releasing ${this.dir} failed, so its files were kept:`,
          release.message,
        );
        return release;
      }
    }
    this.owner = null;
    return null;
  }

  /**
   * A writer with its own owner file shares its folder with other files (a `capture har -o`
   * target), so it never removes the folder; only a session's private folder is removed.
   */
  private removesDir(requested: boolean | undefined): boolean {
    return (requested ?? false) && this.ownerFile === undefined;
  }

  async stop(): Promise<void> {
    await this.end({ removeDir: true });
  }

  /** Remove the recording without a final flush. For `process.on("exit")`, which cannot await. */
  discardSync(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
    // Nothing is left to flush, so a later end() must not write into the removed directory.
    this.ending = Promise.resolve(null);
    const owner = this.owner;
    this.owner = null;
    if (owner) releaseCaptureDirectory(this.dir, owner, this.removesDir(true), this.ownerFile);
  }

  private enqueue(task: () => Promise<void>): void {
    this.writeChain = this.writeChain.then(task).catch((err) => {
      this.harDirty = true;
      this.lastWriteError = err;
    });
  }

  private onStoreEvent(store: CaptureStore, event: CaptureEvent): void {
    this.recordEvent(event);

    if (event.type === "cleared") return;
    if (event.type === "meta") return;
    if (event.type !== "finished") return;

    this.recordFinished(event.request, store.body(event.request.id));
  }

  private async flushPendingEvents(): Promise<void> {
    if (this.pendingEventLines.length === 0) return;
    const batch = this.pendingEventLines.splice(0, this.pendingEventLines.length);
    try {
      await appendFileNoFollow(this.networkCapturePath, `${batch.join("\n")}\n`);
    } catch (err) {
      this.pendingEventLines.unshift(...batch);
      throw err;
    }
  }

  private async flushPendingEntries(): Promise<void> {
    if (this.pendingEntryLines.length === 0) return;
    const batch = this.pendingEntryLines.splice(0, this.pendingEntryLines.length);
    try {
      await appendFileNoFollow(this.entriesPath, `${batch.join("\n")}\n`);
      this.diskEntryCount += batch.length;
    } catch (err) {
      this.pendingEntryLines.unshift(...batch);
      throw err;
    }
  }

  private async drainPending(): Promise<void> {
    await this.writeChain;
    if (this.pendingEventLines.length > 0) {
      const batch = this.pendingEventLines.splice(0, this.pendingEventLines.length);
      try {
        appendFileNoFollowSync(this.networkCapturePath, `${batch.join("\n")}\n`);
      } catch (err) {
        this.pendingEventLines.unshift(...batch);
        throw err;
      }
    }
    if (this.pendingEntryLines.length > 0) {
      const batch = this.pendingEntryLines.splice(0, this.pendingEntryLines.length);
      try {
        appendFileNoFollowSync(this.entriesPath, `${batch.join("\n")}\n`);
        this.diskEntryCount += batch.length;
        this.harDirty = true;
      } catch (err) {
        this.pendingEntryLines.unshift(...batch);
        throw err;
      }
    }
  }

  private async rebuildHarIfDirty(): Promise<void> {
    if (!this.harDirty) return;
    this.enqueue(async () => {
      // Several flushes can queue while one rebuild runs; later ones find nothing new and skip.
      if (!this.harDirty) return;
      this.harDirty = false;
      await this.flushPendingEntries();
      this.diskEntryCount = await this.compact(
        this.entriesPath,
        this.harPath,
        this.creatorVersion,
        this.maxEntries,
      );
      this.lastWriteError = null;
    });
    await this.writeChain;
  }
}
