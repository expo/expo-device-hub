import { createHash, randomUUID } from "crypto";
import { existsSync, promises as fs } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { setTimeout as sleep } from "timers/promises";
import { z } from "zod";
import type { CapabilityDefinition } from "./capabilities";
import { debugKeychain } from "./debug";
import {
  isCapabilityArmed,
  isCapabilityEnabled,
  isRunning,
  relaunchAppWithPreparation,
} from "./launch-manager";
import { readLaunchState } from "./launch-state";
import {
  keychainSessionQueues,
  sendKeychainMutation,
  startKeychainSessionQueue,
} from "./keychain-session-queue";
import { createKeychainMailbox } from "./native";
import { dirnameOf } from "./runtime";
import { APP_NOT_INSTALLED, isContainerPath, simctl, SIMCTL_TIMEOUT_MS } from "./simctl";
import { STATE_LOCK_POLL_MS } from "./state-lock";

const __dirname = dirnameOf(import.meta.url);

export class KeychainRequestExpiredError extends Error {}
export class KeychainStartupWindowMissedError extends Error {}

// Matches native kSyncTimeoutMs (6 s) - host SYNC_DELIVERY_TIMEOUT_MS (4.5 s).
export const STARTUP_CLAIM_GRACE_MS = 1_500;
export const STARTUP_WINDOW_MISSED_MESSAGE =
  "The app started before the queued Keychain write could be delivered ahead of its first read. Retry with the app open or use --relaunch.";

export const KEYCHAIN_CAPABILITY = "keychain";

const ANSWER_TIMEOUT_MS = 3000;
// A relaunched app answers once the capability loader has loaded the dylib.
const RELAUNCH_ANSWER_TIMEOUT_MS = 20_000;
const ANSWER_POLL_MS = 25;
// A request the app claimed right at the deadline is running; its answer follows shortly.
const CLAIMED_ANSWER_GRACE_MS = 5000;
// Same value as kMaxRequestLifetimeMs in Sources/SimKeychain/sim-keychain.m.
const MAX_REQUEST_LIFETIME_MS = 60_000;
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

export function locateKeychainStartupDylib(): string | null {
  const candidate = [
    join(__dirname, "..", "dist", "simkc", "libSimKeychainStartup.dylib"),
    join(__dirname, "simkc", "libSimKeychainStartup.dylib"),
  ].find(existsSync);
  return candidate ? resolve(candidate) : null;
}

function keychainEnv(helperDylib: string, syncPath?: string): Record<string, string> {
  return {
    SERVE_SIM_KEYCHAIN_HELPER: helperDylib,
    ...(syncPath ? { SERVE_SIM_KEYCHAIN_SYNC_SOCK: syncPath } : {}),
  };
}

