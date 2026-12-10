#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const javaSource = join(
  packageRoot,
  "android",
  "mic-primer",
  "src",
  "dev",
  "expo",
  "serveemu",
  "MicPrimer.java",
);
const outputDex = join(packageRoot, "vendor", "mic-primer.dex");

function findAndroidSdk(): string {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library", "Android", "sdk"),
    join(homedir(), "Android", "Sdk"),
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "platforms"))) return candidate;
  }
  throw new Error("Android SDK not found. Set ANDROID_HOME or ANDROID_SDK_ROOT.");
}

function findAndroidJar(sdkRoot: string): string {
  const platformsDir = join(sdkRoot, "platforms");
  const platforms = readdirSync(platformsDir)
    .filter((entry) => entry.startsWith("android-"))
    .sort((a, b) => {
      const numA = parseFloat(a.slice("android-".length)) || 0;
      const numB = parseFloat(b.slice("android-".length)) || 0;
      return numB - numA;
    });
  for (const platform of platforms) {
    const jar = join(platformsDir, platform, "android.jar");
    if (existsSync(jar)) return jar;
  }
  throw new Error(`No android.jar found under ${platformsDir}`);
}

function findD8(sdkRoot: string): string {
  const ext = process.platform === "win32" ? ".bat" : "";
  const candidates = [join(sdkRoot, "cmdline-tools", "latest", "bin", `d8${ext}`)];
  const buildToolsDir = join(sdkRoot, "build-tools");
  if (existsSync(buildToolsDir)) {
    const versions = readdirSync(buildToolsDir).sort().reverse();
    for (const version of versions) {
      candidates.push(join(buildToolsDir, version, `d8${ext}`));
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const onPath = Bun.which("d8");
  if (onPath) return onPath;
  throw new Error(`d8 not found under ${sdkRoot} or on PATH`);
}

function main(): void {
  const sdkRoot = findAndroidSdk();
  const androidJar = findAndroidJar(sdkRoot);
  const d8 = findD8(sdkRoot);
  const workDir = mkdtempSync(join(tmpdir(), "serve-emu-mic-primer-build-"));
  const classesDir = join(workDir, "classes");
  const dexOutDir = join(workDir, "dex");
  mkdirSync(classesDir, { recursive: true });
  mkdirSync(dexOutDir, { recursive: true });

  try {
    execFileSync("javac", ["--release", "8", "-cp", androidJar, "-d", classesDir, javaSource], {
      stdio: "inherit",
    });
    const classFile = join(classesDir, "dev", "expo", "serveemu", "MicPrimer.class");
    execFileSync(d8, ["--min-api", "26", "--lib", androidJar, "--output", dexOutDir, classFile], {
      stdio: "inherit",
    });
    mkdirSync(dirname(outputDex), { recursive: true });
    copyFileSync(join(dexOutDir, "classes.dex"), outputDex);
    const bytes = readFileSync(outputDex);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    console.log(`Built ${outputDex} (${bytes.byteLength} bytes, sha256=${sha256.slice(0, 12)})`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
