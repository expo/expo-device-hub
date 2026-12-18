import { expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  capabilityConfigPath,
  commitCapabilityConfig,
  formatCapabilityConfig,
} from "../capabilities/runtime/config";
import {
  removeCapabilityLoader,
  removeCapabilityLoaderSync,
} from "../capabilities/runtime/manager";
import { readLaunchState, writeLaunchState } from "../capabilities/runtime/state";
import type { RecordedCapability } from "../capabilities/runtime/state";
import { installShims, useTempStateDir, withShimsAsync } from "./helpers";

test("loader cleanup removes old and new names while preserving other inserts", async () => {
  const state = useTempStateDir();
  const log = join(state.dir, "commands");
  const previousLog = process.env.LOADER_TEST_LOG;
  process.env.LOADER_TEST_LOG = log;
  try {
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
if [ "$5" = "getenv" ]; then
  echo '/old/libServeSimTrampoline.dylib:/new/libServeSimCapabilityLoader.dylib:/other/mylibServeSimCapabilityLoader.dylib'
else
  echo "$*" >> "$LOADER_TEST_LOG"
fi
`,
      },
      async () => {
        await removeCapabilityLoader("TEST-DEVICE");
        const manager = join(import.meta.dir, "../capabilities/runtime/manager.ts");
        execFileSync(
          process.execPath,
          [
            "-e",
            `
        const { removeCapabilityLoaderSync } = await import(${JSON.stringify(manager)});
        removeCapabilityLoaderSync("TEST-DEVICE");
      `,
          ],
          { env: { ...process.env } },
        );
      },
    );
    const commands = readFileSync(log, "utf8").trim().split("\n");
    expect(commands.filter((line) => line.includes("setenv DYLD_INSERT_LIBRARIES"))).toEqual([
      "simctl spawn TEST-DEVICE launchctl setenv DYLD_INSERT_LIBRARIES /other/mylibServeSimCapabilityLoader.dylib",
      "simctl spawn TEST-DEVICE launchctl setenv DYLD_INSERT_LIBRARIES /other/mylibServeSimCapabilityLoader.dylib",
    ]);
  } finally {
    if (previousLog === undefined) delete process.env.LOADER_TEST_LOG;
    else process.env.LOADER_TEST_LOG = previousLog;
    state.restore();
  }
});

test("a failed launchctl cleanup at session release leaves no departing capability in the config", () => {
  const state = useTempStateDir();
  const udid = "TEST-DEVICE";
  try {
    const clipboard: RecordedCapability = {
      name: "clipboard",
      bundleId: null,
      scope: "allApps",
      dylib: "/example/libServeSimClipboard.dylib",
      ownerPids: [process.pid],
    };
    writeLaunchState(udid, { launchArgs: [], capabilities: { clipboard } });
    commitCapabilityConfig(udid, formatCapabilityConfig({ clipboard }));
    expect(readFileSync(capabilityConfigPath(udid), "utf8")).toContain(clipboard.dylib);

    const manager = join(import.meta.dir, "../capabilities/runtime/manager.ts");
    const shims = installShims({
      // Every launchctl spawn fails, as one that passes its timeout does.
      xcrun: `#!/bin/sh
echo "launchctl timed out" >&2
exit 1
`,
    });
    try {
      execFileSync(
        process.execPath,
        [
          "-e",
          `
          const { releaseSessionSync } = await import(${JSON.stringify(manager)});
          releaseSessionSync(${JSON.stringify(udid)}, ${process.pid}, () => {});
        `,
        ],
        { env: { ...process.env }, stdio: "pipe" },
      );
    } finally {
      shims.restore();
    }

    expect(readLaunchState(udid)).toBeNull();
    // The loader may still be inserted, but a new app must find no capability to load.
    const config = existsSync(capabilityConfigPath(udid))
      ? readFileSync(capabilityConfigPath(udid), "utf8")
      : "";
    expect(config).not.toContain(clipboard.dylib);
  } finally {
    state.restore();
  }
});

test("a capability config that cannot be emptied still gets the launchctl cleanup", async () => {
  const state = useTempStateDir();
  const udid = "TEST-DEVICE";
  const logDir = mkdtempSync(join(tmpdir(), "loader-cleanup-log-"));
  const log = join(logDir, "commands");
  const previousLog = process.env.LOADER_TEST_LOG;
  process.env.LOADER_TEST_LOG = log;
  const config = capabilityConfigPath(udid);
  // commitCapabilityConfig writes this temp file, then renames it over the config.
  const blockedTemp = `${config}.${process.pid}.tmp`;
  try {
    commitCapabilityConfig(udid, "startup allApps /example/libServeSimClipboard.dylib\n");
    // A folder at the temp path makes the write of the empty config fail.
    mkdirSync(blockedTemp);
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
echo "$*" >> "$LOADER_TEST_LOG"
if [ "$5" = "getenv" ]; then echo '/example/libServeSimCapabilityLoader.dylib'; fi
`,
      },
      async () => {
        await removeCapabilityLoader(udid);
        // Put the config back for the sync release; the temp path stays blocked.
        writeFileSync(config, "startup allApps /example/libServeSimClipboard.dylib\n");
        removeCapabilityLoaderSync(udid);
      },
    );
    const commands = readFileSync(log, "utf8").trim().split("\n");
    // Both the async and the sync release still clear the loader from launchd.
    expect(
      commands.filter((line) => line.endsWith("launchctl unsetenv SERVE_SIM_CAPABILITIES_CONFIG")),
    ).toHaveLength(2);
    expect(
      commands.filter((line) => line.endsWith("launchctl unsetenv DYLD_INSERT_LIBRARIES")),
    ).toHaveLength(2);
  } finally {
    rmSync(blockedTemp, { recursive: true, force: true });
    if (previousLog === undefined) delete process.env.LOADER_TEST_LOG;
    else process.env.LOADER_TEST_LOG = previousLog;
    state.restore();
    rmSync(logDir, { recursive: true, force: true });
  }
});
