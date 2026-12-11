import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  MIC_PRIMER_DEX_PATH,
  MIC_PRIMER_MAIN_CLASS,
  MicPrimerError,
  primeEmulatorMic,
  type MicPrimerChild,
} from "../src/mic-primer.ts";

class FakePrimerChild extends EventEmitter implements MicPrimerChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  stdinData = "";
  killedWith: NodeJS.Signals | null = null;
  exited = false;

  constructor(private readonly autoExitOnStop = true) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinData += chunk.toString();
      if (this.autoExitOnStop && this.stdinData.includes("STOP\n")) {
        queueMicrotask(() => this.finish(0));
      }
    });
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code, signal);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killedWith = signal;
    queueMicrotask(() => this.finish(null, signal));
    return true;
  }
}

describe("primeEmulatorMic", () => {
  let fixtureDir = "";
  let fixtureDexPath = "";

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "serve-emu-mic-primer-test-"));
    fixtureDexPath = join(fixtureDir, "mic-primer.dex");
    writeFileSync(fixtureDexPath, Buffer.from("dex\n039\0fake-mic-primer-dex"));
  });

  afterAll(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  });

  test("resolves the built DEX artifact under dist/mic-primer.dex", () => {
    expect(MIC_PRIMER_DEX_PATH.replaceAll("\\", "/")).toMatch(/\/dist\/mic-primer\.dex$/);
    if (existsSync(MIC_PRIMER_DEX_PATH)) {
      const bytes = readFileSync(MIC_PRIMER_DEX_PATH);
      // Standard DEX magic header: "dex\n035\0" or newer (e.g. 037/038/039/040).
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("dex\n");
      expect(bytes.byteLength).toBeGreaterThan(512);
      expect(bytes.byteLength).toBeLessThan(64 * 1024);
    }
  });

  test("rejects with MicPrimerError when the DEX artifact is missing", async () => {
    await expect(
      primeEmulatorMic("emulator-5554", async () => {}, {
        runtime: {
          dexPath: join(fixtureDir, "missing.dex"),
          runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
          spawnAdb: () => new FakePrimerChild(),
        },
      }),
    ).rejects.toThrow(MicPrimerError);
  });

  test("pushes dex once, waits for READY, runs onReady, and stops cleanly", async () => {
    const adbCalls: string[][] = [];
    const spawnCalls: string[][] = [];
    let pushed = false;
    const events: string[] = [];

    const runOnce = async () => {
      const child = new FakePrimerChild();
      await primeEmulatorMic(
        "emulator-5554",
        async () => {
          events.push("onReady");
          expect(child.stdinData).toBe("");
        },
        {
          runtime: {
            dexPath: fixtureDexPath,
            runAdb: async (_serial, args) => {
              adbCalls.push(args);
              if (args[0] === "shell" && args[1] === "test") {
                return { status: pushed ? 0 : 1, stdout: "", stderr: "" };
              }
              if (args[0] === "push") pushed = true;
              return { status: 0, stdout: "", stderr: "" };
            },
            spawnAdb: (_serial, args) => {
              spawnCalls.push(args);
              queueMicrotask(() => child.stdout.write("READY\n"));
              return child;
            },
          },
        },
      );
      expect(child.stdinData).toContain("STOP\n");
      expect(child.killedWith).toBeNull();
    };

    await runOnce();
    // First run: test (miss) -> push -> mv
    expect(adbCalls.map((a) => a[0])).toEqual(["shell", "push", "shell"]);
    expect(spawnCalls[0]).toContain("app_process");
    expect(spawnCalls[0]).toContain(MIC_PRIMER_MAIN_CLASS);

    // Second run: test (hit) skips push & mv
    adbCalls.length = 0;
    await runOnce();
    expect(adbCalls.map((a) => a[0])).toEqual(["shell"]);
    expect(events).toEqual(["onReady", "onReady"]);
  });

  test("rejects with stderr detail when the helper exits before READY", async () => {
    const child = new FakePrimerChild();
    await expect(
      primeEmulatorMic("emulator-5554", async () => {}, {
        runtime: {
          dexPath: fixtureDexPath,
          runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
          spawnAdb: () => {
            queueMicrotask(() => {
              child.stderr.write("ERROR: AudioRecord not initialized (state=0)\n");
              child.finish(3);
            });
            return child;
          },
        },
      }),
    ).rejects.toThrow("AudioRecord not initialized");
  });

  test("stops and kills the helper when READY times out or onReady throws", async () => {
    // Case 1: READY times out, child ignores STOP -> killed with SIGKILL.
    const hung = new FakePrimerChild(false);
    await expect(
      primeEmulatorMic("emulator-5554", async () => {}, {
        readyTimeoutMs: 20,
        exitTimeoutMs: 20,
        runtime: {
          dexPath: fixtureDexPath,
          runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
          spawnAdb: () => hung,
        },
      }),
    ).rejects.toThrow("timed out");
    expect(hung.stdinData).toContain("STOP\n");
    expect(hung.killedWith).toBe("SIGKILL");

    // Case 2: onReady throws -> child is still stopped cleanly and error propagates.
    const child = new FakePrimerChild(true);
    await expect(
      primeEmulatorMic(
        "emulator-5554",
        async () => {
          throw new Error("grpc refused");
        },
        {
          runtime: {
            dexPath: fixtureDexPath,
            runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
            spawnAdb: () => {
              queueMicrotask(() => child.stdout.write("READY\n"));
              return child;
            },
          },
        },
      ),
    ).rejects.toThrow("grpc refused");
    expect(child.stdinData).toContain("STOP\n");
    expect(child.exited).toBe(true);
  });

  test("aborts cleanly when signal fires while waiting for READY", async () => {
    const controller = new AbortController();
    const child = new FakePrimerChild(false);
    const pending = primeEmulatorMic("emulator-5554", async () => {}, {
      signal: controller.signal,
      readyTimeoutMs: 5_000,
      exitTimeoutMs: 20,
      runtime: {
        dexPath: fixtureDexPath,
        runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
        spawnAdb: () => {
          queueMicrotask(() => controller.abort(new Error("disposed")));
          return child;
        },
      },
    });
    await expect(pending).rejects.toThrow("disposed");
    expect(child.killedWith).toBe("SIGKILL");
  });

  test("aborts leaseSignal and rejects with MicPrimerError when helper exits after READY", async () => {
    const child = new FakePrimerChild(false);
    let leaseAborted = false;
    let releaseCallback!: () => void;
    const callbackStarted = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });

    const pending = primeEmulatorMic(
      "emulator-5554",
      async (leaseSignal) => {
        leaseSignal.addEventListener("abort", () => {
          leaseAborted = true;
        });
        releaseCallback();
        await new Promise<void>((_resolve, reject) => {
          leaseSignal.addEventListener("abort", () => reject(leaseSignal.reason), { once: true });
        });
      },
      {
        runtime: {
          dexPath: fixtureDexPath,
          runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
          spawnAdb: () => {
            queueMicrotask(() => child.stdout.write("READY\n"));
            return child;
          },
        },
      },
    );

    await callbackStarted;
    child.stderr.write("ERROR: AudioRecord.read failed: -3\n");
    child.finish(4);

    await expect(pending).rejects.toThrow(MicPrimerError);
    await expect(pending).rejects.toThrow("exited before attachment completed");
    expect(leaseAborted).toBe(true);
  });

  test("aborts leaseSignal and rejects when host setup exceeds the bounded lease window", async () => {
    const child = new FakePrimerChild(true);
    let leaseAborted = false;

    const pending = primeEmulatorMic(
      "emulator-5554",
      async (leaseSignal) => {
        leaseSignal.addEventListener("abort", () => {
          leaseAborted = true;
        });
        await new Promise<void>(() => {});
      },
      {
        helperTimeoutMs: 1_000,
        setupTimeoutMs: 25,
        runtime: {
          dexPath: fixtureDexPath,
          runAdb: async () => ({ status: 0, stdout: "", stderr: "" }),
          spawnAdb: () => {
            queueMicrotask(() => child.stdout.write("READY\n"));
            return child;
          },
        },
      },
    );

    await expect(pending).rejects.toThrow(MicPrimerError);
    await expect(pending).rejects.toThrow("lease expired");
    expect(leaseAborted).toBe(true);
    expect(child.stdinData).toContain("STOP\n");
  });
});
