import { createHash, randomUUID } from "crypto";
import { existsSync, promises as fs } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { setTimeout as sleep } from "timers/promises";
import { z } from "zod";
import type { CapabilityDefinition } from "./capabilities/runtime/capability";
import { debugKeychain } from "./debug";
import { readLaunchState, writeLaunchState } from "./capabilities/runtime/state";
import { withLaunchStateLock } from "./capabilities/runtime/lock";
import { isCapabilityEnabled } from "./capabilities/runtime/manager";
import { isRunning } from "./app-launch-host";
import { relaunchAppWithPreparation } from "./launch-app";
import { createKeychainMailbox } from "./native";
import { dirnameOf } from "./runtime";
import { APP_NOT_INSTALLED, isContainerPath, simctl, SIMCTL_TIMEOUT_MS } from "./simctl";
import { STATE_LOCK_POLL_MS } from "./state-lock";

const __dirname = dirnameOf(import.meta.url);

export const KEYCHAIN_CAPABILITY = "keychain";

const ANSWER_TIMEOUT_MS = 3000;
// A relaunched app answers once the capability loader has loaded the dylib.
const RELAUNCH_ANSWER_TIMEOUT_MS = 20_000;
const ANSWER_POLL_MS = 25;
// A request the app claimed right at the deadline is running; its answer follows shortly.
const CLAIMED_ANSWER_GRACE_MS = 5000;
// A queued request expires, so a value seeded for a closed app cannot overwrite what the app
// stored itself long after; the app drops it unread.
export const QUEUED_REQUEST_TTL_MS = 60 * 60 * 1000;
// Same value as kMaxRequestBytes in Sources/SimKeychain/sim-keychain.m.
export const MAX_KEYCHAIN_REQUEST_BYTES = 1024 * 1024;
const MAX_KEYCHAIN_OPERATIONS = 256;

export function locateKeychainDylib(): string | null {
  const candidate = [
    join(__dirname, "..", "dist", "simkc", "libSimKeychain.dylib"),
    join(__dirname, "simkc", "libSimKeychain.dylib"),
  ].find(existsSync);
  return candidate ? resolve(candidate) : null;
}

// @ref LLP 0033#why-the-write-runs-inside-the-app — the dylib carries the app's entitlements
export const keychainCapability: CapabilityDefinition = {
  name: KEYCHAIN_CAPABILITY,
  defaultEnabled: true,
  scope: "userApps",
  loadDelayMs: 0,
  prebuiltDylib: locateKeychainDylib,
  async setEnabled({ enabled }) {
    if (!enabled) return null;
    // Declined rather than thrown: a checkout without native artifacts still starts, and a keychain
    // command then reports the capability as unavailable.
    const dylib = locateKeychainDylib();
    if (!dylib) debugKeychain("libSimKeychain.dylib is missing; keychain access stays off");
    return dylib ? { dylib } : null;
  },
};

export const KEYCHAIN_ACCESSIBLE = [
  "afterFirstUnlock",
  "afterFirstUnlockThisDeviceOnly",
  "whenUnlocked",
  "whenUnlockedThisDeviceOnly",
  "whenPasscodeSetThisDeviceOnly",
] as const;
export type KeychainAccessible = (typeof KEYCHAIN_ACCESSIBLE)[number];

/** One generic password. Attribute bytes travel as base64 because some libraries store them as data. */
export interface KeychainItemAttributes {
  /** Omitted for a library that sets no service; such a query covers the account in every service. */
  service?: string;
  account: string;
  generic?: string;
  accessGroup?: string;
  /** Store account and generic as data rather than strings; the keychain matches the stored type. */
  attributesAsData?: boolean;
}

/**
 * The items a delete matches: without an account, every item in the service; without a service,
 * the account in every service. The app refuses a query with neither.
 */
export type KeychainItemQuery = Omit<KeychainItemAttributes, "account"> & { account?: string };
export type KeychainService = { service: string; accessGroup?: string };

type KeychainValue = KeychainItemAttributes & {
  data: string;
  accessible?: KeychainAccessible;
};

