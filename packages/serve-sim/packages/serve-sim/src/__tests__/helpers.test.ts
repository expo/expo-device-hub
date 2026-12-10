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

    await withShimsAsync(
      {
        xcrun: simctlListShim({
          devices: { test: [{ udid: "DEV-1", state: "Booted" }] },
          allowedArgs: ["simctl list devices booted -j"],
          otherExit: 1,
          otherStderr: '"unexpected: $*"',
        }),
      },
      async () => {
        const out = execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
          encoding: "utf-8",
          env: { ...process.env },
        });
        expect(JSON.parse(out)).toEqual({
          devices: { test: [{ udid: "DEV-1", state: "Booted" }] },
        });
        // Other `simctl list ...` invocations are rejected when allowedArgs is set
        expect(() =>
          execFileSync("xcrun", ["simctl", "list", "devices", "-j"], {
            stdio: "pipe",
            env: { ...process.env },
          }),
        ).toThrow();
        expect(() =>
          execFileSync("xcrun", ["simctl", "list", "runtimes", "-j"], {
            stdio: "pipe",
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
    const otherContainer = join(root, "container-other");
    const pointerFile = join(root, "current-container.txt");
    mkdirSync(join(container1, "Documents"), { recursive: true });
    mkdirSync(join(container2, "Documents"), { recursive: true });
    mkdirSync(join(otherContainer, "Documents"), { recursive: true });
    writeFileSync(pointerFile, "MISSING");

    const xcrunShim = `#!/bin/sh
printf '%s\\n' "$4" >> '${countFile}'
if [ "$4" = "com.example.other" ]; then
  printf '%s\\n' '${otherContainer}'
  exit 0
fi
target=$(cat '${pointerFile}')
if [ "$target" = "MISSING" ]; then
  printf 'An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=2):\\nThe operation couldn’t be completed. No such file or directory\\n' >&2
  exit 2
fi
printf '%s\\n' "$target"
`;

    try {
      await withShimsAsync({ xcrun: xcrunShim }, async () => {
        const reader = createFixtureLogReader(UDID);
        // Uninstalled app (ENOENT exit 2) is not cached
        expect(reader.lines()).toEqual([]);
        expect(reader.containerPath()).toBeNull();

        // Empty output and "(null)" are also treated as missing and not cached
        writeFileSync(pointerFile, "");
        expect(reader.containerPath()).toBeNull();
        writeFileSync(pointerFile, "(null)");
        expect(reader.containerPath()).toBeNull();
        expect(reader.lines()).toEqual([]);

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

        // Cache a second app alongside the default app
        writeFileSync(join(otherContainer, "Documents/launches.tsv"), "start\t99\tother\n");
        expect(reader.lines("com.example.other", "start")).toEqual(["start\t99\tother"]);

        const callsBefore = readFileSync(countFile, "utf-8").trim().split("\n").length;
        // Repeated reads hit the cache instead of invoking simctl again
        expect(reader.lines(undefined, "frame")).toHaveLength(2);
        expect(reader.lines("com.example.other", "start")).toHaveLength(1);
        const callsAfter = readFileSync(countFile, "utf-8").trim().split("\n").length;
        expect(callsAfter).toBe(callsBefore);

        // Per-app invalidation drops only that bundle ID while keeping other apps cached
        writeFileSync(pointerFile, container2);
        writeFileSync(join(container2, "Documents/launches.tsv"), "start\t20\treinstalled\n");
        reader.invalidate("dev.expo.serve-sim.launch-fixture");
        expect(reader.lines(undefined, "start")).toEqual(["start\t20\treinstalled"]);
        const callsAfterTargetedInvalidate = readFileSync(countFile, "utf-8")
          .trim()
          .split("\n").length;
        expect(callsAfterTargetedInvalidate).toBe(callsAfter + 1);
        expect(reader.lines("com.example.other", "start")).toEqual(["start\t99\tother"]);
        expect(readFileSync(countFile, "utf-8").trim().split("\n").length).toBe(
          callsAfterTargetedInvalidate,
        );

        // Full invalidate clears all cached bundle IDs
        reader.invalidate();
        expect(reader.lines("com.example.other", "start")).toEqual(["start\t99\tother"]);
        expect(readFileSync(countFile, "utf-8").trim().split("\n").length).toBe(
          callsAfterTargetedInvalidate + 1,
        );
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("supports custom relativePath via readRaw and lines", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-sim-fixture-relpath-"));
    const container = join(root, "container");
    mkdirSync(join(container, "Documents"), { recursive: true });
    writeFileSync(
      join(container, "Documents/network-requests.tsv"),
      "req\t1\t/health\nreq\t2\t/items\n",
    );

    try {
      await withShimsAsync({ xcrun: `#!/bin/sh\nprintf '%s\\n' '${container}'\n` }, async () => {
        const reader = createFixtureLogReader(UDID, {
          defaultApp: "com.example.app",
          relativePath: "Documents/network-requests.tsv",
        });
        expect(reader.logPath()).toBe(join(container, "Documents/network-requests.tsv"));
        expect(reader.readRaw()).toBe("req\t1\t/health\nreq\t2\t/items\n");
        expect(reader.lines(undefined, "req")).toEqual(["req\t1\t/health", "req\t2\t/items"]);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("throws on non-ENOENT simctl failures and timeouts instead of returning null", async () => {
    await withShimsAsync(
      {
        xcrun: "#!/bin/sh\nprintf 'Invalid device: BAD-UDID\\n' >&2\nexit 148\n",
      },
      async () => {
        const reader = createFixtureLogReader("BAD-UDID");
        expect(() => reader.containerPath()).toThrow();
        expect(() => reader.lines()).toThrow();
      },
    );

    await withShimsAsync(
      {
        xcrun: "#!/bin/sh\nsleep 2\n",
      },
      async () => {
        const reader = createFixtureLogReader(UDID, { timeoutMs: 50 });
        expect(() => reader.containerPath()).toThrow();
        expect(() => reader.lines()).toThrow();
      },
    );
  });
});