// @ref LLP 0020#why-the-write-runs-inside-the-app — the dylib carries the app's entitlements
export const keychainCapability: CapabilityDefinition = {
  name: KEYCHAIN_CAPABILITY,
  defaultEnabled: true,
  scope: "userApps",
  loadDelayMs: 0,
  loadPhase: "startupAndDeferred",
  prebuiltDylib: () => (locateKeychainDylib() ? locateKeychainStartupDylib() : null),
  async setEnabled({ udid, enabled }) {
    const previous = keychainSessionQueues.get(udid);
    if (!enabled) {
      keychainSessionQueues.delete(udid);
      void previous?.stop();
      return null;
    }
    const startupDylib = locateKeychainStartupDylib();
    const helperDylib = locateKeychainDylib();
    if (!startupDylib || !helperDylib) {
      debugKeychain("Keychain helper libraries are missing; keychain access stays off");
      return null;
    }
    if (previous && !previous.isStopped()) {
      return {
        dylib: startupDylib,
        env: keychainEnv(helperDylib, previous.syncPath),
        committed: previous.activate,
      };
    }
    if (previous?.isStopped()) {
      keychainSessionQueues.delete(udid);
    }
    const ownsDevice = () =>
      readLaunchState(udid)?.capabilities[KEYCHAIN_CAPABILITY]?.ownerPid === process.pid;
    const queue = await startKeychainSessionQueue(
      udid,
      ownsDevice,
      (bundleId) => resolveKeychainContainer(udid, bundleId),
      async (bundleId, container, operations, options) => {
        if (!options.relaunch) {
          const [running, armed] = options.fromAppSync
            ? await Promise.all([
                isRunning(udid, bundleId),
                isCapabilityArmed(udid, KEYCHAIN_CAPABILITY).catch(() => false),
              ])
            : [await isRunning(udid, bundleId), undefined];
          options.signal.throwIfAborted();
          if (running !== true) return { applied: false };
          const isArmed =
            armed ?? (await isCapabilityArmed(udid, KEYCHAIN_CAPABILITY).catch(() => false));
          options.signal.throwIfAborted();
          if (!isArmed || !ownsDevice()) return { applied: false };
        } else {
          options.signal.throwIfAborted();
          // A different process can take over the Simulator configuration.
          const armed = await isCapabilityArmed(udid, KEYCHAIN_CAPABILITY).catch(() => false);
          options.signal.throwIfAborted();
          if (!armed || !ownsDevice()) return { applied: false };
        }
        return deliverKeychainOperations(udid, bundleId, container, operations, {
          ...options,
          assertOwner() {
            if (!ownsDevice()) throw new Error("The Keychain session has ended.");
          },
        });
      },
    ).catch(() => {
      debugKeychain("Could not start the local queue on %s; deferred writes are unavailable", udid);
      return null;
    });
    if (!queue) return { dylib: startupDylib, env: keychainEnv(helperDylib) };
    keychainSessionQueues.set(udid, queue);
    return {
      dylib: startupDylib,
      env: keychainEnv(helperDylib, queue.syncPath),
      committed: queue.activate,
      rollback: async () => {
        keychainSessionQueues.delete(udid);
        void queue.stop();
      },
    };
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

export type PublishGateHooks = {
  setDeadline: (deadline: number) => void;
  cancelPublish: () => boolean;
};

type KeychainRequestOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  expiresAt?: number;
  publishDeadline?: number;
  getPublishDeadline?: () => number | undefined;
  registerPublishGate?: (hooks: PublishGateHooks) => () => void;
  assertOwner?: () => void;
  onPublish?: () => void;
  onWithdraw?: () => void;
};

/**
 * Sends operations to the keychain dylib inside the app that owns `container`. Resolves the
 * results, or null when an unanswered request was withdrawn.
 * A relaunch publishes the request between stopping and starting the app.
 */
export async function requestKeychain(
  container: string,
  operations: KeychainOperation[],
  options: KeychainRequestOptions & { relaunch?: RelaunchTarget } = {},
): Promise<KeychainResult[] | null> {
  if (!isContainerPath(container)) throw new Error(`Not an app data container: ${container}`);
  const canonicalContainer = await fs.realpath(container);
  const lock = await keychainLockPath(canonicalContainer);
  const mailbox = createKeychainMailbox(canonicalContainer);
  const unregisterPublishGate = options.registerPublishGate?.({
    setDeadline: (deadline) => mailbox.setPublishDeadline(deadline),
    cancelPublish: () => mailbox.cancelPublish(),
  });
  try {
    const effectivePublishDeadline = () =>
      options.getPublishDeadline?.() ?? options.publishDeadline;
    const checkStartupDeadline = () => {
      const startupDeadline = effectivePublishDeadline();
      if (startupDeadline !== undefined && Date.now() >= startupDeadline) {
        throw new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE);
      }
      return startupDeadline;
    };
    let startupDeadline = checkStartupDeadline();
    // The OS releases this lock if the writer exits before its finally block runs.
    const lockDeadline = performance.now() + 60_000;
    options.signal?.throwIfAborted();
    while (!mailbox.tryLock(lock)) {
      startupDeadline = checkStartupDeadline();
      const lockRemainingMs = lockDeadline - performance.now();
      const startupRemainingMs =
        startupDeadline !== undefined ? startupDeadline - Date.now() : Infinity;
      const remainingMs = Math.min(lockRemainingMs, startupRemainingMs);
      if (remainingMs <= 0) {
        if (startupDeadline !== undefined && startupRemainingMs <= 0) {
          throw new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE);
        }
        throw new Error(`Timed out waiting for another keychain request in ${container}.`);
      }
      await sleep(Math.min(STATE_LOCK_POLL_MS, remainingMs), undefined, {
        signal: options.signal,
      });
      checkStartupDeadline();
    }
    try {
      return await requestKeychainUnlocked(mailbox, operations, options);
    } finally {
      mailbox.unlock();
    }
  } finally {
    unregisterPublishGate?.();
  }
}

