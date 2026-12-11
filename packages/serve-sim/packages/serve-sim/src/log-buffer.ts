import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { parseLogTimestampUs } from "./log-timestamp";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const USER_APP_CONTAINER_RE = /\/containers\/bundle\/application\/[^/]+\/[^/]+\.app\//i;
// Per-500ms-bucket min/max timestamps (~1 hour retention at 2 buckets/sec).
// Never fabricates timestamps; exact coverage/eviction queries assume maxGapMs >= 500ms (crash runtime uses 10s).
const BUCKET_US = 500_000;
const MAX_BUCKETS = 7_200;
const MAX_STOPPED_RANGES = 256;
export type LogScope = "all" | "user-apps";

interface ParsedLogMeta {
  processImagePath: string | null;
  processId: number | null;
  timestampUs: number | null;
}

class TimestampBuckets {
  private readonly buckets = new Map<string, { min: number; max: number }>();
  private expiredMinUs: number | null = null;
  private expiredMaxUs: number | null = null;

  record(us: number, partition = ""): void {
    const key = `${partition}:${Math.floor(us / BUCKET_US)}`;
    const existing = this.buckets.get(key);
    if (existing) {
      if (us < existing.min) existing.min = us;
      if (us > existing.max) existing.max = us;
      return;
    }
    this.buckets.set(key, { min: us, max: us });
    if (this.buckets.size > MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        const dropped = this.buckets.get(oldestKey)!;
        this.buckets.delete(oldestKey);
        if (this.expiredMinUs === null || dropped.min < this.expiredMinUs) {
          this.expiredMinUs = dropped.min;
        }
        if (this.expiredMaxUs === null || dropped.max > this.expiredMaxUs) {
          this.expiredMaxUs = dropped.max;
        }
      }
    }
  }

  newestAtOrBefore(atUs: number): number | null {
    let newest: number | null = null;
    for (const bucket of this.buckets.values()) {
      if (bucket.min > atUs) continue;
      const candidate = bucket.max <= atUs ? bucket.max : bucket.min;
      if (newest === null || candidate > newest) newest = candidate;
    }
    return newest;
  }

  hasInRange(startUs: number, endUs: number): boolean {
    if (this.expiredMinUs !== null && this.expiredMinUs <= endUs && this.expiredMaxUs! >= startUs) {
      return true;
    }
    for (const bucket of this.buckets.values()) {
      if (bucket.min <= endUs && bucket.max >= startUs) return true;
    }
    return false;
  }
}

function parseLogMeta(raw: string): ParsedLogMeta | null {
  try {
    const entry: unknown = JSON.parse(raw);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    return {
      processImagePath:
        typeof record.processImagePath === "string" ? record.processImagePath : null,
      processId:
        typeof record.processID === "number" && Number.isFinite(record.processID)
          ? record.processID
          : null,
      timestampUs: parseLogTimestampUs(record.timestamp),
    };
  } catch {
    return null;
  }
}

export function isUserAppImagePath(path: string | null | undefined): boolean {
  return path != null && USER_APP_CONTAINER_RE.test(path);
}

function isUserAppMeta(meta: ParsedLogMeta | null): boolean {
  // Like metrics-sampler's parseUserAppRows, classify by the emitting executable's
  // app container. Unlike metrics, do not narrow to the currently foreground PID:
  // background/terminated processes still have useful records in the replay ring.
  // simctl already scopes this source to one device; paths may be device-relative.
  return isUserAppImagePath(meta?.processImagePath);
}

const LINE_BUFFER_LIMIT = 1024 * 1024;
const RESTART_DELAY_MS = 1000;
const MAX_RESTART_DELAY_MS = 30_000;
export const POLL_IDLE_MS = 8_000;

export interface LogLine {
  seq: number;
  at: number;
  raw: string;
}

export function logLineTimestampUs(line: LogLine): number {
  return parseLogMeta(line.raw)?.timestampUs ?? line.at * 1_000;
}

function matchesProcess(
  meta: ParsedLogMeta | null,
  processName: string,
  processId: number | null,
): boolean {
  if (!meta?.processImagePath) return false;
  const path = meta.processImagePath;
  if (path.slice(path.lastIndexOf("/") + 1) !== processName) return false;
  return processId === null || meta.processId === processId;
}

