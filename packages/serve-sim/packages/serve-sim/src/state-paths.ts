import { tmpdir } from "node:os";
import { join } from "node:path";

/** Directory where serve-sim stores runtime state. Override with `SERVE_SIM_STATE_DIR`. */
export function stateDir(): string {
  return process.env.SERVE_SIM_STATE_DIR || join(tmpdir(), "serve-sim");
}

export function stateFileForDevice(udid: string): string {
  return join(stateDir(), `server-${udid}.json`);
}
