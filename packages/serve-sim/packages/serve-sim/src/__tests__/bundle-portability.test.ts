import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { installShims, useTempStateDir } from "./helpers";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";

// The published bundles must locate sibling artifacts (dist/simax,
// dist/simcam) relative to wherever npm installed them. Bun's bundler
// replaces a bare CommonJS `__dirname` with the *build machine's* source
// directory as a string constant, which resolves fine on the machine that
// built the package (masking the bug in local testing) and on nobody
// else's — `npx @expo/serve-sim` then fails with "sim-ax-settings binary not
// found". Modules needing __dirname must shadow it with
// `dirnameOf(import.meta.url)` (see src/runtime.ts); this suite catches
// any bundle that picked up the compile-time constant instead.

const PKG_DIR = join(import.meta.dir, "../..");
const SRC_DIR = join(PKG_DIR, "src");

const BUNDLES = ["dist/serve-sim.js", "dist/middleware.js", "dist/state.js"] as const;
const ARM64_MACH_O_ARTIFACTS = [
  "dist/serve-sim",
  "dist/native/serve-sim-native.node",
  "dist/bin/LiveKitWebRTC.framework/LiveKitWebRTC",
  "dist/simcam/libSimCameraInjector.dylib",
  "dist/simcam/serve-sim-camera-helper",
  "dist/simmic/libSimMicInjector.dylib",
  "dist/simmic/serve-sim-mic-helper",
  "dist/simax/serve-sim-ax-settings",
  "dist/simperm/serve-sim-permissions",
  "dist/simpb/libSimPasteboardReader.dylib",
  "dist/simpb/serve-sim-pasteboard",
  "dist/capability-loader/libServeSimCapabilityLoader.dylib",
] as const;

// CI builds dist before running this directory; locally, run
// `bun run build.ts` first or the suite skips.
const describeIfBuilt = BUNDLES.every((b) => existsSync(join(PKG_DIR, b)))
  ? describe
  : describe.skip;

describe("package attribution", () => {
  test("publishes the upstream attribution notice", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    const notice = readFileSync(join(PKG_DIR, "NOTICE"), "utf8");
    const repositoryNotice = readFileSync(join(PKG_DIR, "../..", "NOTICE"), "utf8");

    expect(pkg.files).toContain("NOTICE");
    expect(notice).toBe(repositoryNotice);
    expect(notice).toContain("Evan Bacon");
    expect(notice).toContain("https://github.com/EvanBacon/serve-sim");
    expect(notice).toContain("Apache License, Version 2.0");
  });
});

