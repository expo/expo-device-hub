import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "crypto";
import { existsSync, mkdtempSync, promises as fs, readdirSync, realpathSync, statSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { execFile, execFileSync } from "child_process";
import { promisify } from "util";
import * as launchManager from "../launch-manager";
import { readLaunchState, writeLaunchState } from "../launch-state";
import * as native from "../native";
import * as simctlModule from "../simctl";
import {
  MAX_KEYCHAIN_REQUEST_BYTES,
  QUEUED_REQUEST_TTL_MS,
  requestKeychain,
  runKeychainOperations,
  type KeychainOperation,
} from "../sim-keychain";
import { useTempStateDir, withShimsAsync } from "./helpers";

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
        [child, root, String(Date.now()), '["newer"]'],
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
      await second;
      expect(completedEarly).toBe(false);
      expect(await waitForRequests(root)).toHaveLength(1);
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

  test("gives an explicitly queued request an expiry an hour out", async () => {
    const root = container();
    const before = Date.now();
    const answered = answerOnce(root, ({ nonce }) => ({ nonce, results: [{ status: 0 }] }));
    await requestKeychain(root, [SET], { timeoutMs: 3000, keepQueued: true });
    const { expiresAt } = (await answered) as unknown as { expiresAt: number };
    expect(expiresAt).toBeGreaterThanOrEqual(before + QUEUED_REQUEST_TTL_MS);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + QUEUED_REQUEST_TTL_MS);
  });

  test("writes the request privately", async () => {
    const root = container();
    const seen = (async () => {
      const [name] = await waitForRequests(root);
      return statSync(join(mailbox(root).requests, name!)).mode & 0o777;
    })();
    expect(await requestKeychain(root, [SET], { timeoutMs: 200, keepQueued: true })).toBeNull();
    expect(await seen).toBe(0o600);
    expect(statSync(mailbox(root).requests).mode & 0o777).toBe(0o700);
  });

  test("withdraws an unanswered request by default", async () => {
    const root = container();
    expect(await requestKeychain(root, [SET], { timeoutMs: 100 })).toBeNull();
    expect(readdirSync(mailbox(root).requests)).toEqual([]);
  });

  test("keeps an unanswered request queued in order when asked", async () => {
    const root = container();
    expect(await requestKeychain(root, [SET], { timeoutMs: 50, keepQueued: true })).toBeNull();
    const second = { ...SET, data: Buffer.from("newer").toString("base64") };
    expect(await requestKeychain(root, [second], { timeoutMs: 50, keepQueued: true })).toBeNull();
    const names = await waitForRequests(root, 2);
    const bodies = await Promise.all(
      names.map(async (name) =>
        JSON.parse(await fs.readFile(join(mailbox(root).requests, name), "utf-8")),
      ),
    );
    expect(bodies.map((body) => body.operations[0].data)).toEqual([SET.data, second.data]);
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

  test("uses a short expiry for a request that must not queue", async () => {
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

test("only the owning session withdraws its unclaimed CLI requests", async () => {
  const state = useTempStateDir();
  const root = container();
  const udid = "QUEUE-OWNER";
  const simctl = spyOn(simctlModule, "simctl").mockImplementation(async ([action]) =>
    action === "get_app_container" ? root : "",
  );
  try {
    writeLaunchState(udid, {
      launchArgs: [],
      capabilities: {
        keychain: {
          name: "keychain",
          ownerPid: process.pid,
          bundleId: null,
          scope: "userApps",
          dylib: "/test.dylib",
        },
      },
    });
    const dir = mailbox(root).requests;
    await requestKeychain(root, [SET], { keepQueued: true, timeoutMs: 0 });
    const unrelated = readdirSync(dir);
    for (let i = 0; i < 2; i++) {
      expect(
        await runKeychainOperations(udid, "dev.test.app", [SET], { keepQueued: true }),
      ).toEqual({ applied: false });
    }
    const names = readdirSync(dir);
    expect(names).toHaveLength(3);
    const queued = readLaunchState(udid)?.capabilities.keychain?.queuedRequests;
    expect(queued).toHaveLength(2);
    expect(JSON.stringify(queued)).not.toContain(SET.data);
    launchManager.releaseLaunchState(udid, process.ppid);
    expect(readdirSync(dir)).toHaveLength(3);
    const claimed = names.find((name) => !unrelated.includes(name))!;
    const claimedName = claimed + ".123.claimed";
    await fs.rename(join(dir, claimed), join(dir, claimedName));
    launchManager.releaseLaunchState(udid, process.pid);
    expect(readdirSync(dir).sort()).toEqual([...unrelated, claimedName].sort());
  } finally {
    simctl.mockRestore();
    state.restore();
  }
});

test("only a successful Keychain owner change retires the previous queue", async () => {
  const state = useTempStateDir();
  const root = container();
  const udid = "QUEUE-TAKEOVER";
  const keychain = { name: "keychain", scope: "userApps", dylib: "/test.dylib" } as const;
  const enable = (ownerPid: number) =>
    launchManager.enableCapabilities(udid, null, [keychain], { ownerPid, relaunch: false });
  const simctl = spyOn(simctlModule, "simctl").mockImplementation(async ([action]) =>
    action === "get_app_container" ? root : "",
  );
  try {
    await enable(process.pid);
    const queue = () => runKeychainOperations(udid, "dev.test.app", [SET], { keepQueued: true });
    await queue();
    const dir = mailbox(root).requests;
    const original = readdirSync(dir);
    expect(original).toHaveLength(1);
    await enable(process.pid);
    expect(readdirSync(dir)).toEqual(original);
    expect(readLaunchState(udid)?.capabilities.keychain?.queuedRequests).toHaveLength(1);

    // Run the standalone startup path in a second preview process. Its first commit
    // fails after publication, when rollback must still be able to restore the queue.
    const takeover = (fail: boolean) =>
      promisify(execFile)(
        process.execPath,
        [
          "-e",
          `
      import { registerCapability } from "./capabilities";
      import { applyDefaultCapabilities, readLaunchState } from "./launch-manager";
      import { keychainCapability } from "./sim-keychain";
      registerCapability({
        ...keychainCapability,
        async setEnabled() {
          return { dylib: "/test.dylib", committed() {
            if (${fail}) throw new Error("commit failed");
          }};
        },
      });
      const device = ${JSON.stringify(udid)};
      await applyDefaultCapabilities(device, null);
      const owner = readLaunchState(device)?.capabilities.keychain;
      if (owner?.ownerPid !== process.pid || owner.queuedRequests) throw new Error("queue transferred");
    `,
        ],
        { cwd: join(import.meta.dir, ".."), timeout: 10000 },
      );
    await withShimsAsync({ xcrun: "#!/bin/sh\nexit 0\n" }, async () => {
      await expect(takeover(true)).rejects.toThrow("commit failed");
      expect(readLaunchState(udid)?.capabilities.keychain?.ownerPid).toBe(process.pid);
      expect(readdirSync(dir)).toEqual(original);
      await takeover(false);
    });
    expect(readdirSync(dir)).toEqual([]);
    await enable(process.pid);
    await queue();
    await enable(process.ppid);
    expect(readdirSync(dir)).toEqual([]);
    await queue();
    launchManager.releaseLaunchState(udid, process.pid);
    expect(readdirSync(dir)).toHaveLength(1);
    launchManager.releaseLaunchState(udid, process.ppid);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    simctl.mockRestore();
    state.restore();
  }
});
