import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { runRecordingShutdown } from "../shutdown-budget";

const DEVICE = "00000000-0000-0000-0000-000000000288";

function startRecordingShutdownChild(prefix: string, env: Record<string, string | undefined> = {}) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const state = join(directory, `server-${DEVICE}.json`);
  const child = spawn(
    process.execPath,
    [join(import.meta.dir, "fixtures/recording-shutdown-server.child.ts")],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        SERVE_SIM_STATE_DIR: directory,
        ...env,
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (data) => {
    stdout += data;
  });
  child.stderr!.on("data", (data) => {
    stderr += data;
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const events = () =>
    existsSync(join(directory, "events.ndjson"))
      ? readFileSync(join(directory, "events.ndjson"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const waitUntil = async (ready: () => boolean) => {
    for (let i = 0; i < 200 && !ready() && child.exitCode === null; i++) await Bun.sleep(10);
    expect(ready(), `stdout: ${stdout}\nstderr: ${stderr}`).toBe(true);
  };
  return {
    directory,
    state,
    child,
    events,
    waitUntil,
    stdout: () => stdout,
    stderr: () => stderr,
    cleanup: () => {
      clearTimeout(killer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test.each([false, true])(
  "server shutdown preserves pending finalization and cleans up after success/failure=%s",
  async (fails) => {
    const run = startRecordingShutdownChild("recording-shutdown-", {
      RECORDING_SHUTDOWN_FAIL: fails ? "1" : "0",
    });
    const output = join(run.directory, "recording.mp4");
    const report = join(run.directory, `recording-shutdown-failed-${run.child.pid}.json`);
    try {
      await run.waitUntil(() => run.stdout().includes('"port":'));
      const { port } = JSON.parse(run.stdout().trim());
      const started = await fetch(`http://127.0.0.1:${port}/helper/${DEVICE}/recording/video`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ start: true, output: run.directory, recordingId: "deadline-test" }),
      });
      expect(await started.json()).toEqual({ recording: true });
      run.child.kill("SIGTERM");
      await run.waitUntil(() => run.stderr().includes("Recording shutdown exceeded 65 seconds"));
      expect(run.stderr()).toContain(`PID ${run.child.pid}`);
      expect(run.child.exitCode).toBeNull();
      expect(JSON.parse(readFileSync(run.state, "utf8")).pid).toBe(run.child.pid);
      expect(readFileSync(output, "utf8")).toBe("unfinished");
      expect(existsSync(report)).toBe(false);
      expect(run.events().map((event) => event.name)).toEqual([
        "foreground-start",
        "foreground-stop",
        "writer-start",
      ]);
      const exited = once(run.child, "exit");
      run.child.stdin!.write("finish");
      expect(await exited).toEqual([1, null]);
      expect(readFileSync(output, "utf8")).toBe("finished");
      expect(existsSync(join(run.directory, "session.json"))).toBe(!fails);
      expect(existsSync(run.state)).toBe(false);
      const failure = JSON.parse(readFileSync(report, "utf8"));
      expect(failure.pid).toBe(run.child.pid);
      expect(failure.errors.join("\n")).toContain("Recording shutdown exceeded 65 seconds");
      if (fails) expect(failure.errors.join("\n")).toContain("delayed native finish failed");
      expect(run.events().map((event) => event.name)).toEqual([
        "foreground-start",
        "foreground-stop",
        "writer-start",
        "writer-finish",
        "capture-disable",
        "clipboard-dispose",
        "device-disarm",
      ]);
      for (const event of run.events().slice(4)) {
        expect(event.statePresent).toBe(true);
        expect(event.reportPresent).toBe(true);
      }
    } finally {
      run.cleanup();
    }
  },
);

test("shutdown disposal rejects new HTTP and exec-ws work while keeping /healthz open", async () => {
  const run = startRecordingShutdownChild("recording-shutdown-gate-", {
    RECORDING_SHUTDOWN_PAUSE_DISPOSE: "1",
  });
  let control: WebSocket | undefined;
  try {
    await run.waitUntil(() => run.stdout().includes('"port":'));
    const { port } = JSON.parse(run.stdout().trim());
    const origin = `http://127.0.0.1:${port}`;
    const { token } = JSON.parse(readFileSync(run.state, "utf8"));
    control = new WebSocket(`ws://127.0.0.1:${port}/exec-ws`, { origin });
    await once(control, "open");
    const authenticated = once(control, "message");
    control.send(JSON.stringify({ token }));
    expect(JSON.parse(String((await authenticated)[0]))).toEqual({ ready: true });

    const exited = once(run.child, "exit");
    run.child.kill("SIGTERM");
    await run.waitUntil(() => run.events().some((event) => event.name === "clipboard-dispose"));

    const healthz = await fetch(`${origin}/healthz`);
    expect(healthz.status).toBe(200);
    expect(await healthz.json()).toEqual({ status: "ok" });
    for (const path of ["/readyz", "/api"]) {
      const probe = await fetch(`${origin}${path}`);
      expect(probe.status).toBe(503);
      expect(await probe.json()).toEqual({ error: "The Simulator session is stopping" });
    }
    const refusedSocket = new WebSocket(`ws://127.0.0.1:${port}/exec-ws`, { origin });
    let receivedWhileDisposing = false;
    refusedSocket.on("message", () => {
      receivedWhileDisposing = true;
    });
    await once(refusedSocket, "close");
    expect(receivedWhileDisposing).toBe(false);

    const refused = await fetch(`${origin}/grid/api/start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ udid: DEVICE }),
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "The Simulator session is stopping" });

    const subReply = once(control, "message");
    control.send(JSON.stringify({ sub: 2, path: "/api/events" }));
    expect(JSON.parse(String((await subReply)[0]))).toEqual({
      sub: 2,
      end: true,
      error: "The Simulator session is stopping",
    });
    control.send(JSON.stringify({ unsub: 2 }));
    control.send(JSON.stringify({}));
    const reply = once(control, "message");
    control.send(JSON.stringify({ id: 3, action: "capture.enable", params: { udid: DEVICE } }));
    expect(JSON.parse(String((await reply)[0]))).toEqual({
      id: 3,
      error: "The Simulator session is stopping",
    });

    run.child.stdin!.write("dispose");
    expect(await exited).toEqual([0, null]);
    expect(existsSync(run.state)).toBe(false);
  } finally {
    control?.terminate();
    run.cleanup();
  }
});

test.each([true, false])(
  "early recording completion preserves success=%s without a timeout",
  async (success) => {
    let completed: boolean | undefined;
    await runRecordingShutdown({
      finishRecordings: async () => success,
      completeShutdown: async (result) => {
        completed = result;
      },
      onTimeout: () => {
        throw new Error("Completed shutdown must clear its deadline");
      },
      timeoutMs: 50,
    });
    await Bun.sleep(75);
    expect(completed).toBe(success);
  },
);

test("the recording deadline excludes cleanup after the writer completes", async () => {
  await runRecordingShutdown({
    finishRecordings: async () => true,
    completeShutdown: async () => {
      await Bun.sleep(75);
    },
    onTimeout: () => {
      throw new Error("Cleanup has its own shutdown budget");
    },
    timeoutMs: 25,
  });
});

test.each([
  {
    name: "clipboard disposal rejection",
    env: { RECORDING_SHUTDOWN_DISPOSE_FAIL: "1" },
    expectedStderr: "Could not dispose preview capabilities:",
  },
  {
    name: "device capability release rejection",
    env: { RECORDING_SHUTDOWN_RELEASE_FAIL: "1" },
    expectedStderr: "Could not clean up capabilities on",
  },
])("clean shutdown exits 1 without sync lock retry on $name", async ({ env, expectedStderr }) => {
  const run = startRecordingShutdownChild("recording-shutdown-disposal-fail-", env);
  try {
    await run.waitUntil(() => run.stdout().includes('"port":'));
    const exited = once(run.child, "exit");
    run.child.kill("SIGTERM");
    expect(await exited).toEqual([1, null]);
    expect(run.stderr()).toContain(expectedStderr);
    expect(existsSync(run.state)).toBe(false);
    expect(run.events().map((event) => event.name)).toContain("device-disarm");
    expect(run.events().map((event) => event.name)).not.toContain("device-disarm-sync");
  } finally {
    run.cleanup();
  }
});
