import { execFileSync } from "child_process";
import { cpSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Installs a copy of the launch fixture under another bundle ID, so a test can run two apps that
 * each record what they see in their own container. The copy registers no URL scheme, so the
 * fixture's URLs keep opening the fixture.
 */
export function installLaunchFixtureCopy(udid: string, fixture: string, bundleId: string): void {
  const directory = mkdtempSync(join(tmpdir(), "launch-fixture-copy-"));
  try {
    const app = join(directory, "ServeSimLaunchFixture.app");
    cpSync(fixture, app, { recursive: true });
    const plist = join(app, "Info.plist");
    execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", bundleId, plist]);
    execFileSync("plutil", ["-remove", "CFBundleURLTypes", plist]);
    // The signature seals Info.plist, so sign the copy again, as the fixture build signs it.
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", app], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync("xcrun", ["simctl", "install", udid, app], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
