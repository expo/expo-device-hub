import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
