import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { stateDir } from "./state";
import {
  KeychainRequestExpiredError,
  KeychainStartupWindowMissedError,
  STARTUP_CLAIM_GRACE_MS,
  STARTUP_WINDOW_MISSED_MESSAGE,
  type KeychainOperation,
  type KeychainOutcome,
  type PublishGateHooks,
} from "./sim-keychain";

const ROOT = realpathSync("/tmp");
const SOCKET_PREFIX = "serve-sim-keychain-";
const SYNC_PREFIX = "serve-sim-keychain-sync-";
const MAX_PENDING_AGE_MS = 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REPLY_BYTES = MAX_BODY_BYTES + 256;
const MAX_OPERATIONS = 256;
const MAX_COMMAND_CONNECTIONS = 8;
const MAX_SYNC_BYTES = 1024;
const MAX_SYNC_CONNECTIONS = 16;
const SYNC_READ_TIMEOUT_MS = 2_000;
// Strictly below native kSyncTimeoutMs (6 s) so host aborts late pre-publish work before app resumes.
const SYNC_DELIVERY_TIMEOUT_MS = 4_500;
const SOCKET_TIMEOUT_MS = 300_000;
const NO_REPLY = { applied: false } as const;

const syncSchema = z.object({
  bundleId: z.string().min(1).max(255),
  deadlineMs: z.number().finite().positive().optional(),
});

const requestSchema = z.object({
  bundleId: z.string().min(1).max(255),
  operations: z
    .array(
      z.looseObject({
        op: z.enum([
          "set",
          "clear-set",
          "delete",
          "delete-service",
          "delete-aliases",
          "list",
          "list-service-less",
        ]),
      }),
    )
    .min(1)
    .max(MAX_OPERATIONS),
  relaunch: z.boolean(),
  keepPending: z.boolean(),
  waitForConfirmation: z.boolean().optional(),
});

type Mutation = {
  bundleId: string;
  operations: KeychainOperation[];
  relaunch: boolean;
  keepPending: boolean;
  waitForConfirmation?: boolean;
};

type Confirmation = {
  promise: Promise<KeychainOutcome>;
  resolve: (outcome: KeychainOutcome) => void;
  reject: (error: Error) => void;
};
type DeliverySlot = {
  published: Promise<boolean>;
  isPublished: () => boolean;
  resolvePublished: (value: boolean) => void;
  markSyncObserved: () => void;
  markSyncReleasedUnpublished: () => void;
  attachSyncDeadline?: (deadline: number) => void;
  cancelBeforePublish?: () => boolean;
};
type Admission = KeychainOutcome | { confirmation: Promise<KeychainOutcome> };
type Pending = Pick<Mutation, "operations"> & {
  container: string;
  expiresAt: number;
  completion?: Confirmation;
};

function deliverySlot(): DeliverySlot {
  let resolved = false;
  let publishedValue = false;
  let resolve!: (value: boolean) => void;
  const published = new Promise<boolean>((accept) => {
    resolve = accept;
  });
  return {
    published,
    isPublished: () => publishedValue,
    resolvePublished: (value) => {
      if (resolved) return;
      resolved = true;
      publishedValue = value;
      resolve(value);
    },
    markSyncObserved: () => {},
    markSyncReleasedUnpublished: () => {},
  };
}

function socketTimeout(request: Mutation): number {
  return (
    SOCKET_TIMEOUT_MS +
    (request.waitForConfirmation && request.keepPending && !request.relaunch
      ? MAX_PENDING_AGE_MS
      : 0)
  );
}

