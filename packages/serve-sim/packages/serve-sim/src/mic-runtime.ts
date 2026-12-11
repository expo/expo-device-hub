import { execFileSync, spawn as nodeSpawn } from "child_process";
import { createHash } from "crypto";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import type { CapabilityDefinition } from "./capabilities";
import { capabilityAssetBaseDir } from "./capabilities/runtime/assets";
import { assertCapabilityLoaderBuilt } from "./capabilities/runtime/config";
import {
  isMicHelperAlive,
  micHelperPidFile,
  micHelperSocketFile,
  micStateDir,
  readMicHelperPid,
  sendMicHelperCommand,
  stopMicHelper,
  type MicHelperReply,
  type MicProcessNameReader,
} from "./mic-helper";
import { hasProcessExited, sleepSync } from "./process-utils";
import { ensureStateDir } from "./state-paths";

export type MicSourceKind = "silence" | "file" | "stream";

export interface ResolvedMicSource {
  kind: MicSourceKind;
  arg?: string;
  loop?: boolean;
}

/** The shm ring version, SIMMIC_RING_VERSION in ServeSimMicRing.h. The helper reports it as `protocol`. */
export const MIC_HELPER_PROTOCOL = 2;
/**
 * SIMMIC_HELPER_REVISION in SimMicHelper/main.m, reported as `helperRevision`. Increase both
 * when the helper's control protocol or its set of sources changes, so a running helper from an
 * earlier release is replaced instead of reused.
 */
export const MIC_HELPER_REVISION = 1;

const ALLOWED_MIC_SOURCES = new Set<string>(["silence", "file", "stream"]);

function parseMicSourceKind(value: string): MicSourceKind {
  if (ALLOWED_MIC_SOURCES.has(value)) return value as MicSourceKind;
  throw new Error(
    `Unsupported mic source "${value}". Allowed sources: silence, file, stream (host microphone passthrough is not supported).`,
  );
}

function parseMicLoopOption(value: string): boolean {
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(`Invalid mic loop option "${value}". Expected "1", "true", "0", or "false".`);
}

export function locateMicDylib(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simmic", "libSimMicInjector.dylib"),
    join(baseDir, "simmic", "libSimMicInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicDylib(): string {
  const buildScript = join(capabilityAssetBaseDir(), "..", "Sources", "SimMicInjector", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimMicInjector source not found — this build of serve-sim does not " +
        "include microphone support sources. Reinstall from a recent release.",
    );
  }
  console.error("[serve-sim] building libSimMicInjector.dylib (one-time)…");
  // Route build script stdout to stderr so `--quiet` CLI commands keep stdout pure JSON.
  execFileSync("bash", [buildScript], { stdio: ["ignore", 2, 2] });
  const out = locateMicDylib();
  if (!out) throw new Error("Build succeeded but mic dylib not found.");
  return out;
}

