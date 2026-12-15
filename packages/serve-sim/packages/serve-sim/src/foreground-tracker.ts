// Tracks the sim's foreground user app by tailing SpringBoard's visibility log. This is
// focus-independent, unlike axFrontmost (which only resolves when the Simulator window is the
// focused macOS app, so it's null when driving from a browser). One shared tail per udid feeds
// both the /appstate stream and the CPU/mem sampler's per-app scoping.

import { spawn, type ChildProcess } from "node:child_process";

import { axFrontmostAsync } from "./native";

// The foreground user app: `pid` is the frontmost process, `bundleId` its app.
export interface ForegroundApp {
  pid: number;
  bundleId: string;
}

type ForegroundListener = (app: ForegroundApp | null) => void;

// SpringBoard logs these as "Foreground" but they aren't the visible user-facing app (widgets,
// extensions, background services); tracking them would flicker the signal mid app-launch. Generic
// names match as whole bundle components (delimited by `.`), so a real app like
// com.example.CustomerService isn't caught by the "Service" substring.
const NON_UI_BUNDLE_RE =
  /(^|\.)(WidgetRenderer|ExtensionHost|Service|PlaceholderApp|InCallService|CallUI|InCallUI)(\.|$)|\.extension(\.|$)|com\.apple\.(?:[^.]*ViewService$|Preferences\.Cellular|purplebuddy|chrono|shuttle|usernotificationsui)/i;

/** True unless the bundle id is a non-UI helper (widget, extension, or background service). */
export function isUserFacingBundle(bundleId: string): boolean {
  return !NON_UI_BUNDLE_RE.test(bundleId);
}

/**
 * Parse a SpringBoard visibility line, e.g. `[app<com.apple.mobilesafari>:43117] Setting process visibility to: Foreground`.
 * On a cold launch the pid can be -1: SpringBoard shows the scene before the process exists.
 */
function parseVisibilityLogMessage(
  message: string,
): { app: ForegroundApp; foreground: boolean } | null {
  const match =
    /\[app<([^>]+)>:(-1|\d+)\] Setting process visibility to: (Foreground|Background|Unknown)/.exec(
      message,
    );
  if (!match) return null;
  return {
    app: { bundleId: match[1]!, pid: parseInt(match[2]!, 10) },
    foreground: match[3] === "Foreground",
  };
}

/** The app a SpringBoard line brings to the foreground, or null for any other line. */
export function parseForegroundAppLogMessage(message: string): ForegroundApp | null {
  const change = parseVisibilityLogMessage(message);
  return change?.foreground && change.app.pid !== -1 ? change.app : null;
}

/** Parse `[app<bundle>:pid] Bootstrap success!`, which SpringBoard logs once a launched process exists. */
function parseBootstrapLogMessage(message: string): ForegroundApp | null {
  const match = /\[app<([^>]+)>:(\d+)\] Bootstrap success!/.exec(message);
  return match ? { bundleId: match[1]!, pid: parseInt(match[2]!, 10) } : null;
}

/** What the visibility log has said so far. `pending` is an app shown before its process existed (pid -1). */
interface VisibilityState {
  visible: ForegroundApp | null;
  pending: string | null;
}

const NO_VISIBILITY: VisibilityState = { visible: null, pending: null };

interface VisibilityEvent {
  kind: "foreground" | "background" | "bootstrap";
  app: ForegroundApp;
}

function parseVisibilityEvent(line: string): VisibilityEvent | null {
  let message: unknown;
  try {
    message = (JSON.parse(line) as { eventMessage?: unknown })?.eventMessage;
  } catch {
    return null;
  }
  if (typeof message !== "string") return null;
  const started = parseBootstrapLogMessage(message);
  if (started && isUserFacingBundle(started.bundleId)) return { kind: "bootstrap", app: started };
  const change = parseVisibilityLogMessage(message);
  if (!change || !isUserFacingBundle(change.app.bundleId)) return null;
  return { kind: change.foreground ? "foreground" : "background", app: change.app };
}

