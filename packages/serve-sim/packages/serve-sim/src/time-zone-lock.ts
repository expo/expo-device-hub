import { spawn } from "child_process";
import { constants } from "fs";
import { mkdir, open } from "fs/promises";
import { userInfo } from "os";
import { join } from "path";
import { TIME_ZONE_LOCK_WAIT_MS } from "./time-zone";
import { UiInputError } from "./ui-input-error";

/** Every writer of launchd's TZ shares this lock, regardless of its serve-sim state directory. */
export async function withTimeZoneLock<T>(
  udid: string,
  fn: () => Promise<T>,
  waitMs = TIME_ZONE_LOCK_WAIT_MS,
): Promise<T> {
  // The CLI and server may have different HOME, TMPDIR, and SERVE_SIM_STATE_DIR values.
  // Use the Mac account's home and keep the inode outside the OS's temporary-file cleanup.
  const directory = join(
    userInfo().homedir,
    "Library",
    "Application Support",
    "serve-sim",
    "time-zone-locks",
  );
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `${encodeURIComponent(udid.toUpperCase())}.lock`);
  const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    // macOS lockf applies flock to the inherited open file description. Closing it here, or
    // this process exiting, releases the lock. Leaving the path in place keeps one inode.
    const deadline = performance.now() + waitMs;
    let firstAttempt = true;
    while (firstAttempt || performance.now() < deadline) {
      firstAttempt = false;
      // Descriptor mode always uses LOCK_NB, so lockf's positive timeout busy-spins. Each
      // attempt returns immediately; wait here instead, against a monotonic deadline.
      const code = await new Promise<number | null>((resolve, reject) => {
        const lock = spawn("/usr/bin/lockf", ["-s", "-t", "0", "3"], {
          stdio: ["ignore", "ignore", "ignore", file.fd],
          timeout: 5_000,
          killSignal: "SIGKILL",
        });
        lock.once("error", reject);
        lock.once("close", resolve);
      });
      if (code === 0) return await fn();
      if (code !== 75) throw new Error(`Could not lock time zone changes for ${udid}.`);
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
      }
    }
    throw new UiInputError(
      `Another time zone change for ${udid} is still running; try again when it finishes.`,
    );
  } finally {
    await file.close();
  }
}