export type KeychainOperation =
  | ({
      op: "set";
      /** Deleted once the set succeeds: other places the same library reads this key. */
      replaces?: KeychainItemAttributes[];
    } & KeychainValue)
  | ({ op: "clear-set"; clears: KeychainItemQuery[] } & KeychainValue)
  | ({ op: "delete" } & KeychainItemAttributes)
  | ({ op: "delete-service" } & KeychainService)
  | { op: "delete-aliases"; items: KeychainItemAttributes[] }
  | { op: "list"; service?: string; accessGroup?: string }
  | { op: "list-service-less"; keyPrefix: string; accessGroup?: string };

const KeychainListedItem = z.object({
  service: z.string(),
  account: z.string(),
  accountAsData: z.boolean().optional(),
  accessGroup: z.string().optional(),
});
export type KeychainListedItem = z.infer<typeof KeychainListedItem>;

const KeychainResult = z.object({
  status: z.number().int(),
  error: z.string().optional(),
  items: z.array(KeychainListedItem).optional(),
});
export type KeychainResult = z.infer<typeof KeychainResult>;

const KeychainAnswer = z.object({
  nonce: z.string(),
  results: z.array(KeychainResult),
  expired: z.literal(true).optional(),
});

async function keychainLockPath(container: string): Promise<string> {
  // All local writers share the lock even when their state directories differ.
  const uid = process.getuid!();
  const root = join(homedir(), "Library", "Caches", "serve-sim", "keychain-locks");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await fs.lstat(root);
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700) {
    throw new Error("The Keychain lock directory must be private and owned by this user.");
  }
  const containerId = createHash("sha256").update(container).digest("hex");
  return join(root, `${containerId}.lock`);
}

type RelaunchTarget = { udid: string; bundleId: string };

/**
 * Sends operations to the keychain dylib inside the app that owns `container`. Resolves the
 * results, or null when nothing answered in time. With `keepQueued`, an unanswered request stays
 * for the app to apply when it next starts; otherwise it is withdrawn. A relaunch publishes the
 * request between stopping and starting the app.
 */
