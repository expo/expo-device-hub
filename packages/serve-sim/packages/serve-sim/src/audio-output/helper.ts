import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { PcmChunkReader } from "./frames";

export type AudioTapFailureCode =
  | "permission-required"
  | "device-not-found"
  | "tap-failed"
  | "usage"
  | "spawn-failed"
  | "exited";

export type AudioTapEvent =
  | { event: "ready" }
  | { event: "processes"; names: string[] }
  | { event: "error"; code: string; message: string };

export type AudioTapExit = {
  /** Null after a stop that serve-sim asked for, or a clean exit. */
  failure: { code: AudioTapFailureCode; message: string } | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

const MAX_STDERR_LINE = 16 * 1024;

/** Null for a line that is not a known helper event. Unknown events are ignored. */
export function parseAudioTapEvent(line: string): AudioTapEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.event === "ready") return { event: "ready" };
  if (record.event === "processes" && Array.isArray(record.names)) {
    return {
      event: "processes",
      names: record.names.filter((name): name is string => typeof name === "string").slice(0, 64),
    };
  }
  if (record.event === "error" && typeof record.code === "string") {
    return {
      event: "error",
      code: record.code.slice(0, 64),
      message: typeof record.message === "string" ? record.message.slice(0, 512) : "",
    };
  }
  return null;
}

const KNOWN_ERROR_CODES = new Set<AudioTapFailureCode>([
  "usage",
  "permission-required",
  "device-not-found",
  "tap-failed",
]);

function failureForExit(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): AudioTapFailureCode | null {
  switch (exitCode) {
    case 0:
      return null;
    case 2:
      return "usage";
    case 3:
      return "permission-required";
    case 4:
      return "device-not-found";
    case 5:
      return "tap-failed";
    default:
      return exitCode === null && signal === null ? null : "exited";
  }
}

export type AudioTapProcessOptions = {
  command: string;
  args: string[];
  onChunks: (chunks: Buffer[]) => void;
  onEvent?: (event: AudioTapEvent) => void;
  onExit: (exit: AudioTapExit) => void;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** SIGKILL after this long when SIGTERM does not stop the helper. */
  stopTimeoutMs?: number;
};

/** Helpers in their own process group miss a terminal's SIGINT, so serve-sim's exit stops them. */
const liveHelpers = new Set<ChildProcess>();
let exitHookInstalled = false;

function trackHelper(child: ChildProcess): void {
  liveHelpers.add(child);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const helper of liveHelpers) {
      try {
        if (helper.pid !== undefined) process.kill(-helper.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  });
}

/** One run of the audio tap helper. Reports exactly one exit. */
export class AudioTapProcess {
  private child?: ChildProcess;
  private readonly reader = new PcmChunkReader();
  private lastError?: { code: string; message: string };
  private stopRequested = false;
  private reported = false;
  private exited?: Promise<void>;
  private pipeTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: AudioTapProcessOptions) {}

  get droppedChunks(): number {
    return this.reader.droppedChunks;
  }

  start(): void {
    if (this.child) throw new Error("Audio tap helper already started");
    if (this.reported) return;
    if (this.stopRequested) {
      // Stopped before it started: never spawn a helper that nobody would stop.
      this.reported = true;
      this.exited = Promise.resolve();
      this.options.onExit({ failure: null, exitCode: null, signal: null });
      return;
    }
    const spawn = this.options.spawn ?? nodeSpawn;
    let child: ChildProcess;
    try {
      child = spawn(this.options.command, this.options.args, {
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so a stop also reaches a launcher's children.
        detached: true,
      });
    } catch (error) {
      this.reported = true;
      this.exited = Promise.resolve();
      this.options.onExit({
        failure: { code: "spawn-failed", message: String(error) },
        exitCode: null,
        signal: null,
      });
      return;
    }
    this.child = child;
    trackHelper(child);
    let resolveExited!: () => void;
    this.exited = new Promise((resolve) => (resolveExited = resolve));
    const report = (exit: AudioTapExit) => {
      if (this.reported) return;
      this.reported = true;
      liveHelpers.delete(child);
      resolveExited();
      this.options.onExit(exit);
    };
    // A pipe error must not throw out of the stream. The exit still arrives.
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (data: Buffer) => {
      this.reader.write(data);
      const chunks = this.reader.drain();
      if (chunks.length) this.options.onChunks(chunks);
    });
    let pending = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => {
      pending += text;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        this.handleLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > MAX_STDERR_LINE) pending = "";
    });
    child.stderr?.on("end", () => {
      if (pending) this.handleLine(pending);
      pending = "";
    });
    child.once("error", (error) => {
      report({
        failure: this.stopRequested ? null : { code: "spawn-failed", message: error.message },
        exitCode: null,
        signal: null,
      });
    });
    child.once("exit", () => {
      // A requested stop owns the escalation: its timeout sends SIGKILL to the whole group.
      if (this.stopRequested) return;
      // "close" waits for the pipes, which a leftover child of the helper can hold open.
      this.pipeTimer = setTimeout(() => {
        this.signal(child, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1_000);
      this.pipeTimer.unref?.();
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(this.pipeTimer);
      // Destroyed pipes skip "end", so read a last line without a newline here too.
      if (pending) this.handleLine(pending);
      pending = "";
      if (this.stopRequested) {
        report({ failure: null, exitCode, signal });
        return;
      }
      const fromExit = failureForExit(exitCode, signal);
      const fromEvent =
        this.lastError && KNOWN_ERROR_CODES.has(this.lastError.code as AudioTapFailureCode)
          ? (this.lastError.code as AudioTapFailureCode)
          : null;
      // An unrequested exit is a failure even with code 0: capture stopped while peers listen.
      const code = fromEvent ?? fromExit ?? "exited";
      report({
        failure: {
          code,
          message:
            this.lastError?.message ||
            `helper exited (code ${exitCode}, signal ${signal ?? "none"})`,
        },
        exitCode,
        signal,
      });
    });
  }

  private handleLine(line: string): void {
    const event = parseAudioTapEvent(line.trim());
    if (!event) return;
    if (event.event === "error") this.lastError = { code: event.code, message: event.message };
    this.options.onEvent?.(event);
  }

  /** SIGTERM, wait, then SIGKILL. Resolves after the helper exited. */
  async stop(): Promise<void> {
    this.stopRequested = true;
    const child = this.child;
    if (!child || !this.exited) return;
    clearTimeout(this.pipeTimer);
    // Also after the leader exited: the rest of its group may still hold the pipes.
    if (!this.reported) this.signal(child, "SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      this.exited.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.options.stopTimeoutMs ?? 3_000);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.signal(child, "SIGKILL");
      // A process outside the group may still hold the pipes, and "close" waits for them.
      child.stdout?.destroy();
      child.stderr?.destroy();
      await this.exited;
    }
  }

  private signal(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (child.pid !== undefined) {
        process.kill(-child.pid, signal);
        return;
      }
    } catch {
      // The group is gone or was never created; signal the child itself.
    }
    child.kill(signal);
  }
}
