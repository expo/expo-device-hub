import { spawn as nodeSpawn } from "child_process";
import { closeSync, mkdirSync, openSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { hasProcessExited } from "../../process-utils";
import { ensureStateDir } from "../../state-paths";
import type { CapabilityDefinition } from "../runtime/capability";
import { assertCapabilityLoaderBuilt } from "../runtime/config";
import { configureCapability } from "../runtime/manager";
import { readLaunchState } from "../runtime/state";
import { buildMicDylib, buildMicHelper, locateMicDylib, locateMicHelper } from "./assets";
import {
  isMicHelperAlive,
  isMicHelperConnectionClosedError,
  isMicHelperShuttingDownError,
  micHelperReplyError,
  isMicHelperSocketDownError,
  micHelperPidFile,
  micHelperSocketFile,
  micShmNameForUdid,
  micStateDir,
  readMicHelperPid,
  sendMicHelperCommand,
  stopMicHelper,
  type MicHelperReply,
  type MicProcessCommandReader,
} from "./helper";

export { micShmNameForUdid } from "./helper";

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
export const MIC_HELPER_REVISION = 2;
/** SIMMIC_EXIT_OWNED in SimMicHelper/main.m: another live helper owns this device's ring or socket. */
const MIC_HELPER_EXIT_OWNED = 3;

// The helper opens its socket after its first source is ready, and a first file can use the
// helper's whole 2000 ms switch deadline. Before that, it can wait about 170 ms to replace an
// abandoned socket.
const HELPER_START_TIMEOUT_MS = 5000;
// A live owner that does not answer in this time cannot be adopted or asked to stop. An owner
// that is starting has the ring before it has the socket, so it gets the time of a new helper.
const OWNER_REPLY_TIMEOUT_MS = HELPER_START_TIMEOUT_MS;
const OWNER_EXIT_TIMEOUT_MS = 3000;
// The process of a helper that exits was gone 4 ms or less after its connections closed. So a
// helper whose process still lives this long after a closed connection is not on its way out.
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: the wait for the PID after a closed connection
const CLOSED_HELPER_EXIT_TIMEOUT_MS = 1000;
const POLL_MS = 50;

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

export function stopExistingMicHelper(udid: string, readCommand?: MicProcessCommandReader): void {
  stopMicHelper(udid, readCommand);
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

/** A helper process that this serve-sim process started. */
export interface StartedMicHelper {
  pid: number;
  /** The file that has the helper's messages. */
  logPath: string;
  /** `undefined` while the process runs. Then its exit status, or `null` when a signal ended it. */
  exitStatus(): number | null | undefined;
  /** Lets serve-sim exit while the helper runs. */
  detach(): void;
  /** Stops this process, and no other. */
  stop(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export function spawnMicHelper(args: SpawnMicHelperArgs): StartedMicHelper {
  const dir = micStateDir();
  ensureStateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = join(dir, `${args.udid.toUpperCase()}.log`);
  const out = openSync(logPath, "a");
  const argv = ["--shm", args.shmName, "--socket", args.socketPath, "--source", args.source];
  if (args.arg) argv.push("--arg", args.arg);
  if (args.loop) argv.push("--loop");
  // The socket path stays as it is. The helper removes an abandoned socket itself, and exits with
  // status 3 when a live helper has it.
  let child: ReturnType<typeof nodeSpawn>;
  try {
    child = nodeSpawn(args.helperBin, argv, { detached: true, stdio: ["ignore", out, out] });
  } finally {
    closeSync(out);
  }
  let exit: number | null | undefined;
  const exited = new Promise<void>((done) => {
    child.once("exit", (code) => {
      exit = code;
      done();
    });
  });
  // A failed spawn also emits `error`. Without a listener, that event stops serve-sim.
  child.once("error", () => {});
  const pid = child.pid;
  if (!pid) throw new Error("failed to spawn mic helper");
  return {
    pid,
    logPath,
    exitStatus: () => exit,
    detach: () => child.unref(),
    async stop() {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (exit !== undefined) return;
        child.kill(signal);
        await Promise.race([exited, delay(1500)]);
      }
    },
  };
}

function writeMicHelperPid(udid: string, pid: number): void {
  const file = micHelperPidFile(udid);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, String(pid));
}

/** True while this state directory records a `mic` capability whose owner lives, or a standalone one. */
function isMicFeedOwned(udid: string): boolean {
  // readLaunchState drops a record when every session that owned it is gone.
  return readLaunchState(udid)?.capabilities.mic !== undefined;
}

export interface EnsureMicHelperResult {
  shmName: string;
  /** PID of a newly spawned helper, or null when a helper that already ran was reused or adopted. */
  spawnedPid: number | null;
  /**
   * Token of the stream selection that this call committed, from the reply to its own `switch`.
   * Only a `stream` source has it. The audio handshake must send it. Do not read it from a later
   * `status`: another client can select the stream between the two.
   */
  streamSelection?: string;
  /** The feed of a reused helper before this call switched it. A failed publication restores it. */
  previousFeed?: ResolvedMicSource;
}

export interface EnsureMicHelperDeps {
  locateHelper?: () => string | null;
  buildHelper?: () => string;
  stopHelper?: (udid: string) => void;
  spawnHelper?: (args: SpawnMicHelperArgs) => StartedMicHelper;
  isAlive?: (udid: string) => boolean;
  readHelperPid?: (udid: string) => number | null;
  /** Records the PID of the helper that serves this device. Only a ready or adopted helper gets one. */
  recordHelperPid?: (udid: string, pid: number) => void;
  sendCommand?: (udid: string, command: object) => Promise<MicHelperReply>;
  /** False when no live session and no standalone enable owns the feed of a running helper. */
  isFeedOwned?: (udid: string) => boolean;
  hasExited?: (pid: number) => boolean;
  /** How long a new helper has to answer `status` with its own PID before enable fails. */
  helperStartTimeoutMs?: number;
  /** How long the live owner of the device has to answer after a new helper exits with status 3. */
  ownerReplyTimeoutMs?: number;
  /** How long that owner has to exit after it accepts a shutdown request. */
  ownerExitTimeoutMs?: number;
  /** How long a helper that closed a connection with no reply has to exit before it counts as live. */
  closedHelperExitTimeoutMs?: number;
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

function switchCommand(source: ResolvedMicSource): object {
  return {
    action: "switch",
    source: source.kind,
    ...(source.arg ? { arg: source.arg } : {}),
    ...(source.loop !== undefined ? { loop: source.loop } : {}),
  };
}

function isCurrentMicHelper(status: MicHelperReply): boolean {
  return status.protocol === MIC_HELPER_PROTOCOL && status.helperRevision === MIC_HELPER_REVISION;
}

function isHelperPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type MicHelperStart = { status: MicHelperReply } | { exitStatus: number | null };

/**
 * Waits until the helper that this call started answers `status`, or until it exits. A reply
 * counts only when its `pid` is the PID of that helper. The socket path is the same for every
 * serve-sim on the Mac, so a live helper that another process started can answer there while
 * the new helper is about to exit with status 3. The socket refuses connections, or is absent
 * for a moment, while the new helper replaces an abandoned one; those errors are retried. So is
 * a connection that closed with no reply: a live owner that exits closes it, and then the new
 * helper gets the socket or has exited. The wait ends at the deadline in every case.
 */
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 1: ready means a reply with the spawned PID
async function waitForStartedMicHelper(
  sendCommand: (udid: string, command: object) => Promise<MicHelperReply>,
  udid: string,
  helper: StartedMicHelper,
  timeoutMs: number,
): Promise<MicHelperStart> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const exitStatus = helper.exitStatus();
    if (exitStatus !== undefined) return { exitStatus };
    let failure: Error;
    try {
      const status = await sendCommand(udid, { action: "status" });
      if (status.pid === helper.pid) return { status };
      failure = new Error(
        isHelperPid(status.pid)
          ? `another mic helper (pid ${status.pid}) answered on the control socket`
          : "the reply on the control socket has no helper pid",
      );
    } catch (error) {
      if (!isMicHelperSocketDownError(error) && !isMicHelperConnectionClosedError(error)) {
        throw error;
      }
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (Date.now() >= deadline) throw failure;
    await delay(POLL_MS);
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

function liveOwnerError(udid: string, ownerPid: unknown, reason: string): Error {
  const named = isHelperPid(ownerPid);
  return new Error(
    `Another mic helper${named ? ` (pid ${ownerPid})` : ""} owns the microphone of ${udid} ` +
      `and could not be replaced: ${reason}. Stop it` +
      (named
        ? ` with \`kill ${ownerPid}\``
        : ` (find it with \`pgrep -fl "serve-sim-mic-helper --shm ${micShmNameForUdid(udid)}"\`)`) +
      ", then retry.",
  );
}

export async function ensureMicHelperWithSource(
  opts: {
    udid: string;
    source: ResolvedMicSource | null;
    forceBuild: boolean;
  },
  deps?: EnsureMicHelperDeps,
): Promise<EnsureMicHelperResult> {
  const { udid } = opts;
  const shmName = micShmNameForUdid(udid);
  const sockPath = micHelperSocketFile(udid);
  const checkAlive = deps?.isAlive ?? ((id: string) => isMicHelperAlive(id));
  const sendCommand = deps?.sendCommand ?? sendMicHelperCommand;
  const stopHelper = deps?.stopHelper ?? stopExistingMicHelper;
  const spawnHelper = deps?.spawnHelper ?? spawnMicHelper;
  const getHelper = deps?.locateHelper ?? locateMicHelper;
  const doBuildHelper = deps?.buildHelper ?? buildMicHelper;
  const readPid = deps?.readHelperPid ?? readMicHelperPid;
  const recordPid = deps?.recordHelperPid ?? writeMicHelperPid;
  const isFeedOwned = deps?.isFeedOwned ?? isMicFeedOwned;
  const hasExited = deps?.hasExited ?? hasProcessExited;
  const helperStartTimeoutMs = deps?.helperStartTimeoutMs ?? HELPER_START_TIMEOUT_MS;
  const ownerReplyTimeoutMs = deps?.ownerReplyTimeoutMs ?? OWNER_REPLY_TIMEOUT_MS;
  const ownerExitTimeoutMs = deps?.ownerExitTimeoutMs ?? OWNER_EXIT_TIMEOUT_MS;
  const closedHelperExitTimeoutMs =
    deps?.closedHelperExitTimeoutMs ?? CLOSED_HELPER_EXIT_TIMEOUT_MS;

  /**
   * True when `error` from a request means that the helper `pid` no longer serves the device:
   * nothing serves the socket, or the connection closed with no reply and the process is gone.
   * A live helper also closes a connection, for example when it has too many clients. Such a
   * helper keeps the ring and the owner lock, so it must not be replaced or reported as gone.
   */
  // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: a closed connection alone is not a gone helper
  const isGoneHelperError = async (error: unknown, pid: number | null): Promise<boolean> => {
    if (isMicHelperSocketDownError(error)) return true;
    const notAnswered =
      isMicHelperConnectionClosedError(error) || isMicHelperShuttingDownError(error);
    if (!notAnswered || pid === null) return false;
    const deadline = Date.now() + closedHelperExitTimeoutMs;
    while (!hasExited(pid)) {
      if (Date.now() >= deadline) return false;
      await delay(POLL_MS);
    }
    return true;
  };

  const switchTo = async (source: ResolvedMicSource): Promise<MicHelperReply> => {
    const reply = await sendCommand(udid, switchCommand(source));
    if (!reply.ok) throw micHelperReplyError(reply, "mic helper rejected switch");
    return reply;
  };
  // The token comes from the reply to this call's own switch: the helper takes it in the same
  // step as the commit, so it is the token of this selection and not of a later one.
  const committedSelection = (source: ResolvedMicSource, reply: MicHelperReply) => {
    if (source.kind !== "stream") return {};
    if (typeof reply.streamSelection !== "string" || reply.streamSelection === "") {
      throw new Error("mic helper did not report the stream selection of its switch");
    }
    return { streamSelection: reply.streamSelection };
  };

  const applyToRunningHelper = async (status: MicHelperReply): Promise<EnsureMicHelperResult> => {
    const current = currentMicFeed(status);
    if (!opts.source) {
      // Session defaults carry no source. They join the feed that a live session or a standalone
      // enable configured. A helper is detached, so it outlives a session that was killed; the
      // feed of such a session must not become the input of the next one.
      // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 5: an abandoned feed is reset to silence
      if (current && (current.kind === "silence" || isFeedOwned(udid))) {
        return { shmName, spawnedPid: null };
      }
      await switchTo({ kind: "silence" });
      return { shmName, spawnedPid: null };
    }
    // Hot-swap source via control socket — no relaunch needed.
    const reply = await switchTo(opts.source);
    let selection: { streamSelection?: string };
    try {
      selection = committedSelection(opts.source, reply);
    } catch (error) {
      // The enable fails after the helper committed the switch, so give the feed back.
      if (current) await switchTo(current).catch(() => {});
      throw error;
    }
    return {
      shmName,
      spawnedPid: null,
      ...selection,
      ...(current && !sameMicSource(current, opts.source) ? { previousFeed: current } : {}),
    };
  };

  /**
   * Applies the request to a helper that already runs: one that this state directory started
   * earlier, or a live owner that another serve-sim started (adoption). Returns null when the
   * helper exited after its `status` reply. The caller then starts a new helper.
   */
  const useRunningHelper = async (
    status: MicHelperReply,
  ): Promise<EnsureMicHelperResult | null> => {
    // The PID file names the helper that answers on the device's socket, and no other process.
    const recordedPid = readPid(udid);
    const helperPid = isHelperPid(status.pid) ? status.pid : recordedPid;
    const unrecordedPid = isHelperPid(status.pid) && recordedPid !== status.pid ? status.pid : null;
    let result: EnsureMicHelperResult;
    try {
      result = await applyToRunningHelper(status);
      // The serve-sim that started this helper can stop it at any time, and default arming can
      // send it no command. So its PID is recorded only after one more reply from that PID.
      // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: an adopted owner must still answer
      if (unrecordedPid !== null) {
        const confirmed = await sendCommand(udid, { action: "status" });
        if (confirmed.pid !== unrecordedPid) return null;
      }
    } catch (error) {
      if (!(await isGoneHelperError(error, helperPid))) throw error;
      return null;
    }
    if (unrecordedPid !== null) recordPid(udid, unrecordedPid);
    return result;
  };

  let source = opts.source;
  let previous: ResolvedMicSource | null = null;
  let helperBin: string | undefined;

  // Build before stopping a running helper so a failed build leaves the working feed intact.
  if (opts.forceBuild) helperBin = doBuildHelper();
  if (checkAlive(udid)) {
    let status: MicHelperReply | null = null;
    try {
      status = await sendCommand(udid, { action: "status" });
    } catch (error) {
      if (!opts.forceBuild && !isMicHelperSocketDownError(error) && checkAlive(udid)) throw error;
    }
    if (status) {
      if (!opts.forceBuild && isCurrentMicHelper(status)) {
        const reused = await useRunningHelper(status);
        if (reused) return reused;
      }
      // A helper from an earlier release writes a ring header the injector rejects or lacks a source
      // this release uses, and a forced build must run the new binary. Replace it, and a helper
      // that exited after its reply. It keeps its feed when that feed has an owner, or when it is
      // only the start of an explicit source.
      if (source || isFeedOwned(udid)) {
        previous = currentMicFeed(status);
        source ??= previous;
      }
    }
  }
  helperBin ??= getHelper() || doBuildHelper();

  // A replacement starts with the old feed, then switches. Starting it with the requested source
  // would lose a working feed when that source fails.
  const startSource = previous ?? source ?? { kind: "silence" };
  const requestedStart = opts.source !== null && sameMicSource(opts.source, startSource);
  const start = async (): Promise<{ helper: StartedMicHelper; outcome: MicHelperStart }> => {
    const helper = spawnHelper({
      udid,
      helperBin: helperBin!,
      shmName,
      socketPath: sockPath,
      source: startSource.kind,
      arg: startSource.arg,
      loop: startSource.loop,
    });
    try {
      return {
        helper,
        outcome: await waitForStartedMicHelper(sendCommand, udid, helper, helperStartTimeoutMs),
      };
    } catch (error) {
      // No PID file names this helper yet, so stop it through its own handle.
      await helper.stop();
      throw new Error(
        `mic helper did not report its source: ${errorText(error)} — see log at ${helper.logPath}`,
      );
    }
  };

  stopHelper(udid);
  let { helper, outcome } = await start();

  // The owner can change between two steps here: it exits, or the helper of another serve-sim
  // takes its place. Each of the two changes gets one more start, so this loop ends.
  // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: adopt a live owner, or stop it and start again
  let startedAfterGoneOwner = false;
  let askedOwnerToStop = false;
  while ("exitStatus" in outcome && outcome.exitStatus === MIC_HELPER_EXIT_OWNED) {
    let owner: MicHelperReply | null = null;
    try {
      owner = await readLiveOwnerStatus(sendCommand, udid, ownerReplyTimeoutMs);
    } catch (error) {
      // An owner that exited after the new helper found it gives the same error as an owner that
      // never opens its socket. One more start tells the two apart.
      if (startedAfterGoneOwner || !isMicHelperSocketDownError(error)) {
        throw liveOwnerError(udid, undefined, `it does not answer (${errorText(error)})`);
      }
    }
    // The owner has the same ring, socket and protocol as a helper that this call would start,
    // and the apps of the device read its ring. A forced build must run the new binary.
    if (owner && !opts.forceBuild && isCurrentMicHelper(owner) && isHelperPid(owner.pid)) {
      const adopted = await useRunningHelper(owner);
      if (adopted) return adopted;
      if (startedAfterGoneOwner) {
        throw new Error(
          `The mic helper (pid ${owner.pid}) of ${udid} exited while serve-sim adopted it. Retry.`,
        );
      }
      owner = null;
    }
    if (owner) {
      // The owner that got `shutdown` is gone, so this one started after it. Two serve-sim
      // processes that each replace the other's helper would never end.
      if (askedOwnerToStop) {
        throw liveOwnerError(udid, owner.pid, "it took the ring after the earlier owner shut down");
      }
      await shutDownLiveOwner(sendCommand, hasExited, udid, owner, ownerExitTimeoutMs);
      askedOwnerToStop = true;
    } else {
      startedAfterGoneOwner = true;
    }
    ({ helper, outcome } = await start());
  }
  if ("exitStatus" in outcome) {
    throw new Error(
      `mic helper exited early (status ${outcome.exitStatus ?? "signal"}) — see log at ${helper.logPath}`,
    );
  }

  // Only a helper that answered with its own PID gets a PID file, so the file never names a
  // helper that failed to start.
  const spawnedPid = helper.pid;
  recordPid(udid, spawnedPid);
  helper.detach();
  const status = outcome.status;

  if (typeof status.initialError === "string") {
    const message = `mic source ${startSource.kind} failed: ${status.initialError}`;
    if (requestedStart) {
      stopSpawnedMicHelper(readPid, stopHelper, udid, spawnedPid);
      throw new Error(message);
    }
    console.error(`${message}; the microphone sends silence`);
  }

  if (!source) return { shmName, spawnedPid };
  // A helper that started with the stream source made its selection before any client could ask
  // for the token. An explicit switch gives a reply with a committed token.
  if (sameMicSource(source, startSource) && source.kind !== "stream") {
    return { shmName, spawnedPid };
  }
  let switched = false;
  try {
    const reply = await switchTo(source);
    switched = true;
    return { shmName, spawnedPid, ...committedSelection(source, reply) };
  } catch (error) {
    // A replacement keeps the old feed and stays running for the sessions that use it. A helper
    // that started with nothing to keep must not stay after a failed enable.
    if (previous === null) stopSpawnedMicHelper(readPid, stopHelper, udid, spawnedPid);
    else if (switched) await switchTo(previous).catch(() => {});
    throw error;
  }
}

async function readLiveOwnerStatus(
  sendCommand: (udid: string, command: object) => Promise<MicHelperReply>,
  udid: string,
  timeoutMs: number,
): Promise<MicHelperReply> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await sendCommand(udid, { action: "status" });
    } catch (error) {
      // An owner that is starting has the ring before it has the socket. An owner that exits
      // closes the connection with no reply; the next request then finds its socket down. A
      // closed connection at the deadline is an owner that lives and does not answer.
      const again = isMicHelperSocketDownError(error) || isMicHelperConnectionClosedError(error);
      if (!again || Date.now() >= deadline) throw error;
      await delay(POLL_MS);
    }
  }
}

/**
 * Asks the live owner to stop, and waits until it is gone. It never gets a signal from here. An
 * owner that exited by itself after its `status` reply is gone too: then nothing serves the
 * socket, or the connection closes with no reply.
 */
// @ref LLP 0026#ios-host-side-helper-lifecycle — rule 3: an owner that is gone at the shutdown request is stopped
async function shutDownLiveOwner(
  sendCommand: (udid: string, command: object) => Promise<MicHelperReply>,
  hasExited: (pid: number) => boolean,
  udid: string,
  owner: MicHelperReply,
  exitTimeoutMs: number,
): Promise<void> {
  let reply: MicHelperReply | null = null;
  // What the error says when the owner still lives at the end of the wait.
  let stillLives = "it did not exit after the shutdown request";
  try {
    reply = await sendCommand(udid, { action: "shutdown" });
  } catch (error) {
    stillLives = `shutdown failed (${errorText(error)})`;
    // An owner that is on its way out gives these two errors. Wait for it as after an accepted
    // request.
    if (!isMicHelperSocketDownError(error) && !isMicHelperConnectionClosedError(error)) {
      throw liveOwnerError(udid, owner.pid, stillLives);
    }
  }
  // An owner that is already stopping refuses the request: wait for it as after an accepted one.
  if (reply && !reply.ok && !isMicHelperShuttingDownError(micHelperReplyError(reply, ""))) {
    throw liveOwnerError(udid, owner.pid, reply.error || "it refused the shutdown request");
  }
  const deadline = Date.now() + exitTimeoutMs;
  for (;;) {
    let gone: boolean;
    if (isHelperPid(owner.pid)) {
      gone = hasExited(owner.pid);
    } else {
      // A helper without `pid` in its replies: it is gone when nothing answers on its socket.
      gone = await sendCommand(udid, { action: "status" }).then(
        () => false,
        (error: unknown) => isMicHelperSocketDownError(error),
      );
    }
    if (gone) return;
    if (Date.now() >= deadline) throw liveOwnerError(udid, owner.pid, stillLives);
    await delay(POLL_MS);
  }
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
  /** Receives the helper state that one enable committed, while the device lock is held. */
  onHelperReady?: (result: EnsureMicHelperResult) => void;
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
  const doSendCommand = deps?.sendCommand ?? sendMicHelperCommand;
  const doEnsureHelper =
    deps?.ensureHelper ??
    ((opts) =>
      ensureMicHelperWithSource(opts, {
        ...deps,
        locateHelper: getHelper,
        buildHelper: doBuildHelper,
        stopHelper: doStopHelper,
        readHelperPid: doReadHelperPid,
        sendCommand: doSendCommand,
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
      const ensured = await doEnsureHelper({ udid, source, forceBuild });
      deps?.onHelperReady?.(ensured);
      const { shmName, spawnedPid, previousFeed } = ensured;
      // A failed publication stops only the helper this enable started. A helper that it reused
      // keeps running for the sessions that use it, and gets its earlier selection back.
      // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 6: a failed publication restores the selection
      let rollback: (() => Promise<void>) | undefined;
      if (spawnedPid !== null) {
        rollback = async () => {
          if (doReadHelperPid(udid) === spawnedPid) doStopHelper(udid);
        };
      } else if (previousFeed) {
        rollback = async () => {
          const reply = await doSendCommand(udid, switchCommand(previousFeed));
          if (!reply.ok) {
            throw new Error(
              `Could not restore the previous mic source ${previousFeed.kind} on ${udid}: ` +
                (reply.error || "the mic helper refused the switch"),
            );
          }
        };
      }
      return {
        dylib,
        env: {
          SIMMIC_SHM_NAME: shmName,
        },
        ...(rollback ? { rollback } : {}),
      };
    },
  };
}

export const micCapability: CapabilityDefinition = createMicCapability();

export interface EnableMicOptions {
  source: ResolvedMicSource;
  /** Rebuild the dylib and the helper, and replace a helper that runs. */
  forceBuild?: boolean;
  /** `null` records an enable that outlives the command. The default is this process. */
  ownerPid?: number | null;
}

/**
 * Enables the mic with `source` and returns what that enable committed, with the stream
 * selection token of a `stream` source. The helper change and the launch-state publication are
 * one transaction under the device lock, so the result is the state that this call made. Apps are
 * never restarted.
 */
export async function enableMic(
  udid: string,
  { source, forceBuild = false, ownerPid }: EnableMicOptions,
  deps?: MicRuntimeDeps,
): Promise<EnsureMicHelperResult> {
  let committed: EnsureMicHelperResult | undefined;
  const definition = createMicCapability({
    ...deps,
    onHelperReady: (result) => {
      committed = result;
      deps?.onHelperReady?.(result);
    },
  });
  await configureCapability(udid, definition, {
    enabled: true,
    relaunch: false,
    ...(ownerPid === undefined ? {} : { ownerPid }),
    options: {
      kind: source.kind,
      ...(source.arg !== undefined ? { arg: source.arg } : {}),
      ...(source.loop !== undefined ? { loop: source.loop ? "1" : "0" } : {}),
      ...(forceBuild ? { forceBuild: "1" } : {}),
    },
  });
  if (!committed) throw new Error(`The mic helper on ${udid} was not prepared.`);
  return committed;
}
