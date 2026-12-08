import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeServeSimState } from "../state";
import { ensureStateDir, stateDir } from "../state-paths";
import { writeLaunchState } from "../capabilities/runtime/state";
import { withLaunchStateLock, withLaunchStateLockSync } from "../capabilities/runtime/lock";

let root: string;
const saved = { state: process.env.SERVE_SIM_STATE_DIR, tmp: process.env.TMPDIR };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serve-sim-state-dir-"));
});

afterEach(() => {
  if (saved.state === undefined) delete process.env.SERVE_SIM_STATE_DIR;
  else process.env.SERVE_SIM_STATE_DIR = saved.state;
  if (saved.tmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved.tmp;
  rmSync(root, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe("serve-sim state directory", () => {
  test("a new state directory is private to the current user", () => {
    process.env.SERVE_SIM_STATE_DIR = join(root, "nested", "state");
    ensureStateDir();
    expect(mode(stateDir())).toBe(0o700);
  });

  test("launch state creates its directory privately", () => {
    process.env.SERVE_SIM_STATE_DIR = join(root, "state");
    writeLaunchState("PRIVATE-STATE-DIR", { launchArgs: [], capabilities: {} });
    expect(mode(stateDir())).toBe(0o700);
  });

  test("the launch lock creates the state directory privately", async () => {
    process.env.SERVE_SIM_STATE_DIR = join(root, "locked");
    await withLaunchStateLock("PRIVATE-STATE-LOCK", async () => {});
    expect(mode(stateDir())).toBe(0o700);
  });

  test("an existing default directory from an older release becomes private", () => {
    delete process.env.SERVE_SIM_STATE_DIR;
    process.env.TMPDIR = root;
    mkdirSync(stateDir());
    chmodSync(stateDir(), 0o755);
    ensureStateDir();
    expect(mode(stateDir())).toBe(0o700);
  });

  test("the default state directory must be a directory rather than a symlink", () => {
    delete process.env.SERVE_SIM_STATE_DIR;
    process.env.TMPDIR = root;
    const destination = join(root, "existing");
    mkdirSync(destination);
    chmodSync(destination, 0o755);
    symlinkSync(destination, stateDir());
    expect(() => ensureStateDir()).toThrow();
    expect(mode(destination)).toBe(0o755);
  });

  test("the default state directory must be owned by the current user", () => {
    delete process.env.SERVE_SIM_STATE_DIR;
    process.env.TMPDIR = root;
    const dir = stateDir();
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const getuid = spyOn(process, "getuid").mockReturnValue(statSync(dir).uid + 1);
    try {
      expect(() => ensureStateDir()).toThrow("must be owned by this user");
      expect(mode(dir)).toBe(0o755);
    } finally {
      getuid.mockRestore();
    }
  });

  test.each(["async", "sync"])(
    "%s launch locking tightens a legacy directory before work",
    async (kind) => {
      delete process.env.SERVE_SIM_STATE_DIR;
      process.env.TMPDIR = root;
      mkdirSync(stateDir());
      chmodSync(stateDir(), 0o755);
      const checkMode = () => expect(mode(stateDir())).toBe(0o700);
      if (kind === "sync") {
        withLaunchStateLockSync("PRIVATE-STATE-LOCK", checkMode);
      } else {
        await withLaunchStateLock("PRIVATE-STATE-LOCK", async () => checkMode());
      }
    },
  );

  test("publishing server state makes an older default directory private", () => {
    delete process.env.SERVE_SIM_STATE_DIR;
    process.env.TMPDIR = root;
    mkdirSync(stateDir());
    chmodSync(stateDir(), 0o755);
    writeServeSimState({
      pid: process.pid,
      port: 3200,
      device: "PRIVATE-STATE-PUBLISH",
      url: "http://127.0.0.1:3200",
      streamUrl: "http://127.0.0.1:3200/stream.mjpeg",
      wsUrl: "ws://127.0.0.1:3200/ws",
    });
    expect(mode(stateDir())).toBe(0o700);
  });

  test("a directory chosen with SERVE_SIM_STATE_DIR keeps its permissions", () => {
    process.env.SERVE_SIM_STATE_DIR = join(root, "shared");
    mkdirSync(stateDir());
    chmodSync(stateDir(), 0o755);
    ensureStateDir();
    expect(mode(stateDir())).toBe(0o755);
  });
});
