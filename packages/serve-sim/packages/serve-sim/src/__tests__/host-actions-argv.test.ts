import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";

import { runHostActionAsync } from "../host-actions";
import { stagedUploadPath } from "../upload-store";
import { EXIT_1_SHIM, UDID, installShims, withActionTimeoutAsync, withShimsAsync } from "./helpers";

// Every CLI-backed action builds an argument vector by hand, and a wrong flag or a swapped
// positional would still exit 0 against a real tool. These shims report the argv they were handed,
// so the vector itself is asserted rather than the fact that something ran.
const SHIM = `#!/bin/sh
if [ "$1" = simctl ] && [ "$2" = list ]; then printf '{ "devices": {} }'; exit 0; fi
{
  printf '%s\\n' "$(basename "$0")"
  for a in "$@"; do printf '%s\\n' "$a"; done
} | tee -a "\${SERVE_SIM_ARGV_LOG:-/dev/null}"
if [ "$1" = simctl ] && [ "$4" = screenshot ]; then
  for output; do :; done
  printf PNG > "$output"
fi
`;

// The real sips writes its --out file, and the thumbnail test asserts that file is gone afterwards,
// so this shim has to leave one behind for that assertion to mean anything.
const SIPS_SHIM = `${SHIM}while [ "$#" -gt 1 ]; do
  [ "$1" = "--out" ] && : > "$2"
  shift
done
`;

/** Both the shims and the log parser read this, so adding a tool cannot desync the two. */
const SHIMMED = ["xcrun", "plutil", "open", "osascript", "sips", "base64", "cp", "serve-sim"];

function shimBody(name: string): string {
  return name === "sips" ? SIPS_SHIM : SHIM;
}

const BUNDLE = "com.example.app";
// Under an allowed root so ConfinedPath accepts it; never created, so nothing is written. The
// server canonicalizes the directory, so the expected argv uses the real path, not the lexical one.
const UPLOADS = join(tmpdir(), "serve-sim-uploads");
const CONFINED = join(realpathSync(tmpdir()), "serve-sim-uploads", "serve-sim-argv-fixture.png");
const SHOT = "serve-sim-screenshot-shot.png";
const STAGED = join(realpathSync(tmpdir()), "serve-sim-screenshots", SHOT);

let shims: ReturnType<typeof installShims>;
let serveSimBin: string;
let argvLog: string;

beforeAll(() => {
  shims = installShims(Object.fromEntries(SHIMMED.map((name) => [name, shimBody(name)])));
  serveSimBin = join(shims.dir, "serve-sim");
  argvLog = join(shims.dir, "argv.log");
  process.env.SERVE_SIM_ARGV_LOG = argvLog;
  mkdirSync(UPLOADS, { recursive: true });
});

afterAll(() => {
  delete process.env.SERVE_SIM_ARGV_LOG;
  shims.restore();
  rmSync(STAGED, { force: true });
});

// Actions that replace stdout with their own result still leave their argv in the shim log.
function loggedArgv(): string[][] {
  const raw = existsSync(argvLog) ? readFileSync(argvLog, "utf8").trimEnd() : "";
  if (!raw) return [];
  const lines = raw.split("\n");
  const runs: string[][] = [];
  for (const line of lines) {
    if (SHIMMED.includes(line)) {
      runs.push([line]);
    } else {
      runs[runs.length - 1]?.push(line);
    }
  }
  return runs;
}

async function argv(action: string, params?: Record<string, unknown>): Promise<string[]> {
  const result = await runHostActionAsync(
    params === undefined ? { action } : { action, params },
    action === "app.install"
      ? fileURLToPath(new URL("../../dist/serve-sim.js", import.meta.url))
      : serveSimBin,
  );
  expect(result.exitCode).toBe(0);
  return result.stdout.trimEnd().split("\n");
}

