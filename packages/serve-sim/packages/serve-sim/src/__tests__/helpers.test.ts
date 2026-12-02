import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createFixtureLogReader } from "./e2e-helpers";
import {
  BOOTED_SIM_SHIM,
  EXIT_1_SHIM,
  NO_BOOTED_SIM_SHIM,
  UDID,
  bootedDevicesJson,
  connectJsonWebSocket,
  isProcessAlive,
  pollUntil,
  simctlListJson,
  simctlListShim,
  waitFor,
  waitForValue,
  withShimsAsync,
} from "./helpers";

describe("polling helpers", () => {
  test("pollUntil resolves true when condition flips within budget", async () => {
    let checks = 0;
    const ok = await pollUntil(() => ++checks >= 3, 500, 5);
    expect(ok).toBe(true);
    expect(checks).toBe(3);
  });

  test("pollUntil supports async predicates and returns false on timeout", async () => {
    const ok = await pollUntil(async () => false, 20, 5);
    expect(ok).toBe(false);
  });

  test("waitFor resolves when predicate succeeds and fails with message on timeout", async () => {
    let ready = false;
    setTimeout(() => {
      ready = true;
    }, 10);
    await waitFor(() => ready, { timeoutMs: 500, intervalMs: 5 });

    await expect(
      waitFor(() => false, {
        timeoutMs: 15,
        intervalMs: 5,
        message: async () => "custom diagnostic",
      }),
    ).rejects.toThrow("custom diagnostic");
  });

  test("waitForValue waits for exact value and fails with mismatch on timeout", async () => {
    let value = "pending";
    setTimeout(() => {
      value = "done";
    }, 10);
    await waitForValue(() => value, "done", { timeoutMs: 500, intervalMs: 5 });

    await expect(
      waitForValue(() => "actual", "expected", {
        timeoutMs: 15,
        intervalMs: 5,
        message: "value mismatch",
      }),
    ).rejects.toThrow("value mismatch");
  });
});

describe("shim and process helpers", () => {
  test("simctlListShim answers simctl list with JSON and applies otherExit", async () => {
    await withShimsAsync({ xcrun: BOOTED_SIM_SHIM }, async () => {
      const out = execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
        encoding: "utf-8",
        env: { ...process.env },
      });
      expect(JSON.parse(out)).toEqual(JSON.parse(bootedDevicesJson()));
    });

    await withShimsAsync({ xcrun: NO_BOOTED_SIM_SHIM }, async () => {
      const out = execFileSync("xcrun", ["simctl", "list", "devices", "-j"], {
        encoding: "utf-8",
        env: { ...process.env },
      });
      expect(JSON.parse(out)).toEqual(JSON.parse(simctlListJson()));
    });

    await withShimsAsync(
      {
        xcrun: simctlListShim({
          devices: { test: [{ udid: "DEV-1", state: "Booted" }] },
          otherExit: 1,
        }),
      },
      async () => {
        const out = execFileSync("xcrun", ["simctl", "list", "devices", "-j"], {
          encoding: "utf-8",
          env: { ...process.env },
        });
        expect(JSON.parse(out)).toEqual({
          devices: { test: [{ udid: "DEV-1", state: "Booted" }] },
        });
        expect(() =>
          execFileSync("xcrun", ["simctl", "boot", "DEV-1"], {
            stdio: "ignore",
            env: { ...process.env },
          }),
        ).toThrow();
      },
    );

    await withShimsAsync({ xcrun: EXIT_1_SHIM }, async () => {
      expect(() =>
        execFileSync("xcrun", ["simctl", "list"], {
          stdio: "ignore",
          env: { ...process.env },
        }),
      ).toThrow();
    });
  });

  test("isProcessAlive detects current process and dead PIDs", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(999_999_999)).toBe(false);
  });

  test("connectJsonWebSocket queues messages and resolves closed", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("not ws", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ ready: true }));
        },
        message(ws, raw) {
          const parsed = JSON.parse(String(raw)) as { ping: number };
          ws.send(JSON.stringify({ pong: parsed.ping }));
        },
      },
    });
    try {
      const client = await connectJsonWebSocket<{ ready?: boolean; pong?: number }>(
        `ws://127.0.0.1:${server.port}/`,
      );
      expect(await client.next()).toEqual({ ready: true });
      client.send({ ping: 42 });
      expect(await client.next()).toEqual({ pong: 42 });
      client.close();
      await client.closed;
    } finally {
      server.stop(true);
    }
  });
});

describe("createFixtureLogReader", () => {
  test("caches get_app_container per app, skips caching misses, filters by kind, and invalidates", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-sim-fixture-reader-"));
    const countFile = join(root, "calls.txt");
    const container1 = join(root, "container-1");
    const container2 = join(root, "container-2");
    const pointerFile = join(root, "current-container.txt");
    mkdirSync(join(container1, "Documents"), { recursive: true });
    mkdirSync(join(container2, "Documents"), { recursive: true });
    writeFileSync(pointerFile, "");

    const xcrunShim = `#!/bin/sh
printf 'call\\n' >> '${countFile}'
target=$(cat '${pointerFile}')
if [ -z "$target" ]; then
  exit 1
fi
printf '%s\\n' "$target"
`;

    try {
      await withShimsAsync({ xcrun: xcrunShim }, async () => {
        const reader = createFixtureLogReader(UDID);
        // Missing app is not cached
        expect(reader.lines()).toEqual([]);
        expect(reader.containerPath()).toBeNull();

        // App becomes installed
        writeFileSync(pointerFile, container1);
        expect(reader.lines()).toEqual([]);

        writeFileSync(
          join(container1, "Documents/launches.tsv"),
          "start\t10\tready\nframe\t10\t255,0,0\nframe\t10\t0,0,255\n",
        );
        expect(reader.lines(undefined, "start")).toEqual(["start\t10\tready"]);
        expect(reader.lines(undefined, "frame")).toEqual([
          "frame\t10\t255,0,0",
          "frame\t10\t0,0,255",
        ]);
        expect(reader.lines()).toHaveLength(3);

        const callsBefore = readFileSync(countFile, "utf-8").trim().split("\n").length;
        // Repeated reads hit the cache instead of invoking simctl again
        expect(reader.lines(undefined, "frame")).toHaveLength(2);
        const callsAfter = readFileSync(countFile, "utf-8").trim().split("\n").length;
        expect(callsAfter).toBe(callsBefore);

        // Invalidate after reinstall picks up the new container
        writeFileSync(pointerFile, container2);
        writeFileSync(join(container2, "Documents/launches.tsv"), "start\t20\treinstalled\n");
        reader.invalidate();
        expect(reader.lines(undefined, "start")).toEqual(["start\t20\treinstalled"]);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
