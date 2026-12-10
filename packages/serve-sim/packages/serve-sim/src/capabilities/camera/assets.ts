import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { capabilityAssetBaseDir } from "../runtime/assets";

export function locateCameraDylib(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simcam", "libSimCameraInjector.dylib"),
    join(baseDir, "simcam", "libSimCameraInjector.dylib"),
    join(baseDir, "..", "Sources", "SimCameraInjector", "build", "libSimCameraInjector.dylib"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
  }
  return null;
}

export function buildCameraDylib(): string {
  const buildScript = join(
    capabilityAssetBaseDir(),
    "..",
    "Sources",
    "SimCameraInjector",
    "build.sh",
  );
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraInjector source not found — this build of serve-sim does not " +
        "include camera support sources. Reinstall from a recent release.",
    );
  }
  console.error("[serve-sim] building libSimCameraInjector.dylib (one-time)…");
  execFileSync("bash", [buildScript], { stdio: "inherit" });
  const out = locateCameraDylib();
  if (!out) throw new Error("Build succeeded but dylib not found.");
  return out;
}

export function locateCameraHelper(): string | null {
  const baseDir = capabilityAssetBaseDir();
  const candidates = [
    join(baseDir, "..", "dist", "simcam", "serve-sim-camera-helper"),
    join(baseDir, "simcam", "serve-sim-camera-helper"),
  ];
  for (const p of candidates) if (existsSync(p)) return resolve(p);
  return null;
}

export function buildCameraHelper(): string {
  const buildScript = join(
    capabilityAssetBaseDir(),
    "..",
    "Sources",
    "SimCameraHelper",
    "build.sh",
  );
  if (!existsSync(buildScript)) {
    throw new Error(
      "SimCameraHelper source not found — webcam support requires building " +
        "from a checkout that includes Sources/SimCameraHelper.",
    );
  }
  console.error("[serve-sim] building serve-sim-camera-helper (one-time)…");
  execFileSync("bash", [buildScript], { stdio: "inherit" });
  const out = locateCameraHelper();
  if (!out) throw new Error("Build succeeded but helper binary not found.");
  return out;
}
