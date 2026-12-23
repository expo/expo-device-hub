import { expect, test } from "bun:test";
import { chmod, copyFile, mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

const BOOTED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

test.skipIf(process.platform !== "darwin").each(["Shutdown", "Booted"])(
  "time-zone CLI avoids an arbitrary match when a namesake is %s",
  async (state) => {
    const dir = await mkdtemp(join(tmpdir(), "serve-sim-time-zone-device-"));
    try {
      const shim = join(dir, "xcrun");
      const write = join(dir, "write");
      await copyFile(join(import.meta.dir, "fixtures/time-zone-device-xcrun.sh"), shim);
      await chmod(shim, 0o700);
      const cli =
        await Bun.$`${process.execPath} ${join(import.meta.dir, "../index.ts")} ui time-zone Asia/Tokyo --device "iPhone 17"`
          .env({
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ""}`,
            SERVE_SIM_STATE_DIR: dir,
            TIME_ZONE_BOOTED_DEVICE: BOOTED,
            TIME_ZONE_DEVICE_WRITE: write,
            TIME_ZONE_DEVICE_LIST: JSON.stringify({
              devices: {
                iOS: [
                  { udid: OTHER, name: "iPhone 17", state },
                  { udid: BOOTED, name: "iPhone 17", state: "Booted" },
                ],
              },
            }),
          })
          .quiet()
          .nothrow();
      if (state === "Booted") {
        expect(cli.exitCode).toBe(1);
        expect(cli.stderr.toString()).toContain("Several booted simulators match");
        expect(await Bun.file(write).exists()).toBe(false);
      } else {
        expect(cli.stderr.toString()).toBe("");
        expect(cli.exitCode).toBe(0);
        expect(await readFile(write, "utf8")).toBe(`set ${BOOTED}\n`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