function spawnDeviceLogStream(udid: string): ChildProcess {
  return spawn(
    "xcrun",
    ["simctl", "spawn", udid, "log", "stream", "--style", "ndjson", "--level", "info"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

export interface LogBufferDeps {
  spawnLogStream?: (udid: string) => ChildProcess;
  maxBytes?: number;
  restartDelayMs?: number;
  idleAfterMs?: number;
  now?: () => number;
}

export class DeviceLogBuffer {
  private child: ChildProcess | null = null;
  private decoder = new StringDecoder("utf8");
  private partial = "";
  private dropping = false;
  private consecutiveFailures = 0;
  private lastError: string | null = null;
  private lines: LogLine[] = [];
  private head = 0;
  private bytes = 0;
  private seq = 0;
  private readonly observed = new TimestampBuckets();
  private readonly evicted = new TimestampBuckets();
  private earliestSeenUs: number | null = null;
  private firstStartedAtUs: number | null = null;
  private stoppedRanges: { startUs: number; endUs: number | null }[] = [];
  private stoppedDroppedCount = 0;
  private expiredStoppedMinUs: number | null = null;
  private expiredStoppedMaxUs: number | null = null;
  private stopped = false;
  private readonly batchListeners = new Set<(lines: readonly LogLine[]) => void>();
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly closeListeners = new Set<() => void>();

  constructor(
    private readonly udid: string,
    private readonly deps: Required<LogBufferDeps>,
    private readonly scope: LogScope = "all",
  ) {}

  get byteLength(): number {
    return this.bytes;
  }

  get status(): "streaming" | "restarting" | "stopped" {
    if (this.child) return "streaming";
    return this.stopped ? "stopped" : "restarting";
  }

  get error(): string | null {
    return this.lastError;
  }

  get listenerCount(): number {
    return this.batchListeners.size;
  }

  subscribeBatch(listener: (lines: readonly LogLine[]) => void, onClosed?: () => void): () => void {
    this.batchListeners.add(listener);
    if (onClosed) this.closeListeners.add(onClosed);
    this.clearIdle();
    return () => {
      this.batchListeners.delete(listener);
      if (onClosed) this.closeListeners.delete(onClosed);
      if (this.listenerCount === 0) this.armIdle();
    };
  }

  start(): void {
    this.stopped = false;
    if (!this.child) this.spawn();
    if (this.listenerCount === 0) this.armIdle();
    else this.clearIdle();
  }

  stop(): void {
    this.stopped = true;
    if (this.firstStartedAtUs !== null) this.markStopped();
    this.clearIdle();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.child?.removeAllListeners();
    this.child?.stdout?.destroy();
    this.child?.kill();
    this.child = null;
    this.partial = "";
    this.dropping = false;
    for (const onClosed of Array.from(this.closeListeners)) {
      try {
        onClosed();
      } catch {}
    }
    this.closeListeners.clear();
  }

  private releaseIfIdle(): void {
    if (this.listenerCount === 0) this.stop();
  }

  read({ since, limit }: { since?: number; limit?: number } = {}): LogLine[] {
    const live = this.head === 0 ? this.lines : this.lines.slice(this.head);
    let selected = since === undefined ? live : live.filter((l) => l.seq > since);
    if (limit !== undefined && selected.length > limit) {
      selected = selected.slice(selected.length - limit);
    }
    return selected === this.lines ? [...selected] : selected;
  }

  tailBefore({
    at,
    atUs,
    count,
    processName,
    processId = null,
    maxBytes,
    maxGapMs,
  }: {
    at: number;
    atUs?: number;
    count: number;
    processName: string;
    processId?: number | null;
    maxBytes?: number;
    maxGapMs?: number;
  }): { lines: LogLine[]; reason: "app-windowed" | "buffer-rolled-past" | "no-app-lines" } {
    const cutoffUs = atUs ?? at * 1_000;
    const maxGapUs = maxGapMs === undefined ? undefined : maxGapMs * 1_000;
    const matches: { line: LogLine; lineAtUs: number }[] = [];
    let newestRetainedBeforeUs: number | null = null;
    let oldestRetainedBeforeUs: number | null = null;
    for (let i = this.head; i < this.lines.length; i += 1) {
      const line = this.lines[i]!;
      const meta = parseLogMeta(line.raw);
      const lineAtUs = meta?.timestampUs ?? line.at * 1_000;
      if (lineAtUs > cutoffUs) continue;
      if (newestRetainedBeforeUs === null || lineAtUs > newestRetainedBeforeUs) {
        newestRetainedBeforeUs = lineAtUs;
      }
      if (oldestRetainedBeforeUs === null || lineAtUs < oldestRetainedBeforeUs) {
        oldestRetainedBeforeUs = lineAtUs;
      }
      if (matchesProcess(meta, processName, processId)) {
        matches.push({ line, lineAtUs });
      }
    }

    const observedBeforeUs = this.observed.newestAtOrBefore(cutoffUs);
    const newestBeforeUs =
      newestRetainedBeforeUs === null
        ? observedBeforeUs
        : observedBeforeUs === null
          ? newestRetainedBeforeUs
          : Math.max(newestRetainedBeforeUs, observedBeforeUs);
    if (newestBeforeUs === null) return { lines: [], reason: "buffer-rolled-past" };
    // The ring can hold lines from after the gap, so measure it from the newest observation before `cutoffUs`.
    if (maxGapUs !== undefined && newestBeforeUs < cutoffUs - maxGapUs) {
      return { lines: [], reason: "buffer-rolled-past" };
    }
    if (this.hasStoppedBetween(newestBeforeUs, cutoffUs)) {
      return { lines: [], reason: "buffer-rolled-past" };
    }
    if (matches.length === 0) {
      const windowStartUs = maxGapUs === undefined ? Number.NEGATIVE_INFINITY : cutoffUs - maxGapUs;
      const earliestUs =
        this.earliestSeenUs === null
          ? oldestRetainedBeforeUs
          : oldestRetainedBeforeUs === null
            ? this.earliestSeenUs
            : Math.min(this.earliestSeenUs, oldestRetainedBeforeUs);
      const startedAfterWindow =
        maxGapUs !== undefined &&
        (this.firstStartedAtUs === null ||
          this.firstStartedAtUs > windowStartUs ||
          earliestUs === null ||
          earliestUs > windowStartUs);
      const windowLost =
        startedAfterWindow ||
        this.evicted.hasInRange(windowStartUs, cutoffUs) ||
        (maxGapUs !== undefined && this.hasStoppedBetween(windowStartUs, cutoffUs));
      return { lines: [], reason: windowLost ? "buffer-rolled-past" : "no-app-lines" };
    }

    matches.sort((a, b) => a.lineAtUs - b.lineAtUs || a.line.seq - b.line.seq);
    const kept: LogLine[] = [];
    let bytes = 0;
    for (let i = matches.length - 1; i >= 0 && kept.length < count; i -= 1) {
      const { line } = matches[i]!;
      const size = Buffer.byteLength(line.raw);
      if (maxBytes === undefined || bytes + size <= maxBytes) {
        kept.push(line);
        bytes += size;
        continue;
      }
      if (kept.length > 0) break;
      const fitted = fitLine(line.raw, maxBytes);
      if (fitted === null) continue;
      kept.push({ ...line, raw: fitted });
      break;
    }
    return { lines: kept.reverse(), reason: "app-windowed" };
  }

  get latestSeq(): number {
    return this.seq;
  }

  get oldestSeq(): number {
    return this.lines[this.head]?.seq ?? this.seq;
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.deps.idleAfterMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.releaseIfIdle();
    }, this.deps.idleAfterMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private spawn(): void {
    let child: ChildProcess;
    try {
      child = this.deps.spawnLogStream(this.udid);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.child = null;
      this.scheduleRestart();
      return;
    }
    this.child = child;
    const nowUs = this.deps.now() * 1_000;
    if (this.firstStartedAtUs === null) this.firstStartedAtUs = nowUs;
    this.closeStoppedRange(nowUs);
    this.decoder = new StringDecoder("utf8");
    this.partial = "";
    this.dropping = false;
    const gone = (reason: string): void => {
      if (this.child !== child) return;
      this.lastError = reason;
      this.onChildGone();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.consecutiveFailures = 0;
      this.lastError = null;
      this.consume(this.decoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.lastError = chunk.toString().trim().slice(0, 500) || this.lastError;
    });
    child.on("error", (error: Error) => gone(error.message));
    child.on("exit", (code, signal) => gone(`log stream exited (code ${code}, signal ${signal})`));
  }

  private onChildGone(): void {
    this.child = null;
    this.markStopped();
    this.consecutiveFailures += 1;
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) return;
    const delay = Math.min(
      MAX_RESTART_DELAY_MS,
      this.deps.restartDelayMs * 2 ** Math.max(0, this.consecutiveFailures - 1),
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopped && !this.child) this.spawn();
    }, delay);
    this.restartTimer.unref?.();
  }

  private consume(text: string): void {
    this.partial += text;
    const batch: LogLine[] = [];
    let nl: number;
    while ((nl = this.partial.indexOf("\n")) !== -1) {
      const raw = this.partial.slice(0, nl).trim();
      this.partial = this.partial.slice(nl + 1);
      if (this.dropping) {
        this.dropping = false;
        continue;
      }
      if (raw) {
        if (this.scope === "all") {
          batch.push(this.append(raw));
        } else {
          const meta = parseLogMeta(raw);
          let arrivedAt: number | undefined;
          if (meta) {
            const seenUs = meta.timestampUs ?? (arrivedAt = this.deps.now()) * 1_000;
            this.observed.record(seenUs, String(this.intervalFor(seenUs)));
            this.recordEarliestSeen(seenUs);
          }
          if (isUserAppMeta(meta)) batch.push(this.append(raw, arrivedAt));
        }
      }
    }
    if (this.partial.length > LINE_BUFFER_LIMIT) {
      this.partial = "";
      this.dropping = true;
    }
    if (batch.length === 0) return;
    for (const listener of this.batchListeners) {
      try {
        listener(batch);
      } catch {}
    }
  }

  private append(raw: string, at = this.deps.now()): LogLine {
    const line: LogLine = { seq: ++this.seq, at, raw };
    this.lines.push(line);
    this.bytes += Buffer.byteLength(raw);
    this.evictOverflow();
    return line;
  }

  private recordEarliestSeen(us: number): void {
    if (this.earliestSeenUs === null || us < this.earliestSeenUs) {
      this.earliestSeenUs = us;
    }
  }

  private intervalFor(us: number): number {
    let interval = this.stoppedDroppedCount;
    for (let i = 0; i < this.stoppedRanges.length; i += 1) {
      const range = this.stoppedRanges[i]!;
      if (range.endUs !== null && us >= range.endUs) interval = this.stoppedDroppedCount + i + 1;
      else break;
    }
    return interval;
  }

  private markStopped(): void {
    const last = this.stoppedRanges[this.stoppedRanges.length - 1];
    if (last && last.endUs === null) return;
    this.stoppedRanges.push({ startUs: this.deps.now() * 1_000, endUs: null });
    while (this.stoppedRanges.length > MAX_STOPPED_RANGES) {
      const dropped = this.stoppedRanges.shift()!;
      this.stoppedDroppedCount += 1;
      if (this.expiredStoppedMinUs === null || dropped.startUs < this.expiredStoppedMinUs) {
        this.expiredStoppedMinUs = dropped.startUs;
      }
      const droppedEndUs = dropped.endUs ?? dropped.startUs;
      if (this.expiredStoppedMaxUs === null || droppedEndUs > this.expiredStoppedMaxUs) {
        this.expiredStoppedMaxUs = droppedEndUs;
      }
    }
  }

  private closeStoppedRange(atUs: number): void {
    const last = this.stoppedRanges[this.stoppedRanges.length - 1];
    if (last && last.endUs === null) last.endUs = atUs;
  }

  private hasStoppedBetween(fromUs: number, toUs: number): boolean {
    if (
      this.expiredStoppedMinUs !== null &&
      this.expiredStoppedMinUs < toUs &&
      this.expiredStoppedMaxUs! > fromUs
    ) {
      return true;
    }
    for (let i = this.stoppedRanges.length - 1; i >= 0; i -= 1) {
      const range = this.stoppedRanges[i]!;
      if (range.startUs < toUs && (range.endUs === null || range.endUs > fromUs)) return true;
    }
    return false;
  }

  private evictOverflow(): void {
    while (this.bytes > this.deps.maxBytes && this.lines.length - this.head > 1) {
      const dropped = this.lines[this.head]!;
      this.bytes -= Buffer.byteLength(dropped.raw);
      this.head += 1;
      const droppedAtUs = logLineTimestampUs(dropped);
      this.evicted.record(droppedAtUs);
      if (this.scope === "all") {
        this.observed.record(droppedAtUs, String(this.intervalFor(droppedAtUs)));
      }
      this.recordEarliestSeen(droppedAtUs);
    }
    if (this.head > 0 && (this.head > 2048 || this.head * 2 >= this.lines.length)) {
      this.lines = this.lines.slice(this.head);
      this.head = 0;
    }
  }
}