async function requestKeychainUnlocked(
  mailbox: ReturnType<typeof createKeychainMailbox>,
  operations: KeychainOperation[],
  {
    timeoutMs = ANSWER_TIMEOUT_MS,
    relaunch,
    signal,
    expiresAt,
    publishDeadline,
    getPublishDeadline,
    assertOwner,
    onPublish,
    onWithdraw,
  }: KeychainRequestOptions & { relaunch?: RelaunchTarget },
): Promise<KeychainResult[] | null> {
  if (operations.length > MAX_KEYCHAIN_OPERATIONS) {
    throw new Error(
      `A keychain request can contain at most ${MAX_KEYCHAIN_OPERATIONS} operations.`,
    );
  }
  const effectivePublishDeadline = () => getPublishDeadline?.() ?? publishDeadline;
  const nonce = randomUUID();
  // @ref LLP 0020#running-and-closed-apps — bound application even if the host exits.
  const ttl = Math.min(
    MAX_REQUEST_LIFETIME_MS,
    timeoutMs + CLAIMED_ANSWER_GRACE_MS + (relaunch ? SIMCTL_TIMEOUT_MS : 0),
  );
  const requestAt = (now: number, startupDeadline?: number) =>
    JSON.stringify({
      nonce,
      expiresAt: Math.min(
        now + ttl,
        expiresAt ?? Infinity,
        startupDeadline !== undefined ? startupDeadline + STARTUP_CLAIM_GRACE_MS : Infinity,
      ),
      operations,
    });
  if (
    Buffer.byteLength(requestAt(Date.now(), effectivePublishDeadline())) >
    MAX_KEYCHAIN_REQUEST_BYTES
  ) {
    throw new Error(
      `Keychain request is over ${MAX_KEYCHAIN_REQUEST_BYTES} bytes. Send fewer or smaller items.`,
    );
  }
  // @ref LLP 0020#the-mailbox — native I/O stays within opened mailbox directories.
  const publish = async () => {
    signal?.throwIfAborted();
    assertOwner?.();
    // Time waiting for the device lock or for termination does not extend a deferred write.
    const now = Date.now();
    const startupDeadline = effectivePublishDeadline();
    if (startupDeadline !== undefined && now >= startupDeadline) {
      throw new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE);
    }
    if (expiresAt !== undefined && now >= expiresAt) {
      throw new KeychainRequestExpiredError("A pending Keychain write expired. Retry the command.");
    }
    let name: string;
    try {
      name = await mailbox.publish(nonce, requestAt(now, startupDeadline), now, startupDeadline);
    } catch (error) {
      if (error instanceof Error && error.message.includes(STARTUP_WINDOW_MISSED_MESSAGE)) {
        throw new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE);
      }
      throw error;
    }
    onPublish?.();
    return name;
  };
  // Hold the device lock through publication so the new process can take the request.
  // Release it before polling; the mailbox lock already serializes this request.
  const name = relaunch
    ? await relaunchAppWithPreparation(
        relaunch.udid,
        relaunch.bundleId,
        publish,
        async (name) => {
          if (!(await mailbox.withdraw(name))) {
            throw new Error(
              "The Keychain request could not be withdrawn. Check the result in the app before retrying.",
            );
          }
          onWithdraw?.();
        },
        signal,
      )
    : await publish();
  let results: KeychainResult[] | null;
  try {
    results = await waitForAnswer(mailbox, nonce, operations.length, timeoutMs, signal);
  } catch (error) {
    if (await mailbox.withdraw(name).catch(() => false)) onWithdraw?.();
    throw error;
  }
  if (results) return results;
  // The app claims a request by renaming it, so a missing file can mean it is running now.
  if (await mailbox.withdraw(name)) {
    onWithdraw?.();
    debugKeychain("withdrew an unanswered request for %s after %dms", name, timeoutMs);
    return null;
  }
  const late = await waitForAnswer(
    mailbox,
    nonce,
    operations.length,
    CLAIMED_ANSWER_GRACE_MS,
    signal,
  );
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
  signal?: AbortSignal,
): Promise<KeychainResult[] | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const text = await mailbox.readAnswer(nonce);
    if (text != null) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      const parsed = KeychainAnswer.safeParse(payload);
      if (parsed.success && parsed.data.nonce === nonce && parsed.data.expired) {
        throw new KeychainRequestExpiredError(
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
    await sleep(ANSWER_POLL_MS, undefined, { signal });
  }
  return null;
}

