#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const javaSource = join(
  packageRoot,
  "android",
  "camera-watcher",
  "src",
  "dev",
  "expo",
  "serveemu",
  "CameraWatcher.java",
);
const outputDex = join(packageRoot, "dist", "camera-watcher.dex");

function compareVersionsDesc(a: string, b: string): number {
  const partsA = a.split(/[^0-9]+/).map(Number);
  const partsB = b.split(/[^0-9]+/).map(Number);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function findAndroidSdk(): string {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library", "Android", "sdk"),
    join(homedir(), "Android", "Sdk"),
    "/usr/local/lib/android/sdk",
    "/opt/android-sdk",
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
    .sort((a, b) => compareVersionsDesc(a.slice("android-".length), b.slice("android-".length)));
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
    const versions = readdirSync(buildToolsDir).sort(compareVersionsDesc);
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

function collectClassFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectClassFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".class")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function findJavac(): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", `javac${ext}`) : null,
    process.platform === "darwin"
      ? "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac"
      : null,
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return `javac${ext}`;
}

function main(): void {
  const sdkRoot = findAndroidSdk();
  const androidJar = findAndroidJar(sdkRoot);
  const d8 = findD8(sdkRoot);
  const javac = findJavac();
  const workDir = mkdtempSync(join(tmpdir(), "serve-emu-camera-watcher-build-"));
  const classesDir = join(workDir, "classes");
  const dexOutDir = join(workDir, "dex");
  mkdirSync(classesDir, { recursive: true });
  mkdirSync(dexOutDir, { recursive: true });

  try {
    execFileSync(javac, ["--release", "8", "-cp", androidJar, "-d", classesDir, javaSource], {
      stdio: "inherit",
    });
    const classFiles = collectClassFiles(classesDir);
    if (classFiles.length === 0) {
      throw new Error(`javac produced no .class files for ${javaSource}`);
    }
    execFileSync(
      d8,
      ["--min-api", "26", "--lib", androidJar, "--output", dexOutDir, ...classFiles],
      {
        stdio: "inherit",
      },
    );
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
