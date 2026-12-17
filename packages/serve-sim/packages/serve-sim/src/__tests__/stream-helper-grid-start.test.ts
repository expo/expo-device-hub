import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { useTempStateDir } from "./helpers";

// A stream helper can outlive the session that owns the capability loader, so a device that it
// starts from the grid gets no default mic. A session arms it (LLP 0026, host-side rule 7).
test.each([
  { role: "session", armsMic: true },
  { role: "stream helper", armsMic: false },
])(
  "grid start in a $role: default mic armed = $armsMic",
  async ({ role, armsMic }) => {
    const state = useTempStateDir();
    const booted = randomUUID().toUpperCase();
    const fresh = randomUUID().toUpperCase();
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "fixtures/stream-helper-grid-start.child.ts")],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GRID_START_FIXTURE_BOOTED: booted,
          GRID_START_FIXTURE_SHUTDOWN: fresh,
          ...(role === "stream helper" ? { SERVE_SIM_STREAM_HELPER: "1" } : {}),
        },
      },
    );
    let output = "";
    child.stdout!.on("data", (data) => (output += data));
    child.stderr!.on("data", (data) => (output += data));
    const exited = once(child, "exit");
    const childTimeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const file = (prefix: string, udid: string) => join(state.dir, `${prefix}-${udid}.json`);
    const read = (prefix: string, udid: string) =>
      JSON.parse(readFileSync(file(prefix, udid), "utf8"));
    try {
      for (let step = 0; step < 1000 && child.exitCode === null; step++) {
        if (existsSync(file("server", booted))) break;
        await Bun.sleep(10);
      }
      expect(existsSync(file("server", booted)), output).toBe(true);
      const server = read("server", booted);
      // A session arms its own device at startup. A stream helper arms nothing.
      expect(existsSync(file("launch", booted)), output).toBe(armsMic);

      const response = await fetch(`http://127.0.0.1:${server.port}/grid/api/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ udid: fresh }),
      });
      expect([response.status, await response.json()], output).toEqual([200, { ok: true }]);
      // The grid started the device in this process.
      expect(read("server", fresh)).toMatchObject({ pid: child.pid, port: server.port });

      if (armsMic) {
        expect(read("launch", fresh).capabilities.mic).toMatchObject({
          name: "mic",
          ownerPids: [child.pid],
        });
      } else {
        expect(existsSync(file("launch", fresh)), output).toBe(false);
      }
    } finally {
      clearTimeout(childTimeout);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const forceKill = setTimeout(() => child.kill("SIGKILL"), 3_000);
        await exited;
        clearTimeout(forceKill);
      }
      state.restore();
    }
  },
  30_000,
);
