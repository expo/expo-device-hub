import { APP_DROP_WORKER_SOURCE } from "./worker-source";

/**
 * Starts the packing Worker that ships in this package. A `blob:` Worker needs
 * only `worker-src blob:` in a page's Content Security Policy, and no code
 * comes from the device host.
 */
export function startBundledAppDropWorker(): Worker {
  const url = URL.createObjectURL(new Blob([APP_DROP_WORKER_SOURCE], { type: "text/javascript" }));
  try {
    return new Worker(url, { type: "module" });
  } finally {
    // The Worker resolved the URL when it was constructed.
    URL.revokeObjectURL(url);
  }
}
