import { freeEmulatorPort } from "@expo/hub-android-utils";

// @ref LLP 0020#integration — reserve through spawn and ADB discovery, including awaited probes
const reservedPorts = new Set<number>();
let allocation = Promise.resolve();

export async function reserveEmulatorPort(allocate = freeEmulatorPort) {
  const previous = allocation;
  let unlock!: () => void;
  allocation = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  await previous;
  try {
    const result = await allocate(undefined, reservedPorts);
    if (result.value === null || result.error) return { ...result, release() {} };
    const port = result.value;
    reservedPorts.add(port);
    return {
      ...result,
      release() {
        reservedPorts.delete(port);
      },
    };
  } finally {
    unlock();
  }
}

/** A boot can continue without its optional agent while the shared installation finishes. */
export async function waitForOptionalCapture<T>(
  install: Promise<T>,
  timeoutMs = 10_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      install,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Capture installation is still running; this boot continues without the agent",
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
