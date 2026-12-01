import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  actionTimeoutMs,
  createSerialQueue,
  installAppInvocation,
  redactHostPaths,
  runInvocation,
  serveSimInvocation,
  ensurePrivateDirAsync,
  groupExists,
  KEPT_GROUP_SUFFIX,
  type HostActionResult,
  type Invocation,
} from "./host-actions-utils";
import { UPLOAD_DIR } from "./host-paths";
import { addReaper, removeReaper } from "./process-reapers";

const installArchive = createSerialQueue();
const CLEANUP_GRACE_MS = 10_000;
const BUNDLE_ID_GRACE_MS = 5_000;
// One private path per serving process bounds leftovers even if removal fails.
// The preparation child's exclusive mkdir refuses another extraction into it.
let extractionDirectory: string | undefined;
// The group of a preparation that was still alive when its install ended. Its folder stays,
// and no later install removes it, until no process of that group number is left. The marker
// next to the folder tells the upload pruner of any server the same.
let keptGroup: number | undefined;

export async function installAppAsync(
  udid: string,
  path: string,
  deadline = Date.now() + actionTimeoutMs(),
  serveSimBinPath = "serve-sim",
  { readBundleId = false }: { readBundleId?: boolean } = {},
): Promise<HostActionResult & { bundleId?: string }> {
  return installArchive(async () => {
    if (keptGroup !== undefined && groupExists(keptGroup))
      return {
        stdout: "",
        stderr: "Previous app files still need cleanup. Retry the install or check the host logs.",
        exitCode: 1,
      };
    keptGroup = undefined;
    const directory = (extractionDirectory ??= join(
      UPLOAD_DIR,
      `.install-extract-${deadline}-${randomUUID()}`,
    ));
    const remaining = () => Math.max(1, deadline - Date.now());
    let result: HostActionResult & { bundleId?: string } = {
      stdout: "",
      stderr: "App installation timed out.",
      exitCode: 1,
      timedOut: true,
    };
    try {
      if (Date.now() < deadline) {
        await ensurePrivateDirAsync(UPLOAD_DIR);
        const { writers, ...prepared } = await runPreparation({
          ...serveSimInvocation(serveSimBinPath, ["_prepare-app-install", path, directory]),
          timeoutMs: remaining(),
          marker: directory + KEPT_GROUP_SUFFIX,
        });
        keptGroup = writers;
        if (prepared.exitCode !== 0) result = prepared;
        else if (Date.now() < deadline) {
          const app: unknown = JSON.parse(prepared.stdout);
          if (typeof app !== "string" || !(app === path || app.startsWith(directory + "/")))
            throw new Error("App preparation returned an invalid path.");
          result = await runInvocation({
            ...installAppInvocation(udid, app),
            timeoutMs: remaining(),
          });
          // Read before cleanup removes an extracted bundle. A missing id fails only the launch.
          // Like cleanup, the read has a short grace when the install used the whole budget.
          if (readBundleId && result.exitCode === 0)
            result.bundleId = await readBundleIdAsync(
              app,
              Math.max(BUNDLE_ID_GRACE_MS, remaining()),
            );
        }
      }
    } catch {
      result = { stdout: "", stderr: "App preparation failed.", exitCode: 1 };
    } finally {
      if (result.timedOut) result.stderr = "App installation timed out.";
      // The preparation group has ended, so no writer is left, and its marker protects nothing.
      // Cleanup uses the remaining action budget, with a bounded grace after expiry. If a process
      // of the group was still left, the folder and its marker stay, and the next preparation
      // refuses to extract into it.
      if (keptGroup === undefined)
        await rm(directory + KEPT_GROUP_SUFFIX, { force: true }).catch(() => {});
      const cleanup =
        keptGroup !== undefined
          ? undefined
          : await runInvocation({
              file: "rm",
              args: ["-rf", "--", directory],
              timeoutMs: Math.max(CLEANUP_GRACE_MS, remaining()),
            });
      if (cleanup?.exitCode !== 0)
        result.stderr += " Temporary app files could not be removed; the host may need cleanup.";
      else extractionDirectory = undefined;
    }
    return result;
  });
}

