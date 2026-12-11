import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const USER_APP_CONTAINER_RE = /\/containers\/bundle\/application\/[^/]+\/[^/]+\.app\//i;
const COVERAGE_MERGE_MS = 1_000;
const MAX_COVERAGE_SPANS = 512;
export type LogScope = "all" | "user-apps";

interface ParsedLogMeta {
  processImagePath: string | null;
  processId: number | null;
  timestampMs: number | null;
}

function parseLogTimestamp(timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !timestamp) return null;
  const normalized = timestamp
    .trim()
    .replace(" ", "T")
    .replace(/(\.\d{3})\d+/, "$1")
    .replace(/\s*([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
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
      timestampMs: parseLogTimestamp(record.timestamp),
    };
  } catch {
    return null;
  }
}

function isUserAppMeta(meta: ParsedLogMeta | null): boolean {
  // Like metrics-sampler's parseUserAppRows, classify by the emitting executable's
  // app container. Unlike metrics, do not narrow to the currently foreground PID:
  // background/terminated processes still have useful records in the replay ring.
  // simctl already scopes this source to one device; paths may be device-relative.
  return meta?.processImagePath != null && USER_APP_CONTAINER_RE.test(meta.processImagePath);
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
  private evicted = false;
  private coverage: { start: number; end: number }[] = [];
  private coverageBreak = false;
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
    this.coverageBreak = true;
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
    count,
    processName,
    processId = null,
    maxBytes,
    maxGapMs,
  }: {
    at: number;
    count: number;
    processName: string;
    processId?: number | null;
    maxBytes?: number;
    maxGapMs?: number;
  }): { lines: LogLine[]; reason: "app-windowed" | "buffer-rolled-past" | "no-app-lines" } {
    const kept: LogLine[] = [];
    let bytes = 0;
    let sawAppLine = false;
    let newestRetainedBefore: number | null = null;
    for (let i = this.lines.length - 1; i >= this.head && kept.length < count; i -= 1) {
      const line = this.lines[i]!;
      const meta = parseLogMeta(line.raw);
      const lineAt = meta?.timestampMs ?? line.at;
      if (lineAt > at) continue;
      if (newestRetainedBefore === null || lineAt > newestRetainedBefore) {
        newestRetainedBefore = lineAt;
      }
      if (!matchesProcess(meta, processName, processId)) continue;
      sawAppLine = true;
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
    if (this.evicted && newestRetainedBefore === null) {
      return { lines: [], reason: "buffer-rolled-past" };
    }
    const observedBefore = this.scope === "user-apps" ? this.newestObservedBefore(at) : null;
    const newestBefore =
      newestRetainedBefore === null
        ? observedBefore
        : observedBefore === null
          ? newestRetainedBefore
          : Math.max(newestRetainedBefore, observedBefore);
    if (newestBefore === null) return { lines: [], reason: "buffer-rolled-past" };
    // The ring can hold lines from after the gap, so measure it from the newest line before `at`.
    if (maxGapMs !== undefined && newestBefore < at - maxGapMs) {
      return { lines: [], reason: "buffer-rolled-past" };
    }
    if (!sawAppLine) return { lines: [], reason: "no-app-lines" };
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
    this.coverageBreak = true;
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
          if (meta) this.recordCoverage(meta.timestampMs ?? this.deps.now());
          if (isUserAppMeta(meta)) batch.push(this.append(raw));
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

  private append(raw: string): LogLine {
    const line: LogLine = { seq: ++this.seq, at: this.deps.now(), raw };
    this.lines.push(line);
    this.bytes += Buffer.byteLength(raw);
    this.evictOverflow();
    return line;
  }

  private recordCoverage(at: number): void {
    const last = this.coverage[this.coverage.length - 1];
    if (
      !this.coverageBreak &&
      last &&
      at >= last.start - COVERAGE_MERGE_MS &&
      at <= last.end + COVERAGE_MERGE_MS
    ) {
      if (at < last.start) last.start = at;
      if (at > last.end) last.end = at;
      return;
    }
    this.coverageBreak = false;
    this.coverage.push({ start: at, end: at });
    if (this.coverage.length > MAX_COVERAGE_SPANS) {
      this.coverage.splice(0, this.coverage.length - MAX_COVERAGE_SPANS);
    }
  }

  private newestObservedBefore(at: number): number | null {
    let newest: number | null = null;
    for (let i = this.coverage.length - 1; i >= 0; i -= 1) {
      const span = this.coverage[i]!;
      if (span.start > at) continue;
      const candidate = span.end >= at ? at : span.end;
      if (newest === null || candidate > newest) newest = candidate;
      if (newest === at) break;
    }
    return newest;
  }

  private evictOverflow(): void {
    while (this.bytes > this.deps.maxBytes && this.lines.length - this.head > 1) {
      this.bytes -= Buffer.byteLength(this.lines[this.head]!.raw);
      this.head += 1;
      this.evicted = true;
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
