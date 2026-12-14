import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { connect, type OutgoingHttpHeaders } from "node:http2";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bootDevice } from "../boot-device";
import { freeEmulatorPort } from "../free-emulator-port";
import { shutdownDevice } from "../shutdown-device";
import { waitForAdbOnline } from "../wait-for-adb-online";

// Boots an AVD with Device Hub's emulator arguments. Set HUB_ANDROID_GRPC_E2E_AVD to the name of
// an AVD that is not running. The Android emulator gRPC token workflow runs this on EAS Linux.
const AVD = process.env.HUB_ANDROID_GRPC_E2E_AVD;

/** The emulator's discovery directories (macOS, then the other hosts). */
function discoveryDirs(): string[] {
  return [
    join(homedir(), "Library", "Caches", "TemporaryItems", "avd", "running"),
    join(tmpdir(), "avd", "running"),
    join(homedir(), ".android", "avd", "running"),
    ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, "avd", "running")] : []),
  ];
}

/** Whether a process with this pid runs (EPERM: it runs as another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The values of the newest discovery file of a running emulator on this console port. */
function discoveryValues(consolePort: number): Map<string, string> | null {
  const found: { mtimeMs: number; values: Map<string, string> }[] = [];
  for (const dir of discoveryDirs()) {
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((file) => /^pid_\d+\.ini$/.test(file));
    } catch {}
    for (const file of files) {
      // A crashed emulator leaves its file behind, and a file can go while we read it.
      if (!alive(Number(/\d+/.exec(file)![0]))) continue;
      try {
        const path = join(dir, file);
        const values = new Map(
          readFileSync(path, "utf8")
            .split("\n")
            .map((line) => line.trim().split(/=(.*)/s, 2) as [string, string]),
        );
        if (values.get("port.serial") === String(consolePort)) {
          found.push({ mtimeMs: statSync(path).mtimeMs, values });
        }
      } catch {}
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.values ?? null;
}

/** The grpc-status of an empty `getStatus` call, within 10 s. */
async function grpcStatus(port: number, token: string | null): Promise<string> {
  const session = connect(`http://127.0.0.1:${port}`);
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("getStatus took over 10 s")), 10_000);
      const done = (error: Error | null, status = "none") => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(status);
      };
      session.on("error", done);
      const headers: OutgoingHttpHeaders = {
        ":method": "POST",
        ":path": "/android.emulation.control.EmulatorController/getStatus",
        "content-type": "application/grpc",
        te: "trailers",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const stream = session.request(headers);
      let status: string | undefined;
      // A refused call has only headers; a call that works ends with trailers.
      stream.on("response", (response) => {
        if (response["grpc-status"] !== undefined) status = String(response["grpc-status"]);
      });
      stream.on("trailers", (trailers) => {
        status = String(trailers["grpc-status"]);
      });
      stream.on("data", () => {});
      stream.on("error", done);
      stream.on("close", () => done(null, status));
      stream.end(Buffer.alloc(5)); // One empty message: no compression, length 0.
    });
  } finally {
    session.destroy();
  }
}

describe.skipIf(!AVD)("an emulator booted with Device Hub's arguments", () => {
  test("starts gRPC with a token: a call with it works, and one without it is refused", async () => {
    const port = (await freeEmulatorPort()).value;
    if (port === null) throw new Error("no free emulator port");
    const booted = await bootDevice({ name: AVD!, port });
    if (!booted.value) throw new Error(`boot failed: ${booted.error?.message}`);
    const { serial, command, pid, exited } = booted.value;
    console.log(`grpc token e2e: ${command}`);
    // Stop waiting at once when the emulator exits.
    const stop = new AbortController();
    let gone = false;
    void exited.then(() => ((gone = true), stop.abort()));
    let online: string | null = null;
    try {
      online = (await waitForAdbOnline(serial, 360_000, { signal: stop.signal })).value;
      expect(online).toBe(AVD!);
      const values = discoveryValues(port);
      const grpcPort = Number(values?.get("grpc.port"));
      expect(command).toContain(`-grpc ${grpcPort} -grpc-use-token`);
      const token = values?.get("grpc.token") ?? null;
      expect(token).toBeTruthy();
      const statuses = [await grpcStatus(grpcPort, token), await grpcStatus(grpcPort, null)];
      console.log(`grpc token e2e: with the token ${statuses[0]}, without it ${statuses[1]}`);
      // 16 is UNAUTHENTICATED.
      expect(statuses).toEqual(["0", "16"]);
    } finally {
      // Stop only our emulator: another one can hold the serial.
      if (online === AVD) await shutdownDevice({ serial });
      await Promise.race([exited, Bun.sleep(30_000)]);
      if (!gone && pid) {
        try {
          process.kill(-pid, "SIGKILL"); // The emulator's own process group.
        } catch {}
      }
    }
  }, 420_000);
});