function applyVisibility(state: VisibilityState, { kind, app }: VisibilityEvent): VisibilityState {
  if (kind === "bootstrap") {
    // SpringBoard does not repeat the visibility line with the real pid.
    return app.bundleId === state.pending ? { visible: app, pending: null } : state;
  }
  if (kind === "foreground") {
    return app.pid === -1
      ? { visible: null, pending: app.bundleId }
      : { visible: app, pending: null };
  }
  if (app.pid === -1) {
    return app.bundleId === state.pending ? { ...state, pending: null } : state;
  }
  // SpringBoard may background an old process after its replacement becomes foreground.
  const cleared = state.visible?.bundleId === app.bundleId && state.visible.pid === app.pid;
  return cleared ? { ...state, visible: null } : state;
}

// Visibility lines, plus the line that gives the pid of an app shown before its process started.
const VISIBILITY_PREDICATE =
  'process == "SpringBoard" AND (eventMessage CONTAINS "Setting process visibility to:" OR eventMessage CONTAINS "Bootstrap success!")';

const LINE_BUFFER_LIMIT = 1024 * 1024; // drop a pathological unbroken line rather than grow forever
const RESTART_DELAY_MS = 1000; // bound the respawn rate when the log stream keeps dying (e.g. sim gone)
const MAX_SEED_EVENTS = 256;

