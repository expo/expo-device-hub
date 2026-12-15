export async function runRecordingShutdown(steps: {
  finishRecordings: () => Promise<boolean>;
  completeShutdown: (success: boolean) => Promise<void>;
  onTimeout: () => void;
  timeoutMs: number;
}): Promise<void> {
  // @ref LLP 0001#control-and-shutdown — report deadline expiry without interrupting an MP4 writer.
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const completed = steps.finishRecordings().then((success) => {
    clearTimeout(timer);
    return steps.completeShutdown(success && !expired);
  });
  try {
    await Promise.race([
      completed,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          steps.onTimeout();
          resolve();
        }, steps.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give capture a bounded head start, then wait for capability teardown. Exiting during a
 * launch-state update leaves the device locked against the synchronous exit cleanup.
 */
export async function runShutdownSteps(steps: {
  stopCapture: () => Promise<unknown>;
  disarm: () => Promise<unknown>;
  captureTimeoutMs: number;
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      steps.stopCapture().catch(() => {}),
      new Promise<void>((done) => {
        timer = setTimeout(done, steps.captureTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  // @ref LLP 0011#failure-and-teardown — finish the lock-protected cleanup before exiting.
  await steps.disarm();
}
