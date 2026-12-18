import { expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { join } from "path";
import { tmpdir } from "os";
import { withTimeZoneLock } from "../time-zone-lock";

const fixture = join(import.meta.dir, "fixtures/time-zone-lock.child.ts");

test.skipIf(process.platform !== "darwin")(
  "contention honors a subsecond wait without running the callback later",
  async () => {
    const udid = randomUUID();
    let called = false;
    await withTimeZoneLock(udid, async () => {
      const started = performance.now();
      await expect(
        withTimeZoneLock(
          udid,
          async () => {
            called = true;
          },
          120,
        ),
      ).rejects.toThrow(/Another time zone change/);
      expect(performance.now() - started).toBeLessThan(800);
    });
    expect(called).toBe(false);
  },
);

test.skipIf(process.platform !== "darwin")(
  "zero wait tries once and callback failures release this process's descriptor",
  async () => {
    const udid = randomUUID();
    await expect(
      withTimeZoneLock(
        udid,
        async () => {
          await expect(withTimeZoneLock(udid, async () => "contender", 0)).rejects.toThrow(
            /Another time zone change/,
          );
          throw new Error("owner callback failed");
        },
        0,
      ),
    ).rejects.toThrow("owner callback failed");
    expect(await withTimeZoneLock(udid, async () => "released", 0)).toBe("released");
  },
);

test.skipIf(process.platform !== "darwin")(
  "a waiter in this process enters after a normal owner release",
  async () => {
    const udid = randomUUID();
    let entered = false;
    let waiter: Promise<string> | undefined;
    await withTimeZoneLock(udid, async () => {
      waiter = withTimeZoneLock(
        udid,
        async () => {
          entered = true;
          return "acquired";
        },
        2_000,
      );
      await Bun.sleep(300);
      expect(entered).toBe(false);
    });
    expect(await waiter).toBe("acquired");
  },
);

test.skipIf(process.platform !== "darwin")(
  "processes with different state directories serialize and recover when an owner dies",
  async () => {
    const udid = randomUUID();
    const start = (name: string) => {
      const child = Bun.spawn([process.execPath, fixture, udid], {
        env: { ...process.env, SERVE_SIM_STATE_DIR: join(tmpdir(), name) },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let output = "";
      const readLine = async () => {
        while (!output.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error(await new Response(child.stderr).text());
          output += chunk.value;
        }
        const newline = output.indexOf("\n");
        const line = output.slice(0, newline);
        output = output.slice(newline + 1);
        return line;
      };
      const ready = readLine();
      const acquired = ready.then(readLine);
      return { child, ready, acquired };
    };
    const owner = start("owner");
    let waiters: ReturnType<typeof start>[] = [];
    try {
      expect(await owner.acquired).toBe("locked");
      waiters = [start("waiter-a"), start("waiter-b")];
      expect(await Promise.all(waiters.map(({ ready }) => ready))).toEqual(["ready", "ready"]);
      const winner = Promise.race(
        waiters.map(({ acquired }, index) => acquired.then((line) => ({ index, line }))),
      );
      const pending = Symbol();
      expect(await Promise.race([winner, Bun.sleep(300).then(() => pending)])).toBe(pending);
      owner.child.kill("SIGKILL");
      await owner.child.exited;
      const first = await winner;
      expect(first.line).toBe("locked");
      const other = waiters[1 - first.index]!;
      expect(await Promise.race([other.acquired, Bun.sleep(250).then(() => pending)])).toBe(
        pending,
      );
      waiters[first.index]!.child.stdin.end();
      expect(await other.acquired).toBe("locked");
      other.child.stdin.end();
      for (const { child } of waiters) expect(await child.exited).toBe(0);
    } finally {
      for (const { child } of [owner, ...waiters]) {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    }
  },
  12_000,
);