describe("simctl-backed actions", () => {
  it("builds appearance get and set", async () => {
    expect(await argv("appearance.get", { udid: UDID })).toEqual([
      "xcrun",
      "simctl",
      "ui",
      UDID,
      "appearance",
    ]);
    expect(await argv("appearance.set", { udid: UDID, value: "dark" })).toEqual([
      "xcrun",
      "simctl",
      "ui",
      UDID,
      "appearance",
      "dark",
    ]);
  });

  it("builds location set and clear", async () => {
    expect(await argv("location.set", { udid: UDID, lat: 37.3349, lng: -122.009 })).toEqual([
      "xcrun",
      "simctl",
      "location",
      UDID,
      "set",
      "37.3349000,-122.0090000",
    ]);
    expect(await argv("location.clear", { udid: UDID })).toEqual([
      "xcrun",
      "simctl",
      "location",
      UDID,
      "clear",
    ]);
  });

  it("builds home springboard", async () => {
    expect(await argv("home.springboard", { udid: UDID })).toEqual([
      "xcrun",
      "simctl",
      "launch",
      UDID,
      "com.apple.springboard",
    ]);
  });

  it("builds springboard restart for the canonical device", async () => {
    expect(await argv("springboard.restart", { udid: UDID.toLowerCase() })).toEqual([
      "xcrun",
      "simctl",
      "spawn",
      UDID,
      "launchctl",
      "kickstart",
      "-k",
      "system/com.apple.SpringBoard",
    ]);
  });

  // The trailing "app" selects the bundle container rather than the data container.
  it("builds app container", async () => {
    expect(await argv("app.container", { udid: UDID, bundleId: BUNDLE })).toEqual([
      "xcrun",
      "simctl",
      "get_app_container",
      UDID,
      BUNDLE,
      "app",
    ]);
  });

  it("selects the app data container explicitly", async () => {
    expect(await argv("app.container", { udid: UDID, bundleId: BUNDLE, type: "data" })).toEqual([
      "xcrun",
      "simctl",
      "get_app_container",
      UDID,
      BUNDLE,
      "data",
    ]);
  });

  it("builds app install and media add from a path", async () => {
    expect(await argv("app.install", { udid: UDID, path: CONFINED })).toEqual([
      "xcrun",
      "simctl",
      "install",
      UDID,
      CONFINED,
    ]);
    expect(await argv("media.add", { udid: UDID, path: CONFINED })).toEqual([
      "xcrun",
      "simctl",
      "addmedia",
      UDID,
      CONFINED,
    ]);
  });

  it("installs from a private staged-source snapshot and removes it afterward", async () => {
    const uploadId = "staged-build";
    await runHostActionAsync(
      {
        action: "upload.append",
        params: {
          uploadId,
          first: true,
          data: Buffer.from("argv fixture").toString("base64"),
        },
      },
      "unused",
    );
    try {
      const out = await argv("app.install", { udid: UDID, uploadId });
      expect(out.slice(0, 4)).toEqual(["xcrun", "simctl", "install", UDID]);
      expect(out[4]).toMatch(/install-snapshot-[^/]+\/source$/);
      expect(existsSync(dirname(out[4]!))).toBe(false);
      expect(existsSync(stagedUploadPath(uploadId))).toBe(true);
    } finally {
      await runHostActionAsync({ action: "upload.remove", params: { uploadId } }, "unused");
    }
  });
});

describe("other host tools", () => {
  // -o - keeps plutil on stdout so it never rewrites the app's own Info.plist in place.
  it("builds the info plist read", async () => {
    expect(await argv("app.infoPlist", { path: CONFINED })).toEqual([
      "plutil",
      "-convert",
      "json",
      "-o",
      "-",
      CONFINED,
    ]);
  });

  it("builds reveal", async () => {
    expect(await argv("reveal", { path: CONFINED })).toEqual(["open", "-R", CONFINED]);
    expect(await argv("reveal", { screenshot: SHOT })).toEqual([
      "open",
      "-R",
      join(homedir(), "Desktop", SHOT),
    ]);
  });

  it("builds the watch home press as three -e scripts", async () => {
    const out = await argv("home.watch", { udid: UDID });
    expect(out[0]).toBe("osascript");
    expect(out.filter((a) => a === "-e")).toHaveLength(3);
    expect(out[out.length - 1]).toContain('click menu item "Home"');
  });
});