function keychainConfirmation(): Confirmation {
  let resolve!: Confirmation["resolve"];
  let reject!: Confirmation["reject"];
  const promise = new Promise<KeychainOutcome>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

type Dispatch = (
  bundleId: string,
  container: string,
  operations: KeychainOperation[],
  options: {
    relaunch: boolean;
    signal: AbortSignal;
    expiresAt?: number;
    publishDeadline?: number;
    getPublishDeadline?: () => number | undefined;
    registerPublishGate?: (hooks: PublishGateHooks) => () => void;
    fromAppSync?: boolean;
    onPublish: () => void;
    onWithdraw: () => void;
  },
) => Promise<KeychainOutcome>;

function queueFile(udid: string, pid: number): string {
  return join(stateDir(), `keychain-queue-${udid}-${pid}.json`);
}

// The local socket is discoverable through state, but never reachable through preview HTTP.
function readEndpoint(file: string): { pid: number; path: string } | null {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid!() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > 1024
      )
        return null;
      return z
        .object({ pid: z.number().int().positive(), path: z.string() })
        .parse(JSON.parse(readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isPrivateSocket(path: string): boolean {
  try {
    const dir = dirname(path);
    const relative = dir.slice(ROOT.length + 1);
    const stat = lstatSync(dir);
    return (
      dir.startsWith(ROOT + "/" + SOCKET_PREFIX) &&
      !relative.includes("/") &&
      path === join(dir, "control.sock") &&
      stat.isDirectory() &&
      stat.uid === process.getuid!() &&
      (stat.mode & 0o777) === 0o700 &&
      lstatSync(path).isSocket()
    );
  } catch {
    return false;
  }
}

function receive(socket: Socket, limit: number, onMessage: (text: string) => void): void {
  const chunks: Buffer[] = [];
  let bytes = 0;
  function onData(chunk: Buffer): void {
    const newline = chunk.indexOf(10);
    const content = newline === -1 ? chunk : chunk.subarray(0, newline);
    bytes += content.length;
    if (bytes > limit) {
      socket.destroy();
      return;
    }
    chunks.push(content);
    if (newline !== -1) {
      socket.off("data", onData);
      onMessage(Buffer.concat(chunks).toString("utf8"));
    }
  }
  socket.on("data", onData);
}

function receiveLines(
  socket: Socket,
  limit: number,
  onLine: (text: string) => boolean | void,
): void {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  function onData(chunk: Buffer): void {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      const newline = buffer.indexOf(10);
      if (newline === -1) {
        if (buffer.length > limit) socket.destroy();
        return;
      }
      if (newline > limit) {
        socket.destroy();
        return;
      }
      const line = buffer.subarray(0, newline).toString("utf8");
      buffer = buffer.subarray(newline + 1);
      if (onLine(line) === false) {
        socket.off("data", onData);
        return;
      }
    }
  }
  socket.on("data", onData);
}

export async function sendKeychainMutation(
  udid: string,
  ownerPid: number,
  request: Mutation,
  options: { onQueued?: () => void } = {},
): Promise<KeychainOutcome | undefined> {
  const endpoint = readEndpoint(queueFile(udid, ownerPid));
  if (endpoint?.pid !== ownerPid || !isPrivateSocket(endpoint.path)) return undefined;
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error("Keychain request is too large.");
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.path);
    const uncertain = () =>
      reject(
        new Error("Lost the Keychain session before it replied. Check the app before retrying."),
      );
    socket.on("error", uncertain);
    socket.once("close", uncertain);
    socket.setTimeout(socketTimeout(request), () => socket.destroy());
    let notifiedQueued = false;
    receiveLines(socket, MAX_REPLY_BYTES, (text) => {
      try {
        const reply = JSON.parse(text) as {
          queued?: boolean;
          outcome?: KeychainOutcome;
          error?: string;
        };
        if (reply.queued === true) {
          if (!notifiedQueued) {
            notifiedQueued = true;
            options.onQueued?.();
          }
          return true;
        }
        socket.off("close", uncertain);
        if (reply.outcome) resolve(reply.outcome);
        else reject(new Error(reply.error ?? "Invalid Keychain session reply."));
      } catch {
        socket.off("close", uncertain);
        uncertain();
      }
      socket.destroy();
      return false;
    });
    socket.once("connect", () => socket.write(body + "\n"));
  });
}

export const keychainSessionQueues = new Map<
  string,
  Awaited<ReturnType<typeof startKeychainSessionQueue>>
>();

export function retireKeychainSessionQueue(
  udid: string,
  ownerPid: number | null | undefined,
): Promise<void> | undefined {
  if (ownerPid !== process.pid) return;
  const queue = keychainSessionQueues.get(udid);
  keychainSessionQueues.delete(udid);
  return queue?.stop().catch(() => {});
}

