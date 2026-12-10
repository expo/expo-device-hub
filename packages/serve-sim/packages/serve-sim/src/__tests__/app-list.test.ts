import { describe, expect, it } from "bun:test";
import { homedir } from "os";
import { listInstalledApps, parseSimctlListApps } from "../app-list";
import { InvalidHostActionError, runHostActionAsync } from "../host-actions";
import { UDID, withShimsAsync } from "./helpers";

const SAMPLE_LISTAPPS = {
  "com.apple.mobilesafari": {
    ApplicationType: "System",
    CFBundleDisplayName: "Safari",
    CFBundleIdentifier: "com.apple.mobilesafari",
    CFBundleName: "MobileSafari",
    CFBundleShortVersionString: "18.0",
    CFBundleVersion: "8619",
    DataContainer: "file:///Users/test/Library/Data/Safari/",
    Path: "/Applications/Safari.app",
  },
  "com.example.zeta": {
    ApplicationType: "User",
    CFBundleDisplayName: "Zeta",
    CFBundleIdentifier: "com.example.zeta",
    CFBundleName: "ZetaApp",
    CFBundleShortVersionString: "2.1.0",
    CFBundleVersion: "42",
    DataContainer: "file:///Users/test/Library/Data/My%20Zeta/",
    Bundle: "file:///Users/test/Apps/Zeta.app/",
  },
  "com.example.alpha": {
    ApplicationType: "User",
    CFBundleIdentifier: "com.example.alpha",
    CFBundleName: "Alpha",
    CFBundleVersion: "1",
    Path: "/Users/test/Apps/Alpha.app",
  },
};

describe("parseSimctlListApps", () => {
  it("filters user apps by default, sorts by bundleId, and decodes file:// URLs", () => {
    const apps = parseSimctlListApps(SAMPLE_LISTAPPS);
    expect(apps).toEqual([
      {
        bundleId: "com.example.alpha",
        name: "Alpha",
        displayName: null,
        version: "1",
        shortVersion: null,
        applicationType: "User",
        bundlePath: "/Users/test/Apps/Alpha.app",
        dataContainer: null,
      },
      {
        bundleId: "com.example.zeta",
        name: "Zeta",
        displayName: "Zeta",
        version: "42",
        shortVersion: "2.1.0",
        applicationType: "User",
        bundlePath: "/Users/test/Apps/Zeta.app",
        dataContainer: "/Users/test/Library/Data/My Zeta",
      },
    ]);
  });

  it("supports system and all filters", () => {
    expect(parseSimctlListApps(SAMPLE_LISTAPPS, "system").map((a) => a.bundleId)).toEqual([
      "com.apple.mobilesafari",
    ]);
    expect(parseSimctlListApps(SAMPLE_LISTAPPS, "all").map((a) => a.bundleId)).toEqual([
      "com.apple.mobilesafari",
      "com.example.alpha",
      "com.example.zeta",
    ]);
  });

  it("runs end-to-end through app.list host action using xcrun + plutil", async () => {
    const plist = `{\n  "com.example.demo" = { ApplicationType = User; CFBundleDisplayName = "Demo"; CFBundleIdentifier = "com.example.demo"; CFBundleVersion = "3"; };\n  "com.apple.Preferences" = { ApplicationType = System; CFBundleDisplayName = "Settings"; CFBundleIdentifier = "com.apple.Preferences"; };\n}\n`;
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh\nprintf '%s' '${plist}'\n`,
      },
      async () => {
        const userOnly = await runHostActionAsync(
          { action: "app.list", params: { udid: UDID } },
          "serve-sim",
        );
        expect(userOnly.exitCode).toBe(0);
        expect(JSON.parse(userOnly.stdout)).toEqual([
          {
            bundleId: "com.example.demo",
            name: "Demo",
            displayName: "Demo",
            version: "3",
            shortVersion: null,
            applicationType: "User",
            bundlePath: null,
            dataContainer: null,
          },
        ]);

        const all = await runHostActionAsync(
          { action: "app.list", params: { udid: UDID, type: "all" } },
          "serve-sim",
        );
        expect(all.exitCode).toBe(0);
        expect(JSON.parse(all.stdout).map((a: { bundleId: string }) => a.bundleId)).toEqual([
          "com.apple.Preferences",
          "com.example.demo",
        ]);
      },
    );
  });

  it("rejects non-object plist roots and invalid filter types", async () => {
    expect(() => parseSimctlListApps([])).toThrow("unexpected plist structure");
    expect(() => parseSimctlListApps(null)).toThrow("unexpected plist structure");
    await expect(
      runHostActionAsync(
        { action: "app.list", params: { udid: UDID, type: "invalid" } },
        "serve-sim",
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("redacts host paths when xcrun fails and surfaces plutil failures", async () => {
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh\nprintf '%s' '${homedir()}/secret-sim failed' >&2\nexit 1\n`,
      },
      async () => {
        const res = await runHostActionAsync(
          { action: "app.list", params: { udid: UDID } },
          "serve-sim",
        );
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("failed");
        expect(res.stderr).not.toContain(homedir());
      },
    );

    await withShimsAsync(
      {
        xcrun: `#!/bin/sh\nprintf 'not a valid plist {{('\n`,
      },
      async () => {
        const res = await runHostActionAsync(
          { action: "app.list", params: { udid: UDID } },
          "serve-sim",
        );
        expect(res.exitCode).toBe(1);
        expect(res.stderr.length).toBeGreaterThan(0);
      },
    );
  });

  it("kills and rejects when command output exceeds maxStdoutBytes", async () => {
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh\nhead -c 2048 /dev/zero | tr '\\0' 'a'\n`,
      },
      async () => {
        await expect(listInstalledApps(UDID, "user", 5_000, 512)).rejects.toThrow(
          "output exceeded 512 bytes",
        );
      },
    );
  });
});
