import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { connect, type OutgoingHttpHeaders } from "node:http2";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bootDevice } from "../boot-device";
import { emulatorGrpcPort } from "../emulator";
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

/** The `grpc.*` and `port.serial` values of the discovery file of the emulator on this port. */
function discoveryValues(consolePort: number): Map<string, string> | null {
  for (const dir of discoveryDirs()) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((file) => /^pid_\d+\.ini$/.test(file));
    } catch {
      continue;
    }
    for (const file of files) {
      const values = new Map(
        readFileSync(join(dir, file), "utf8")
          .split("\n")
          .map((line) => line.trim().split(/=(.*)/s, 2) as [string, string]),
      );
      if (values.get("port.serial") === String(consolePort)) return values;
    }
  }
  return null;
}

/** The grpc-status of an empty `getStatus` call. */
async function grpcStatus(port: number, token: string | null): Promise<string> {
  const session = connect(`http://127.0.0.1:${port}`);
  try {
    return await new Promise<string>((resolve, reject) => {
      const headers: OutgoingHttpHeaders = {
        ":method": "POST",
        ":path": "/android.emulation.control.EmulatorController/getStatus",
        "content-type": "application/grpc",
        te: "trailers",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const stream = session.request(headers);
      let status: string | null = null;
      // A refused call has only headers; a call that works ends with trailers.
      stream.on("response", (response) => {
        if (response["grpc-status"] !== undefined) status = String(response["grpc-status"]);
      });
      stream.on("trailers", (trailers) => {
        status = String(trailers["grpc-status"]);
      });
      stream.on("data", () => {});
      stream.on("end", () => resolve(status ?? "none"));
      stream.on("error", reject);
      stream.end(Buffer.alloc(5)); // One empty message: no compression, length 0.
    });
  } finally {
    session.close();
  }
}

describe.skipIf(!AVD)("an emulator booted with Device Hub's arguments", () => {
  test("starts gRPC with a token: a call with it works, and one without it is refused", async () => {
    const port = (await freeEmulatorPort()).value;
    if (port === null) throw new Error("no free emulator port");
    const booted = await bootDevice({ name: AVD!, port });
    if (!booted.value) throw new Error(`boot failed: ${booted.error?.message}`);
    const { serial, command } = booted.value;
    console.log(`grpc token e2e: ${command}`);
    try {
      expect((await waitForAdbOnline(serial, 360_000)).value).not.toBeNull();
      const values = discoveryValues(port);
      expect(values?.get("grpc.port")).toBe(String(emulatorGrpcPort(port)));
      const token = values?.get("grpc.token") ?? null;
      expect(token).toBeTruthy();
      const grpcPort = emulatorGrpcPort(port);
      const statuses = [await grpcStatus(grpcPort, token), await grpcStatus(grpcPort, null)];
      console.log(`grpc token e2e: with the token ${statuses[0]}, without it ${statuses[1]}`);
      // 16 is UNAUTHENTICATED.
      expect(statuses).toEqual(["0", "16"]);
    } finally {
      await shutdownDevice({ serial });
      await Promise.race([booted.value.exited, Bun.sleep(30_000)]);
    }
  }, 420_000);
});