/** @ref LLP 0020#running-and-closed-apps — only a live owner keeps deferred writes. */
export async function startKeychainSessionQueue(
  udid: string,
  ownsDevice: () => boolean,
  resolveContainer: (bundleId: string) => Promise<string | null>,
  dispatch: Dispatch,
  options: { syncDeliveryTimeoutMs?: number; timerIntervalMs?: number } = {},
) {
  const syncDeliveryTimeoutMs = options.syncDeliveryTimeoutMs ?? SYNC_DELIVERY_TIMEOUT_MS;
  const timerIntervalMs = options.timerIntervalMs ?? 1000;
  const directory = await mkdtemp(join(ROOT, SOCKET_PREFIX));
  let syncDirectory: string | undefined;
  try {
    syncDirectory = await mkdtemp(join(ROOT, SYNC_PREFIX));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const path = join(directory, "control.sock");
  const syncPath = join(syncDirectory, "sync.sock");
  const file = queueFile(udid, process.pid);
  const abort = new AbortController();
  const pending = new Map<string, Pending[]>();
  const active = new Map<string, Promise<Admission>>();
  const activeDeliveries = new Map<string, DeliverySlot[]>();
  const headDelivery = (bundleId: string): DeliverySlot | undefined =>
    activeDeliveries.get(bundleId)?.[0];
  const pushDelivery = (bundleId: string, slot: DeliverySlot): void => {
    const queue = activeDeliveries.get(bundleId);
    if (queue) queue.push(slot);
    else activeDeliveries.set(bundleId, [slot]);
  };
  const replaceDelivery = (bundleId: string, previous: DeliverySlot, next: DeliverySlot): void => {
    const queue = activeDeliveries.get(bundleId);
    if (!queue) return;
    const index = queue.indexOf(previous);
    if (index >= 0) queue[index] = next;
  };
  const removeDelivery = (bundleId: string, slot: DeliverySlot): void => {
    const queue = activeDeliveries.get(bundleId);
    if (!queue) return;
    const index = queue.indexOf(slot);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) activeDeliveries.delete(bundleId);
  };
  const cancelQueuedDeliveries = (bundleId: string): void => {
    // Mark every queued slot (including queued --relaunch slots, which have no cancelBeforePublish
    // hook) so if any of them fails before publishing, earlier parked writes drop instead of
    // replaying late after the running app's first read.
    for (const queued of (activeDeliveries.get(bundleId) ?? []).slice()) {
      queued.markSyncReleasedUnpublished();
      queued.cancelBeforePublish?.();
    }
  };
  const retryFailures = new Map<string, number>();
  const retryAfter = new Map<string, number>();
  const syncSockets = new Set<Socket>();
  const readingCommandSockets = new Set<Socket>();
  let committed = false;
  let stopped = false;

  const ownsQueue = () => committed && !stopped && ownsDevice();
  const closeAdmission = () => {
    stopped = true;
    committed = false;
    abort.abort();
  };
  const removeEndpoint = () => {
    if (readEndpoint(file)?.path === path) {
      try {
        unlinkSync(file);
      } catch {}
    }
  };
  const removeAtExit = () => {
    removeEndpoint();
    for (const dir of [directory, syncDirectory]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (!stopping) {
      closeAdmission();
      clearInterval(timer);
      server.close();
      syncServer.close();
      for (const socket of syncSockets) socket.destroy();
      for (const socket of readingCommandSockets) socket.destroy();
      removeEndpoint();
      stopping = Promise.allSettled([
        ...active.values(),
        rm(directory, { recursive: true, force: true }),
        ...(syncDirectory ? [rm(syncDirectory, { recursive: true, force: true })] : []),
      ]).then(() => {
        for (const bundleId of pending.keys()) {
          retainPending(
            bundleId,
            () => false,
            "The Keychain session ended before the write applied.",
          );
        }
        process.off("exit", removeAtExit);
      });
    }
    return stopping;
  };

  function checkSize(operations: KeychainOperation[]): void {
    if (
      operations.length > MAX_OPERATIONS ||
      Buffer.byteLength(JSON.stringify(operations)) > MAX_BODY_BYTES - 256
    )
      throw new Error(
        "Too many Keychain operations. Open the app to apply pending writes and retry.",
      );
  }

  function retainPending(
    bundleId: string,
    shouldKeep: (entry: Pending) => boolean,
    message: string,
  ): Pending[] {
    const kept = (pending.get(bundleId) ?? []).filter((entry) => {
      if (shouldKeep(entry)) return true;
      entry.completion?.reject(new Error(message));
      return false;
    });
    if (kept.length) pending.set(bundleId, kept);
    else pending.delete(bundleId);
    return kept;
  }

  function clearBackoff(bundleId: string): void {
    retryFailures.delete(bundleId);
    retryAfter.delete(bundleId);
  }

  function recordWithdrawal(bundleId: string): void {
    const failures = (retryFailures.get(bundleId) ?? 0) + 1;
    retryFailures.set(bundleId, failures);
    const delay = Math.min(timerIntervalMs * 30, timerIntervalMs * 2 ** (failures - 1));
    retryAfter.set(bundleId, Date.now() + delay);
  }

  async function perform(
    bundleId: string,
    request: Mutation | undefined,
    initialSlot: DeliverySlot,
    deliverySignal: AbortSignal,
    isStartupCancelled: () => boolean,
    isSyncAttached: () => boolean,
    isSyncReleasedUnpublished: () => boolean,
    getPublishDeadline: () => number | undefined,
    registerPublishGate: (hooks: PublishGateHooks) => () => void,
    resetSlotForRetry: () => DeliverySlot,
    {
      fromAppSync = false,
      publishDeadline,
    }: { fromAppSync?: boolean; publishDeadline?: number } = {},
  ): Promise<Admission> {
    let slot = initialSlot;
    const failSessionEnded = (): never => {
      clearBackoff(bundleId);
      retainPending(bundleId, () => false, "The Keychain session ended before the write applied.");
      throw new Error("The Keychain session has ended.");
    };
    const failStartupWindow = (): never => {
      clearBackoff(bundleId);
      retainPending(bundleId, () => false, STARTUP_WINDOW_MISSED_MESSAGE);
      throw new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE);
    };
    const dropPendingUnpublished = (): void => {
      clearBackoff(bundleId);
      retainPending(
        bundleId,
        () => false,
        ownsQueue()
          ? STARTUP_WINDOW_MISSED_MESSAGE
          : "The Keychain session ended before the write applied.",
      );
    };
    if (!ownsQueue()) failSessionEnded();
    if (isStartupCancelled()) failStartupWindow();
    if (request) clearBackoff(bundleId);

    // Loop only when the helper rejects a batch up front as expired before executing anything, so
    // newer unexpired writes in pending remain intact and retry in order.
    for (;;) {
      if (!ownsQueue()) failSessionEnded();
      const now = Date.now();
      const unexpired = retainPending(
        bundleId,
        ({ expiresAt }) => expiresAt > now,
        "The queued Keychain write expired before it applied.",
      );
      if (!unexpired.length) clearBackoff(bundleId);
      if (!request && !unexpired.length) return NO_REPLY;
      let container: string | null;
      try {
        container = await resolveContainer(bundleId);
      } catch (error) {
        if (abort.signal.aborted || (!ownsQueue() && isStartupCancelled())) failSessionEnded();
        if (!ownsQueue()) {
          dropPendingUnpublished();
          throw error;
        }
        if (isStartupCancelled() || fromAppSync) failStartupWindow();
        if (isSyncReleasedUnpublished()) dropPendingUnpublished();
        throw error;
      }
      if (!ownsQueue()) failSessionEnded();
      if (isStartupCancelled()) failStartupWindow();
      deliverySignal.throwIfAborted();
      if (!container) {
        clearBackoff(bundleId);
        retainPending(
          bundleId,
          () => false,
          "The app was uninstalled before the queued Keychain write applied.",
        );
        if (request)
          throw new Error(`${bundleId} is not installed on ${udid}. Install the app and retry.`);
        return NO_REPLY;
      }
      const existing = retainPending(
        bundleId,
        (entry) => entry.container === container,
        "The app installation changed before the queued Keychain write applied.",
      );
      if (!existing.length && !request) clearBackoff(bundleId);
      const operations = existing.flatMap((entry) => entry.operations);
      const previousCount = operations.length;
      operations.push(...(request?.operations ?? []));
      if (!operations.length) return NO_REPLY;
      try {
        checkSize(operations);
      } catch (error) {
        if (!ownsQueue()) {
          dropPendingUnpublished();
          throw error;
        }
        if (isStartupCancelled() || fromAppSync) failStartupWindow();
        if (isSyncReleasedUnpublished()) dropPendingUnpublished();
        throw error;
      }

      let mayHaveApplied = false;
      let withdrew = false;
      let outcome: KeychainOutcome;
      try {
        outcome = await dispatch(bundleId, container, operations, {
          relaunch: request?.relaunch ?? false,
          signal: deliverySignal,
          expiresAt: existing[0]?.expiresAt,
          publishDeadline: getPublishDeadline() ?? publishDeadline,
          getPublishDeadline,
          registerPublishGate,
          fromAppSync,
          onPublish: () => {
            slot.cancelBeforePublish = undefined;
            slot.attachSyncDeadline = undefined;
            mayHaveApplied = true;
            // Resolve before waitForAnswer so an app waiting on sync.sock can drain its mailbox.
            slot.resolvePublished(true);
          },
          onWithdraw: () => {
            mayHaveApplied = false;
            withdrew = true;
          },
        });
      } catch (error) {
        if (
          !mayHaveApplied &&
          (abort.signal.aborted ||
            (!ownsQueue() &&
              (isStartupCancelled() || error instanceof KeychainStartupWindowMissedError)))
        ) {
          failSessionEnded();
        }
        if (!mayHaveApplied && !ownsQueue()) {
          dropPendingUnpublished();
          throw error;
        }
        if (
          !mayHaveApplied &&
          (isStartupCancelled() || error instanceof KeychainStartupWindowMissedError)
        ) {
          failStartupWindow();
        }
        // Explicit helper or pre-publish expiry executed no operations; drop only expired entries.
        if (error instanceof KeychainRequestExpiredError) {
          if (existing.length > 0) {
            const expiredCheckTime = Date.now();
            const remaining = retainPending(
              bundleId,
              ({ expiresAt }) => expiresAt > expiredCheckTime,
              "The queued Keychain write expired before it applied.",
            );
            if (!remaining.length) clearBackoff(bundleId);
            if (isSyncAttached() && (mayHaveApplied || slot.isPublished())) {
              // sync.sock already released the app after publication, so surviving entries must not retry late.
              if (remaining.length > 0) {
                if (!ownsQueue()) failSessionEnded();
                failStartupWindow();
              }
              if (request) throw error;
              return NO_REPLY;
            }
            if (isSyncReleasedUnpublished()) {
              // Startup sync already released the app before this relaunch published; drop surviving
              // parked writes instead of retrying and restarting the app a second time.
              if (remaining.length > 0) dropPendingUnpublished();
              if (request) throw error;
              return NO_REPLY;
            }
            if (remaining.length < existing.length) {
              if (remaining.length > 0 || request) {
                if (mayHaveApplied || slot.isPublished()) slot = resetSlotForRetry();
                continue;
              }
              return NO_REPLY;
            }
            // Only the per-attempt wire TTL elapsed before the helper read the request; keep all
            // unexpired pending entries intact instead of dropping them as potentially applied.
            if (!request) {
              if (fromAppSync) failStartupWindow();
              return NO_REPLY;
            }
          }
          if (!mayHaveApplied && (isSyncReleasedUnpublished() || (isSyncAttached() && withdrew))) {
            dropPendingUnpublished();
          }
          throw error;
        }
        // A confirmed withdrawal leaves previously accepted writes queued. A lost reply can mean
        // the helper already claimed them, in which case replaying them could overwrite new values.
        if (mayHaveApplied) {
          clearBackoff(bundleId);
          retainPending(
            bundleId,
            () => false,
            "The app did not confirm the queued Keychain write. Check the result in the app before retrying.",
          );
        } else if (fromAppSync || (isSyncAttached() && withdrew) || isSyncReleasedUnpublished()) {
          if (request) {
            dropPendingUnpublished();
            throw error;
          }
          failStartupWindow();
        }
        throw error;
      }
      if (!outcome.applied) {
        if (
          isStartupCancelled() ||
          fromAppSync ||
          (isSyncAttached() && (withdrew || mayHaveApplied || slot.isPublished()))
        ) {
          if (!ownsQueue()) failSessionEnded();
          failStartupWindow();
        }
        if (isSyncReleasedUnpublished() && request?.relaunch) {
          dropPendingUnpublished();
          return NO_REPLY;
        }
      }
      if (outcome.applied) {
        clearBackoff(bundleId);
        pending.delete(bundleId);
        let start = 0;
        for (const entry of existing) {
          const end = start + entry.operations.length;
          entry.completion?.resolve({ applied: true, results: outcome.results.slice(start, end) });
          start = end;
        }
        return { applied: true, results: outcome.results.slice(previousCount) };
      }
      if (!request && !fromAppSync && withdrew) {
        recordWithdrawal(bundleId);
      }
      if (request?.keepPending && !request.relaunch) {
        if (!ownsQueue()) {
          dropPendingUnpublished();
          throw new Error("The Keychain session ended before it could queue the request.");
        }
        const otherOperations = [...pending.entries()]
          .filter(([app]) => app !== bundleId)
          .flatMap(([, entries]) => entries.flatMap((entry) => entry.operations));
        checkSize([...otherOperations, ...operations]);
        const completion = request.waitForConfirmation ? keychainConfirmation() : undefined;
        pending.set(bundleId, [
          ...existing,
          {
            operations: request.operations,
            container,
            expiresAt: Date.now() + MAX_PENDING_AGE_MS,
            completion,
          },
        ]);
        if (completion) return { confirmation: completion.promise };
      }
      return NO_REPLY;
    }
  }

  function enqueue(
    bundleId: string,
    request?: Mutation,
    options: { fromAppSync?: boolean; publishDeadline?: number } = {},
  ): { work: Promise<Admission>; slot: DeliverySlot } {
    const slot = deliverySlot();
    let currentSlot = slot;
    const deliveryAbort = new AbortController();
    let startupCancelled = false;
    let effectiveDeadline = options.publishDeadline;
    let syncAttached = options.fromAppSync === true;
    let syncReleasedUnpublished = false;
    let publishGate: PublishGateHooks | undefined;
    if (abort.signal.aborted) deliveryAbort.abort(abort.signal.reason);
    const onParentAbort = () => {
      publishGate?.cancelPublish();
      deliveryAbort.abort(abort.signal.reason);
    };
    abort.signal.addEventListener("abort", onParentAbort, { once: true });
    const registerPublishGate = (hooks: PublishGateHooks) => {
      publishGate = hooks;
      if (effectiveDeadline !== undefined) hooks.setDeadline(effectiveDeadline);
      if (startupCancelled || abort.signal.aborted) hooks.cancelPublish();
      return () => {
        if (publishGate === hooks) publishGate = undefined;
      };
    };
    const bindSlot = (target: DeliverySlot) => {
      // Keep startup observation independent of pre-publish deadline attachment (including --relaunch).
      target.markSyncObserved = () => {
        syncAttached = true;
      };
      target.markSyncReleasedUnpublished = () => {
        syncReleasedUnpublished = true;
      };
      if (!request?.relaunch) {
        target.attachSyncDeadline = (deadline) => {
          syncAttached = true;
          effectiveDeadline =
            effectiveDeadline === undefined ? deadline : Math.min(effectiveDeadline, deadline);
          publishGate?.setDeadline(effectiveDeadline);
        };
        target.cancelBeforePublish = () => {
          if (publishGate?.cancelPublish()) {
            target.resolvePublished(true);
            return true;
          }
          startupCancelled = true;
          deliveryAbort.abort(new KeychainStartupWindowMissedError(STARTUP_WINDOW_MISSED_MESSAGE));
          return false;
        };
      }
    };
    bindSlot(currentSlot);
    const resetSlotForRetry = (): DeliverySlot => {
      currentSlot.cancelBeforePublish = undefined;
      currentSlot.attachSyncDeadline = undefined;
      const next = deliverySlot();
      bindSlot(next);
      replaceDelivery(bundleId, currentSlot, next);
      currentSlot = next;
      return next;
    };
    const previous = active.get(bundleId);
    pushDelivery(bundleId, currentSlot);
    const work = (previous ?? Promise.resolve(NO_REPLY))
      .catch(() => NO_REPLY)
      .then(() =>
        perform(
          bundleId,
          request,
          currentSlot,
          deliveryAbort.signal,
          () => startupCancelled,
          () => syncAttached,
          () => syncReleasedUnpublished,
          () => effectiveDeadline,
          registerPublishGate,
          resetSlotForRetry,
          options,
        ),
      )
      .finally(() => {
        abort.signal.removeEventListener("abort", onParentAbort);
        publishGate = undefined;
        currentSlot.cancelBeforePublish = undefined;
        currentSlot.attachSyncDeadline = undefined;
        // Hand off the active queue head before resolving published so syncForApp wakes to the next slot.
        removeDelivery(bundleId, currentSlot);
        currentSlot.resolvePublished(false);
        if (active.get(bundleId) === work) active.delete(bundleId);
      });
    active.set(bundleId, work);
    return { work, slot };
  }

  function submit(
    bundleId: string,
    request?: Mutation,
    options: { onQueued?: () => void } = {},
  ): Promise<KeychainOutcome> {
    return enqueue(bundleId, request).work.then((result) => {
      if ("confirmation" in result) {
        options.onQueued?.();
        return result.confirmation;
      }
      return result;
    });
  }

  async function awaitSlotWithinDeadline(
    slot: DeliverySlot,
    deadline: number,
  ): Promise<boolean | null> {
    if (slot.isPublished()) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return slot.isPublished() || slot.cancelBeforePublish?.() ? true : null;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      slot.published,
      new Promise<null>((resolve) => {
        timeoutId = setTimeout(() => resolve(null), remaining);
        timeoutId.unref?.();
      }),
    ]);
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (result === null) {
      return slot.isPublished() || slot.cancelBeforePublish?.() ? true : null;
    }
    return result;
  }

  async function syncForApp(bundleId: string, helperDeadlineMs?: number): Promise<boolean> {
    if (!ownsQueue()) return false;
    clearBackoff(bundleId);
    const now = Date.now();
    const defaultDeadline = now + syncDeliveryTimeoutMs;
    const deadline =
      helperDeadlineMs !== undefined
        ? Math.min(defaultDeadline, helperDeadlineMs - STARTUP_CLAIM_GRACE_MS)
        : defaultDeadline;
    let triedSync = false;
    while (deadline > now && Date.now() < deadline && ownsQueue()) {
      let inFlight = headDelivery(bundleId);
      if (!inFlight) {
        if (!pending.has(bundleId)) return false;
        if (triedSync) break;
        triedSync = true;
        const { work, slot } = enqueue(bundleId, undefined, {
          fromAppSync: true,
          publishDeadline: deadline,
        });
        work.catch(() => {});
        inFlight = slot;
      }
      inFlight.markSyncObserved();
      inFlight.attachSyncDeadline?.(deadline);
      const result = await awaitSlotWithinDeadline(inFlight, deadline);
      if (result === true) return true;
      if (result === null) break;
    }
    const inFlight = headDelivery(bundleId);
    if (inFlight) {
      inFlight.markSyncObserved();
      if (inFlight.isPublished() || inFlight.cancelBeforePublish?.()) return true;
      cancelQueuedDeliveries(bundleId);
    } else if (pending.has(bundleId)) {
      retainPending(
        bundleId,
        () => false,
        ownsQueue()
          ? STARTUP_WINDOW_MISSED_MESSAGE
          : "The Keychain session ended before the write applied.",
      );
    }
    return false;
  }

  let commandConnections = 0;
  const server = createServer((socket) => {
    if (stopped || commandConnections >= MAX_COMMAND_CONNECTIONS) return void socket.destroy();
    commandConnections++;
    readingCommandSockets.add(socket);
    let occupiesSlot = true;
    const releaseSlot = () => {
      if (!occupiesSlot) return;
      occupiesSlot = false;
      commandConnections--;
    };
    socket.once("close", () => {
      readingCommandSockets.delete(socket);
      releaseSlot();
    });
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    receive(socket, MAX_BODY_BYTES, async (text) => {
      readingCommandSockets.delete(socket);
      let request: Mutation;
      try {
        request = requestSchema.parse(JSON.parse(text)) as Mutation;
      } catch {
        socket.end(JSON.stringify({ error: "Invalid Keychain session request." }) + "\n");
        return;
      }
      socket.setTimeout(socketTimeout(request));
      try {
        const result = await enqueue(request.bundleId, request).work.finally(releaseSlot);
        let outcome: KeychainOutcome;
        if ("confirmation" in result) {
          // Notify the CLI before awaiting confirmation while keeping stdout clean for --json.
          if (!socket.destroyed) socket.write(JSON.stringify({ queued: true }) + "\n");
          // A parked confirmation cannot hold the app's operation lane or a command socket slot.
          outcome = await result.confirmation;
        } else {
          outcome = result;
        }
        if (!socket.destroyed) socket.end(JSON.stringify({ outcome }) + "\n");
      } catch (error) {
        if (!socket.destroyed) {
          socket.end(
            JSON.stringify({
              error: error instanceof Error ? error.message : "Keychain action failed.",
            }) + "\n",
          );
        }
      }
    });
  });
  // A device can park one waiting CLI per queued operation and still accept new commands.
  server.maxConnections = MAX_OPERATIONS + MAX_COMMAND_CONNECTIONS;

  const syncServer = createServer((socket) => {
    if (stopped || syncSockets.size >= MAX_SYNC_CONNECTIONS) return void socket.destroy();
    syncSockets.add(socket);
    socket.once("close", () => syncSockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.on("timeout", () => socket.destroy());
    socket.setTimeout(SYNC_READ_TIMEOUT_MS);
    receive(socket, MAX_SYNC_BYTES, async (text) => {
      let bundleId: string;
      let deadlineMs: number | undefined;
      try {
        ({ bundleId, deadlineMs } = syncSchema.parse(JSON.parse(text)));
      } catch {
        socket.end(JSON.stringify({ published: false }) + "\n");
        return;
      }
      socket.setTimeout(syncDeliveryTimeoutMs + 500);
      const published = await syncForApp(bundleId, deadlineMs).catch(() => false);
      if (!socket.destroyed) socket.end(JSON.stringify({ published }) + "\n");
    });
  });
  syncServer.maxConnections = MAX_SYNC_CONNECTIONS * 2;
  let polling = false;
  const timer = setInterval(async () => {
    if (!ownsQueue()) {
      if (!stopped) {
        for (const bundleId of pending.keys()) {
          if (!active.has(bundleId)) {
            retainPending(
              bundleId,
              () => false,
              "The Keychain session ended before the write applied.",
            );
          }
        }
      }
      return;
    }
    if (polling) return;
    polling = true;
    try {
      const now = Date.now();
      const apps = [...pending.keys()];
      for (const bundleId of apps) {
        if (!ownsQueue()) break;
        if ((retryAfter.get(bundleId) ?? 0) > now) continue;
        if (!active.has(bundleId)) await submit(bundleId).catch(() => {});
      }
    } finally {
      polling = false;
    }
  }, timerIntervalMs);
  timer.unref();

  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, () => {
          server.off("error", reject);
          resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        syncServer.once("error", reject);
        syncServer.listen(syncPath, () => {
          syncServer.off("error", reject);
          resolve();
        });
      }),
    ]);
    server.unref();
    syncServer.unref();
    server.on("error", () => void stop().catch(() => {}));
    syncServer.on("error", () => void stop().catch(() => {}));
    await mkdir(stateDir(), { recursive: true });
    const endpoint = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(endpoint, JSON.stringify({ pid: process.pid, path }), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(endpoint, file);
    } finally {
      await rm(endpoint, { force: true });
    }
    process.once("exit", removeAtExit);
    return {
      activate: () => {
        committed = true;
      },
      isStopped: () => stopped,
      stop,
      submit,
      syncPath,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
