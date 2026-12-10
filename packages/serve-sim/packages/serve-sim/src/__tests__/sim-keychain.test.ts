import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "crypto";
import {
  existsSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { execFile, execFileSync } from "child_process";
import { createConnection, createServer } from "net";
import { promisify } from "util";
import * as launchManager from "../launch-manager";
import {
  keychainSessionQueues,
  sendKeychainMutation,
  startKeychainSessionQueue,
} from "../keychain-session-queue";
import { writeLaunchState } from "../launch-state";
import * as native from "../native";
import * as simctlModule from "../simctl";
import * as simKeychain from "../sim-keychain";
import {
  keychainCapability,
  KeychainRequestExpiredError,
  MAX_KEYCHAIN_REQUEST_BYTES,
  requestKeychain,
  runKeychainOperations,
  type KeychainOperation,
} from "../sim-keychain";
import { useTempStateDir } from "./helpers";

const created: { dir: string; canonical: string }[] = [];
function container(): string {
  const dir = mkdtempSync(join(tmpdir(), "serve-sim-keychain-"));
  created.push({ dir, canonical: realpathSync(dir) });
  return dir;
}

afterEach(async () => {
  for (const { dir, canonical } of created.splice(0)) {
    const id = createHash("sha256").update(canonical).digest("hex");
    await fs.rm(join(homedir(), "Library", "Caches", "serve-sim", "keychain-locks", `${id}.lock`), {
      force: true,
    });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function mailbox(root: string) {
  const dir = join(root, "tmp", "serve-sim-keychain");
  return { requests: join(dir, "requests"), responses: join(dir, "responses") };
}

const SET: KeychainOperation = {
  op: "set",
  service: "app:no-auth",
  account: Buffer.from("accessToken").toString("base64"),
  data: Buffer.from("secret").toString("base64"),
};

async function waitForRequests(root: string, count = 1): Promise<string[]> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const names = await fs.readdir(mailbox(root).requests).catch(() => [] as string[]);
    const ready = names.filter((name) => name.endsWith(".json")).sort();
    if (ready.length >= count) return ready;
    await Bun.sleep(5);
  }
  throw new Error("no request arrived");
}

/** Plays the dylib: claims the oldest request and answers with `answer(request)`. */
async function answerOnce(
  root: string,
  answer: (request: { nonce: string; operations: unknown[] }) => unknown,
): Promise<{ nonce: string; operations: unknown[] }> {
  const [name] = await waitForRequests(root);
  const path = join(mailbox(root).requests, name!);
  const request = JSON.parse(await fs.readFile(path, "utf-8"));
  await fs.rm(path);
  const done = join(mailbox(root).responses, `${request.nonce}.json`);
  await fs.writeFile(`${done}.pending`, JSON.stringify(answer(request)));
  await fs.rename(`${done}.pending`, done);
  return request;
}

describe("requestKeychain", () => {
  test("sends the operations and returns the app's results", async () => {
    const root = container();
    const answered = answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: 0 }] }));
    expect(await requestKeychain(root, [SET], { timeoutMs: 3000 })).toEqual([{ status: 0 }]);
    expect((await answered).operations).toEqual([SET]);
    expect(readdirSync(mailbox(root).responses)).toEqual([]);
  });

  test("serializes across host state directories when the app clears temp", async () => {
    const root = container();
    const first = requestKeychain(root, [SET], { timeoutMs: 3000 });
    try {
      const [name] = await waitForRequests(root);
      const { nonce } = JSON.parse(await fs.readFile(join(mailbox(root).requests, name!), "utf8"));
      await fs.rm(join(root, "tmp"), { recursive: true });
      await fs.mkdir(mailbox(root).requests, { recursive: true });
      await fs.mkdir(mailbox(root).responses, { recursive: true });
      const child = join(import.meta.dir, "fixtures/keychain-queue.child.ts");
      const second = promisify(execFile)(
        process.execPath,
        [child, root, String(Date.now()), '["newer"]', "2500"],
        {
          env: { ...process.env, SERVE_SIM_STATE_DIR: join(root, "other-state") },
          timeout: 5000,
        },
      );
      const completedEarly = await Promise.race([
        second.then(() => true),
        Bun.sleep(200).then(() => false),
      ]);
      await fs.writeFile(
        join(mailbox(root).responses, `${nonce}.json`),
        JSON.stringify({ nonce, results: [{ status: 0 }] }),
      );
      expect(await first).toEqual([{ status: 0 }]);
      const request = await answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: 0 }] }));
      expect(request.operations).toEqual([
        {
          op: "set",
          service: "queue-test",
          account: Buffer.from("token").toString("base64"),
          data: Buffer.from("newer").toString("base64"),
        },
      ]);
      await second;
      expect(completedEarly).toBe(false);
      expect(readdirSync(mailbox(root).requests)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("a process exit releases its mailbox lock", async () => {
    const root = container();
    const fixture = join(import.meta.dir, "fixtures/keychain-queue.child.ts");
    const child = Bun.spawn(
      [process.execPath, fixture, root, String(Date.now()), '["fixture"]', "30000"],
      { stdout: "ignore", stderr: "inherit" },
    );
    try {
      const [request] = await waitForRequests(root);
      child.kill("SIGKILL");
      await child.exited;
      await fs.unlink(join(mailbox(root).requests, request!));
      expect(await requestKeychain(root, [SET], { timeoutMs: 50 })).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("writes the request privately", async () => {
    const root = container();
    const seen = (async () => {
      const [name] = await waitForRequests(root);
      return statSync(join(mailbox(root).requests, name!)).mode & 0o777;
    })();
    expect(await requestKeychain(root, [SET], { timeoutMs: 200 })).toBeNull();
    expect(await seen).toBe(0o600);
    expect(statSync(mailbox(root).requests).mode & 0o777).toBe(0o700);
  });

  test("withdraws an unanswered request", async () => {
    const root = container();
    expect(await requestKeychain(root, [SET], { timeoutMs: 100 })).toBeNull();
    expect(readdirSync(mailbox(root).requests)).toEqual([]);
  });

  test("waits for the answer to a request the app claimed at the deadline", async () => {
    const root = container();
    void (async () => {
      const [name] = await waitForRequests(root);
      const path = join(mailbox(root).requests, name!);
      const { nonce } = JSON.parse(await fs.readFile(path, "utf-8"));
      // Claimed before the 100 ms deadline, answered after it.
      await fs.rename(path, `${path}.claimed`);
      await Bun.sleep(400);
      await fs.writeFile(
        join(mailbox(root).responses, `${nonce}.json`),
        JSON.stringify({ nonce, results: [{ status: 0 }] }),
      );
    })();
    expect(await requestKeychain(root, [SET], { timeoutMs: 100 })).toEqual([{ status: 0 }]);
  });

  test("keeps publication order across processes with the same clock", async () => {
    const root = container();
    const clock = Date.now();
    const child = join(import.meta.dir, "fixtures/keychain-queue.child.ts");
    for (const values of [["first", "second"], ["third"]]) {
      execFileSync(process.execPath, [child, root, String(clock), JSON.stringify(values)], {
        timeout: 10_000,
      });
    }
    const names = await waitForRequests(root, 3);
    const values = await Promise.all(
      names.map(async (name) => {
        const body = JSON.parse(await fs.readFile(join(mailbox(root).requests, name), "utf8"));
        return Buffer.from(body.operations[0].data, "base64").toString("utf8");
      }),
    );
    expect(values).toEqual(["first", "second", "third"]);
  });

  test("reports a claimed request that never gets an answer", async () => {
    const root = container();
    void (async () => {
      const [name] = await waitForRequests(root);
      const path = join(mailbox(root).requests, name!);
      await fs.rename(path, `${path}.claimed`);
    })();
    await expect(requestKeychain(root, [SET], { timeoutMs: 100 })).rejects.toThrow(
      "The app took the keychain request but did not answer. Check the result in the app before retrying.",
    );
  }, 10_000);

  test("removes only expired regular files named by the mailbox protocol", async () => {
    const root = container();
    try {
      await requestKeychain(root, [SET], { timeoutMs: 10 });
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const { requests, responses } = mailbox(root);
      const nonce = randomUUID();
      const name = `000000000000001-${nonce}.json`;
      const stale = [
        join(requests, name),
        join(requests, `.${name}.pending`),
        join(requests, `${name}.42.claimed`),
        join(responses, `${nonce}.json`),
        join(responses, `.${nonce}.42.pending`),
      ];
      const keep = join(requests, "notes.json");
      for (const file of [...stale, keep]) {
        await fs.writeFile(file, "{}");
        await fs.utimes(file, twoHoursAgo, twoHoursAgo);
      }
      await requestKeychain(root, [SET], { timeoutMs: 10 });
      expect(readdirSync(requests)).toEqual(["notes.json"]);
      expect(readdirSync(responses)).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test.each(["tmp", "requests", "responses"] as const)(
    "refuses a linked %s directory",
    async (part) => {
      const root = container();
      const outside = container();
      try {
        const sentinel = join(outside, `000000000000001-${randomUUID()}.json`);
        await fs.writeFile(sentinel, "outside the mailbox");
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await fs.utimes(sentinel, twoHoursAgo, twoHoursAgo);
        if (part !== "tmp") {
          await fs.mkdir(join(root, "tmp", "serve-sim-keychain"), { recursive: true });
        }
        await fs.symlink(outside, part === "tmp" ? join(root, part) : mailbox(root)[part]);
        await expect(requestKeychain(root, [SET], { timeoutMs: 50 })).rejects.toThrow(
          "Keychain mailbox",
        );
        expect(await fs.readFile(sentinel, "utf-8")).toBe("outside the mailbox");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );

  test.each(["directory", "fifo", "oversized"] as const)(
    "refuses an invalid answer (%s) and releases the app lock",
    async (kind) => {
      const root = container();
      try {
        const first = requestKeychain(root, [SET]).catch((error: unknown) => error);
        const [name] = await waitForRequests(root);
        const request = join(mailbox(root).requests, name!);
        const { nonce } = JSON.parse(await fs.readFile(request, "utf-8"));
        const reply = join(mailbox(root).responses, `${nonce}.json`);
        if (kind === "directory") await fs.mkdir(reply);
        else if (kind === "fifo") execFileSync("/usr/bin/mkfifo", [reply]);
        else await fs.writeFile(reply, Buffer.alloc(MAX_KEYCHAIN_REQUEST_BYTES + 1));
        const outcome = await first;
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toContain("unreadable keychain answer");
        expect(readdirSync(mailbox(root).requests)).toEqual([]);
        const answered = answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: 0 }] }));
        expect(await requestKeychain(root, [SET])).toEqual([{ status: 0 }]);
        await answered;
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  test("uses a short expiry for an immediate request", async () => {
    const root = container();
    try {
      const start = Date.now();
      const answered = answerOnce(root, ({ nonce }) => ({ nonce, results: [], expired: true }));
      await expect(requestKeychain(root, [SET])).rejects.toThrow(
        "expired before the app could apply",
      );
      const request = (await answered) as unknown as { expiresAt: number };
      expect(request.expiresAt - start).toBeLessThan(10_000);
      expect(request.expiresAt).toBeGreaterThan(start);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("rejects an answer whose nonce does not match its file", async () => {
    const root = container();
    void answerOnce(root, () => ({ nonce: "someone-else", results: [] }));
    await expect(requestKeychain(root, [SET], { timeoutMs: 3000 })).rejects.toThrow(
      "unreadable keychain answer",
    );
  });

  test("rejects an unreadable answer", async () => {
    const root = container();
    void answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: "ok" }] }));
    await expect(requestKeychain(root, [SET], { timeoutMs: 3000 })).rejects.toThrow(
      "unreadable keychain answer",
    );
  });

  test("rejects an answer with no result per operation, as for a request the app could not read", async () => {
    const root = container();
    void answerOnce(root, ({ nonce }) => ({ nonce, results: [] }));
    await expect(requestKeychain(root, [SET], { timeoutMs: 3000 })).rejects.toThrow(
      "unreadable keychain answer",
    );
  });

  test("validates before stopping the app and withdraws the request if starting fails", async () => {
    const root = container();
    const state = useTempStateDir();
    const relaunch = { udid: "KEYCHAIN-RELAUNCH", bundleId: "dev.test.keychain" };
    const huge = { ...SET, data: "A".repeat(MAX_KEYCHAIN_REQUEST_BYTES) };
    const simctl = spyOn(simctlModule, "simctl").mockImplementation(async (args) => {
      if (args[0] === "launch") throw new Error("launch failed");
      return "";
    });
    try {
      await expect(requestKeychain(root, [huge], { relaunch })).rejects.toThrow(
        "Send fewer or smaller items",
      );
      expect(simctl).not.toHaveBeenCalled();
      await expect(requestKeychain(root, [SET], { relaunch })).rejects.toThrow("launch failed");
      expect(simctl.mock.calls.map(([args]) => args[0])).toEqual(["terminate", "launch"]);
      expect(readdirSync(mailbox(root).requests)).toEqual([]);
    } finally {
      simctl.mockRestore();
      state.restore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a container that is not an absolute path", async () => {
    await expect(requestKeychain("(null)", [SET])).rejects.toThrow("Not an app data container");
  });
});

test.each([false, true])(
  "a failed relaunch retries earlier writes only if the helper did not claim them (claimed=%s)",
  async (claimed) => {
    const root = container();
    const state = useTempStateDir();
    const udid = "KEYCHAIN-QUEUE-RELAUNCH";
    const bundleId = "dev.test.keychain";
    const simctl = spyOn(simctlModule, "simctl").mockImplementation(async (args) => {
      if (args[0] === "launch") {
        if (claimed) {
          const [name] = await waitForRequests(root);
          const request = join(mailbox(root).requests, name!);
          await fs.rename(request, `${request}.claimed`);
        }
        throw new Error("launch failed");
      }
      return "";
    });
    let appOpen = false;
    const owner = await startKeychainSessionQueue(
      udid,
      () => true,
      async () => root,
      async (_bundleId, container, operations, { relaunch, ...options }) => {
        if (!appOpen && !relaunch) return { applied: false };
        const results = await requestKeychain(container, operations, {
          ...options,
          relaunch: relaunch ? { udid, bundleId } : undefined,
        });
        return results ? { applied: true, results } : { applied: false };
      },
    );
    owner.activate();
    try {
      const pending = { bundleId, operations: [SET], relaunch: false, keepPending: true };
      expect(await owner.submit(bundleId, pending)).toEqual({ applied: false });
      const replacement = { ...SET, data: Buffer.from("relaunch").toString("base64") };
      await expect(
        owner.submit(bundleId, { ...pending, operations: [replacement], relaunch: true }),
      ).rejects.toThrow(claimed ? "or discard its launch preparation" : "launch failed");

      const list: KeychainOperation = { op: "list" };
      appOpen = true;
      const [answered] = await Promise.all([
        answerOnce(root, ({ nonce, operations }) => ({
          nonce,
          results: operations.map(() => ({ status: 0 })),
        })),
        owner.submit(bundleId, { ...pending, operations: [list], keepPending: false }),
      ]);
      expect(answered.operations).toEqual(claimed ? [list] : [SET, list]);
    } finally {
      await owner.stop();
      simctl.mockRestore();
      state.restore();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

test("holds the device lock through publication and restart, then releases it before the answer", async () => {
  const root = await fs.realpath(container());
  const state = useTempStateDir();
  const udid = "KEYCHAIN-RELAUNCH";
  const bundleId = "dev.test.keychain";
  writeLaunchState(udid, { bundleId, launchArgs: ["--original"], capabilities: {} });
  const publishing = Promise.withResolvers<void>();
  const allowPublication = Promise.withResolvers<void>();
  const createMailbox = native.createKeychainMailbox;
  const create = spyOn(native, "createKeychainMailbox").mockImplementation((container) => {
    const mailbox = createMailbox(container);
    const publish = mailbox.publish.bind(mailbox);
    mailbox.publish = async (...args) => {
      publishing.resolve();
      await allowPublication.promise;
      return publish(...args);
    };
    return mailbox;
  });
  const launches: string[][] = [];
  const wallClock = Date.now.bind(Date);
  let stopDelay = 0;
  const time = spyOn(Date, "now").mockImplementation(() => wallClock() + stopDelay);
  const enabled = spyOn(launchManager, "isCapabilityEnabled").mockReturnValue(true);
  const simctl = spyOn(simctlModule, "simctl").mockImplementation(async (args) => {
    if (args[0] === "get_app_container") return root;
    if (args[0] === "terminate" && launches.length === 0) stopDelay = 30_000;
    if (args[0] === "launch") {
      const [name] = readdirSync(mailbox(root).requests).filter((name) => name.endsWith(".json"));
      expect(name).toBeDefined();
      if (launches.length === 0) {
        stopDelay += 25_000;
        const body = JSON.parse(await fs.readFile(join(mailbox(root).requests, name!), "utf8"));
        expect(body.expiresAt).toBeGreaterThan(Date.now());
      }
      launches.push(args.slice(3));
    }
    return "";
  });
  const request = runKeychainOperations(udid, bundleId, [SET], {
    relaunch: true,
    timeoutMs: 3000,
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await Promise.race([
      publishing.promise,
      request.then((outcome) => {
        throw new Error("The request ended before publishing", { cause: outcome });
      }),
    ]);
    const lockedAtPublication = existsSync(join(state.dir, `launch-${udid}.lock`));
    const competingLaunch = launchManager.launchApp(udid, { bundleId, launchArgs: ["--next"] });
    allowPublication.resolve();
    // The competing launch can finish even though the keychain request has no answer yet.
    await competingLaunch;
    await answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: 0 }] }));
    expect(await request).toEqual({ value: { applied: true, results: [{ status: 0 }] } });
    expect(lockedAtPublication).toBe(true);
    expect(launches).toEqual([["--original"], ["--next"]]);
  } finally {
    allowPublication.resolve();
    await request;
    time.mockRestore();
    create.mockRestore();
    enabled.mockRestore();
    simctl.mockRestore();
    state.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.each([
  { name: "restarts the app when request publication fails", restartFailure: undefined },
  {
    name: "reports publication and restart failures together",
    restartFailure: new Error("restart failed"),
  },
])("$name", async ({ restartFailure }) => {
  const root = container();
  const state = useTempStateDir();
  const enabled = spyOn(launchManager, "isCapabilityEnabled").mockReturnValue(true);
  const simctl = spyOn(simctlModule, "simctl").mockImplementation(async (args) => {
    if (args[0] === "get_app_container") return root;
    // Simulate the mailbox becoming unwritable only after the app has stopped.
    if (args[0] === "terminate") {
      await fs.mkdir(join(root, "tmp", "serve-sim-keychain"), { recursive: true });
      await fs.writeFile(mailbox(root).requests, "fixture");
    }
    if (args[0] === "launch" && restartFailure) throw restartFailure;
    return "";
  });
  try {
    const error = await runKeychainOperations("UDID", "dev.test.keychain", [SET], {
      relaunch: true,
    }).catch((error: unknown) => error);
    expect(simctl.mock.calls.map(([args]) => args[0])).toEqual([
      "get_app_container",
      "terminate",
      "launch",
    ]);
    if (restartFailure) {
      expect(error).toBeInstanceOf(AggregateError);
      const errors = (error as AggregateError).errors;
      expect(errors[0].message).toContain("Keychain mailbox must use real directories");
      expect(errors[1]).toBe(restartFailure);
    } else {
      expect((error as Error).message).toContain("Keychain mailbox must use real directories");
    }
  } finally {
    enabled.mockRestore();
    simctl.mockRestore();
    state.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("refuses a system app, which the capability loader never reaches", async () => {
  await expect(runKeychainOperations("UDID", "com.apple.Preferences", [SET])).rejects.toThrow(
    "com.apple.Preferences is a system app",
  );
});

function syncRequest(syncPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(syncPath);
    let data = "";
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("close", () => resolve(data));
    socket.once("connect", () => socket.write(payload));
  });
}

describe("keychain session sync socket", () => {
  test("replies immediately with published:false when no writes are pending", async () => {
    const state = useTempStateDir();
    let dispatched = 0;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-EMPTY",
      () => true,
      async () => container(),
      async () => {
        dispatched++;
        return { applied: false };
      },
    );
    owner.activate();
    try {
      const reply = await syncRequest(
        owner.syncPath,
        JSON.stringify({ bundleId: "dev.test.keychain" }) + "\n",
      );
      expect(JSON.parse(reply)).toEqual({ published: false });
      expect(dispatched).toBe(0);
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("wakes pending delivery and replies published:true before the mailbox answer arrives", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    let appOpen = false;
    const answerArrived = Promise.withResolvers<void>();
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-WAKE",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        if (!appOpen) return { applied: false };
        options.onPublish();
        await answerArrived.promise;
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
    );
    owner.activate();
    try {
      const waiting = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      // Queueing with the app closed leaves the waiter parked until launch.
      await Bun.sleep(20);
      appOpen = true;
      const reply = await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      expect(JSON.parse(reply)).toEqual({ published: true });
      answerArrived.resolve();
      expect(await waiting).toEqual({ applied: true, results: [{ status: 0 }] });
    } finally {
      answerArrived.resolve();
      await owner.stop();
      state.restore();
    }
  });

  test("retries once after a concurrent pre-launch check misses and then publishes", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    const preLaunchStarted = Promise.withResolvers<void>();
    const releasePreLaunch = Promise.withResolvers<void>();
    let appOpen = false;
    let calls = 0;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-RACE",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        calls++;
        if (calls === 1) {
          preLaunchStarted.resolve();
          await releasePreLaunch.promise;
          return { applied: false };
        }
        expect(options.fromAppSync).toBe(true);
        if (!appOpen) return { applied: false };
        options.onPublish();
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
    );
    owner.activate();
    try {
      const queued = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: false,
        keepPending: true,
      });
      await preLaunchStarted.promise;
      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await Bun.sleep(10);
      appOpen = true;
      releasePreLaunch.resolve();
      expect(await queued).toEqual({ applied: false });
      expect(JSON.parse(await syncPromise)).toEqual({ published: true });
      expect(calls).toBe(2);
    } finally {
      releasePreLaunch.resolve();
      await owner.stop();
      state.restore();
    }
  });

  test("rejects malformed and oversized sync payloads without disrupting pending writes", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    let appOpen = false;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-INVALID",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        if (!appOpen) return { applied: false };
        options.onPublish();
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
    );
    owner.activate();
    try {
      expect(
        await owner.submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
        }),
      ).toEqual({ applied: false });

      expect(JSON.parse(await syncRequest(owner.syncPath, "{bad json\n"))).toEqual({
        published: false,
      });
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId: "" }) + "\n")),
      ).toEqual({ published: false });
      expect(
        JSON.parse(
          await syncRequest(owner.syncPath, JSON.stringify({ bundleId, deadlineMs: 0 }) + "\n"),
        ),
      ).toEqual({ published: false });
      expect(
        JSON.parse(
          await syncRequest(owner.syncPath, JSON.stringify({ bundleId, deadlineMs: -1 }) + "\n"),
        ),
      ).toEqual({ published: false });
      expect(
        JSON.parse(
          await syncRequest(owner.syncPath, JSON.stringify({ bundleId, deadlineMs: "bad" }) + "\n"),
        ),
      ).toEqual({ published: false });
      expect(await syncRequest(owner.syncPath, "x".repeat(2048) + "\n")).toBe("");

      appOpen = true;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("stop closes the sync socket and deletes its temp directory", async () => {
    const state = useTempStateDir();
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-STOP",
      () => true,
      async () => container(),
      async () => ({ applied: false }),
    );
    const syncDir = dirname(owner.syncPath);
    expect(existsSync(owner.syncPath)).toBe(true);
    await owner.stop();
    expect(existsSync(owner.syncPath)).toBe(false);
    expect(existsSync(syncDir)).toBe(false);
    state.restore();
  });

  test("drops pending writes instead of applying late when the mailbox lock outlives the startup sync window", async () => {
    const state = useTempStateDir();
    const canonical = await fs.realpath(container());
    const bundleId = "dev.test.keychain";
    const lockId = createHash("sha256").update(canonical).digest("hex");
    const lockDir = join(homedir(), "Library", "Caches", "serve-sim", "keychain-locks");
    await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
    const blocker = native.createKeychainMailbox(canonical);
    expect(blocker.tryLock(join(lockDir, `${lockId}.lock`))).toBe(true);

    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-DEADLINE",
      () => true,
      async () => canonical,
      async (_bundleId, c, operations, options) => {
        const results = await requestKeychain(c, operations, {
          timeoutMs: 200,
          signal: options.signal,
          publishDeadline: options.publishDeadline,
          onPublish: options.onPublish,
          onWithdraw: options.onWithdraw,
        });
        return results ? { applied: true, results } : { applied: false };
      },
      { syncDeliveryTimeoutMs: 120, timerIntervalMs: 5_000 },
    );
    owner.activate();
    try {
      const waiting = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);

      const syncReply = await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      expect(JSON.parse(syncReply)).toEqual({ published: false });
      const err = await waiting;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("ahead of its first read");

      blocker.unlock();
      await Bun.sleep(50);
      expect(existsSync(mailbox(canonical).requests)).toBe(false);
    } finally {
      blocker.unlock();
      await owner.stop();
      state.restore();
    }
  });

  test("expiry of an older queued batch drops only expired writes and retries newer writes in order", async () => {
    const state = useTempStateDir();
    const root = await fs.realpath(container());
    const bundleId = "dev.test.keychain";
    const firstOp: KeychainOperation = { ...SET, data: Buffer.from("first").toString("base64") };
    const secondOp: KeychainOperation = { ...SET, data: Buffer.from("second").toString("base64") };
    const thirdOp: KeychainOperation = { ...SET, data: Buffer.from("third").toString("base64") };
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    let appOpen = false;
    let attempt = 0;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-EXPIRED-BATCH",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        if (!appOpen) return { applied: false };
        attempt++;
        if (attempt <= 2) {
          expect(operations).toEqual([firstOp, secondOp, thirdOp]);
          options.onPublish();
          // On attempt 2, expire only the oldest batch between publication and helper claim.
          if (attempt === 2) offsetMs = 3_605_000;
          throw new KeychainRequestExpiredError("expired");
        }
        expect(operations).toEqual([secondOp, thirdOp]);
        options.onPublish();
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
      { timerIntervalMs: 5_000 },
    );
    owner.activate();
    try {
      const first = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      // Wait for admission before advancing the clock so the second entry gets a later expiry.
      await Bun.sleep(20);
      offsetMs = 10_000;
      const second = owner.submit(bundleId, {
        bundleId,
        operations: [secondOp],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await Bun.sleep(20);

      // Before either pending entry expires (wire TTL expiry only): keep both queued intact.
      offsetMs = 3_595_000;
      appOpen = true;
      await expect(
        owner.submit(bundleId, {
          bundleId,
          operations: [thirdOp],
          relaunch: false,
          keepPending: false,
        }),
      ).rejects.toThrow("expired");
      expect(attempt).toBe(1);

      // Attempt 2 starts before firstOp expires, then firstOp expires before claim while secondOp remains valid.
      offsetMs = 3_599_000;
      const retried = await owner.submit(bundleId, {
        bundleId,
        operations: [thirdOp],
        relaunch: false,
        keepPending: false,
      });
      const firstError = await first;
      expect(firstError).toBeInstanceOf(Error);
      expect((firstError as Error).message).toContain("expired before it applied");
      expect(await second).toEqual({ applied: true, results: [{ status: 0 }] });
      expect(retried).toEqual({ applied: true, results: [{ status: 0 }] });
      expect(attempt).toBe(3);
    } finally {
      nowSpy.mockRestore();
      await owner.stop();
      state.restore();
    }
  });

  test("startup sync retries pre-publish expiry before releasing the app, but rejects surviving writes after publication", async () => {
    const state = useTempStateDir();
    const root = await fs.realpath(container());
    const bundleId = "dev.test.keychain";
    const firstOp: KeychainOperation = { ...SET, data: Buffer.from("first").toString("base64") };
    const secondOp: KeychainOperation = { ...SET, data: Buffer.from("second").toString("base64") };
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    let appOpen = false;
    let publishBeforeReject = false;
    let attempt = 0;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SYNC-EXPIRY",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        if (!appOpen) return { applied: false };
        attempt++;
        if (attempt === 1) {
          expect(operations).toEqual([firstOp, secondOp]);
          // Pre-publish expiry inside the 4.5s sync window: surviving secondOp still has startup budget.
          offsetMs = 3_600_500;
          throw new KeychainRequestExpiredError("expired before publish");
        }
        if (attempt === 2) {
          expect(operations).toEqual([secondOp]);
          expect(Date.now()).toBeLessThan(options.getPublishDeadline!()!);
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        }
        expect(operations).toEqual([firstOp, secondOp]);
        if (publishBeforeReject) options.onPublish();
        offsetMs = 3_600_500;
        throw new KeychainRequestExpiredError("expired after publish");
      },
      { timerIntervalMs: 5_000 },
    );
    owner.activate();
    try {
      // Scenario 1: pre-publish expiry drops expired oldest entry and delivers survivor before releasing sync.sock.
      const firstPre = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(20);
      offsetMs = 10_000;
      const secondPre = owner.submit(bundleId, {
        bundleId,
        operations: [secondOp],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await Bun.sleep(20);
      offsetMs = 3_599_000;
      appOpen = true;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
      expect(((await firstPre) as Error).message).toContain("expired before it applied");
      expect(await secondPre).toEqual({ applied: true, results: [{ status: 0 }] });
      expect(attempt).toBe(2);

      // Scenario 2: post-publish expiry means sync.sock already released the app, so survivors must fail instead of applying late.
      appOpen = false;
      offsetMs = 0;
      const firstPost = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(20);
      offsetMs = 10_000;
      const secondPost = owner
        .submit(bundleId, {
          bundleId,
          operations: [secondOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(20);
      offsetMs = 3_599_000;
      publishBeforeReject = true;
      appOpen = true;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
      expect(((await firstPost) as Error).message).toContain("expired before it applied");
      expect(((await secondPost) as Error).message).toContain("ahead of its first read");
      expect(attempt).toBe(3);
    } finally {
      nowSpy.mockRestore();
      await owner.stop();
      state.restore();
    }
  });

  test("rejects surviving writes when sync joins an already-published or relaunch delivery before expiry", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let nowSpy: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
    let releaseAnswer = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const firstOp: KeychainOperation = { ...SET, data: Buffer.from("first").toString("base64") };
      const secondOp: KeychainOperation = {
        ...SET,
        data: Buffer.from("second").toString("base64"),
      };
      const relaunchOp: KeychainOperation = {
        ...SET,
        data: Buffer.from("relaunch").toString("base64"),
      };
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      let mode: "closed" | "poll-hold" | "relaunch-hold" = "closed";
      let dispatches = 0;
      let publishedSignal = Promise.withResolvers<void>();
      owner = await startKeychainSessionQueue(
        "KEYCHAIN-SYNC-POST-PUBLISH",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (mode === "closed" && !options.relaunch) return { applied: false };
          if (mode === "poll-hold" || (mode === "relaunch-hold" && options.relaunch)) {
            options.onPublish();
            publishedSignal.resolve();
            await releaseAnswer.promise;
            offsetMs = 3_600_500;
            throw new KeychainRequestExpiredError("expired after sync joined");
          }
          expect(operations.length).toBeGreaterThan(0);
          return { applied: false };
        },
        { timerIntervalMs: 25 },
      );
      owner.activate();
      // Poll publishes first; sync arrives afterward while waiting for helper answer -> survivors must not retry.
      const firstPoll = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      offsetMs = 10_000;
      const secondPoll = owner
        .submit(bundleId, {
          bundleId,
          operations: [secondOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      offsetMs = 3_599_000;
      mode = "poll-hold";
      await publishedSignal.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
      const countBeforeAnswer = dispatches;
      releaseAnswer.resolve();
      expect(((await firstPoll) as Error).message).toContain("expired before it applied");
      expect(((await secondPoll) as Error).message).toContain("ahead of its first read");
      await Bun.sleep(60);
      expect(dispatches).toBe(countBeforeAnswer);

      // Relaunch never sets attachSyncDeadline, yet markSyncObserved prevents surviving pre-queued writes retrying.
      mode = "closed";
      offsetMs = 0;
      publishedSignal = Promise.withResolvers<void>();
      releaseAnswer = Promise.withResolvers<void>();
      const firstQueued = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      offsetMs = 10_000;
      const secondQueued = owner
        .submit(bundleId, {
          bundleId,
          operations: [secondOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      offsetMs = 3_599_000;
      mode = "relaunch-hold";
      const relaunchCmd = owner
        .submit(bundleId, {
          bundleId,
          operations: [relaunchOp],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await publishedSignal.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
      const countAtRelaunch = dispatches;
      releaseAnswer.resolve();
      expect(((await firstQueued) as Error).message).toContain("expired before it applied");
      expect(((await secondQueued) as Error).message).toContain("ahead of its first read");
      expect(((await relaunchCmd) as Error).message).toContain("ahead of its first read");
      await Bun.sleep(60);
      expect(dispatches).toBe(countAtRelaunch);
    } finally {
      releaseAnswer.resolve();
      nowSpy?.mockRestore();
      await owner?.stop();
      state.restore();
    }
  });

  test("same-process setup retry returns committed for a reused queue", async () => {
    const state = useTempStateDir();
    const udid = "KEYCHAIN-RETRY-REUSE";
    const root = await fs.realpath(container());
    const startupDylib = simKeychain.locateKeychainStartupDylib();
    expect(startupDylib).not.toBeNull();
    const simctlSpy = spyOn(simctlModule, "simctl").mockResolvedValue(root);
    const runningSpy = spyOn(launchManager, "isRunning").mockResolvedValue(false);
    writeLaunchState(udid, {
      launchArgs: [],
      capabilities: {
        keychain: {
          name: "keychain",
          dylib: startupDylib!,
          scope: "userApps",
          bundleId: null,
          ownerPid: process.pid,
        },
      },
    });
    try {
      const first = await keychainCapability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: true,
      });
      expect(first).not.toBeNull();
      // Leave first.committed uncalled, simulating publication + rollback failure.
      const second = await keychainCapability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: true,
      });
      expect(typeof second?.committed).toBe("function");
      await expect(
        keychainSessionQueues.get(udid)!.submit("dev.test.keychain", {
          bundleId: "dev.test.keychain",
          operations: [SET],
          relaunch: false,
          keepPending: true,
        }),
      ).rejects.toThrow("ended");
      second!.committed!();
      expect(
        await keychainSessionQueues.get(udid)!.submit("dev.test.keychain", {
          bundleId: "dev.test.keychain",
          operations: [SET],
          relaunch: false,
          keepPending: true,
        }),
      ).toEqual({ applied: false });
    } finally {
      await keychainCapability.setEnabled({
        udid,
        bundleId: null,
        options: {},
        enabled: false,
      });
      simctlSpy.mockRestore();
      runningSpy.mockRestore();
      state.restore();
    }
  });

  test("stop closes partially read command sockets without waiting for inactivity timeout", async () => {
    const state = useTempStateDir();
    const udid = "KEYCHAIN-PARTIAL-CMD";
    const owner = await startKeychainSessionQueue(
      udid,
      () => true,
      async () => container(),
      async () => ({ applied: false }),
    );
    try {
      const endpoint = JSON.parse(
        readdirSync(state.dir)
          .filter((name) => name.startsWith(`keychain-queue-${udid}-`))
          .map((name) => readFileSync(join(state.dir, name), "utf8"))[0]!,
      ) as { path: string };
      const socket = createConnection(endpoint.path);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      socket.write('{"partial":');
      await Bun.sleep(20);
      await owner.stop();
      await Promise.race([
        closed,
        Bun.sleep(1000).then(() => {
          throw new Error("partial command socket remained open after stop()");
        }),
      ]);
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("backs off timer polls on repeated withdrawals and resets timer cadence on new submission", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    let appReady = false;
    let withdrawals = 0;
    let polls = 0;
    const fifthWithdrawal = Promise.withResolvers<void>();
    let seventhPoll: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-TIMER-BACKOFF",
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        polls++;
        options.onPublish();
        if (appReady) return { applied: true, results: operations.map(() => ({ status: 0 })) };
        options.onWithdraw();
        if (polls > 1) {
          withdrawals++;
          if (withdrawals === 5) fifthWithdrawal.resolve();
        }
        seventhPoll?.resolve();
        return { applied: false };
      },
      { timerIntervalMs: 30, syncDeliveryTimeoutMs: 120 },
    );
    owner.activate();
    try {
      const firstWrite = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await fifthWithdrawal.promise;
      // After 5 timer withdrawals with 30ms base interval, next poll is backed off by >= 480ms.
      const pollsAtPause = polls;
      await Bun.sleep(150);
      expect(polls).toBe(pollsAtPause);

      // Submitting a new write resets backoff; park its immediate dispatch, then let the 30ms timer apply both.
      seventhPoll = Promise.withResolvers<void>();
      const secondWrite = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await seventhPoll.promise;
      await Bun.sleep(5);
      appReady = true;
      const result = await Promise.race([
        Promise.all([firstWrite, secondWrite]),
        Bun.sleep(120).then(() => {
          throw new Error("timer backoff did not reset after new submission");
        }),
      ]);
      expect(result).toEqual([
        { applied: true, results: [{ status: 0 }] },
        { applied: true, results: [{ status: 0 }] },
      ]);
      expect(polls).toBeGreaterThanOrEqual(pollsAtPause + 2);
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("drops pending writes when an unsuccessful startup probe or container error releases the app", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    let failContainer = false;
    let appOpen = false;
    let dispatches = 0;
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-STARTUP-PROBE-FAIL",
      () => true,
      async () => {
        if (failContainer) throw new Error("simctl container lookup failed");
        return root;
      },
      async (_bundleId, _container, operations, options) => {
        dispatches++;
        if (!appOpen) return { applied: false };
        options.onPublish();
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
      { syncDeliveryTimeoutMs: 200, timerIntervalMs: 30 },
    );
    owner.activate();
    try {
      const firstWait = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      // Sync attempt finishes early with { applied: false } (e.g., transient launchctl null) before deadline.
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      expect(((await firstWait) as Error).message).toContain("ahead of its first read");
      const countAfterFirst = dispatches;
      appOpen = true;
      await Bun.sleep(80);
      expect(dispatches).toBe(countAfterFirst);

      // Sync attempt rejects in resolveContainer: pending write is also dropped immediately.
      appOpen = false;
      const secondWait = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      failContainer = true;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      expect(((await secondWait) as Error).message).toContain("ahead of its first read");
      failContainer = false;
      appOpen = true;
      const countAfterSecond = dispatches;
      await Bun.sleep(80);
      expect(dispatches).toBe(countAfterSecond);
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("drops pending writes when an unpublished dispatch finishes slowly after startup cancellation", async () => {
    const state = useTempStateDir();
    const root = container();
    const bundleId = "dev.test.keychain";
    let dispatches = 0;
    const firstDone = Promise.withResolvers<void>();
    const owner = await startKeychainSessionQueue(
      "KEYCHAIN-SLOW-UNPUBLISHED",
      () => true,
      async () => root,
      async () => {
        dispatches++;
        if (dispatches === 1) {
          firstDone.resolve();
          return { applied: false };
        }
        // Return { applied: false } after sync timeout without checking signal, simulating a timed-out probe.
        await Bun.sleep(120);
        return { applied: false };
      },
      { syncDeliveryTimeoutMs: 50, timerIntervalMs: 120 },
    );
    owner.activate();
    try {
      const waiting = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      // Wait for initial queued submit to finish before triggering sync.
      await firstDone.promise;
      await Bun.sleep(10);
      const countBeforeSync = dispatches;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      const err = await waiting;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("ahead of its first read");
      await Bun.sleep(160);
      expect(dispatches).toBe(countBeforeSync + 1);
    } finally {
      await owner.stop();
      state.restore();
    }
  });

  test("KeychainMailbox.publish enforces deadline before renameat, serializes cancelPublish, and syncForApp attaches deadline", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const resumeHold = Promise.withResolvers<void>();
    try {
      const canonical = await fs.realpath(container());
      const now = Date.now();

      // Expired explicit deadline rejects before writing.
      const m1 = native.createKeychainMailbox(canonical);
      await expect(
        m1.publish(
          randomUUID(),
          JSON.stringify({ nonce: randomUUID(), operations: [SET], expiresAt: now + 5000 }),
          now,
          now - 1,
        ),
      ).rejects.toThrow("ahead of its first read");
      expect(existsSync(mailbox(canonical).requests)).toBe(false);

      // setPublishDeadline updates a 3-arg publish whose original deadline was absent.
      const m2 = native.createKeychainMailbox(canonical);
      m2.setPublishDeadline(now - 1);
      await expect(
        m2.publish(
          randomUUID(),
          JSON.stringify({ nonce: randomUUID(), operations: [SET], expiresAt: now + 5000 }),
          now,
        ),
      ).rejects.toThrow("ahead of its first read");

      // cancelPublish before rename blocks publish; cancelPublish after rename reports alreadyPublished=true.
      const m3 = native.createKeychainMailbox(canonical);
      expect(m3.cancelPublish()).toBe(false);
      await expect(
        m3.publish(
          randomUUID(),
          JSON.stringify({ nonce: randomUUID(), operations: [SET], expiresAt: now + 5000 }),
          now,
        ),
      ).rejects.toThrow("ahead of its first read");

      // Race large writes (512 KiB so .pending write runs asynchronously) against cancelPublish().
      const largeData = Buffer.alloc(512 * 1024, "x").toString("base64");
      for (let i = 0; i < 20; i++) {
        const raceDir = await fs.realpath(container());
        const mb = native.createKeychainMailbox(raceDir);
        const raceNow = Date.now();
        const raceNonce = randomUUID();
        const raceBody = JSON.stringify({
          nonce: raceNonce,
          expiresAt: raceNow + 5000,
          operations: [{ ...SET, data: largeData }],
        });
        const pub = mb.publish(raceNonce, raceBody, raceNow).then(
          (name) => ({ ok: true as const, name }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        if (i % 4 > 0) await Bun.sleep(i % 4);
        const alreadyPublished = mb.cancelPublish();
        const outcome = await pub;
        const reqDir = mailbox(raceDir).requests;
        const files = existsSync(reqDir) ? readdirSync(reqDir) : [];
        if (alreadyPublished) {
          expect(outcome.ok).toBe(true);
          if (outcome.ok) expect(files).toEqual([outcome.name]);
        } else {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok)
            expect((outcome.error as Error).message).toContain("ahead of its first read");
          expect(files).toEqual([]);
        }
      }

      // Deterministic gate attachment test: waits for setDeadline callback instead of an arbitrary sleep.
      const bundleId = "dev.test.keychain";
      const started = Promise.withResolvers<void>();
      const attached = Promise.withResolvers<void>();
      let observedDeadline: number | undefined;
      let cancelledGate = false;
      owner = await startKeychainSessionQueue(
        "KEYCHAIN-ATTACH-DEADLINE",
        () => true,
        async () => canonical,
        async (_bundleId, _container, _operations, options) => {
          const unregister = options.registerPublishGate?.({
            setDeadline: (deadline) => {
              observedDeadline = deadline;
              attached.resolve();
            },
            cancelPublish: () => {
              cancelledGate = true;
              return false;
            },
          });
          try {
            started.resolve();
            await resumeHold.promise;
            return { applied: false };
          } finally {
            unregister?.();
          }
        },
        { syncDeliveryTimeoutMs: 120, timerIntervalMs: 5_000 },
      );
      owner.activate();
      const waiting = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await started.promise;
      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await attached.promise;
      expect(observedDeadline).toBeTypeOf("number");
      expect(JSON.parse(await syncPromise)).toEqual({ published: false });
      expect(cancelledGate).toBe(true);
      resumeHold.resolve();
      expect(((await waiting) as Error).message).toContain("ahead of its first read");
    } finally {
      resumeHold.resolve();
      await owner?.stop();
      state.restore();
    }
  });

  test("treats cancelPublish() returning true as published:true and caps host deadline from helper deadlineMs", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const finishPublished = Promise.withResolvers<void>();
    const holdDeadline = Promise.withResolvers<void>();
    try {
      const root = container();
      const bundleId = "dev.test.keychain";
      const startedPublished = Promise.withResolvers<void>();
      const capStarted = Promise.withResolvers<void>();
      const capAttached = Promise.withResolvers<void>();
      const exhaustedInitialDone = Promise.withResolvers<void>();
      let phase: "beat-deadline" | "cap-deadline" | "exhausted-margin" = "beat-deadline";
      let capObservedDeadline: number | undefined;
      let exhaustedDispatches = 0;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-DEADLINE-CAP",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          if (phase === "beat-deadline") {
            const unregister = options.registerPublishGate?.({
              setDeadline: () => {},
              cancelPublish: () => true,
            });
            try {
              startedPublished.resolve();
              await finishPublished.promise;
              options.onPublish();
              return { applied: true, results: operations.map(() => ({ status: 0 })) };
            } finally {
              unregister?.();
            }
          }
          if (phase === "cap-deadline") {
            const unregister = options.registerPublishGate?.({
              setDeadline: (deadline) => {
                capObservedDeadline = deadline;
                capAttached.resolve();
              },
              cancelPublish: () => false,
            });
            try {
              capStarted.resolve();
              await holdDeadline.promise;
              return { applied: false };
            } finally {
              unregister?.();
            }
          }
          exhaustedDispatches++;
          return { applied: false };
        },
        { syncDeliveryTimeoutMs: 4_500, timerIntervalMs: 5_000 },
      );
      owner.activate();

      // Case 1: rename beat cancelPublish() -> sync returns published:true even right at timeout.
      const beatWaiting = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await startedPublished.promise;
      const beatSync = syncRequest(
        owner.syncPath,
        JSON.stringify({ bundleId, deadlineMs: Date.now() + 1_550 }) + "\n",
      );
      expect(JSON.parse(await beatSync)).toEqual({ published: true });
      finishPublished.resolve();
      expect(await beatWaiting).toEqual({ applied: true, results: [{ status: 0 }] });

      // Case 2: helper deadlineMs +1800ms caps publishDeadline to <= deadlineMs - 1500ms (~300ms vs 4500ms default).
      phase = "cap-deadline";
      const capWaiting = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await capStarted.promise;
      const sentDeadlineMs = Date.now() + 1_800;
      const capSync = syncRequest(
        owner.syncPath,
        JSON.stringify({ bundleId, deadlineMs: sentDeadlineMs }) + "\n",
      );
      await capAttached.promise;
      expect(capObservedDeadline).toBeLessThanOrEqual(sentDeadlineMs - 1_500);
      expect(JSON.parse(await capSync)).toEqual({ published: false });
      holdDeadline.resolve();
      expect(((await capWaiting) as Error).message).toContain("ahead of its first read");

      // Case 3: helper deadlineMs < 1500ms away fails immediately without dispatching.
      phase = "exhausted-margin";
      const exhaustedWait = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => exhaustedInitialDone.resolve() },
        )
        .catch((error: unknown) => error);
      await exhaustedInitialDone.promise;
      const countBeforeExhausted = exhaustedDispatches;
      expect(
        JSON.parse(
          await syncRequest(
            owner.syncPath,
            JSON.stringify({ bundleId, deadlineMs: Date.now() + 1_000 }) + "\n",
          ),
        ),
      ).toEqual({ published: false });
      expect(exhaustedDispatches).toBe(countBeforeExhausted);
      expect(((await exhaustedWait) as Error).message).toContain("ahead of its first read");
    } finally {
      finishPublished.resolve();
      holdDeadline.resolve();
      await owner?.stop();
      state.restore();
    }
  });

  test("drops earlier queued writes when a withdrawn relaunch was observed by startup sync, but keeps them when unobserved", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let holdAfterPublish = Promise.withResolvers<void>();
    try {
      const root = container();
      const bundleId = "dev.test.keychain";
      const firstOp: KeychainOperation = { ...SET, data: Buffer.from("first").toString("base64") };
      const relaunchOp: KeychainOperation = {
        ...SET,
        data: Buffer.from("relaunch").toString("base64"),
      };
      const secondQueuedOp: KeychainOperation = {
        ...SET,
        data: Buffer.from("second").toString("base64"),
      };
      let mode: "closed" | "relaunch-withdraw" | "open" = "closed";
      let dispatches = 0;
      let publishedSignal = Promise.withResolvers<void>();
      let initialQueuedDone = Promise.withResolvers<void>();
      owner = await startKeychainSessionQueue(
        "KEYCHAIN-WITHDRAWN-RELAUNCH",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (mode === "closed" && !options.relaunch) {
            initialQueuedDone.resolve();
            return { applied: false };
          }
          if (mode === "relaunch-withdraw" && options.relaunch) {
            options.onPublish();
            publishedSignal.resolve();
            await holdAfterPublish.promise;
            options.onWithdraw();
            throw new Error(
              `${bundleId} restarted but did not apply the change, so nothing changed.`,
            );
          }
          if (mode === "open") {
            options.onPublish();
            return { applied: true, results: operations.map(() => ({ status: 0 })) };
          }
          return { applied: false };
        },
        { timerIntervalMs: 25 },
      );
      owner.activate();

      // Case 1: startup sync observed the published relaunch, so a withdrawn relaunch drops prior queued writes.
      const observedQueued = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await initialQueuedDone.promise;
      await Bun.sleep(5);
      mode = "relaunch-withdraw";
      const observedRelaunch = owner
        .submit(bundleId, {
          bundleId,
          operations: [relaunchOp],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await publishedSignal.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: true });
      const dispatchesAtThrow = dispatches;
      holdAfterPublish.resolve();
      expect(((await observedRelaunch) as Error).message).toContain(
        "restarted but did not apply the change",
      );
      expect(((await observedQueued) as Error).message).toContain("ahead of its first read");
      mode = "open";
      await Bun.sleep(70);
      expect(dispatches).toBe(dispatchesAtThrow);

      // Case 2: no startup sync observed the failed relaunch, so prior queued writes stay queued for open.
      mode = "closed";
      initialQueuedDone = Promise.withResolvers<void>();
      publishedSignal = Promise.withResolvers<void>();
      holdAfterPublish = Promise.withResolvers<void>();
      const preservedQueued = owner.submit(bundleId, {
        bundleId,
        operations: [secondQueuedOp],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await initialQueuedDone.promise;
      await Bun.sleep(5);
      mode = "relaunch-withdraw";
      const unobservedRelaunch = owner
        .submit(bundleId, {
          bundleId,
          operations: [relaunchOp],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await publishedSignal.promise;
      holdAfterPublish.resolve();
      expect(((await unobservedRelaunch) as Error).message).toContain(
        "restarted but did not apply the change",
      );
      mode = "open";
      expect(await preservedQueued).toEqual({ applied: true, results: [{ status: 0 }] });
    } finally {
      holdAfterPublish.resolve();
      await owner?.stop();
      state.restore();
    }
  });

  test("cancels registered native publish gate on session stop() and keeps requests dir empty", async () => {
    const state = useTempStateDir();
    let owner1: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let owner2: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let createSpy: ReturnType<typeof spyOn<typeof native, "createKeychainMailbox">> | undefined;
    const gateRelease = Promise.withResolvers<void>();
    try {
      const root1 = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const enteredDispatch = Promise.withResolvers<void>();
      let cancelledByStop = false;

      // Subcase A: onParentAbort calls cancelPublish() synchronously and translates cancellation to session-ended.
      owner1 = await startKeychainSessionQueue(
        "KEYCHAIN-STOP-CANCEL-GATE",
        () => true,
        async () => root1,
        async (_bundleId, _container, _operations, options) => {
          const unregister = options.registerPublishGate?.({
            setDeadline: () => {},
            cancelPublish: () => {
              cancelledByStop = true;
              return false;
            },
          });
          try {
            enteredDispatch.resolve();
            await gateRelease.promise;
            if (cancelledByStop) {
              throw new simKeychain.KeychainStartupWindowMissedError(
                "The app started before the queued Keychain write could be delivered ahead of its first read.",
              );
            }
            return { applied: false };
          } finally {
            unregister?.();
          }
        },
        { timerIntervalMs: 5_000 },
      );
      owner1.activate();
      const waiting1 = owner1
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await enteredDispatch.promise;
      const stopPromise = owner1.stop();
      expect(cancelledByStop).toBe(true);
      gateRelease.resolve();
      const err1 = (await waiting1) as Error;
      expect(err1.message).toBe("The Keychain session has ended.");
      expect(err1.message).not.toContain("ahead of its first read");
      await stopPromise;

      // Subcase B: real requestKeychain + KeychainMailbox.PublishGate cancelled mid-write by owner.stop().
      const root2 = await fs.realpath(container());
      const largeOp: KeychainOperation = {
        ...SET,
        data: Buffer.alloc(512 * 1024, "s").toString("base64"),
      };
      const nativePublishStarted = Promise.withResolvers<void>();
      const origCreateMailbox = native.createKeychainMailbox;
      createSpy = spyOn(native, "createKeychainMailbox").mockImplementation((dir) => {
        const mb = origCreateMailbox(dir);
        const origPublish = mb.publish.bind(mb);
        mb.publish = (nonce, request, now, deadline) => {
          const promise = origPublish(nonce, request, now, deadline);
          nativePublishStarted.resolve();
          return promise;
        };
        return mb;
      });
      owner2 = await startKeychainSessionQueue(
        "KEYCHAIN-STOP-NATIVE-RACE",
        () => true,
        async () => root2,
        async (_bundleId, c, ops, options) => {
          const results = await requestKeychain(c, ops, {
            timeoutMs: 2_000,
            signal: options.signal,
            registerPublishGate: options.registerPublishGate,
            onPublish: options.onPublish,
            onWithdraw: options.onWithdraw,
          });
          return results ? { applied: true, results } : { applied: false };
        },
        { timerIntervalMs: 5_000 },
      );
      owner2.activate();
      const waiting2 = owner2
        .submit(bundleId, {
          bundleId,
          operations: [largeOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await nativePublishStarted.promise;
      await owner2.stop();
      const err2 = (await waiting2) as Error;
      expect(err2.message).toContain("Keychain session");
      const reqDir = mailbox(root2).requests;
      expect(existsSync(reqDir) ? readdirSync(reqDir) : []).toEqual([]);
    } finally {
      createSpy?.mockRestore();
      gateRelease.resolve();
      await owner1?.stop();
      await owner2?.stop();
      state.restore();
    }
  });

  test("gives an unobserved expiry retry a fresh publication slot so startup sync waits for the surviving write", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let nowSpy: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
    const allowRetryPublish = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const firstOp: KeychainOperation = { ...SET, data: Buffer.from("first").toString("base64") };
      const secondOp: KeychainOperation = {
        ...SET,
        data: Buffer.from("second").toString("base64"),
      };
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      let mode: "closed" | "expire-and-retry" = "closed";
      let attempt = 0;
      const retryEntered = Promise.withResolvers<void>();
      const retryAttached = Promise.withResolvers<void>();

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-RETRY-FRESH-SLOT",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          if (mode === "closed") return { applied: false };
          attempt++;
          if (attempt === 1) {
            expect(operations).toEqual([firstOp, secondOp]);
            // First poll publishes unobserved, then helper reports expiry -> retry must use a fresh slot.
            options.onPublish();
            offsetMs = 3_600_500;
            throw new KeychainRequestExpiredError("expired before sync joined");
          }
          expect(operations).toEqual([secondOp]);
          const unregister = options.registerPublishGate?.({
            setDeadline: () => retryAttached.resolve(),
            cancelPublish: () => false,
          });
          try {
            retryEntered.resolve();
            await allowRetryPublish.promise;
            options.onPublish();
            return { applied: true, results: operations.map(() => ({ status: 0 })) };
          } finally {
            unregister?.();
          }
        },
        { syncDeliveryTimeoutMs: 500, timerIntervalMs: 25 },
      );
      owner.activate();

      const firstWait = owner
        .submit(bundleId, {
          bundleId,
          operations: [firstOp],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await Bun.sleep(10);
      offsetMs = 10_000;
      const secondWait = owner.submit(bundleId, {
        bundleId,
        operations: [secondOp],
        relaunch: false,
        keepPending: true,
        waitForConfirmation: true,
      });
      await Bun.sleep(10);
      offsetMs = 3_599_000;
      mode = "expire-and-retry";

      // Hold attempt 2 right before publication and let startup sync join it.
      await retryEntered.promise;
      let syncSettled = false;
      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n").then(
        (reply) => {
          syncSettled = true;
          return reply;
        },
      );
      const winner = await Promise.race([
        retryAttached.promise.then(() => "attached" as const),
        syncPromise.then((reply) => ({ earlyReply: reply })),
      ]);
      expect(winner).toBe("attached");
      await Bun.sleep(20);
      expect(syncSettled).toBe(false);

      allowRetryPublish.resolve();
      expect(JSON.parse(await syncPromise)).toEqual({ published: true });
      expect(((await firstWait) as Error).message).toContain("expired before it applied");
      expect(await secondWait).toEqual({ applied: true, results: [{ status: 0 }] });
      expect(attempt).toBe(2);
    } finally {
      allowRetryPublish.resolve();
      nowSpy?.mockRestore();
      await owner?.stop();
      state.restore();
    }
  });

  test("reports session-ended when stop() runs during container lookup", async () => {
    const state = useTempStateDir();
    let owner1: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let owner2: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const resolveLookup1 = Promise.withResolvers<string | null>();
    const rejectLookup2 = Promise.withResolvers<string | null>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";

      // Subcase 1: stop() while resolveContainer succeeds -> caller gets "The Keychain session has ended."
      const enteredLookup1 = Promise.withResolvers<void>();
      owner1 = await startKeychainSessionQueue(
        "KEYCHAIN-STOP-LOOKUP-RESOLVE",
        () => true,
        async () => {
          enteredLookup1.resolve();
          return resolveLookup1.promise;
        },
        async () => ({ applied: false }),
        { timerIntervalMs: 5_000 },
      );
      owner1.activate();
      const waiting1 = owner1
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await enteredLookup1.promise;
      const stop1 = owner1.stop();
      resolveLookup1.resolve(root);
      await stop1;
      expect(((await waiting1) as Error).message).toBe("The Keychain session has ended.");

      // Subcase 2: stop() while fromAppSync resolveContainer rejects -> queued writer gets session-ended, not first-read.
      let syncPhase = false;
      const enteredInitial = Promise.withResolvers<void>();
      const enteredSyncLookup = Promise.withResolvers<void>();
      owner2 = await startKeychainSessionQueue(
        "KEYCHAIN-STOP-LOOKUP-REJECT",
        () => true,
        async () => {
          if (!syncPhase) return root;
          enteredSyncLookup.resolve();
          return rejectLookup2.promise;
        },
        async () => {
          enteredInitial.resolve();
          return { applied: false };
        },
        { syncDeliveryTimeoutMs: 500, timerIntervalMs: 5_000 },
      );
      owner2.activate();
      const queuedReady = Promise.withResolvers<void>();
      const waiting2 = owner2
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queuedReady.resolve() },
        )
        .catch((error: unknown) => error);
      await enteredInitial.promise;
      await queuedReady.promise;
      syncPhase = true;
      const syncPromise = syncRequest(owner2.syncPath, JSON.stringify({ bundleId }) + "\n");
      await enteredSyncLookup.promise;
      const stop2 = owner2.stop();
      rejectLookup2.reject(new Error("simctl aborted"));
      await stop2;
      // stop() destroys active sync sockets immediately, so syncRequest may see EOF or { published: false }.
      const syncReply = await syncPromise;
      if (syncReply) expect(JSON.parse(syncReply)).toEqual({ published: false });
      const err2 = (await waiting2) as Error;
      expect(err2.message).toContain("session ended");
      expect(err2.message).not.toContain("ahead of its first read");
    } finally {
      resolveLookup1.resolve(null);
      rejectLookup2.resolve(null);
      await owner1?.stop();
      await owner2?.stop();
      state.restore();
    }
  });

  test("hands off startup sync directly to an overlapping queued command instead of enqueueing behind it", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const releaseA = Promise.withResolvers<void>();
    const holdLookupB = Promise.withResolvers<string | null>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const enteredA = Promise.withResolvers<void>();
      const syncedA = Promise.withResolvers<void>();
      const enteredLookupB = Promise.withResolvers<void>();
      let lookupCalls = 0;
      let dispatches = 0;
      let appOpen = false;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-OVERLAP-HANDOFF",
        () => true,
        async () => {
          lookupCalls++;
          if (lookupCalls === 2) {
            enteredLookupB.resolve();
            return holdLookupB.promise;
          }
          return root;
        },
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (dispatches === 1) {
            const unregister = options.registerPublishGate?.({
              setDeadline: () => syncedA.resolve(),
              cancelPublish: () => false,
            });
            try {
              enteredA.resolve();
              await releaseA.promise;
              return { applied: false };
            } finally {
              unregister?.();
            }
          }
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 120, timerIntervalMs: 25 },
      );
      owner.activate();

      const cmdA = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await enteredA.promise;

      // Enqueue command B directly behind A before startup sync arrives.
      const cmdB = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);

      // Sync joins A first (proved by syncedA), then A finishes unpublished and hands off directly to B.
      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await syncedA.promise;
      releaseA.resolve();
      await enteredLookupB.promise;
      expect(JSON.parse(await syncPromise)).toEqual({ published: false });

      // Release B's container lookup after the sync deadline; B and parked A must reject rather than apply late.
      appOpen = true;
      holdLookupB.resolve(root);
      expect(((await cmdA) as Error).message).toContain("ahead of its first read");
      expect(((await cmdB) as Error).message).toContain("ahead of its first read");
      await Bun.sleep(70);
      expect(dispatches).toBe(1);
    } finally {
      releaseA.resolve();
      holdLookupB.resolve(null);
      await owner?.stop();
      state.restore();
    }
  });

  test("cancels queued command B when head command A hits the startup deadline first and clears pending", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let nowSpy: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
    const expireA = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      const enteredA = Promise.withResolvers<void>();
      const syncedA = Promise.withResolvers<void>();
      let dispatches = 0;
      let appOpen = false;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-HEAD-DEADLINE-EXIT",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (dispatches === 1) {
            const unregister = options.registerPublishGate?.({
              setDeadline: () => syncedA.resolve(),
              cancelPublish: () => false,
            });
            try {
              enteredA.resolve();
              await expireA.promise;
              throw new simKeychain.KeychainStartupWindowMissedError(
                simKeychain.STARTUP_WINDOW_MISSED_MESSAGE,
              );
            } finally {
              unregister?.();
            }
          }
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 5_000, timerIntervalMs: 25 },
      );
      owner.activate();

      const cmdA = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      await enteredA.promise;

      const cmdB = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);

      // Sync attaches to A; A hits the startup deadline BEFORE the JS timeout fires -> B has not entered pending yet!
      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await syncedA.promise;
      offsetMs = 6_000;
      expireA.resolve();

      expect(JSON.parse(await syncPromise)).toEqual({ published: false });
      expect(((await cmdA) as Error).message).toContain("ahead of its first read");
      expect(((await cmdB) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(1);
    } finally {
      expireA.resolve();
      nowSpy?.mockRestore();
      await owner?.stop();
      state.restore();
    }
  });

  test("drops earlier parked writes when a relaunch fails before publishing after startup sync released the app", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const rejectLookup = Promise.withResolvers<string | null>();
    const holdRelaunchDispatch = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      let failRelaunchLookup = false;
      const enteredRelaunchLookup = Promise.withResolvers<void>();
      const enteredRelaunchDispatch = Promise.withResolvers<void>();
      let relaunchMode: "lookup-fail" | "dispatch-fail" = "lookup-fail";
      let appOpen = false;
      let dispatches = 0;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-RELAUNCH-FAIL-AFTER-SYNC",
        () => true,
        async () => {
          if (failRelaunchLookup) {
            enteredRelaunchLookup.resolve();
            return rejectLookup.promise;
          }
          return root;
        },
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (options.relaunch && relaunchMode === "dispatch-fail") {
            enteredRelaunchDispatch.resolve();
            await holdRelaunchDispatch.promise;
            throw new Error("launch failed before publishing");
          }
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 60, timerIntervalMs: 25 },
      );
      owner.activate();

      // Subcase 1: relaunch's resolveContainer holds past sync timeout, then rejects -> parked write fails cleanly.
      const queued1 = Promise.withResolvers<void>();
      const parked1 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued1.resolve() },
        )
        .catch((error: unknown) => error);
      await queued1.promise;

      failRelaunchLookup = true;
      const relaunch1 = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await enteredRelaunchLookup.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      const countBeforeLookupFail = dispatches;
      rejectLookup.reject(new Error("simctl container lookup failed"));
      expect(((await relaunch1) as Error).message).toBe("simctl container lookup failed");
      expect(((await parked1) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(countBeforeLookupFail);

      // Subcase 2: relaunch dispatch holds past sync timeout, then throws before publishing -> parked write fails.
      failRelaunchLookup = false;
      appOpen = false;
      relaunchMode = "dispatch-fail";
      const queued2 = Promise.withResolvers<void>();
      const parked2 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued2.resolve() },
        )
        .catch((error: unknown) => error);
      await queued2.promise;

      const relaunch2 = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await enteredRelaunchDispatch.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      const countBeforeDispatchFail = dispatches;
      holdRelaunchDispatch.resolve();
      expect(((await relaunch2) as Error).message).toBe("launch failed before publishing");
      expect(((await parked2) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(countBeforeDispatchFail);
    } finally {
      rejectLookup.resolve(null);
      holdRelaunchDispatch.resolve();
      await owner?.stop();
      state.restore();
    }
  });

  test("cancels queued command B when a sync-created delivery hits the startup deadline first", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let nowSpy: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
    const releaseSyncDispatch = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      const enteredSyncDispatch = Promise.withResolvers<void>();
      let sawFromAppSync = false;
      let dispatchesAfterSync = 0;
      let appOpen = false;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-SYNC-CREATED-DEADLINE-EXIT",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          if (options.fromAppSync) {
            sawFromAppSync = true;
            enteredSyncDispatch.resolve();
            await releaseSyncDispatch.promise;
            throw new simKeychain.KeychainStartupWindowMissedError(
              simKeychain.STARTUP_WINDOW_MISSED_MESSAGE,
            );
          }
          if (sawFromAppSync) dispatchesAfterSync++;
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 5_000, timerIntervalMs: 25 },
      );
      owner.activate();

      const queuedA = Promise.withResolvers<void>();
      const cmdA = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queuedA.resolve() },
        )
        .catch((error: unknown) => error);
      await queuedA.promise;

      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await enteredSyncDispatch.promise;

      // Queue command B behind the sync-created delivery while it is awaiting publish.
      const cmdB = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);

      // Sync-created delivery hits the deadline before the JS timeout fires -> B must still be cancelled.
      offsetMs = 6_000;
      releaseSyncDispatch.resolve();

      expect(JSON.parse(await syncPromise)).toEqual({ published: false });
      expect(sawFromAppSync).toBe(true);
      expect(((await cmdA) as Error).message).toContain("ahead of its first read");
      expect(((await cmdB) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatchesAfterSync).toBe(0);
    } finally {
      releaseSyncDispatch.resolve();
      nowSpy?.mockRestore();
      await owner?.stop();
      state.restore();
    }
  });

  test("drops command B when both sync-created delivery A and queued command B finish unpublished before the deadline", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const releaseSyncA = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const enteredSyncA = Promise.withResolvers<void>();
      const enteredB = Promise.withResolvers<void>();
      let sawFromAppSync = false;
      let lateDispatches = 0;
      let appOpen = false;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-SYNC-UNPUBLISHED-BOTH",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          if (options.fromAppSync) {
            sawFromAppSync = true;
            enteredSyncA.resolve();
            await releaseSyncA.promise;
            return { applied: false };
          }
          if (sawFromAppSync && !appOpen) {
            enteredB.resolve();
            return { applied: false };
          }
          if (!appOpen) return { applied: false };
          lateDispatches++;
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 5_000, timerIntervalMs: 25 },
      );
      owner.activate();

      const queuedA = Promise.withResolvers<void>();
      const cmdA = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queuedA.resolve() },
        )
        .catch((error: unknown) => error);
      await queuedA.promise;

      const syncPromise = syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n");
      await enteredSyncA.promise;

      const cmdB = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);

      // Both sync-created delivery A and handed-off B finish unpublished well before the 5 s deadline.
      releaseSyncA.resolve();
      await enteredB.promise;

      expect(JSON.parse(await syncPromise)).toEqual({ published: false });
      expect(sawFromAppSync).toBe(true);
      expect(((await cmdA) as Error).message).toContain("ahead of its first read");
      expect(((await cmdB) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(lateDispatches).toBe(0);
    } finally {
      releaseSyncA.resolve();
      await owner?.stop();
      state.restore();
    }
  });

  test("does not retry a released relaunch when an older parked write expires before publishing", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let nowSpy: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
    const releaseRelaunch = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      const realNow = Date.now.bind(Date);
      let offsetMs = 0;
      nowSpy = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      const enteredRelaunch = Promise.withResolvers<void>();
      let appOpen = false;
      let dispatches = 0;
      let relaunchDispatches = 0;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-RELAUNCH-EXPIRY-AFTER-SYNC",
        () => true,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (options.relaunch) {
            relaunchDispatches++;
            enteredRelaunch.resolve();
            await releaseRelaunch.promise;
            throw new KeychainRequestExpiredError(
              "The Keychain request expired before the app handled it.",
            );
          }
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 60, timerIntervalMs: 25 },
      );
      owner.activate();

      const queued1 = Promise.withResolvers<void>();
      const older1 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued1.resolve() },
        )
        .catch((error: unknown) => error);
      await queued1.promise;

      offsetMs = 30 * 60 * 1000;
      const queued2 = Promise.withResolvers<void>();
      const younger2 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued2.resolve() },
        )
        .catch((error: unknown) => error);
      await queued2.promise;

      const relaunch = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await enteredRelaunch.promise;

      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });

      // Oldest write expires while relaunch awaits publish after startup sync already released the app.
      offsetMs = 61 * 60 * 1000;
      const dispatchesBefore = dispatches;
      releaseRelaunch.resolve();

      const relaunchError = await relaunch;
      expect(relaunchError).toBeInstanceOf(KeychainRequestExpiredError);
      expect(relaunchDispatches).toBe(1);
      expect(((await older1) as Error).message).toContain("expired before it applied");
      expect(((await younger2) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(dispatchesBefore);
    } finally {
      releaseRelaunch.resolve();
      nowSpy?.mockRestore();
      await owner?.stop();
      state.restore();
    }
  });

  test("drops earlier parked writes when a relaunch fails size validation after startup sync released the app", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const holdLookup = Promise.withResolvers<string | null>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      let holdNextLookup = false;
      const enteredRelaunchLookup = Promise.withResolvers<void>();
      let appOpen = false;
      let dispatches = 0;

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-RELAUNCH-SIZE-FAIL",
        () => true,
        async () => {
          if (holdNextLookup) {
            holdNextLookup = false;
            enteredRelaunchLookup.resolve();
            return holdLookup.promise;
          }
          return root;
        },
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 60, timerIntervalMs: 25 },
      );
      owner.activate();

      const fullBatch: KeychainOperation[] = Array.from({ length: 256 }, (_, index) => ({
        ...SET,
        account: Buffer.from(`acct-${index}`).toString("base64"),
      }));

      // Subcase 1: startup sync times out during relaunch lookup, then combined 257 ops fail checkSize().
      const queued1 = Promise.withResolvers<void>();
      const parked1 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: fullBatch,
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued1.resolve() },
        )
        .catch((error: unknown) => error);
      await queued1.promise;

      holdNextLookup = true;
      const relaunch1 = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      await enteredRelaunchLookup.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      const dispatchesBeforeSizeFail = dispatches;
      holdLookup.resolve(root);
      expect(((await relaunch1) as Error).message).toContain("Too many Keychain operations");
      expect(((await parked1) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(dispatchesBeforeSizeFail);

      // Subcase 2: unobserved control keeps the 256 parked writes intact and applies them when app opens.
      appOpen = false;
      const queued2 = Promise.withResolvers<void>();
      const parked2 = owner.submit(
        bundleId,
        {
          bundleId,
          operations: fullBatch,
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        },
        { onQueued: () => queued2.resolve() },
      );
      await queued2.promise;

      const relaunch2 = owner
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: true,
          keepPending: false,
        })
        .catch((error: unknown) => error);
      expect(((await relaunch2) as Error).message).toContain("Too many Keychain operations");
      appOpen = true;
      expect(await parked2).toEqual({
        applied: true,
        results: fullBatch.map(() => ({ status: 0 })),
      });
    } finally {
      holdLookup.resolve(null);
      await owner?.stop();
      state.restore();
    }
  });

  test("drops earlier parked writes when a relaunch returns unapplied after startup sync released the app, respecting queue ownership", async () => {
    const state = useTempStateDir();
    let owner: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    let owner3: Awaited<ReturnType<typeof startKeychainSessionQueue>> | undefined;
    const holdRelaunch1 = Promise.withResolvers<void>();
    const holdRelaunch2 = Promise.withResolvers<void>();
    try {
      const root = await fs.realpath(container());
      const bundleId = "dev.test.keychain";
      let owned = true;
      let appOpen = false;
      let dispatches = 0;
      let relaunchRun = 0;
      const enteredRelaunch1 = Promise.withResolvers<void>();
      const enteredRelaunch2 = Promise.withResolvers<void>();

      owner = await startKeychainSessionQueue(
        "KEYCHAIN-RELAUNCH-UNAPPLIED-OWNERSHIP",
        () => owned,
        async () => root,
        async (_bundleId, _container, operations, options) => {
          dispatches++;
          if (options.relaunch) {
            relaunchRun++;
            if (relaunchRun === 1) {
              enteredRelaunch1.resolve();
              await holdRelaunch1.promise;
            } else {
              enteredRelaunch2.resolve();
              await holdRelaunch2.promise;
            }
            return { applied: false };
          }
          if (!appOpen) return { applied: false };
          options.onPublish();
          return { applied: true, results: operations.map(() => ({ status: 0 })) };
        },
        { syncDeliveryTimeoutMs: 60, timerIntervalMs: 25 },
      );
      owner.activate();

      // Subcase 1: owned relaunch returns { applied: false } after sync timeout -> startup-window message.
      const queued1 = Promise.withResolvers<void>();
      const parked1 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued1.resolve() },
        )
        .catch((error: unknown) => error);
      await queued1.promise;

      const relaunch1 = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: true,
        keepPending: false,
      });
      await enteredRelaunch1.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      const dispatchesBefore1 = dispatches;
      holdRelaunch1.resolve();
      expect(await relaunch1).toEqual({ applied: false });
      expect(((await parked1) as Error).message).toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(dispatchesBefore1);

      // Subcase 2: ownership lost before relaunch returns { applied: false } -> session-ended message.
      appOpen = false;
      const queued2 = Promise.withResolvers<void>();
      const parked2 = owner
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued2.resolve() },
        )
        .catch((error: unknown) => error);
      await queued2.promise;

      const relaunch2 = owner.submit(bundleId, {
        bundleId,
        operations: [SET],
        relaunch: true,
        keepPending: false,
      });
      await enteredRelaunch2.promise;
      expect(
        JSON.parse(await syncRequest(owner.syncPath, JSON.stringify({ bundleId }) + "\n")),
      ).toEqual({ published: false });
      owned = false;
      const dispatchesBefore2 = dispatches;
      holdRelaunch2.resolve();
      expect(await relaunch2).toEqual({ applied: false });
      const parked2Message = ((await parked2) as Error).message;
      expect(parked2Message).toBe("The Keychain session ended before the write applied.");
      expect(parked2Message).not.toContain("ahead of its first read");
      appOpen = true;
      await Bun.sleep(70);
      expect(dispatches).toBe(dispatchesBefore2);

      // Subcase 3: ownership lost while syncForApp cancels an in-flight non-relaunch command B.
      let owned3 = true;
      let dispatches3 = 0;
      const syncedB = Promise.withResolvers<void>();
      owner3 = await startKeychainSessionQueue(
        "KEYCHAIN-SYNC-OWNERSHIP-LOST",
        () => owned3,
        async () => root,
        async (_bundleId, _container, _operations, options) => {
          if (dispatches3++ === 0) return { applied: false };
          const unregister = options.registerPublishGate?.({
            setDeadline: () => syncedB.resolve(),
            cancelPublish: () => false,
          });
          try {
            await new Promise<never>((_resolve, reject) => {
              if (options.signal.aborted) {
                reject(options.signal.reason);
                return;
              }
              options.signal.addEventListener("abort", () => reject(options.signal.reason), {
                once: true,
              });
            });
          } finally {
            unregister?.();
          }
          return { applied: false };
        },
        { syncDeliveryTimeoutMs: 120, timerIntervalMs: 5_000 },
      );
      owner3.activate();

      const queued3 = Promise.withResolvers<void>();
      const parked3 = owner3
        .submit(
          bundleId,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => queued3.resolve() },
        )
        .catch((error: unknown) => error);
      await queued3.promise;

      const cmdB = owner3
        .submit(bundleId, {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        })
        .catch((error: unknown) => error);
      const syncPromise3 = syncRequest(owner3.syncPath, JSON.stringify({ bundleId }) + "\n");
      await syncedB.promise;
      owned3 = false;
      expect(JSON.parse(await syncPromise3)).toEqual({ published: false });
      expect(((await cmdB) as Error).message).toBe("The Keychain session has ended.");
      expect(((await parked3) as Error).message).toBe(
        "The Keychain session ended before the write applied.",
      );
    } finally {
      holdRelaunch1.resolve();
      holdRelaunch2.resolve();
      await owner?.stop();
      await owner3?.stop();
      state.restore();
    }
  });

  test("sendKeychainMutation notifies onQueued only when parked and handles coalesced replies", async () => {
    const state = useTempStateDir();
    const udid = "KEYCHAIN-ONQUEUED";
    const root = container();
    const bundleId = "dev.test.keychain";
    writeLaunchState(udid, {
      bundleId,
      launchArgs: [],
      capabilities: {
        keychain: {
          name: "keychain",
          dylib: "libSimKeychainStartup.dylib",
          scope: "userApps",
          bundleId,
          ownerPid: process.pid,
        },
      },
    });
    let appOpen = false;
    const owner = await startKeychainSessionQueue(
      udid,
      () => true,
      async () => root,
      async (_bundleId, _container, operations, options) => {
        if (!appOpen) return { applied: false };
        options.onPublish();
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
      { timerIntervalMs: 25 },
    );
    owner.activate();
    try {
      let queuedCalls = 0;
      const pendingWrite = sendKeychainMutation(
        udid,
        process.pid,
        {
          bundleId,
          operations: [SET],
          relaunch: false,
          keepPending: true,
          waitForConfirmation: true,
        },
        { onQueued: () => queuedCalls++ },
      );
      const deadline = Date.now() + 2000;
      while (queuedCalls === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(queuedCalls).toBe(1);
      appOpen = true;
      expect(await pendingWrite).toEqual({ applied: true, results: [{ status: 0 }] });

      let liveQueuedCalls = 0;
      expect(
        await sendKeychainMutation(
          udid,
          process.pid,
          {
            bundleId,
            operations: [SET],
            relaunch: false,
            keepPending: true,
            waitForConfirmation: true,
          },
          { onQueued: () => liveQueuedCalls++ },
        ),
      ).toEqual({ applied: true, results: [{ status: 0 }] });
      expect(liveQueuedCalls).toBe(0);

      // Verify coalesced queued + outcome frames in a single chunk.
      const coalescedDir = await fs.mkdtemp(join(realpathSync("/tmp"), "serve-sim-keychain-"));
      try {
        await fs.chmod(coalescedDir, 0o700);
        const sockPath = join(coalescedDir, "control.sock");
        const coalescedServer = createServer((socket) => {
          socket.once("data", () => {
            socket.end('{"queued":true}\n{"outcome":{"applied":true,"results":[{"status":0}]}}\n');
          });
        });
        await new Promise<void>((resolve) => coalescedServer.listen(sockPath, resolve));
        try {
          await fs.writeFile(
            join(state.dir, `keychain-queue-${udid}-COALESCED-${process.pid}.json`),
            JSON.stringify({ pid: process.pid, path: sockPath }),
            { mode: 0o600 },
          );
          let coalescedQueued = 0;
          expect(
            await sendKeychainMutation(
              `${udid}-COALESCED`,
              process.pid,
              {
                bundleId,
                operations: [SET],
                relaunch: false,
                keepPending: true,
                waitForConfirmation: true,
              },
              { onQueued: () => coalescedQueued++ },
            ),
          ).toEqual({ applied: true, results: [{ status: 0 }] });
          expect(coalescedQueued).toBe(1);
        } finally {
          coalescedServer.close();
        }
      } finally {
        await fs.rm(coalescedDir, { recursive: true, force: true });
      }
    } finally {
      await owner.stop();
      state.restore();
    }
  });
});