/** Spawn the SpringBoard foreground-transition log stream for a device. */
function spawnForegroundLogStream(udid: string): ChildProcess {
  return spawn(
    "xcrun",
    [
      "simctl",
      "spawn",
      udid,
      "log",
      "stream",
      "--style",
      "ndjson",
      "--level",
      "info",
      "--predicate",
      VISIBILITY_PREDICATE,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
}

/**
 * The current frontmost app via the AX bridge; null when it can't be read (the common
 * browser-driven case). A fresh tail uses history when the bridge cannot read the app.
 */
export async function frontmostAppViaAx(udid: string): Promise<ForegroundApp | null> {
  try {
    const { pid, bundleId } = JSON.parse(await axFrontmostAsync(udid)) as {
      pid?: number;
      bundleId?: string;
    };
    return pid != null && bundleId ? { pid, bundleId } : null;
  } catch {
    return null;
  }
}

// Injected so tests can drive the tracker without a booted simulator.
export interface ForegroundTrackerDeps {
  spawnLogStream?: (udid: string) => ChildProcess;
  frontmostApp?: (udid: string) => Promise<ForegroundApp | null>;
  recoverVisibility?: (udid: string, signal: AbortSignal) => Promise<VisibilityState | null>;
  restartDelayMs?: number;
}

// Tails one SpringBoard visibility feed for a udid, holding the latest user-facing app and
// notifying listeners when it changes. A fresh tail seeds from AX or history because
// the live feed only emits on transitions.
class ForegroundTracker {
  private child: ChildProcess | null = null;
  private buf = "";
  private latest: ForegroundApp | null = null;
  private pending: string | null = null;
  private seed: { controller: AbortController; events: VisibilityEvent[] } | null = null;
  private stopped = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<ForegroundListener>();

  /** Build a tracker for one udid, with injected spawn/frontmost/backoff deps. */
  constructor(
    private readonly udid: string,
    private readonly deps: Required<ForegroundTrackerDeps>,
  ) {}

  /** Latest known foreground app, or null when none is known or it went to the background. */
  get current(): ForegroundApp | null {
    return this.latest;
  }

  /** Number of active listeners (used for ref-counted eviction). */
  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Register a change listener. */
  add(listener: ForegroundListener): void {
    this.listeners.add(listener);
  }

  /** Unregister a change listener. */
  remove(listener: ForegroundListener): void {
    this.listeners.delete(listener);
  }

  /** Begin tailing and seed from AX or bounded log history. */
  start(): void {
    if (this.child) return;
    this.stopped = false;
    this.spawn(async (udid, signal) => {
      const visible = await this.deps.frontmostApp(udid);
      if (signal.aborted) return null;
      if (visible && isUserFacingBundle(visible.bundleId)) return { visible, pending: null };
      return this.deps.recoverVisibility(udid, signal);
    });
  }

  /** Attach the live log before seeding from an asynchronous snapshot. */
  private spawn(
    snapshot: (udid: string, signal: AbortSignal) => Promise<VisibilityState | null>,
  ): void {
    const child = this.deps.spawnLogStream(this.udid);
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child === child) this.consume(chunk.toString());
    });
    const onGone = () => {
      if (this.child === child) this.onChildGone();
    };
    child.on("error", onGone);
    child.on("exit", onGone);

    const events: VisibilityEvent[] = [];
    const seed = { controller: new AbortController(), events };
    this.seed = seed;
    void snapshot(this.udid, seed.controller.signal)
      .then((state) => {
        if (this.seed !== seed || this.child !== child || !state) return;
        const next = events.reduce(applyVisibility, state);
        this.seed = null;
        this.pending = next.pending;
        this.set(next.visible);
      })
      .catch(() => {})
      .finally(() => {
        if (this.seed === seed) this.seed = null;
      });
  }

  private cancelSeed(): void {
    this.seed?.controller.abort();
    this.seed = null;
  }

  /**
   * The log-stream child died. Unless we asked it to, respawn at a bounded rate while subscribers
   * remain, so a sim restart or a dropped stream doesn't leave the foreground signal permanently stale.
   */
  private onChildGone(): void {
    if (this.stopped || this.restartTimer) return;
    this.child = null;
    this.buf = "";
    this.pending = null;
    this.cancelSeed();
    this.set(null);
    if (this.listeners.size === 0) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      // @ref LLP 0003 — recover the foreground after replacing the visibility tail.
      // A quiet app won't generate a transition on the replacement stream.
      if (!this.stopped && !this.child && this.listeners.size > 0) {
        this.spawn(this.deps.recoverVisibility);
      }
    }, this.deps.restartDelayMs);
  }

  /** Stop tailing and cancel any pending respawn. */
  stop(): void {
    this.stopped = true;
    this.cancelSeed();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.child?.stdout?.destroy();
    this.child?.kill();
    this.child = null;
    this.buf = "";
    this.listeners.clear();
  }

  /** Assemble log lines from a stdout chunk and adopt any visibility transitions. */
  private consume(text: string): void {
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      const event = parseVisibilityEvent(line);
      if (!event) continue;
      if (this.seed) {
        // A live foreground record is authoritative. If the buffer fills, drop the snapshot:
        // replaying only part of the stream could restore an app that has already gone.
        if (event.kind === "foreground" || this.seed.events.length === MAX_SEED_EVENTS) {
          this.cancelSeed();
        } else {
          this.seed.events.push(event);
        }
      }
      const next = applyVisibility({ visible: this.latest, pending: this.pending }, event);
      this.pending = next.pending;
      this.set(next.visible);
    }
    if (this.buf.length > LINE_BUFFER_LIMIT) this.buf = "";
  }

  /**
   * Publish a new foreground app or a clear, ignoring non-UI bundles and exact repeats. Compares pid too, so a
   * same-bundle relaunch refreshes the pid the sampler scopes by.
   */
  private set(app: ForegroundApp | null): void {
    if (app && !isUserFacingBundle(app.bundleId)) return;
    if (app?.bundleId === this.latest?.bundleId && app?.pid === this.latest?.pid) return;
    this.latest = app;
    for (const listener of this.listeners) {
      try {
        listener(app);
      } catch {
        // A failing listener must not stop the others from seeing the change.
      }
    }
  }
}

export interface ForegroundSubscription {
  unsubscribe: () => void;
}

export type ForegroundTrackerCache = ReturnType<typeof createForegroundTrackerCache>;

/**
 * One shared foreground tail per udid, ref-counted by subscribers (mirrors the metrics sampler
 * cache). The `log stream` child runs only while something is subscribed.
 */
