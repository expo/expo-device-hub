// One exit and signal policy for children that must not outlive this process: capture's mitmdump
// workers and app install preparation groups. Another SIGINT, SIGTERM, or SIGHUP listener, such as
// the CLI shutdown, owns graceful shutdown. With no other listener, reap and keep the default exit.
// @ref LLP 0003#installing-a-simulator-app — one shared signal policy, registered only while needed

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** Each reaper, and whether it also runs on a signal that another listener handles. */
const reapers = new Map<() => void, boolean>();

function reap(all: boolean) {
  for (const [reaper, onEverySignal] of reapers) {
    if (!all && !onEverySignal) continue;
    try {
      reaper();
    } catch {
      // Continue with the remaining reapers.
    }
  }
}

function reapAll() {
  reap(true);
}

function onSignal(signal: NodeJS.Signals) {
  // Children that are safe to kill early go now, whoever owns shutdown.
  reap(false);
  // This listener was prepended, so another listener that has not run yet, even a `once`, still
  // counts. Only a `once` that a host prepends later runs before it and is not counted.
  if (process.listenerCount(signal) > 1) return;
  reapAll();
  stop();
  process.kill(process.pid, signal);
}

function stop() {
  process.removeListener("exit", reapAll);
  for (const signal of SIGNALS) process.removeListener(signal, onSignal);
}

/**
 * Runs `reaper` at exit and on a signal nobody else handles. With `onEverySignal`, it also runs
 * when another listener handles the signal, for children that may be killed before it finishes.
 */
export function addReaper(reaper: () => void, onEverySignal = false): void {
  if (!reapers.size) {
    process.on("exit", reapAll);
    for (const signal of SIGNALS) process.prependListener(signal, onSignal);
  }
  reapers.set(reaper, onEverySignal);
}

/** Removes a reaper; with none left, the process has no exit or signal listener from here. */
export function removeReaper(reaper: () => void): void {
  if (reapers.delete(reaper) && !reapers.size) stop();
}
