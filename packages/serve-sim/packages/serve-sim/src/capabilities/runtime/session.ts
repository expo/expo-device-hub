import type { CapabilityDefinition } from "./capability";

export interface CapabilitySessionBackend {
  readonly ownerPid: number;
  configure(
    udid: string,
    definition: CapabilityDefinition,
    enabled: boolean,
    preserveOtherOwners?: boolean,
    armSession?: boolean,
  ): Promise<void>;
  /** Drop this owner's share; the capability stays while another session still owns it. */
  releaseOwnership(udid: string, name: string): Promise<void>;
  isEnabled(udid: string, name: string): boolean;
  isArmed(udid: string, name: string): Promise<boolean>;
  readState(udid: string): {
    capabilities: Record<string, { ownerPids: number[] }>;
  } | null;
  rearm(udid: string): Promise<void>;
  release(udid: string): Promise<void>;
  /** Only called after owned setup, never when sharing an already-armed capability. */
  acquired(udid: string): void;
}

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RECHECK_MS = 30_000;

interface DeviceSetup {
  work: Promise<void>;
  done: boolean;
  checkedAt: number;
  preservedOwners?: string;
}

export function createCapabilitySession(
  definition: CapabilityDefinition,
  enabled: boolean,
  backend: CapabilitySessionBackend,
  {
    now = Date.now,
    preserveOtherOwners = false,
    openedDevices = new Set<string>(),
  }: { now?: () => number; openedDevices?: Set<string>; preserveOtherOwners?: boolean } = {},
) {
  // Pages, /api polls, and config requests all call initialize(). After a setup succeeds, the launchd
  // check (two simctl spawns) runs at most once per RECHECK_MS per device. That check is what repairs
  // a reboot the middleware did not see.
  const devices = new Map<string, DeviceSetup>();
  const operations = new Map<string, Set<Promise<unknown>>>();
  let disposed = false;
  // Per-device choices from `setEnabled`; the periodic check keeps them rather than `enabled`.
  const choices = new Map<string, boolean>();
  // @ref LLP 0003#capability-actions — admission and setup change together.
  const changes = new Map<string, boolean>();
  function wanted(udid: string): boolean {
    udid = udid.toUpperCase();
    // A disable closes admission as it drains. An enable opens admission after setup succeeds.
    return !disposed && changes.get(udid) !== false && (choices.get(udid) ?? enabled);
  }
  const owners = (udid: string) =>
    backend.readState(udid)?.capabilities[definition.name]?.ownerPids.join(",");

  // A failed setup waits before the next attempt, so a device that keeps failing is not retried and
  // logged on every request. Each failure doubles the wait; a reboot or a choice retries at once.
  const failures = new Map<string, { retryAt: number; delayMs: number; error: unknown }>();
  const initializedHere = new Set<string>();

  function runOperation<T>(udid: string, operation: () => Promise<T>): Promise<T> {
    udid = udid.toUpperCase();
    if (disposed) return Promise.reject(new Error(`The ${definition.name} session has ended.`));
    if (!wanted(udid)) {
      return Promise.reject(
        new Error(`The ${definition.name} capability is off for ${udid} on this server.`),
      );
    }
    const active = operations.get(udid) ?? new Set<Promise<unknown>>();
    const work = Promise.resolve().then(operation);
    // Register before the operation starts, so a simultaneous disable cannot miss it.
    active.add(work);
    operations.set(udid, active);
    return work.finally(() => {
      active.delete(work);
      if (active.size === 0) operations.delete(udid);
    });
  }

  /** Whether the last setup still holds, so a call can share it instead of starting another. */
  function stillHolds(udid: string, previous: DeviceSetup, want: boolean): boolean {
    if (!previous.done) return true;
    if (!want) return owners(udid) === previous.preservedOwners;
    return now() - previous.checkedAt < RECHECK_MS && backend.isEnabled(udid, definition.name);
  }

  function initialize(udid: string, force = false): Promise<void> {
    udid = udid.toUpperCase();
    if (disposed) return Promise.resolve();
    openedDevices.add(udid);
    const previous = devices.get(udid);
    // A background recheck must share setup while a requested change is applying.
    if (changes.has(udid) && previous) return previous.work;
    return applySetup(udid, wanted(udid), { force });
  }

  // A reboot or an explicit change skips backoff and runs after any pending setup.
  function applySetup(
    udid: string,
    want: boolean,
    { force = false, cacheFailure = true }: { force?: boolean; cacheFailure?: boolean } = {},
  ): Promise<void> {
    if (!force && now() < (failures.get(udid)?.retryAt ?? 0)) return Promise.resolve();
    const previous = devices.get(udid);
    // Disable removes setup after admitted operations drain. Polling and preparation may still
    // share an in-flight setup, but must not turn it off underneath those operations.
    if (!want && operations.get(udid)?.size) return previous?.work ?? Promise.resolve();
    if (previous && !force && stillHolds(udid, previous, want)) return previous.work;
    const earlier = previous && !previous.done ? previous.work.catch(() => {}) : undefined;
    const entry: DeviceSetup = { work: Promise.resolve(), done: false, checkedAt: 0 };
    entry.work = (async () => {
      await earlier;
      if (!want && enabled) {
        // A runtime opt-out drops only this session's share in the same launch update.
        await backend.configure(udid, definition, false, true, true);
        entry.preservedOwners = owners(udid);
        if (backend.readState(udid)) {
          initializedHere.add(udid);
          backend.acquired(udid);
        }
        return;
      }
      if (want && !force) {
        // A new preview must join the owner list even when the loader is already armed.
        const needsShare =
          preserveOtherOwners &&
          !backend
            .readState(udid)
            ?.capabilities[definition.name]?.ownerPids.includes(backend.ownerPid);
        if (!needsShare && (await backend.isArmed(udid, definition.name))) return;
      }
      if (!enabled && preserveOtherOwners) {
        // Leave another preview's setup alone. Recheck when its last owner exits.
        await backend.releaseOwnership(udid, definition.name);
        const remaining = owners(udid);
        if (remaining) {
          entry.preservedOwners = remaining;
          return;
        }
      } else {
        await backend.configure(
          udid,
          definition,
          enabled,
          preserveOtherOwners || (enabled && force),
        );
      }
      if (enabled) {
        initializedHere.add(udid);
        backend.acquired(udid);
      } else if (backend.readState(udid)) {
        // Republish without dead owners, including readers left by an earlier session.
        await backend.rearm(udid);
        initializedHere.add(udid);
        backend.acquired(udid);
      }
    })().then(
      () => {
        entry.done = true;
        entry.checkedAt = now();
        failures.delete(udid);
      },
      (error) => {
        if (devices.get(udid) === entry) devices.delete(udid);
        if (cacheFailure) {
          const previousDelayMs = failures.get(udid)?.delayMs;
          const delayMs = previousDelayMs
            ? Math.min(RETRY_MAX_MS, 2 * previousDelayMs)
            : RETRY_MIN_MS;
          failures.set(udid, { retryAt: now() + delayMs, delayMs, error });
        }
        throw error;
      },
    );
    devices.set(udid, entry);
    return entry.work;
  }

  return {
    initialize,
    /** Actions need a successful setup; background polling may skip a failed setup's backoff. */
    async prepare(udid: string): Promise<void> {
      udid = udid.toUpperCase();
      await initialize(udid);
      if (disposed) throw new Error(`The ${definition.name} session has ended.`);
      const failure = failures.get(udid);
      if (failure) throw failure.error;
    },
    run: runOperation,
    /** Whether this server lets the capability work on the device: the startup setting or a choice. */
    allows: wanted,
    async setEnabled(udid: string, value: boolean): Promise<void> {
      udid = udid.toUpperCase();
      if (disposed) throw new Error(`The ${definition.name} session has ended.`);
      if (value && !enabled) {
        throw new Error(
          `This server started with ${definition.name} disabled. Restart it without --disable ${definition.name} to turn it on.`,
        );
      }
      if (!openedDevices.has(udid)) {
        throw new Error(`This server has not opened ${udid}.`);
      }
      if (changes.has(udid)) {
        throw new Error(
          `A ${definition.name} change is in progress for ${udid}. Retry when it finishes.`,
        );
      }
      changes.set(udid, value);
      try {
        // Action failures remain with their callers and do not prevent disabling.
        if (!value) await Promise.allSettled(operations.get(udid) ?? []);
        if (disposed) throw new Error(`The ${definition.name} session has ended.`);
        // A failed toggle keeps the old choice. Its next setup check can retry immediately.
        await applySetup(udid, value, { force: true, cacheFailure: false });
        choices.set(udid, value);
      } finally {
        changes.delete(udid);
      }
    },
    async dispose(): Promise<void> {
      disposed = true;
      await Promise.allSettled([...operations.values()].flatMap((active) => [...active]));
      await Promise.allSettled([...devices.values()].map(({ work }) => work));
      const results = await Promise.allSettled(
        [...initializedHere].map(async (udid) => {
          await backend.releaseOwnership(udid, definition.name);
          const remaining = Object.values(backend.readState(udid)?.capabilities ?? {});
          if (!remaining.some(({ ownerPids }) => ownerPids.includes(backend.ownerPid))) {
            await backend.release(udid);
          }
          initializedHere.delete(udid);
        }),
      );
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length > 0)
        throw new AggregateError(errors, `Could not release the ${definition.name} session`);
    },
  };
}
