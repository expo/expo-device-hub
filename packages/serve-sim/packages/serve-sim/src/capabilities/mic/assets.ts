import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { capabilityAssetBaseDir } from "../runtime/assets";

export function locateMicDylib(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simmic", "libSimMicInjector.dylib"),
    join(baseDir, "simmic", "libSimMicInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicDylib(): string {
  const buildScript = join(capabilityAssetBaseDir(), "..", "Sources", "SimMicInjector", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimMicInjector source not found — this build of serve-sim does not " +
        "include microphone support sources. Reinstall from a recent release.",
    );
  }
  console.error("[serve-sim] building libSimMicInjector.dylib (one-time)…");
  // Route build script stdout to stderr so `--quiet` CLI commands keep stdout pure JSON.
  execFileSync("bash", [buildScript], { stdio: ["ignore", 2, 2] });
  const out = locateMicDylib();
  if (!out) throw new Error("Build succeeded but mic dylib not found.");
  return out;
}

export function locateMicHelper(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simmic", "serve-sim-mic-helper"),
    join(baseDir, "simmic", "serve-sim-mic-helper"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildMicHelper(): string {
  const buildScript = join(capabilityAssetBaseDir(), "..", "Sources", "SimMicHelper", "build.sh");
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimMicHelper source not found — microphone support requires building " +
        "from a checkout that includes Sources/SimMicHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-mic-helper (one-time)…");
  execFileSync("bash", [buildScript], { stdio: ["ignore", 2, 2] });
  const out = locateMicHelper();
  if (!out) throw new Error("Build succeeded but mic helper binary not found.");
  return out;
}
