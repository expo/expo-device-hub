import { tmpdir } from "os";
import { join } from "path";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
  renameSync,
  readFileSync,
  unlinkSync,
} from "fs";
import type { StreamSettings } from "./stream-settings";
import { ownerIsGone, readLaunchState } from "./launch-state";
import { LOCK_POLL_MS, withLaunchStateLockSync } from "./launch-state-lock";
export type {
  HttpStreamCodec,
  StreamSettings,
  WebRtcIceServer,
  WebRtcStreamCodec,
} from "./stream-settings";

/** Directory where serve-sim stores runtime state. Override with `SERVE_SIM_STATE_DIR`. */
export function stateDir(): string {
  return process.env.SERVE_SIM_STATE_DIR || join(tmpdir(), "serve-sim");
}

/** @ref LLP 0003#authentication — the default directory keeps local session state private. */
export function ensureStateDir(): string {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.env.SERVE_SIM_STATE_DIR) return dir;

  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (info.uid !== process.getuid?.())
      throw new Error(`The default serve-sim state directory must be owned by this user: ${dir}`);
    if ((info.mode & 0o077) !== 0) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  return dir;
}

export function stateFileForDevice(udid: string): string {
  return join(stateDir(), `server-${udid}.json`);
}

/** Written only when a helper's recording fails during shutdown. */
export function recordingShutdownFailureFile(pid: number): string {
  return join(stateDir(), `recording-shutdown-failed-${pid}.json`);
}

/** Runtime record for a device streamed in-process by a preview server. */
export interface ServeSimDeviceState {
  pid: number;
  port: number;
  device: string;
  url: string;
  streamUrl: string;
  wsUrl: string;
  /** This helper confirms accepted input sockets before screen dimensions are known. */
  inputAdmission?: true;
  /** This helper accepts paste requests on the input socket; older ones only take keys. */
  inputPaste?: true;
  /** This helper acknowledges Copy's input barrier by request ID. Copy waits on an older one until it times out. */
  inputCopy?: true;
  streamSettings?: StreamSettings;
  /** Present under `--require-token` or on a loopback host, so local subcommands can reach gated routes. */
  token?: string;
}

/** `--quiet` startup payload. Carries the session token only when the gate is on. */
export function previewStartupPayload(
  states: ServeSimDeviceState[],
  token?: string,
): Record<string, unknown> {
  const view = (s: ServeSimDeviceState) => ({
    url: s.url,
    streamUrl: s.streamUrl,
    wsUrl: s.wsUrl,
    port: s.port,
    device: s.device,
  });
  const base = states.length === 1 ? view(states[0]!) : { devices: states.map(view) };
  return token ? { ...base, token } : base;
}

/**
 * Build the state for a device served in-process. There's no separate helper
 * port — the URLs point at the preview server's own same-origin
 * `{base}/helper/<device>/…` routes, which simMiddleware serves from a
 * NativeCapture/NativeHid DeviceSession.
 */
export function inProcessServeSimState(
  udid: string,
  port: number,
  base = "/",
  host = "127.0.0.1",
  streamSettings?: StreamSettings,
): ServeSimDeviceState {
  const h = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  // Normalize to a leading-slash, no-trailing-slash prefix so a base without a
  // leading slash (e.g. "foo") still yields well-formed `…:port/foo/helper/…`.
  const trimmed = base.replace(/^\/+/, "").replace(/\/+$/, "");
  const prefix = trimmed === "" ? "" : `/${trimmed}`;
  return {
    pid: process.pid,
    port,
    device: udid,
    url: `http://${h}:${port}`,
    streamUrl: `http://${h}:${port}${prefix}/helper/${udid}/stream.mjpeg`,
    wsUrl: `ws://${h}:${port}${prefix}/helper/${udid}/ws`,
    inputAdmission: true,
    inputPaste: true,
    inputCopy: true,
    ...(streamSettings ? { streamSettings } : {}),
  };
}

/** The URL a device's routes live under: the origin, plus the mount prefix of an embedded server. */
export function serverBaseUrl(
  state: Pick<ServeSimDeviceState, "url" | "streamUrl" | "device">,
): string {
  const stream = new URL(state.streamUrl);
  const helperPath = `/helper/${state.device}/stream.mjpeg`;
  if (!stream.pathname.endsWith(helperPath)) return state.url;
  return `${stream.origin}${stream.pathname.slice(0, -helperPath.length)}`;
}

/** Persist a device's state so other processes / the grid can enumerate it.
 *  Writes atomically (temp file + rename) so a concurrent reader never observes
 *  a truncated or partially-written file. */
export function writeServeSimState(state: ServeSimDeviceState): void {
  // One poll reclaims stale locks without waiting on another process's native work.
  withLaunchStateLockSync(
    state.device,
    () => {
      const owner = readLaunchState(state.device)?.exclusivePid;
      if (owner !== undefined && (!Number.isInteger(owner) || owner <= 1))
        throw new Error(`Cannot read ownership for Simulator ${state.device}.`);
      if (owner !== undefined && owner !== state.pid && !ownerIsGone(owner))
        throw new Error(`Cannot publish Simulator ${state.device}: another session still owns it.`);
      const file = stateFileForDevice(state.device);
      const tmp = `${file}.${process.pid}.tmp`;
      // Holds TURN credentials and, when gated, the session token.
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    },
    LOCK_POLL_MS,
  );
}

export function clearServeSimState(udid: string, ownerPid: number): void {
  const file = stateFileForDevice(udid);
  let state: ServeSimDeviceState;
  try {
    state = JSON.parse(readFileSync(file, "utf-8")) as ServeSimDeviceState;
  } catch {
    return;
  }
  if (state.pid !== ownerPid) return;
  try {
    unlinkSync(file);
  } catch {}
}

/** List all per-device state files in the state directory. */
export function listStateFiles(): string[] {
  try {
    const dir = stateDir();
    return readdirSync(dir)
      .filter((f) => f.startsWith("server-") && f.endsWith(".json"))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** Carries the session token like the primary device's does, or its readers start failing. */
export function gridDeviceState(
  udid: string,
  port: number,
  base: string,
  streamSettings?: StreamSettings,
  sessionToken?: string,
): ServeSimDeviceState {
  const state = inProcessServeSimState(udid, port, base, "127.0.0.1", streamSettings);
  return sessionToken ? { ...state, token: sessionToken } : state;
}
