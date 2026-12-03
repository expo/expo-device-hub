import { expect, test } from "bun:test";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { cameraHelperPidFile, cameraHelperSocketFile } from "../camera-helper";
import { stopExistingHelper } from "../camera-runtime";
import { hasProcessExited } from "../process-utils";
import { useTempStateDir } from "./helpers";

const udid = randomUUID().toUpperCase();
const IGNORE_TERM = 'trap "" TERM; echo ready; while :; do sleep 0.1; done';

/** Starts a shell that ignores SIGTERM. `ps -o comm=` reports `name`, as for the helper binary. */
async function startStubbornProcess(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "camera-runtime-"));
  const bin = join(dir, name);
  symlinkSync("/bin/sh", bin);
  const child = spawn(bin, ["-c", IGNORE_TERM], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  return {
    pid: child.pid!,
    stop() {
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeHelperFiles(pid: number) {
  mkdirSync(dirname(cameraHelperPidFile(udid)), { recursive: true });
  writeFileSync(cameraHelperPidFile(udid), String(pid));
  writeFileSync(cameraHelperSocketFile(udid), "");
}

test("a helper that ignores SIGTERM is killed and its files are removed", async () => {
  const state = useTempStateDir();
  const helper = await startStubbornProcess("serve-sim-camera-helper");
  try {
    writeHelperFiles(helper.pid);
    stopExistingHelper(udid);
    expect(hasProcessExited(helper.pid)).toBe(true);
    expect(existsSync(cameraHelperPidFile(udid))).toBe(false);
    expect(existsSync(cameraHelperSocketFile(udid))).toBe(false);
  } finally {
    helper.stop();
    state.restore();
  }
}, 10_000);

test("a pid file that names another process removes the files and sends no signal", async () => {
  const state = useTempStateDir();
  const other = await startStubbornProcess("unrelated-process");
  try {
    writeHelperFiles(other.pid);
    stopExistingHelper(udid);
    expect(hasProcessExited(other.pid)).toBe(false);
    expect(existsSync(cameraHelperPidFile(udid))).toBe(false);
    expect(existsSync(cameraHelperSocketFile(udid))).toBe(false);
  } finally {
    other.stop();
    state.restore();
  }
}, 10_000);