describe("procedures that shell out", () => {
  it("stages the capture and leaves the Desktop copy to a child", async () => {
    const result = await runHostActionAsync(
      { action: "screenshot.capture", params: { display: 1, udid: UDID, fileName: SHOT } },
      serveSimBin,
    );
    expect(result.exitCode).toBe(0);
    // The page reads this path after the confirmed capture is published.
    expect(result.stdout.trim()).toBe(STAGED);
    const runs = loggedArgv();
    expect(runs.filter((r) => r[0] === "xcrun").at(-1)).toEqual([
      "xcrun",
      "simctl",
      "io",
      UDID,
      "screenshot",
      "--display=1",
      expect.stringMatching(/\/\.capture-[0-9a-f-]+\.png$/),
    ]);
    expect(runs.filter((r) => r[0] === "cp").at(-1)).toEqual([
      "cp",
      STAGED,
      join(homedir(), "Desktop", SHOT),
    ]);
  });

  it("names a capture when the caller does not", async () => {
    const result = await runHostActionAsync(
      { action: "screenshot.capture", params: { display: 1, udid: UDID } },
      serveSimBin,
    );
    const staged = result.stdout.trim();
    rmSync(staged, { force: true });

    expect(result.exitCode).toBe(0);
    expect(staged).toMatch(
      /\/serve-sim-screenshot-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}-[0-9a-f]{8}\.png$/,
    );
    expect(
      loggedArgv()
        .filter((r) => r[0] === "xcrun")
        .at(-1),
    ).toEqual([
      "xcrun",
      "simctl",
      "io",
      UDID,
      "screenshot",
      "--display=1",
      expect.stringMatching(/\/\.capture-[0-9a-f-]+\.png$/),
    ]);
  });

  // A copy that never returns is what a consent prompt looks like from the child's side. The client
  // gives an action ten seconds, so the copy has to be reaped well inside that, and the capture is
  // still a success: the file simctl wrote is staged, and stderr says where.
  it("reaps a Desktop copy that hangs and still returns the staged path", async () => {
    const fileName = "serve-sim-screenshot-hung-copy.png";
    const staged = join(dirname(STAGED), fileName);
    try {
      // Tighter than the shipped two minutes, so a copy that fell back to the action deadline shows
      // up as a missed bound rather than a test that ran out of time.
      await withActionTimeoutAsync(9000, async () => {
        await withShimsAsync({ cp: "#!/bin/sh\nexec sleep 600\n" }, async () => {
          const started = Date.now();
          const result = await runHostActionAsync(
            { action: "screenshot.capture", params: { display: 1, udid: UDID, fileName } },
            serveSimBin,
          );
          expect(Date.now() - started).toBeLessThan(8_000);
          expect(result.exitCode).toBe(0);
          expect(result.stdout.trim()).toBe(staged);
          expect(result.stderr).toContain(staged);
          expect(result.stderr).toContain("did not finish within 5s");
          expect(result.stderr).not.toContain("refused");
        });
      });
    } finally {
      rmSync(staged, { force: true });
    }
  }, 20_000);

  it("reports a refused Desktop copy without failing the capture", async () => {
    const fileName = "serve-sim-screenshot-refused-copy.png";
    const staged = join(dirname(STAGED), fileName);
    try {
      await withShimsAsync(
        { cp: "#!/bin/sh\necho 'cp: Operation not permitted' >&2\nexit 1\n" },
        async () => {
          const result = await runHostActionAsync(
            { action: "screenshot.capture", params: { display: 1, udid: UDID, fileName } },
            serveSimBin,
          );
          expect(result.exitCode).toBe(0);
          expect(result.stdout.trim()).toBe(staged);
          expect(result.stderr).toContain(staged);
          expect(result.stderr).toContain("refused the Desktop copy (cp: Operation not permitted)");
          expect(result.stderr).not.toContain("did not finish within");
        },
      );
    } finally {
      rmSync(staged, { force: true });
    }
  });

  it("drops the reservation and skips the Desktop copy when simctl fails", async () => {
    const fileName = "serve-sim-screenshot-failed-capture.png";
    const staged = join(dirname(STAGED), fileName);
    const before = loggedArgv().length;
    try {
      await withShimsAsync({ xcrun: EXIT_1_SHIM }, async () => {
        const result = await runHostActionAsync(
          { action: "screenshot.capture", params: { display: 1, udid: UDID, fileName } },
          serveSimBin,
        );
        expect(result.exitCode).not.toBe(0);
      });
      expect(
        loggedArgv()
          .slice(before)
          .some((r) => r[0] === "cp"),
      ).toBe(false);
      expect(existsSync(staged)).toBe(false);
    } finally {
      rmSync(staged, { force: true });
    }
  });

  // The caller names the file, so two captures can name the same one. Only the reservation is
  // serialized; the loser's cleanup must not take the winner's screenshot with it.
  // A shared lock makes the first invocation succeed and the second fail.
  it("keeps a screenshot another capture of the same name wrote when this one fails", async () => {
    const fileName = "serve-sim-screenshot-shared-name.png";
    const staged = join(dirname(STAGED), fileName);
    const lock = `${staged}.lock`;
    const shim =
      '#!/bin/sh\nif [ "$1" = simctl ] && [ "$2" = list ]; then printf \'{ "devices": {} }\'; exit 0; fi\nsleep 0.2\nif mkdir "$SERVE_SIM_CAPTURE_TEST_LOCK" 2>/dev/null; then printf PNG > "$6"; exit 0; fi\nsleep 0.5\nexit 1\n';
    process.env.SERVE_SIM_CAPTURE_TEST_LOCK = lock;
    try {
      await withShimsAsync({ xcrun: shim }, async () => {
        const request = {
          action: "screenshot.capture",
          params: { display: 1, udid: UDID, fileName },
        };
        const results = await Promise.all([
          runHostActionAsync(request, serveSimBin),
          runHostActionAsync(request, serveSimBin),
        ]);
        expect(results.map((r) => r.exitCode).sort()).toEqual([0, 1]);
      });
      expect(readFileSync(staged, "utf8")).toBe("PNG");
    } finally {
      delete process.env.SERVE_SIM_CAPTURE_TEST_LOCK;
      rmSync(lock, { recursive: true, force: true });
      rmSync(staged, { force: true });
    }
  });

  it("sizes a thumbnail of the staged capture and reads it back as base64", async () => {
    await runHostActionAsync(
      { action: "screenshot.thumbnail", params: { fileName: SHOT } },
      serveSimBin,
    );
    const runs = loggedArgv();
    const sips = runs.filter((r) => r[0] === "sips").at(-1)!;
    expect(sips.slice(0, 5)).toEqual(["sips", "-Z", "320", STAGED, "--out"]);
    expect(sips[5]).toMatch(/serve-sim-uploads\/\d+-[0-9a-f]{8}\/thumb-[0-9a-f-]+\.png$/);
    expect(runs.at(-1)?.slice(0, 2)).toEqual(["base64", "-i"]);
    expect(existsSync(sips[5]!)).toBe(false);
  });

  it("returns the first icon candidate that exists", async () => {
    const appPath = realpathSync(mkdtempSync(join(UPLOADS, "serve-sim-icon-")));
    try {
      writeFileSync(join(appPath, "Icon@2x.png"), "");
      const found = await runHostActionAsync(
        { action: "app.iconPath", params: { appPath, candidates: ["Icon@3x.png", "Icon@2x.png"] } },
        serveSimBin,
      );
      expect(found.exitCode).toBe(0);
      expect(found.stdout.trim()).toBe(join(appPath, "Icon@2x.png"));

      const missing = await runHostActionAsync(
        { action: "app.iconPath", params: { appPath, candidates: ["Icon@3x.png"] } },
        serveSimBin,
      );
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toBe("no icon found");
    } finally {
      rmSync(appPath, { recursive: true, force: true });
    }
  });
});