export function createForegroundTrackerCache(deps: ForegroundTrackerDeps = {}) {
  const resolved: Required<ForegroundTrackerDeps> = {
    spawnLogStream: deps.spawnLogStream ?? spawnForegroundLogStream,
    frontmostApp: deps.frontmostApp ?? frontmostAppViaAx,
    recoverVisibility: deps.recoverVisibility ?? readForegroundVisibility,
    restartDelayMs: deps.restartDelayMs ?? RESTART_DELAY_MS,
  };
  const byUdid = new Map<string, ForegroundTracker>();
  let stopped = false;
  return {
    /** Latest known foreground app for a udid, or null when nothing is tracking it. */
    peek(udid: string): ForegroundApp | null {
      return byUdid.get(udid)?.current ?? null;
    },
    /**
     * Subscribe to foreground changes (or just keep the tail warm with no listener). New listeners
     * are notified on future changes only; read `peek` for the current value.
     */
    subscribe(udid: string, onChange?: ForegroundListener): ForegroundSubscription {
      if (stopped) return { unsubscribe() {} };
      let tracker = byUdid.get(udid);
      if (!tracker) {
        tracker = new ForegroundTracker(udid, resolved);
        byUdid.set(udid, tracker);
        tracker.start();
      }
      // Wrap so each subscription is a distinct registration even when callers reuse a callback,
      // otherwise a Set would collapse them and one unsubscribe could stop a still-watched tracker.
      const listener: ForegroundListener = (app) => onChange?.(app);
      tracker.add(listener);
      return {
        unsubscribe: () => {
          tracker.remove(listener);
          // Identity-guard the eviction so a stale unsubscribe can't stop a replacement tail.
          if (tracker.listenerCount === 0 && byUdid.get(udid) === tracker) {
            tracker.stop();
            byUdid.delete(udid);
          }
        },
      };
    },
    stopAll(): void {
      stopped = true;
      for (const tracker of byUdid.values()) tracker.stop();
      byUdid.clear();
    },
  };
}

export const foregroundTracker = createForegroundTrackerCache();

/** Read the visibility state, including a launch that has not received its pid yet. */
async function readForegroundVisibility(
  udid: string,
  signal?: AbortSignal,
): Promise<VisibilityState | null> {
  if (signal?.aborted) return null;
  // A long-lived simulator can have more visibility history than a fixed execFile buffer.
  // Keep only the latest parsed state while log show streams its boot-long history.
  return new Promise((resolve) => {
    const child = spawn(
      "xcrun",
      [
        "simctl",
        "spawn",
        udid,
        "log",
        "show",
        "--last",
        "boot",
        "--style",
        "ndjson",
        "--predicate",
        VISIBILITY_PREDICATE,
      ],
      { stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL" },
    );
    let state = NO_VISIBILITY;
    let buffer = "";
    let settled = false;
    const finish = (result: VisibilityState | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, 15_000);
    const consume = (line: string) => {
      const event = parseVisibilityEvent(line);
      if (event) state = applyVisibility(state, event);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        consume(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > LINE_BUFFER_LIMIT) buffer = "";
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      if (buffer) consume(buffer);
      finish(code === 0 ? state : null);
    });
  });
}

/** Recover the latest visible app when neither a live tracker nor AX can identify it. */
export async function frontmostAppFromRecentLogs(
  udid: string,
  signal?: AbortSignal,
): Promise<ForegroundApp | null> {
  return (await readForegroundVisibility(udid, signal))?.visible ?? null;
}

/** The current foreground app: live tracker, AX bridge, then recent SpringBoard history. */
export async function frontmostAppOf(
  udid: string,
  deps: { viaAx?: typeof frontmostAppViaAx; fromLogs?: typeof frontmostAppFromRecentLogs } = {},
): Promise<ForegroundApp | null> {
  const tracked = foregroundTracker.peek(udid);
  if (tracked) return tracked;
  // AX can report a helper such as a ViewService, which the tracker and the history skip too.
  const viaAx = await (deps.viaAx ?? frontmostAppViaAx)(udid);
  return viaAx && isUserFacingBundle(viaAx.bundleId)
    ? viaAx
    : (deps.fromLogs ?? frontmostAppFromRecentLogs)(udid);
}