export async function requestKeychain(
  container: string,
  operations: KeychainOperation[],
  {
    timeoutMs = ANSWER_TIMEOUT_MS,
    queueOwner,
    keepQueued = false,
    relaunch,
  }: {
    timeoutMs?: number;
    queueOwner?: { udid: string; pid: number };
    keepQueued?: boolean;
    relaunch?: RelaunchTarget;
  } = {},
): Promise<KeychainResult[] | null> {
  if (!isContainerPath(container)) throw new Error(`Not an app data container: ${container}`);
  const canonicalContainer = await fs.realpath(container);
  const lock = await keychainLockPath(canonicalContainer);
  const mailbox = createKeychainMailbox(canonicalContainer);
  // The OS releases this lock if the writer exits before its finally block runs.
  const deadline = performance.now() + 60_000;
  while (!mailbox.tryLock(lock)) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for another keychain request in ${container}.`);
    }
    await sleep(STATE_LOCK_POLL_MS);
  }
  try {
    return await requestKeychainUnlocked(
      mailbox,
      operations,
      timeoutMs,
      keepQueued,
      relaunch,
      queueOwner && { ...queueOwner, container: canonicalContainer },
    );
  } finally {
    mailbox.unlock();
  }
}

type QueueOwner = { udid: string; pid: number; container: string };

// @ref LLP 0033#running-and-closed-apps — serialize publication with disable and exit,
// but release the device lock before waiting for the app.
function publishForOwner(
  owner: QueueOwner,
  mailbox: ReturnType<typeof createKeychainMailbox>,
  publish: () => Promise<string>,
) {
  return withLaunchStateLock(owner.udid, async () => {
    const state = readLaunchState(owner.udid);
    const record = state?.capabilities[KEYCHAIN_CAPABILITY];
    if (!state || record?.ownerPids.length !== 1 || record.ownerPids[0] !== owner.pid) {
      throw new Error("The Keychain session ended. Retry in the current session.");
    }
    const name = await publish();
    try {
      (record.queuedRequests ??= []).push({
        container: owner.container,
        name,
        ownerPid: owner.pid,
      });
      writeLaunchState(owner.udid, state);
    } catch (error) {
      if (!(await mailbox.finish(name, false))) {
        throw new Error("The app may have applied the change. Check the result before retrying.", {
          cause: error,
        });
      }
      throw error;
    }
    return name;
  });
}

async function requestKeychainUnlocked(
  mailbox: ReturnType<typeof createKeychainMailbox>,
  operations: KeychainOperation[],
  timeoutMs: number,
  keepQueued: boolean,
  relaunch?: RelaunchTarget,
  owner?: QueueOwner,
): Promise<KeychainResult[] | null> {
  if (operations.length > MAX_KEYCHAIN_OPERATIONS) {
    throw new Error(
      `A keychain request can contain at most ${MAX_KEYCHAIN_OPERATIONS} operations.`,
    );
  }
  const nonce = randomUUID();
  // A host crash must not turn an immediate request into a write on a much later launch.
  // @ref LLP 0033#running-and-closed-apps — only an explicit queue request lasts an hour.
  const ttl = keepQueued
    ? QUEUED_REQUEST_TTL_MS
    : timeoutMs + CLAIMED_ANSWER_GRACE_MS + (relaunch ? SIMCTL_TIMEOUT_MS : 0);
  const requestAt = (now: number) => JSON.stringify({ nonce, expiresAt: now + ttl, operations });
  if (Buffer.byteLength(requestAt(Date.now())) > MAX_KEYCHAIN_REQUEST_BYTES) {
    throw new Error(
      `Keychain request is over ${MAX_KEYCHAIN_REQUEST_BYTES} bytes. Send fewer or smaller items.`,
    );
  }
  // @ref LLP 0033#the-mailbox — native I/O stays within opened mailbox directories.
  const publish = () => {
    // Time waiting for the device lock or for termination does not shorten the request's lifetime.
    const now = Date.now();
    return mailbox.publish(nonce, requestAt(now), now);
  };
  // Hold the device lock through publication so the new process can take the request.
  // Release it before polling; the mailbox lock already serializes this request.
  const name = relaunch
    ? await relaunchAppWithPreparation(relaunch.udid, relaunch.bundleId, publish, async (name) => {
        if (!(await mailbox.finish(name, false))) {
          throw new Error(
            "The Keychain request could not be withdrawn. Check the result in the app before retrying.",
          );
        }
      })
    : owner
      ? await publishForOwner(owner, mailbox, publish)
      : await publish();
  let results: KeychainResult[] | null;
  try {
    results = await waitForAnswer(mailbox, nonce, operations.length, timeoutMs);
  } catch (error) {
    await mailbox.finish(name, false).catch(() => {});
    throw error;
  }
  if (results) {
    if (owner) {
      // Do not accumulate a history of synchronous CLI writes in a long-running session.
      await withLaunchStateLock(owner.udid, async () => {
        const state = readLaunchState(owner.udid);
        const record = state?.capabilities[KEYCHAIN_CAPABILITY];
        if (!state || !record?.ownerPids.includes(owner.pid) || !record.queuedRequests) return;
        record.queuedRequests = record.queuedRequests.filter((item) => item.name !== name);
        writeLaunchState(owner.udid, state);
      }).catch(() => debugKeychain("could not forget completed request %s", name));
    }
    return results;
  }
  // The app claims a request by renaming it, so a missing file can mean it is running now.
  const stillWaiting = await mailbox.finish(name, keepQueued);
  if (stillWaiting) {
    debugKeychain("no answer for %s within %dms (keepQueued=%s)", name, timeoutMs, keepQueued);
    return null;
  }
  const late = await waitForAnswer(mailbox, nonce, operations.length, CLAIMED_ANSWER_GRACE_MS);
  if (late) return late;
  throw new Error(
    "The app took the keychain request but did not answer. Check the result in the app before retrying.",
  );
}

async function waitForAnswer(
  mailbox: ReturnType<typeof createKeychainMailbox>,
  nonce: string,
  operationCount: number,
  timeoutMs: number,
): Promise<KeychainResult[] | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await mailbox.readAnswer(nonce);
    if (text != null) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      const parsed = KeychainAnswer.safeParse(payload);
      if (parsed.success && parsed.data.nonce === nonce && parsed.data.expired) {
        throw new Error(
          "The keychain request expired before the app could apply it. Retry with the app open.",
        );
      }
      // One result per operation; none means the app could not read the request.
      if (
        !parsed.success ||
        parsed.data.nonce !== nonce ||
        parsed.data.results.length !== operationCount
      ) {
        throw new Error(
          "The app sent an unreadable keychain answer. Update serve-sim and restart the app.",
        );
      }
      return parsed.data.results;
    }
    await sleep(ANSWER_POLL_MS);
  }
  return null;
}

export type KeychainOutcome = { applied: true; results: KeychainResult[] } | { applied: false };

/**
 * Runs operations in an installed app's keychain. An app that is not running, or that started before
 * the session armed the capability loader, does not answer; with `keepQueued` its request waits for
 * the app's next launch. `relaunch` stops the app, publishes the request, starts the app, and waits
 * for it; a relaunched app that does not answer is an error, and its request is withdrawn.
 */
export async function runKeychainOperations(
  udid: string,
  bundleId: string,
  operations: KeychainOperation[],
  {
    timeoutMs,
    keepQueued = false,
    relaunch = false,
  }: { timeoutMs?: number; keepQueued?: boolean; relaunch?: boolean } = {},
): Promise<KeychainOutcome> {
  // The loader injects into user apps only, so a system app would never answer.
  if (bundleId.startsWith("com.apple.")) {
    throw new Error(
      `${bundleId} is a system app. serve-sim reaches the keychain of user apps only.`,
    );
  }
  if (!isCapabilityEnabled(udid, KEYCHAIN_CAPABILITY)) {
    throw new Error(
      "Keychain access is unavailable. Start a serve-sim session with the keychain capability for this simulator, or turn it on with capabilities.set, and retry.",
    );
  }
  const owners =
    keepQueued && !relaunch
      ? readLaunchState(udid)?.capabilities[KEYCHAIN_CAPABILITY]?.ownerPids
      : undefined;
  const ownerPid = owners?.length === 1 ? owners[0] : undefined;
  if (keepQueued && !relaunch && !owners?.length)
    throw new Error("Start a serve-sim session to queue Keychain changes.");
  const container = await simctl(["get_app_container", udid, bundleId, "data"]).catch(
    (error: unknown) => {
      if (error instanceof Error && error.message.includes(APP_NOT_INSTALLED)) return "";
      throw error;
    },
  );
  if (!isContainerPath(container)) {
    throw new Error(`${bundleId} is not installed on ${udid}. Install the app and retry.`);
  }
  // A closed app cannot answer. Only publish if the caller explicitly allows a queue.
  const closed = !relaunch && (await isRunning(udid, bundleId)) === false;
  if (closed && owners && owners.length > 1)
    throw new Error(
      "Several previews share Keychain. Stop the other previews to queue a change, or pass --relaunch.",
    );
  if (closed && !keepQueued) return { applied: false };
  const results = await requestKeychain(container, operations, {
    timeoutMs: closed
      ? 0
      : (timeoutMs ?? (relaunch ? RELAUNCH_ANSWER_TIMEOUT_MS : ANSWER_TIMEOUT_MS)),
    queueOwner: ownerPid ? { udid, pid: ownerPid } : undefined,
    keepQueued: ownerPid !== undefined,
    relaunch: relaunch ? { udid, bundleId } : undefined,
  });
  if (!results && owners && owners.length > 1)
    throw new Error(
      "The app did not answer. Several previews share Keychain, so the request was withdrawn. Retry with --relaunch.",
    );
  if (!results && relaunch) {
    throw new Error(
      `${bundleId} restarted but did not apply the change, so nothing changed. Check that it ` +
        "starts and stays open, then retry.",
    );
  }
  return results ? { applied: true, results } : { applied: false };
}
