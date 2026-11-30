import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  actionTimeoutMs,
  createSerialQueue,
  installAppInvocation,
  redactHostPaths,
  runInvocation,
  serveSimInvocation,
  ensurePrivateDirAsync,
  type HostActionResult,
  type Invocation,
} from "./host-actions-utils";
import { UPLOAD_DIR } from "./host-paths";

const installArchive = createSerialQueue();
const CLEANUP_GRACE_MS = 10_000;
const BUNDLE_ID_GRACE_MS = 5_000;
// One private path per serving process bounds leftovers even if removal fails.
// The preparation child's exclusive mkdir refuses another extraction into it.
let extractionDirectory: string | undefined;

export async function installAppAsync(
  udid: string,
  path: string,
  deadline = Date.now() + actionTimeoutMs(),
  serveSimBinPath = "serve-sim",
  { readBundleId = false }: { readBundleId?: boolean } = {},
): Promise<HostActionResult & { bundleId?: string }> {
  return installArchive(async () => {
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
        const prepared = await runPreparation({
          ...serveSimInvocation(serveSimBinPath, ["_prepare-app-install", path, directory]),
          timeoutMs: remaining(),
        });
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
      // Preparation has exited, closing all writers before removal. Cleanup
      // uses the remaining action budget, with a bounded grace after expiry.
      const cleanup = await runInvocation({
        file: "rm",
        args: ["-rf", "--", directory],
        timeoutMs: Math.max(CLEANUP_GRACE_MS, remaining()),
      });
      if (cleanup.exitCode !== 0)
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

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** Process groups of running preparations. Each dies with its action or with this process. */
const preparations = new Set<number>();
let reaping = false;

function killGroup(group: number) {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // The group has already exited.
  }
}

function killPreparations() {
  for (const group of preparations) killGroup(group);
}

function onSignal(signal: NodeJS.Signals) {
  killPreparations();
  // Another handler, such as the CLI's, shuts down and exits. Without one, keep the default exit.
  if (process.listenerCount(signal) > 1) return;
  for (const other of SIGNALS) process.removeListener(other, onSignal);
  process.kill(process.pid, signal);
}

/** Waits up to 2 s until no process of the group is left, such as a plutil being killed. */
async function groupGone(group: number) {
  for (let tries = 0; tries < 200; tries++) {
    try {
      process.kill(-group, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Runs install preparation in its own process group, so a timeout, an exit, or a signal also
 * kills the plutil it starts. Resolves only after the whole group is gone, so cleanup never runs
 * next to a live child.
 */
// @ref LLP 0003#installing-a-simulator-app — preparation and its plutil die with the action
function runPreparation({
  file,
  args,
  timeoutMs,
}: Invocation & { timeoutMs: number }): Promise<HostActionResult> {
  if (!reaping) {
    reaping = true;
    process.on("exit", killPreparations);
    for (const signal of SIGNALS) process.on(signal, onSignal);
  }
  return new Promise((resolve) => {
    const child = spawn(file, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const group = child.pid;
    if (group !== undefined) preparations.add(group);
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
      if (group !== undefined) killGroup(group);
    }, timeoutMs);
    const finish = async (result: HostActionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (group !== undefined) {
        killGroup(group);
        await groupGone(group);
        preparations.delete(group);
      }
      resolve(result);
    };
    child.once("error", (error) => {
      void finish({
        stdout: "",
        stderr: `spawn failed (${(error as NodeJS.ErrnoException).code})`,
        exitCode: 1,
      });
    });
    child.once("close", (code) => {
      void finish(
        timedOut
          ? { stdout, stderr: "App preparation timed out.", exitCode: 1, timedOut: true }
          : { stdout, stderr: redactHostPaths(stderr), exitCode: code ?? 1 },
      );
    });
  });
}