describe("published sources", () => {
  // `./middleware` gives its types from `src/`. A published source that imports a source that
  // is not published has no types for that import in an installed package.
  test("the published microphone sources import only published sources", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      files: string[];
    };
    const published = pkg.files.filter((file) => file.startsWith("src/capabilities/mic/"));
    expect(published).toEqual([
      "src/capabilities/mic/frames.ts",
      "src/capabilities/mic/helper.ts",
      "src/capabilities/mic/stream-selection.ts",
    ]);
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const missing: string[] = [];
    for (const file of published) {
      const source = readFileSync(join(PKG_DIR, file), "utf8");
      for (const { path } of transpiler.scanImports(source)) {
        if (!path.startsWith(".")) continue;
        const target = relative(PKG_DIR, resolve(PKG_DIR, dirname(file), `${path}.ts`));
        if (!pkg.files.includes(target)) missing.push(`${file} imports ${target}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("the published camera sources import only published sources", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      files: string[];
    };
    const published = pkg.files.filter((file) => file.startsWith("src/capabilities/camera/"));
    expect(published).toEqual([
      "src/capabilities/camera/assets.ts",
      "src/capabilities/camera/frames.ts",
      "src/capabilities/camera/helper.ts",
      "src/capabilities/camera/media.ts",
      "src/capabilities/camera/stream-selection.ts",
    ]);
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const missing: string[] = [];
    for (const file of published) {
      const source = readFileSync(join(PKG_DIR, file), "utf8");
      for (const { path } of transpiler.scanImports(source)) {
        if (!path.startsWith(".")) continue;
        const target = relative(PKG_DIR, resolve(PKG_DIR, dirname(file), `${path}.ts`));
        if (!pkg.files.includes(target)) missing.push(`${file} imports ${target}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describeIfBuilt("bundle portability", () => {
  test.each([...BUNDLES])("%s has no build-machine path baked in", (bundle) => {
    const js = readFileSync(join(PKG_DIR, bundle), "utf-8");
    expect(js).not.toContain(SRC_DIR);
  });

  test("both published packages include the permissions helper", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    const hub = JSON.parse(
      readFileSync(join(PKG_DIR, "../../../expo-device-hub/package.json"), "utf8"),
    );
    expect(pkg.files).toContain("dist/simperm/serve-sim-permissions");
    expect(hub.files).toContain("vendor/serve-sim/dist/simperm");
    expect(hub.files).toContain("vendor/serve-sim/package.json");
    execFileSync("codesign", [
      "--verify",
      "--strict",
      join(PKG_DIR, "dist/simperm/serve-sim-permissions"),
    ]);
  });

  test("both published packages include the microphone artifacts", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    const hub = JSON.parse(
      readFileSync(join(PKG_DIR, "../../../expo-device-hub/package.json"), "utf8"),
    );
    expect(pkg.files).toContain("dist/simmic/libSimMicInjector.dylib");
    expect(pkg.files).toContain("dist/simmic/serve-sim-mic-helper");
    expect(pkg.files).toContain("src/capabilities/mic/frames.ts");
    expect(hub.files).toContain("vendor/serve-sim/dist/simmic");
  });

  test.each(["package", "vendor"])(
    "the shipped Node middleware dispatches without warnings in %s layout",
    (layout) => {
      const state = useTempStateDir();
      let fixture: string | undefined;
      try {
        let cwd = PKG_DIR;
        let middleware = "./dist/middleware.js";
        if (layout === "vendor") {
          const hub = JSON.parse(
            readFileSync(join(PKG_DIR, "../../../expo-device-hub/package.json"), "utf8"),
          );
          fixture = mkdtempSync(join(tmpdir(), "serve-sim-vendor-"));
          const scripts = join(fixture, "scripts");
          const source = join(fixture, "node_modules/@expo/serve-sim");
          mkdirSync(scripts, { recursive: true });
          mkdirSync(join(source, "dist"), { recursive: true });
          cpSync(
            join(PKG_DIR, "../../../expo-device-hub/scripts/vendor.ts"),
            join(scripts, "vendor.ts"),
          );
          for (const file of ["middleware.js", "serve-sim.js"])
            cpSync(join(PKG_DIR, "dist", file), join(source, "dist", file));
          writeFileSync(
            join(source, "package.json"),
            JSON.stringify({
              name: "@expo/serve-sim",
              version: "0.0.0",
              type: "module",
              files: ["dist"],
            }),
          );
          writeFileSync(
            join(fixture, "package.json"),
            JSON.stringify({
              ...hub,
              vendorDependencies: { "@expo/serve-sim": "workspace:*" },
            }),
          );
          symlinkSync(join(PKG_DIR, "node_modules/ws"), join(fixture, "node_modules/ws"), "dir");
          const vendor = spawnSync(process.execPath, [join(scripts, "vendor.ts")], {
            cwd: fixture,
            env: { ...process.env },
            encoding: "utf8",
            timeout: 20_000,
          });
          expect(vendor.status, vendor.stderr).toBe(0);
          const [pack] = JSON.parse(
            execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
              cwd: fixture,
              encoding: "utf8",
              timeout: 20_000,
            }),
          );
          expect(pack.files.map((file: { path: string }) => file.path)).toEqual(
            expect.arrayContaining([
              "vendor/serve-sim/package.json",
              "vendor/serve-sim/dist/middleware.js",
              "vendor/serve-sim/dist/serve-sim.js",
            ]),
          );
          cwd = fixture;
          middleware = "./vendor/serve-sim/dist/middleware.js";
        }
        const result = spawnSync(
          "node",
          [
            join(import.meta.dir, "fixtures/packaged-middleware-dispatch.child.mjs"),
            resolve(cwd, middleware),
          ],
          { cwd, env: { ...process.env }, encoding: "utf8", timeout: 15_000 },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe("");
      } finally {
        if (fixture) rmSync(fixture, { recursive: true, force: true });
        state.restore();
      }
    },
    // Three blocking subprocesses with limits of 20 s, 20 s and 15 s: Bun's 5 s default
    // failed one run on a loaded machine.
    60_000,
  );

  test("permission read failures report the service error without bundle source or host paths", () => {
    const shim = installShims({
      xcrun: readFileSync(join(import.meta.dir, "fixtures/native-api-unavailable.sh"), "utf8"),
    });
    try {
      const result = spawnSync(
        "node",
        [
          join(PKG_DIR, "dist/serve-sim.js"),
          "permissions",
          "list",
          "dev.expo.test",
          "-d",
          "00000000-0000-0000-0000-000000000001",
        ],
        {
          encoding: "utf8",
          timeout: 30_000,
          env: { ...process.env, PATH: `${shim.dir}:${process.env.PATH ?? ""}` },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe("native API unavailable");
    } finally {
      shim.restore();
    }
  }, 35_000); // the subprocess has a 30 s limit

  test.each([false, true])("notification writes handle the legacy lock (failure=%j)", (failure) => {
    const home = mkdtempSync(join(tmpdir(), "serve-sim-legacy-notifications-"));
    const udid = "00000000-0000-0000-0000-000000000001";
    const plist = join(
      home,
      "Library/Developer/CoreSimulator/Devices",
      udid,
      "data/Library/BulletinBoard/VersionedSectionInfo.plist",
    );
    mkdirSync(dirname(plist), { recursive: true });
    const contents = "legacy notification settings";
    writeFileSync(plist, contents);
    try {
      execFileSync("/usr/bin/chflags", ["uchg,nodump", plist]);
      const result = spawnSync(
        "node",
        [
          "--require",
          join(import.meta.dir, "fixtures/legacy-notification-lock-preload.child.cjs"),
          join(PKG_DIR, "dist/serve-sim.js"),
          "permissions",
          "revoke",
          "notifications",
          "dev.expo.test",
          "-d",
          udid,
        ],
        {
          encoding: "utf8",
          timeout: 5_000,
          env: {
            ...process.env,
            PERMISSION_TEST_HOME: home,
            PERMISSION_TEST_LOCK_FAILURE: failure ? "1" : "0",
          },
        },
      );
      expect(result.status, result.stderr).toBe(failure ? 1 : 0);
      expect(result.stderr.trim()).toBe(
        failure ? "Could not clear the legacy Simulator notification settings lock." : "",
      );
      if (failure) expect(result.stdout).toBe("");
      expect(readFileSync(plist, "utf8")).toBe(contents);
      const flags = execFileSync("/usr/bin/stat", ["-f", "%Sf", plist], { encoding: "utf8" });
      expect(flags.trim().split(",").sort()).toEqual(failure ? ["nodump", "uchg"] : ["nodump"]);
    } finally {
      execFileSync("/usr/bin/chflags", ["nouchg", plist]);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ["camera", "Simulator permissions helper timed out"],
    ["location", "simctl privacy grant location failed: timed out"],
  ])("reports a %s permission timeout with empty stderr", (service, expected) => {
    const state = useTempStateDir();
    const preload = join(import.meta.dir, "fixtures/permission-timeout-preload.child.cjs");
    try {
      const result = spawnSync(
        "node",
        [
          "--require",
          preload,
          join(PKG_DIR, "dist/serve-sim.js"),
          "permissions",
          "grant",
          service,
          "dev.expo.test",
          "-d",
          "00000000-0000-0000-0000-000000000001",
        ],
        { encoding: "utf8", env: { ...process.env }, timeout: 5000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(expected);
    } finally {
      state.restore();
    }
  });

  test.each([false, true])(
    "location confirmation retries a slow first read (stale=%j)",
    (stale) => {
      const result = spawnSync(
        "node",
        [
          "--require",
          join(import.meta.dir, "fixtures/location-confirmation-preload.child.cjs"),
          join(PKG_DIR, "dist/serve-sim.js"),
          "permissions",
          "grant",
          "location",
          "dev.expo.test",
          "-d",
          "00000000-0000-0000-0000-000000000001",
        ],
        {
          encoding: "utf8",
          timeout: 5000,
          env: { ...process.env, LOCATION_CONFIRMATION_STALE: stale ? "1" : "0" },
        },
      );
      expect(result.status, result.stderr).toBe(stale ? 1 : 0);
      expect(result.stderr.trim()).toBe(
        stale ? "locationd did not confirm the requested state." : "",
      );
    },
  );

  test("the public state export uses runnable JavaScript", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    expect(pkg.exports["./state"].import).toBe("./dist/state.js");
    expect(existsSync(join(PKG_DIR, "dist/state.js"))).toBe(true);
  });

  test("the package rejects non-arm64 installations", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    expect(pkg.cpu).toEqual(["arm64"]);
  });

  test.each([...ARM64_MACH_O_ARTIFACTS])("%s is arm64-only", (artifact) => {
    const path = join(PKG_DIR, artifact);
    expect(existsSync(path)).toBe(true);
    expect(execFileSync("lipo", ["-archs", path], { encoding: "utf8" }).trim()).toBe("arm64");
  });

  test("the runtime WebRTC framework does not depend on npm-omitted symlinks", () => {
    const framework = join(PKG_DIR, "dist/bin/LiveKitWebRTC.framework");
    expect(existsSync(join(framework, "LiveKitWebRTC"))).toBe(true);
    expect(existsSync(join(framework, "Resources/PrivacyInfo.xcprivacy"))).toBe(true);
    expect(existsSync(join(framework, "Resources/LICENSE.webrtc"))).toBe(true);
    expect(existsSync(join(framework, "Versions"))).toBe(false);
  });
});
