import { execFileSync, spawn as nodeSpawn } from "child_process";
import { createHash } from "crypto";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import type { CapabilityDefinition } from "./capabilities";
import {
  isMicHelperAlive,
  micHelperPidFile,
  micHelperSocketFile,
  micStateDir,
  readMicHelperPid,
  sendMicHelperCommand,
  stopMicHelper,
  type MicProcessNameReader,
} from "./mic-helper";
import { hasProcessExited } from "./process-utils";
import { dirnameOf, sleepSync } from "./runtime";

const __dirname = dirnameOf(import.meta.url);

export type MicSourceKind = "silence" | "file" | "stream";

export interface ResolvedMicSource {
  kind: MicSourceKind;
  arg?: string;
  loop?: boolean;
}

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
  const candidates = [
    join(__dirname, "..", "dist", "simmic", "libSimMicInjector.dylib"),
    join(__dirname, "simmic", "libSimMicInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicDylib(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimMicInjector", "build.sh");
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
  const candidates = [
    join(__dirname, "..", "dist", "simmic", "serve-sim-mic-helper"),
    join(__dirname, "simmic", "serve-sim-mic-helper"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicHelper(): string {
  const buildScript = join(__dirname, "..", "Sources", "SimMicHelper", "build.sh");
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
  const short = createHash("sha1").update(udid).digest("hex").slice(0, 8);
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

function spawnMicHelper(args: {
  udid: string;
  helperBin: string;
  shmName: string;
  socketPath: string;
  source: MicSourceKind;
  arg?: string;
  loop?: boolean;
}): number {
  const dir = micStateDir();
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, `${args.udid}.log`);
  const out = openSync(logPath, "a");
  const argv = ["--shm", args.shmName, "--socket", args.socketPath, "--source", args.source];
  if (args.arg) argv.push("--arg", args.arg);
  if (args.loop) argv.push("--loop");
  const child = nodeSpawn(args.helperBin, argv, {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  closeSync(out);
  if (!child.pid) throw new Error("failed to spawn mic helper");
  writeFileSync(micHelperPidFile(args.udid), String(child.pid));
  // Wait briefly until the helper has populated the shm header AND the
  // control socket is listening (proves it's healthy and ready for switch).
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

export async function ensureMicHelperWithSource(
  opts: {
    udid: string;
    source: ResolvedMicSource | null;
    forceBuild: boolean;
  },
  deps?: {
    locateHelper?: () => string | null;
    buildHelper?: () => string;
    stopHelper?: (udid: string) => void;
    spawnHelper?: typeof spawnMicHelper;
    isAlive?: (udid: string) => boolean;
    sendCommand?: typeof sendMicHelperCommand;
  },
): Promise<EnsureMicHelperResult> {
  const shmName = micShmNameForUdid(opts.udid);
  const sockPath = micHelperSocketFile(opts.udid);
  const checkAlive = deps?.isAlive ?? isMicHelperAlive;
  const sendCommand = deps?.sendCommand ?? sendMicHelperCommand;
  const stopHelper = deps?.stopHelper ?? stopExistingMicHelper;
  const spawnHelper = deps?.spawnHelper ?? spawnMicHelper;
  const getHelper = deps?.locateHelper ?? locateMicHelper;
  const doBuildHelper = deps?.buildHelper ?? buildMicHelper;

  if (!opts.forceBuild && checkAlive(opts.udid)) {
    let source = opts.source;
    // Enabling without a source joins whichever feed another session already configured.
    if (!source) {
      const status = await sendCommand(opts.udid, { action: "status" });
      if (status.source) return { shmName, spawnedPid: null };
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

  // Build before stopping a running helper so a failed build leaves the working feed intact.
  const helper = (!opts.forceBuild && getHelper()) || doBuildHelper();
  let source = opts.source;
  if (!source && checkAlive(opts.udid)) {
    try {
      const status = await sendCommand(opts.udid, { action: "status" });
      if (status.source && ALLOWED_MIC_SOURCES.has(status.source)) {
        source = {
          kind: status.source as MicSourceKind,
          ...(typeof status.arg === "string" && status.source === "file"
            ? { arg: status.arg }
            : {}),
          ...(status.source === "file" && typeof status.loop === "boolean"
            ? { loop: status.loop }
            : {}),
        };
      }
    } catch {}
  }
  stopHelper(opts.udid);
  const resolvedSource = source ?? { kind: "silence" };
  const spawnedPid = spawnHelper({
    udid: opts.udid,
    helperBin: helper,
    shmName,
    socketPath: sockPath,
    source: resolvedSource.kind,
    arg: resolvedSource.arg,
    loop: resolvedSource.loop,
  });
  return { shmName, spawnedPid };
}

export function createMicCapability(deps?: {
  locateDylib?: () => string | null;
  locateHelper?: () => string | null;
  buildDylib?: () => string;
  buildHelper?: () => string;
  ensureHelper?: (opts: {
    udid: string;
    source: ResolvedMicSource | null;
    forceBuild: boolean;
  }) => Promise<EnsureMicHelperResult>;
  stopHelper?: (udid: string) => void;
  readHelperPid?: (udid: string) => number | null;
}): CapabilityDefinition {
  const getDylib = deps?.locateDylib ?? locateMicDylib;
  const getHelper = deps?.locateHelper ?? locateMicHelper;
  const doBuildDylib = deps?.buildDylib ?? buildMicDylib;
  const doBuildHelper = deps?.buildHelper ?? buildMicHelper;
  const doStopHelper = deps?.stopHelper ?? stopExistingMicHelper;
  const doReadHelperPid = deps?.readHelperPid ?? readMicHelperPid;
  const doEnsureHelper =
    deps?.ensureHelper ??
    ((opts) =>
      ensureMicHelperWithSource(opts, {
        locateHelper: getHelper,
        buildHelper: doBuildHelper,
        stopHelper: doStopHelper,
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
      if (!kind && !(getHelper() && getDylib())) return null;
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