export function locateMicHelper(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simmic", "serve-sim-mic-helper"),
    join(baseDir, "simmic", "serve-sim-mic-helper"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicHelper(): string {
  const buildScript = join(capabilityAssetBaseDir(), "..", "Sources", "SimMicHelper", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimMicHelper source not found — microphone support requires building " +
        "from a checkout that includes Sources/SimMicHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-mic-helper (one-time)…");
  execFileSync("bash", [buildScript], { stdio: ["ignore", 2, 2] });
  const out = locateMicHelper();
  if (!out) throw new Error("Build succeeded but mic helper binary not found.");
  return out;
}

export function micShmNameForUdid(udid: string): string {
  // POSIX shm names on macOS have a 31-char limit. Hash the UDID short.
  const normalized = udid.toUpperCase();
  const short = createHash("sha1").update(normalized).digest("hex").slice(0, 8);
  return `/serve-sim-mic-${short}`;
}

export function stopExistingMicHelper(udid: string, readName?: MicProcessNameReader): void {
  stopMicHelper(udid, readName);
}

/**
 * Stops the mic helper while a session releases or shuts down the device. A helper that
 * does not exit is logged, not thrown, so the rest of cleanup still runs.
 */
export function stopMicHelperDuringShutdown(udid: string): void {
  try {
    stopExistingMicHelper(udid);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

interface SpawnMicHelperArgs {
  udid: string;
  helperBin: string;
  shmName: string;
  socketPath: string;
  source: MicSourceKind;
  arg?: string;
  loop?: boolean;
}

function spawnMicHelper(args: SpawnMicHelperArgs): number {
  const dir = micStateDir();
  ensureStateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = join(dir, `${args.udid.toUpperCase()}.log`);
  const out = openSync(logPath, "a");
  const argv = ["--shm", args.shmName, "--socket", args.socketPath, "--source", args.source];
  if (args.arg) argv.push("--arg", args.arg);
  if (args.loop) argv.push("--loop");
  // Remove any stale socket left by an unclean exit so the wait loop below observes the new bind().
  try {
    rmSync(args.socketPath, { force: true });
  } catch {}
  const child = nodeSpawn(args.helperBin, argv, {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  closeSync(out);
  if (!child.pid) throw new Error("failed to spawn mic helper");
  writeFileSync(micHelperPidFile(args.udid), String(child.pid));
  // Wait briefly until the helper has populated the shm header AND bound its
  // control socket (the caller confirms readiness with a status probe).
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (hasProcessExited(child.pid)) {
      throw new Error(`mic helper exited early — see log at ${logPath}`);
    }
    if (existsSync(args.socketPath)) return child.pid;
    sleepSync(50);
  }
  // Keep the socket error: it names the log.
  try {
    stopExistingMicHelper(args.udid);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
  throw new Error(`mic helper did not open its control socket within 3s — see log at ${logPath}`);
}

export interface EnsureMicHelperResult {
  shmName: string;
  /** PID of a newly spawned helper, or null when an already-running helper was reused. */
  spawnedPid: number | null;
}

export interface EnsureMicHelperDeps {
  locateHelper?: () => string | null;
  buildHelper?: () => string;
  stopHelper?: (udid: string) => void;
  spawnHelper?: (args: SpawnMicHelperArgs) => number;
  isAlive?: (udid: string) => boolean;
  readHelperPid?: (udid: string) => number | null;
  sendCommand?: (udid: string, command: object) => Promise<MicHelperReply>;
  /** How long a new helper may refuse status connections before enable fails. */
  helperStartTimeoutMs?: number;
}

function currentMicFeed(status: MicHelperReply): ResolvedMicSource | null {
  const kind = status.source;
  if (!kind || !ALLOWED_MIC_SOURCES.has(kind)) return null;
  return {
    kind: kind as MicSourceKind,
    ...(kind === "file" && typeof status.arg === "string" ? { arg: status.arg } : {}),
    ...(kind === "file" && typeof status.loop === "boolean" ? { loop: status.loop } : {}),
  };
}

function sameMicSource(a: ResolvedMicSource, b: ResolvedMicSource): boolean {
  return a.kind === b.kind && a.arg === b.arg && (a.loop ?? false) === (b.loop ?? false);
}

/**
 * The helper creates its socket file with bind() and accepts connections only after listen(), so a
 * read in between is refused. Retry only that refusal: a timeout or a bad reply fails at once.
 */
function isDeadHelperSocketError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ECONNREFUSED" || code === "ENOENT" || code === "ENOTSOCK";
}

async function readNewMicHelperStatus(
  sendCommand: (udid: string, command: object) => Promise<MicHelperReply>,
  udid: string,
  timeoutMs: number,
): Promise<MicHelperReply> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await sendCommand(udid, { action: "status" });
    } catch (error) {
      const refused = (error as { code?: unknown } | null)?.code === "ECONNREFUSED";
      if (!refused || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function stopSpawnedMicHelper(
  readPid: (udid: string) => number | null,
  stopHelper: (udid: string) => void,
  udid: string,
  pid: number,
): void {
  if (readPid(udid) === pid) stopHelper(udid);
}

export async function ensureMicHelperWithSource(
  opts: {
    udid: string;
    source: ResolvedMicSource | null;
    forceBuild: boolean;
  },
  deps?: EnsureMicHelperDeps,
): Promise<EnsureMicHelperResult> {
  const shmName = micShmNameForUdid(opts.udid);
  const sockPath = micHelperSocketFile(opts.udid);
  const checkAlive = deps?.isAlive ?? isMicHelperAlive;
  const sendCommand = deps?.sendCommand ?? sendMicHelperCommand;
  const stopHelper = deps?.stopHelper ?? stopExistingMicHelper;
  const spawnHelper = deps?.spawnHelper ?? spawnMicHelper;
  const getHelper = deps?.locateHelper ?? locateMicHelper;
  const doBuildHelper = deps?.buildHelper ?? buildMicHelper;
  const readPid = deps?.readHelperPid ?? readMicHelperPid;
  const helperStartTimeoutMs = deps?.helperStartTimeoutMs ?? 3000;

  let source = opts.source;
  let previous: ResolvedMicSource | null = null;
  let helperBin: string;

  if (opts.forceBuild) {
    // Build before stopping a running helper so a failed build leaves the working feed intact.
    helperBin = doBuildHelper();
    if (checkAlive(opts.udid)) {
      try {
        const status = await sendCommand(opts.udid, { action: "status" });
        previous = currentMicFeed(status);
        source ??= previous;
      } catch {}
    }
  } else {
    if (checkAlive(opts.udid)) {
      let status: MicHelperReply | null = null;
      try {
        status = await sendCommand(opts.udid, { action: "status" });
      } catch (error) {
        if (!isDeadHelperSocketError(error) && checkAlive(opts.udid)) throw error;
      }
      if (status) {
        const current = currentMicFeed(status);
        if (
          status.protocol === MIC_HELPER_PROTOCOL &&
          status.helperRevision === MIC_HELPER_REVISION
        ) {
          // Enabling without a source joins whichever feed another session already configured.
          if (!source) {
            if (current) return { shmName, spawnedPid: null };
            source = { kind: "silence" };
          }
          // Hot-swap source via control socket — no relaunch needed.
          const reply = await sendCommand(opts.udid, {
            action: "switch",
            source: source.kind,
            ...(source.arg ? { arg: source.arg } : {}),
            ...(source.loop !== undefined ? { loop: source.loop } : {}),
          });
          if (!reply.ok) throw new Error(reply.error || "mic helper rejected switch");
          return { shmName, spawnedPid: null };
        }
        // A helper from an earlier release writes a ring header the injector rejects or lacks a source
        // this release uses. Replace it, keeping its feed.
        previous = current;
        source ??= previous;
      }
    }
    // Build before stopping a running helper so a failed build leaves the working feed intact.
    helperBin = getHelper() || doBuildHelper();
  }

  // A replacement starts with the old feed, then switches. Starting it with the requested source
  // would lose a working feed when that source fails.
  const startSource = previous ?? source ?? { kind: "silence" };
  const requestedStart = opts.source !== null && sameMicSource(opts.source, startSource);

  stopHelper(opts.udid);
  const spawnedPid = spawnHelper({
    udid: opts.udid,
    helperBin,
    shmName,
    socketPath: sockPath,
    source: startSource.kind,
    arg: startSource.arg,
    loop: startSource.loop,
  });

  let status: MicHelperReply;
  try {
    status = await readNewMicHelperStatus(sendCommand, opts.udid, helperStartTimeoutMs);
  } catch (error) {
    stopSpawnedMicHelper(readPid, stopHelper, opts.udid, spawnedPid);
    throw new Error(
      `mic helper did not report its source: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (typeof status.initialError === "string") {
    const message = `mic source ${startSource.kind} failed: ${status.initialError}`;
    if (requestedStart) {
      stopSpawnedMicHelper(readPid, stopHelper, opts.udid, spawnedPid);
      throw new Error(message);
    }
    console.error(`${message}; the microphone sends silence`);
  }

  if (source && !sameMicSource(source, startSource)) {
    const reply = await sendCommand(opts.udid, {
      action: "switch",
      source: source.kind,
      ...(source.arg ? { arg: source.arg } : {}),
      ...(source.loop !== undefined ? { loop: source.loop } : {}),
    });
    // The replacement keeps the old feed and stays running for the sessions that use it.
    if (!reply.ok) throw new Error(reply.error || "mic helper rejected switch");
  }

  return { shmName, spawnedPid };
}

export interface MicRuntimeDeps extends EnsureMicHelperDeps {
  locateDylib?: () => string | null;
  buildDylib?: () => string;
  assertLoaderBuilt?: (udid: string) => void;
  ensureHelper?: (opts: {
    udid: string;
    source: ResolvedMicSource | null;
    forceBuild: boolean;
  }) => Promise<EnsureMicHelperResult>;
}

export function createMicCapability(deps?: MicRuntimeDeps): CapabilityDefinition {
  const getDylib = deps?.locateDylib ?? locateMicDylib;
  const getHelper = deps?.locateHelper ?? locateMicHelper;
  const doBuildDylib = deps?.buildDylib ?? buildMicDylib;
  const doBuildHelper = deps?.buildHelper ?? buildMicHelper;
  const doAssertLoaderBuilt =
    deps?.assertLoaderBuilt ?? ((udid) => assertCapabilityLoaderBuilt(udid));
  const doStopHelper = deps?.stopHelper ?? stopExistingMicHelper;
  const doReadHelperPid = deps?.readHelperPid ?? readMicHelperPid;
  const doEnsureHelper =
    deps?.ensureHelper ??
    ((opts) =>
      ensureMicHelperWithSource(opts, {
        locateHelper: getHelper,
        buildHelper: doBuildHelper,
        stopHelper: doStopHelper,
        spawnHelper: deps?.spawnHelper,
        isAlive: deps?.isAlive,
        readHelperPid: doReadHelperPid,
        sendCommand: deps?.sendCommand,
        helperStartTimeoutMs: deps?.helperStartTimeoutMs,
      }));

  // @ref LLP 0007#startup-capabilities — SimMicInjector hooks CoreAudio at startup so apps see the mic before audio init.
  // Armed by default at session start (never building on startup) so apps launched in a session never need a restart.
  return {
    name: "mic",
    defaultEnabled: true,
    scope: "userApps",
    loadPhase: "startup",
    loadDelayMs: 0,
    defaultNeverBuilds: true,
    prebuiltDylib: getDylib,
    async setEnabled({ udid, options, enabled }) {
      if (!enabled) {
        doStopHelper(udid);
        return null;
      }
      const kind = options.kind !== undefined ? parseMicSourceKind(options.kind) : undefined;
      const forceBuild = options.forceBuild === "1";
      // Session defaults carry no source. They never build, so a build without mic artifacts starts without a mic.
      if (!kind && !forceBuild && !(getHelper() && getDylib())) return null;
      const loop = options.loop !== undefined ? parseMicLoopOption(options.loop) : undefined;
      let arg: string | undefined;
      if (kind === "file") {
        if (!options.arg?.trim()) {
          throw new Error('Mic source "file" requires a file path.');
        }
        arg = resolve(options.arg);
      } else if (kind && options.arg !== undefined) {
        throw new Error(`Mic source "${kind}" does not accept a file argument.`);
      }
      // Publication needs the loader. Check it before a helper starts, so a failed enable leaves none running.
      doAssertLoaderBuilt(udid);
      const dylib = (forceBuild ? null : getDylib()) ?? doBuildDylib();
      const source: ResolvedMicSource | null = kind
        ? {
            kind,
            ...(arg ? { arg } : {}),
            ...(loop !== undefined ? { loop } : {}),
          }
        : null;
      const { shmName, spawnedPid } = await doEnsureHelper({ udid, source, forceBuild });
      return {
        dylib,
        env: {
          SIMMIC_SHM_NAME: shmName,
        },
        // A failed publication stops only the helper this enable started, never a feed it reused.
        ...(spawnedPid === null
          ? {}
          : {
              async rollback() {
                if (doReadHelperPid(udid) === spawnedPid) doStopHelper(udid);
              },
            }),
      };
    },
  };
}

export const micCapability: CapabilityDefinition = createMicCapability();