describe("serve-sim-backed actions", () => {
  it("builds rotate and button", async () => {
    expect(await argv("rotate", { udid: UDID, value: "landscape" })).toEqual([
      "serve-sim",
      "rotate",
      "landscape",
      "-d",
      UDID,
    ]);
    expect(await argv("button", { value: "home", udid: UDID })).toEqual([
      "serve-sim",
      "button",
      "home",
      "-d",
      UDID,
    ]);
    expect(await argv("button", { value: "home" })).toEqual(["serve-sim", "button", "home"]);
  });

  it("builds a get and a set for each simulator setting", async () => {
    const settings = [
      ["hardwareKeyboard", "hardware-keyboard", "off"],
      ["reduceMotion", "reduce-motion", "on"],
      ["increaseContrast", "increase-contrast", "on"],
      ["reduceTransparency", "reduce-transparency", "on"],
      ["voiceover", "voiceover", "off"],
      ["liquidGlass", "liquid-glass", "tinted"],
      ["colorFilter", "color-filter", "grayscale"],
      ["textSize", "text-size", "extra-large"],
      ["showBorders", "show-borders", "on"],
      ["timeZone", "time-zone", "Asia/Tokyo"],
      ["clock", "clock", "2030-01-01T09:00"],
    ] as const;
    for (const [name, option, value] of settings) {
      expect(await argv(`${name}.get`, { udid: UDID })).toEqual([
        "serve-sim",
        "ui",
        option,
        "-d",
        UDID,
      ]);
      expect(await argv(`${name}.set`, { udid: UDID, value })).toEqual([
        "serve-sim",
        "ui",
        option,
        value,
        "-d",
        UDID,
      ]);
    }
    expect(await argv("textSize.set", { udid: UDID, value: "increment" })).toEqual([
      "serve-sim",
      "ui",
      "text-size",
      "increment",
      "-d",
      UDID,
    ]);
    // timeZone.set takes the CLI's aliases and any letter case; the CLI normalizes them.
    for (const value of ["none", "zulu", "asia/tokyo"]) {
      expect(await argv("timeZone.set", { udid: UDID, value })).toEqual([
        "serve-sim",
        "ui",
        "time-zone",
        value,
        "-d",
        UDID,
      ]);
    }
    expect(await argv("settings.status", { udid: UDID })).toEqual([
      "serve-sim",
      "ui",
      "status",
      "--json",
      "-d",
      UDID,
    ]);
  });

  // A zone or clock write can outlast the default deadline; a kill before its rollback would
  // leave launchd's TZ or the clock offset changed.
  it("gives timeZone.set and clock.set their own deadline above the default one", async () => {
    const slow = join(shims.dir, "slow-serve-sim");
    writeFileSync(slow, "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
    await withActionTimeoutAsync(300, async () => {
      const zone = await runHostActionAsync(
        { action: "timeZone.set", params: { udid: UDID, value: "Asia/Tokyo" } },
        slow,
      );
      expect(zone.exitCode).toBe(0);
      const clock = await runHostActionAsync(
        { action: "clock.set", params: { udid: UDID, value: "2030-01-01T09:00" } },
        slow,
      );
      expect(clock.exitCode).toBe(0);
      const other = await runHostActionAsync(
        { action: "reduceMotion.set", params: { udid: UDID, value: "on" } },
        slow,
      );
      expect(other.exitCode).toBe(1);
      expect(other.stderr).toContain("did not finish within 0.3s");
    });
  }, 10_000);

  it("builds the device and debug actions", async () => {
    expect(await argv("softwareKeyboard.toggle", { udid: UDID })).toEqual([
      "serve-sim",
      "software-keyboard",
      "-d",
      UDID,
    ]);
    expect(await argv("memoryWarning", { udid: UDID })).toEqual([
      "serve-sim",
      "memory-warning",
      "-d",
      UDID,
    ]);
    expect(
      await argv("caDebug.set", { udid: UDID, option: "slow-animations", value: "on" }),
    ).toEqual(["serve-sim", "ca-debug", "slow-animations", "on", "-d", UDID]);
    expect(await argv("hinge.set", { udid: UDID, value: "half" })).toEqual([
      "serve-sim",
      "hinge",
      "half",
      "-d",
      UDID,
    ]);
    expect(await argv("hinge.set", { udid: UDID, value: 135 })).toEqual([
      "serve-sim",
      "hinge",
      "135",
      "-d",
      UDID,
    ]);
  });

  it("builds the permission listing", async () => {
    expect(await argv("permissions.list", { udid: UDID })).toEqual([
      "serve-sim",
      "permissions",
      "list",
      "-d",
      UDID,
    ]);
    expect(await argv("permissions.list", { udid: UDID, bundleId: BUNDLE })).toEqual([
      "serve-sim",
      "permissions",
      "list",
      BUNDLE,
      "-d",
      UDID,
    ]);
  });

  it("builds server detach and kill", async () => {
    expect(await argv("server.detach", { udid: UDID, port: "3100" })).toEqual([
      "serve-sim",
      "--detach",
      UDID,
      "--port",
      "3100",
    ]);
    expect(await argv("server.detach", {})).toEqual(["serve-sim", "--detach"]);
    expect(await argv("server.kill", {})).toEqual(["serve-sim", "--kill"]);
  });

  it("builds the camera listing, mirror and stop", async () => {
    expect(await argv("camera.listWebcams", {})).toEqual(["serve-sim", "camera", "--list-webcams"]);
    expect(await argv("camera.mirror", { udid: UDID, value: "on" })).toEqual([
      "serve-sim",
      "camera",
      "mirror",
      "on",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("camera.mirror", { udid: UDID, value: "auto" })).toEqual([
      "serve-sim",
      "camera",
      "mirror",
      "auto",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("camera.stopWebcam", { udid: UDID })).toEqual([
      "serve-sim",
      "camera",
      "--stop-webcam",
      "-d",
      UDID,
    ]);
  });

  it("builds camera switch for each source", async () => {
    expect(await argv("camera.switch", { udid: UDID, source: "stream" })).toEqual([
      "serve-sim",
      "camera",
      "switch",
      "stream",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("camera.switch", { udid: UDID, source: "placeholder" })).toEqual([
      "serve-sim",
      "camera",
      "switch",
      "placeholder",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("camera.switch", { udid: UDID, source: "file", target: CONFINED })).toEqual([
      "serve-sim",
      "camera",
      "switch",
      "file",
      CONFINED,
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(
      await argv("camera.switch", {
        udid: UDID,
        source: "webcam",
        target: "Studio Display Camera",
      }),
    ).toEqual([
      "serve-sim",
      "camera",
      "switch",
      "webcam",
      "Studio Display Camera",
      "-d",
      UDID,
      "--quiet",
    ]);
  });

  it("builds camera inject for each source", async () => {
    expect(await argv("camera.inject", { udid: UDID, mirror: "off", source: "stream" })).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--stream",
      "--mirror",
      "off",
    ]);
    expect(
      await argv("camera.inject", {
        udid: UDID,
        bundleId: BUNDLE,
        mirror: "off",
        source: "file",
        target: CONFINED,
      }),
    ).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--file",
      CONFINED,
      "--mirror",
      "off",
    ]);
    // A webcam with no name leaves --webcam bare, and the CLI reads the next "-" token as "no name".
    expect(
      await argv("camera.inject", {
        udid: UDID,
        bundleId: BUNDLE,
        mirror: "on",
        source: "webcam",
      }),
    ).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--webcam",
      "--mirror",
      "on",
    ]);
    expect(
      await argv("camera.inject", {
        udid: UDID,
        bundleId: BUNDLE,
        mirror: "on",
        source: "placeholder",
      }),
    ).toEqual(["serve-sim", "camera", "enable", "-d", UDID, "--quiet", "--mirror", "on"]);
    expect(
      await argv("camera.inject", {
        udid: UDID,
        mirror: "auto",
        source: "placeholder",
      }),
    ).toEqual(["serve-sim", "camera", "enable", "-d", UDID, "--quiet", "--mirror", "auto"]);
  });

  it("builds the permission actions", async () => {
    expect(
      await argv("permissions.set", {
        udid: UDID,
        bundleId: BUNDLE,
        action: "grant",
        service: "camera",
      }),
    ).toEqual(["serve-sim", "permissions", "grant", "camera", BUNDLE, "-d", UDID]);
    expect(await argv("permissions.resetAll", { udid: UDID, bundleId: BUNDLE })).toEqual([
      "serve-sim",
      "permissions",
      "reset",
      "all",
      BUNDLE,
      "-d",
      UDID,
    ]);
  });
});