async function readBundleIdAsync(app: string, timeoutMs: number): Promise<string | undefined> {
  const read = await runInvocation({
    file: "plutil",
    args: ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")],
    timeoutMs,
  });
  return read.exitCode === 0 ? read.stdout.trim() : undefined;
}

function killGroup(group: number) {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // The group has already ended.
  }
}

/** Waits up to 2 s for the group to end. False means a process of it is still left. */
async function groupEnded(group: number): Promise<boolean> {
  for (let tries = 0; tries < 200 && groupExists(group); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return !groupExists(group);
}

/**
 * Runs install preparation in its own process group, so cancellation (a timeout, an exit, or a
 * signal) also kills the plutil it starts. Resolves after the group has ended. `writers` is the
 * group, when a process of it was still left after 2 s, so cleanup must not remove its folder.
 */
// @ref LLP 0003#installing-a-simulator-app — preparation and its plutil die with the action
function runPreparation({
  file,
  args,
  timeoutMs,
  marker,
}: Invocation & { timeoutMs: number; marker: string }): Promise<
  HostActionResult & { writers?: number }
> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const group = child.pid;
    // Publish the group ID next to the folder, then release the worker, which creates nothing
    // before that. An upload pruner deletes a server's folder only after that server is gone,
    // so if this preparation can write files, the pruner sees their marker.
    // @ref LLP 0003#installing-a-simulator-app — the marker comes first, then the release
    let unreleased: string | undefined;
    if (group !== undefined)
      try {
        writeFileSync(marker, String(group), { flag: "wx", mode: 0o600 });
      } catch (error) {
        unreleased =
          (error as NodeJS.ErrnoException).code === "EEXIST"
            ? "Previous app files still need cleanup. Retry the install or check the host logs."
            : "App preparation could not write its group marker.";
      }
    child.stdin.on("error", () => {});
    child.stdin.end(unreleased === undefined ? "1" : "");
    let leaderRunning = true;
    // While the leader runs, its group ID is reserved, so a kill reaches only this group. After
    // it exits, a kill first checks that a process has that group ID. A group that ended in
    // between could pass the number on, but macOS hands out IDs in increasing order.
    const cancel = () => {
      if (group !== undefined && (leaderRunning || groupExists(group))) killGroup(group);
    };
    if (group !== undefined) addReaper(cancel, true);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 1024 ** 2) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 1024 ** 2) stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);
    // A worker killed by a signal may leave processes that hold its output pipes open, so end
    // them at its exit instead of waiting for the pipes to close.
    child.once("exit", (_code, signal) => {
      leaderRunning = false;
      if (signal !== null) cancel();
    });
    const finish = async (result: HostActionResult, abnormal: boolean) => {
      if (settled) return;
      settled = true;
      leaderRunning = false;
      clearTimeout(timer);
      let ended = true;
      if (group !== undefined) {
        // A normal exit leaves nothing running, so only a cancelled or killed leader leads to a kill.
        if (timedOut || abnormal) cancel();
        ended = await groupEnded(group);
        removeReaper(cancel);
      }
      resolve(ended ? result : { ...result, writers: group });
    };
    child.once("error", (error) => {
      void finish(
        {
          stdout: "",
          stderr: `spawn failed (${(error as NodeJS.ErrnoException).code})`,
          exitCode: 1,
        },
        false,
      );
    });
    child.once("close", (code, signal) => {
      void finish(
        timedOut
          ? { stdout, stderr: "App preparation timed out.", exitCode: 1, timedOut: true }
          : unreleased !== undefined
            ? { stdout: "", stderr: unreleased, exitCode: 1 }
            : { stdout, stderr: redactHostPaths(stderr), exitCode: code ?? 1 },
        signal !== null,
      );
    });
  });
}