function fitLine(raw: string, maxBytes: number): string | null {
  let entry: { eventMessage?: unknown };
  try {
    entry = JSON.parse(raw) as { eventMessage?: unknown };
  } catch {
    return null;
  }
  if (typeof entry.eventMessage !== "string") return null;
  const chars = Array.from(entry.eventMessage);
  const lineWith = (count: number): string =>
    JSON.stringify({ ...entry, eventMessage: chars.slice(0, count).join("") });
  if (Buffer.byteLength(lineWith(0)) > maxBytes) return null;
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(lineWith(mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return lineWith(low);
}

export type LogBufferCache = ReturnType<typeof createLogBufferCache>;

export function createLogBufferCache(deps: LogBufferDeps = {}) {
  const resolved: Required<LogBufferDeps> = {
    spawnLogStream: deps.spawnLogStream ?? spawnDeviceLogStream,
    maxBytes: deps.maxBytes ?? DEFAULT_MAX_BYTES,
    restartDelayMs: deps.restartDelayMs ?? RESTART_DELAY_MS,
    idleAfterMs: deps.idleAfterMs ?? POLL_IDLE_MS,
    now: deps.now ?? (() => Date.now()),
  };
  // Separate streams/rings keep system volume from evicting user-app replay.
  // Each scope retains the existing idle shutdown and restart behavior.
  const byScope: Record<LogScope, Map<string, DeviceLogBuffer>> = {
    all: new Map(),
    "user-apps": new Map(),
  };

  return {
    ensure(udid: string, scope: LogScope = "all"): DeviceLogBuffer {
      const byUdid = byScope[scope];
      const existing = byUdid.get(udid);
      if (existing) {
        existing.start();
        return existing;
      }
      const buffer = new DeviceLogBuffer(udid, resolved, scope);
      byUdid.set(udid, buffer);
      buffer.start();
      return buffer;
    },

    peek(udid: string, scope: LogScope = "all"): DeviceLogBuffer | null {
      return byScope[scope].get(udid) ?? null;
    },

    prune(liveUdids: readonly string[]): void {
      for (const byUdid of Object.values(byScope)) {
        pruneByUdid(byUdid, liveUdids, (buffer) => buffer.stop());
      }
    },

    stopAll(): void {
      for (const byUdid of Object.values(byScope)) {
        for (const buffer of byUdid.values()) buffer.stop();
        byUdid.clear();
      }
    },
  };
}

export function pruneByUdid<T>(
  byUdid: Map<string, T>,
  liveUdids: readonly string[],
  dispose: (entry: T) => void,
): void {
  if (liveUdids.length === 0) return;
  const live = new Set(liveUdids);
  for (const [udid, entry] of byUdid) {
    if (live.has(udid) || byUdid.get(udid) !== entry) continue;
    dispose(entry);
    byUdid.delete(udid);
  }
}

export const logBufferCache = createLogBufferCache();
