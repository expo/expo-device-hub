import { APP_DROP_WORKER_SOURCE } from "./worker-source";

/**
 * Starts the packing Worker that ships in this package. A `blob:` Worker needs
 * only `worker-src blob:` in a page's Content Security Policy, and no code
 * comes from the device host.
 */
export function startBundledAppDropWorker(): Worker {
  const url = URL.createObjectURL(new Blob([APP_DROP_WORKER_SOURCE], { type: "text/javascript" }));
  let worker: Worker;
  try {
    worker = new Worker(url, { type: "module" });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }

  // WebKit/Safari and Bun resolve a `blob:` Worker URL asynchronously after
  // construction, so keep the URL alive until the Worker responds, errors, or
  // is terminated.
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    URL.revokeObjectURL(url);
    worker.removeEventListener?.("message", revoke);
    worker.removeEventListener?.("error", revoke);
  };
  worker.addEventListener?.("message", revoke, { once: true });
  worker.addEventListener?.("error", revoke, { once: true });
  if (typeof worker.terminate === "function") {
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => {
      revoke();
      terminate();
    };
  }
  return worker;
}