export type KeychainOutcome = { applied: true; results: KeychainResult[] } | { applied: false };

/**
 * Runs operations in an installed app's keychain. A closed app has no helper to answer.
 * `relaunch` stops the app, publishes the request, starts the app, and waits
 * for it; a relaunched app that does not answer is an error, and its request is withdrawn.
 */
export async function runKeychainOperations(
  udid: string,
  bundleId: string,
  operations: KeychainOperation[],
  {
    timeoutMs,
    relaunch = false,
    signal,
  }: { timeoutMs?: number; relaunch?: boolean; signal?: AbortSignal } = {},
): Promise<KeychainOutcome> {
  const container = await resolveKeychainContainer(udid, bundleId);
  if (!container)
    throw new Error(`${bundleId} is not installed on ${udid}. Install the app and retry.`);
  // A closed app cannot answer. Keep its container free of requests.
  if (!relaunch && (await isRunning(udid, bundleId)) === false) return { applied: false };
  return deliverKeychainOperations(udid, bundleId, container, operations, {
    timeoutMs,
    relaunch,
    signal,
  });
}

async function resolveKeychainContainer(udid: string, bundleId: string): Promise<string | null> {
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
  const container = await simctl(["get_app_container", udid, bundleId, "data"]).catch(
    (error: unknown) => {
      if (error instanceof Error && error.message.includes(APP_NOT_INSTALLED)) return "";
      throw error;
    },
  );
  return isContainerPath(container) ? fs.realpath(container) : null;
}

async function deliverKeychainOperations(
  udid: string,
  bundleId: string,
  container: string,
  operations: KeychainOperation[],
  { relaunch = false, ...options }: KeychainRequestOptions & { relaunch?: boolean },
): Promise<KeychainOutcome> {
  const results = await requestKeychain(container, operations, {
    ...options,
    timeoutMs: options.timeoutMs ?? (relaunch ? RELAUNCH_ANSWER_TIMEOUT_MS : ANSWER_TIMEOUT_MS),
    relaunch: relaunch ? { udid, bundleId } : undefined,
  });
  if (!results && relaunch) {
    throw new Error(
      `${bundleId} restarted but did not apply the change, so nothing changed. Check that it ` +
        "starts and stays open, then retry.",
    );
  }
  return results ? { applied: true, results } : { applied: false };
}

/** Routes operations through the active session when it manages pending CLI writes. */
export async function runKeychainSessionOperations(
  udid: string,
  bundleId: string,
  operations: KeychainOperation[],
  {
    keepPending,
    relaunch,
    allowNoReply = false,
    waitForConfirmation,
    onQueued,
  }: {
    keepPending: boolean;
    relaunch: boolean;
    allowNoReply?: boolean;
    waitForConfirmation?: boolean;
    onQueued?: () => void;
  },
): Promise<KeychainOutcome> {
  const request = { bundleId, operations, relaunch, keepPending, waitForConfirmation };
  const ownerPid = readLaunchState(udid)?.capabilities[KEYCHAIN_CAPABILITY]?.ownerPid;
  const local = keychainSessionQueues.get(udid);
  const owned =
    ownerPid === process.pid && local
      ? await local.submit(bundleId, request, { onQueued })
      : ownerPid
        ? await sendKeychainMutation(udid, ownerPid, request, { onQueued })
        : undefined;
  const unavailable =
    "The app’s Keychain helper did not answer. Open the app in a serve-sim session and retry, or use --relaunch in the CLI.";
  if (owned && !owned.applied && waitForConfirmation && keepPending && !relaunch) {
    throw new Error(
      "The serving session queued the Keychain write without confirming it. Check the app before retrying.",
    );
  }
  if (owned?.applied || (owned && (allowNoReply || (keepPending && !relaunch)))) return owned;
  if (owned) throw new Error(unavailable);

  const direct = await runKeychainOperations(udid, bundleId, operations, { relaunch });
  if (!direct.applied && !allowNoReply) throw new Error(unavailable);
  return direct;
}
