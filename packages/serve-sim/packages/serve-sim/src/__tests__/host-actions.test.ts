import { describe, expect, it, spyOn } from "bun:test";

import {
  cpSync,
  mkdtempSync,
  readFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { randomUUID } from "crypto";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { InvalidHostActionError, describeHostActions, runHostActionAsync } from "../host-actions";
import { UDID } from "./helpers";
import { SCREENSHOT_DIR, UPLOAD_DIR } from "../host-paths";

// `true` ignores its arguments and exits 0, so these assert validation without running simctl.
const BIN = "true";

describe("runHostActionAsync validation", () => {
  it("preserves the error when a permission target cannot be resolved", async () => {
    const device = await import("../device");
    const resolve = spyOn(device, "resolveDeviceAsync").mockRejectedValue(
      new device.DeviceResolutionError("No booted simulator matches that device name."),
    );
    try {
      const result = runHostActionAsync(
        { action: "permissions.list", params: { udid: "missing-device" } },
        BIN,
      );
      await expect(result).rejects.toBeInstanceOf(InvalidHostActionError);
      await expect(result).rejects.toThrow("No booted simulator matches that device name.");
    } finally {
      resolve.mockRestore();
    }
  });
  it("logs unexpected permission lookup failures without exposing them to the client", async () => {
    const device = await import("../device");
    const error = new Error("simctl spawn failed in /Users/operator/private-checkout");
    const resolve = spyOn(device, "resolveDeviceAsync").mockRejectedValue(error);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        runHostActionAsync({ action: "permissions.list", params: { udid: "missing" } }, BIN),
      ).rejects.toThrow("Could not resolve the Simulator device. Check the host logs.");
      expect(log).toHaveBeenCalledWith("Permission device lookup failed:", error);
    } finally {
      resolve.mockRestore();
      log.mockRestore();
    }
  });
  it("refuses an unknown action", async () => {
    await expect(runHostActionAsync({ action: "shell.run" }, BIN)).rejects.toBeInstanceOf(
      InvalidHostActionError,
    );
  });

  it("refuses a missing action", async () => {
    await expect(runHostActionAsync({}, BIN)).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("refuses a required param that is missing or empty", async () => {
    await expect(runHostActionAsync({ action: "appearance.get" }, BIN)).rejects.toBeInstanceOf(
      InvalidHostActionError,
    );
    await expect(
      runHostActionAsync({ action: "appearance.get", params: { udid: "" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("refuses a value outside the allowed set", async () => {
    await expect(
      runHostActionAsync(
        { action: "appearance.set", params: { udid: "U", value: "rm -rf /" } },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
    await expect(
      runHostActionAsync(
        { action: "hardwareKeyboard.set", params: { udid: "U", value: "true" } },
        BIN,
      ),
    ).rejects.toThrow(/^hardwareKeyboard\.set: value /);
    for (const params of [
      { udid: "U", value: "huge" },
      { udid: "U", value: "--help" },
    ]) {
      await expect(runHostActionAsync({ action: "textSize.set", params }, BIN)).rejects.toThrow(
        /^textSize\.set: value /,
      );
    }
    await expect(
      runHostActionAsync({ action: "hinge.set", params: { udid: "U", value: 181 } }, BIN),
    ).rejects.toThrow(/^hinge\.set: value /);
    await expect(
      runHostActionAsync(
        { action: "caDebug.set", params: { udid: "U", option: "debug_everything", value: "on" } },
        BIN,
      ),
    ).rejects.toThrow(/^caDebug\.set: option /);
    await expect(
      runHostActionAsync({ action: "camera.mirror", params: { udid: "U", value: "invalid" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
    await expect(
      runHostActionAsync(
        {
          action: "camera.inject",
          params: { udid: "U", mirror: "invalid", source: "placeholder" },
        },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("rejects a bundle id carrying shell metacharacters", async () => {
    await expect(
      runHostActionAsync(
        { action: "permissions.resetAll", params: { bundleId: "a; touch /tmp/pwned", udid: "U" } },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("rejects a path outside the paths the preview may read", async () => {
    await expect(
      runHostActionAsync({ action: "file.readBase64", params: { path: "/etc/passwd" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
    await expect(
      runHostActionAsync(
        { action: "file.readBase64", params: { path: `${homedir()}/Desktop/../../.ssh/id_rsa` } },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("rejects an argument that would be read as a flag", async () => {
    await expect(
      runHostActionAsync({ action: "server.detach", params: { udid: "--host=0.0.0.0" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("passes params through as literal arguments to a real spawn", async () => {
    const result = await runHostActionAsync(
      {
        action: "permissions.set",
        params: { udid: UDID, bundleId: "com.example.app", action: "grant", service: "camera" },
      },
      "echo",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("permissions grant camera com.example.app");
  });

  it("rejects an uploadId that tries to traverse out of the upload directory", async () => {
    for (const uploadId of ["../../evil", "a/b", ".hidden"]) {
      await expect(
        runHostActionAsync({ action: "upload.append", params: { uploadId, data: "aGk=" } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    }
  });

  it("rejects an install with neither an upload nor a path", async () => {
    await expect(
      runHostActionAsync({ action: "app.install", params: { udid: "U" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("refuses a symlink that escapes the allowed roots", async () => {
    const secret = join(tmpdir(), `probe-secret-${randomUUID()}.txt`);
    const link = join(UPLOAD_DIR, `probe-link-${randomUUID()}.txt`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    writeFileSync(secret, "SECRET");
    symlinkSync(secret, link);

    try {
      await expect(
        runHostActionAsync({ action: "file.readBase64", params: { path: link } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    } finally {
      rmSync(link, { force: true });
      rmSync(secret, { force: true });
    }
  });

  // The target stays inside the roots: containment is decided before existence, so a dangling link
  // pointing outside them is refused for leaving the roots and never reaches this message.
  it("refuses a symlink whose target cannot be followed", async () => {
    const link = join(UPLOAD_DIR, `probe-dangling-${randomUUID()}.txt`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    symlinkSync(join(UPLOAD_DIR, `probe-gone-${randomUUID()}.txt`), link);

    try {
      const attempt = runHostActionAsync(
        { action: "file.readBase64", params: { path: link } },
        BIN,
      );
      await expect(attempt).rejects.toBeInstanceOf(InvalidHostActionError);
      await expect(attempt).rejects.toThrow(/is a link this server cannot follow/);
    } finally {
      rmSync(link, { force: true });
    }
  });

  // The link component is a directory, so the escape is only visible partway through resolving the
  // path: lexically every component sits under an allowed root.
  it("refuses a directory symlink inside an allowed root that leads out of them", async () => {
    const outside = join(tmpdir(), `probe-outside-${randomUUID()}`);
    const link = join(UPLOAD_DIR, `probe-dirlink-${randomUUID()}`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "SECRET");
    symlinkSync(outside, link);

    try {
      await expect(
        runHostActionAsync(
          { action: "file.readBase64", params: { path: join(link, "secret.txt") } },
          BIN,
        ),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    } finally {
      rmSync(link, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // Staged uploads and staged screenshots are separate roots, and a link between them is ordinary.
  it("accepts a symlink that lands in another allowed root", async () => {
    const target = join(SCREENSHOT_DIR, `probe-target-${randomUUID()}`);
    const link = join(UPLOAD_DIR, `probe-inlink-${randomUUID()}`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "staged.txt"), "hello");
    symlinkSync(target, link);

    try {
      const result = await runHostActionAsync(
        { action: "file.readBase64", params: { path: join(link, "staged.txt") } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(btoa("hello"));
    } finally {
      rmSync(link, { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("gives up on a symlink loop rather than following it", async () => {
    const first = join(UPLOAD_DIR, `probe-loop-a-${randomUUID()}`);
    const second = join(UPLOAD_DIR, `probe-loop-b-${randomUUID()}`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    symlinkSync(second, first);
    symlinkSync(first, second);

    try {
      const attempt = runHostActionAsync(
        { action: "file.readBase64", params: { path: join(first, "payload.txt") } },
        BIN,
      );
      await expect(attempt).rejects.toBeInstanceOf(InvalidHostActionError);
      await expect(attempt).rejects.toThrow(/is a link this server cannot follow/);
    } finally {
      rmSync(first, { force: true });
      rmSync(second, { force: true });
    }
  });

  // An upload target does not exist until the first chunk lands, so a missing leaf is not a link.
  it("accepts a path under an allowed root whose leaf does not exist yet", async () => {
    const target = join(UPLOAD_DIR, `probe-missing-${randomUUID()}.bin`);
    const result = await runHostActionAsync(
      { action: "camera.switch", params: { source: "file", target, udid: "U" } },
      "echo",
    );
    expect(result.stdout).toContain(`camera switch file ${target} -d U --quiet`);
  });

  // A file source is rendered into the preview stream, so it is confined like any other read.
  it("refuses a camera file source outside the allowed roots", async () => {
    await expect(
      runHostActionAsync(
        { action: "camera.switch", params: { source: "file", target: "/etc/passwd", udid: "U" } },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("refuses coordinates that are not numbers", async () => {
    await expect(
      runHostActionAsync(
        { action: "location.set", params: { udid: "U", lat: null, lng: null } },
        BIN,
      ),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });

  it("refuses an upload chunk that is empty or not base64", async () => {
    for (const data of ["", "not base64!!"]) {
      await expect(
        runHostActionAsync({ action: "upload.append", params: { uploadId: "a.bin", data } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    }
  });

  it("accepts a path inside an allowed root", async () => {
    const file = join(UPLOAD_DIR, `probe-ok-${randomUUID()}.txt`);
    mkdirSync(UPLOAD_DIR, { recursive: true });
    writeFileSync(file, "hello");

    try {
      const result = await runHostActionAsync(
        { action: "file.readBase64", params: { path: file } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(btoa("hello"));
    } finally {
      rmSync(file, { force: true });
    }
  });

  // Both paths fail against a missing binary, so assert which program was actually spawned.
  it("runs a .ts entrypoint through bun rather than executing it directly", async () => {
    const viaBun = await runHostActionAsync(
      { action: "camera.listWebcams" },
      // Under the operator's home dir, so the reply would carry their path if it were not redacted.
      join(homedir(), "does-not-exist", "serve-sim.ts"),
    );
    const direct = await runHostActionAsync(
      { action: "camera.listWebcams" },
      "/does/not/exist/serve-sim",
    );

    // The runtime prints the absolute path it could not load; the reply keeps the reason, not the path.
    expect(viaBun.stderr).toContain("Module not found");
    expect(viaBun.stderr).not.toContain(homedir());
    expect(direct.stderr).toContain("ENOENT");
  });

  it("exposes camera.disable and invokes camera disable with --quiet", async () => {
    expect(describeHostActions()["camera.disable"]).toBeDefined();
    const result = await runHostActionAsync(
      { action: "camera.disable", params: { udid: UDID } },
      "echo",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(`camera disable -d ${UDID} --quiet`);
  });

  it("normalizes orientation aliases on rotate and rejects unknown orientations", async () => {
    const portrait = await runHostActionAsync(
      { action: "rotate", params: { udid: UDID, value: "Portrait" } },
      "echo",
    );
    expect(portrait.stdout.trim()).toBe(`rotate portrait -d ${UDID}`);

    const landscape = await runHostActionAsync(
      { action: "rotate", params: { udid: UDID, value: "Landscape" } },
      "echo",
    );
    expect(landscape.stdout.trim()).toBe(`rotate landscape_left -d ${UDID}`);

    const landscapeRight = await runHostActionAsync(
      { action: "rotate", params: { udid: UDID, value: "landscape-right" } },
      "echo",
    );
    expect(landscapeRight.stdout.trim()).toBe(`rotate landscape_right -d ${UDID}`);

    for (const bad of ["upside", "constructor", "__proto__", "toString"]) {
      await expect(
        runHostActionAsync({ action: "rotate", params: { udid: UDID, value: bad } }, BIN),
      ).rejects.toThrow(/^rotate: value /);
    }
  });

  it("validates key.press and passes key and modifiers to press-key", async () => {
    const result = await runHostActionAsync(
      {
        action: "key.press",
        params: { udid: UDID, key: "a", modifiers: ["command", "shift"] },
      },
      "echo",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(
      `press-key -d ${UDID} --modifier command --modifier shift -- a`,
    );

    for (const bad of ["not_a_real_key", "constructor", "__proto__", "toString"]) {
      await expect(
        runHostActionAsync({ action: "key.press", params: { udid: UDID, key: bad } }, BIN),
      ).rejects.toThrow(/^key\.press: key /);
    }
  });

  it("rejects non-UDID targets on app.list before spawning", async () => {
    await expect(
      runHostActionAsync({ action: "app.list", params: { udid: "booted" } }, BIN),
    ).rejects.toBeInstanceOf(InvalidHostActionError);
  });
});

describe("capture actions", () => {
  it("enables capture on a running device without rebooting", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = capture.captureRuntime.metaFor(UDID);
    const enable = spyOn(capture.captureRuntime, "enableForDevice").mockResolvedValue(meta);
    const setEnabled = spyOn(capture.captureRuntime, "setDeviceCaptureEnabled");
    const reboot = spyOn(capture, "rebootWithCapture");
    try {
      const result = await runHostActionAsync(
        { action: "capture.enable", params: { udid: UDID } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(enable.mock.calls[0]?.[0]).toBe(UDID);
      expect(enable.mock.calls[0]?.[1]).toBeUndefined();
      expect(setEnabled).toHaveBeenCalledWith(UDID, true);
      expect(reboot).not.toHaveBeenCalled();
    } finally {
      enable.mockRestore();
      setEnabled.mockRestore();
      reboot.mockRestore();
    }
  });

  it("disables capture on a running device without rebooting, normalizes lowercase UDIDs, and restores state on error", async () => {
    expect(describeHostActions()["capture.disable"]).toBeDefined();
    const capture = await import("../capabilities/network-capture");
    const disable = spyOn(capture.captureRuntime, "disableForDevice").mockResolvedValue(undefined);
    const setEnabled = spyOn(capture.captureRuntime, "setDeviceCaptureEnabled");
    const reboot = spyOn(capture, "rebootWithCapture");
    try {
      const result = await runHostActionAsync(
        { action: "capture.disable", params: { udid: UDID.toLowerCase() } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(disable).toHaveBeenCalledWith(UDID);
      expect(setEnabled).toHaveBeenCalledWith(UDID, false);
      expect(reboot).not.toHaveBeenCalled();
      expect(JSON.parse(result.stdout).attachment).toBe("not-enabled");

      capture.captureRuntime.setDeviceCaptureEnabled(UDID, true);
      setEnabled.mockClear();
      disable.mockRejectedValueOnce(new Error("proxy shutdown failed"));
      const failed = await runHostActionAsync(
        { action: "capture.disable", params: { udid: UDID } },
        BIN,
      );
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain("proxy shutdown failed");
      expect(capture.captureRuntime.shouldCaptureDevice(UDID, false)).toBe(true);
    } finally {
      capture.captureRuntime.setDeviceCaptureEnabled(UDID, false);
      disable.mockRestore();
      setEnabled.mockRestore();
      reboot.mockRestore();
    }
  });

  it("enables capture with the fields the panel chose", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = capture.captureRuntime.metaFor(UDID);
    const enable = spyOn(capture.captureRuntime, "enableForDevice").mockResolvedValue(meta);
    const setEnabled = spyOn(capture.captureRuntime, "setDeviceCaptureEnabled");
    try {
      const result = await runHostActionAsync(
        { action: "capture.enable", params: { udid: UDID, fields: ["header", "response-body"] } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(enable).toHaveBeenCalledWith(UDID, ["header", "response-body"]);
    } finally {
      enable.mockRestore();
      setEnabled.mockRestore();
    }
  });

  it("changes a capturing device's fields, and says when capture is off", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = { ...capture.captureRuntime.metaFor(UDID), fields: ["query"] };
    const set = spyOn(capture.captureRuntime, "setFieldsForDevice")
      .mockReturnValueOnce(meta)
      .mockReturnValueOnce(null);
    try {
      const changed = await runHostActionAsync(
        { action: "capture.fields", params: { udid: UDID, fields: ["query"] } },
        BIN,
      );
      expect(changed.exitCode).toBe(0);
      expect(JSON.parse(changed.stdout).fields).toEqual(["query"]);
      expect(set).toHaveBeenCalledWith(UDID, ["query"]);
      const off = await runHostActionAsync(
        { action: "capture.fields", params: { udid: UDID, fields: [] } },
        BIN,
      );
      expect(off.exitCode).toBe(1);
      expect(off.stderr).toContain("not on for this device");
      // The meta says the device is off, so the panel keeps the pick rather than reporting a failure.
      expect(JSON.parse(off.stdout).attachment).toBe("not-enabled");
    } finally {
      set.mockRestore();
    }
  });

  it("refuses a field list with an unknown or repeated field", async () => {
    for (const fields of [["cookies"], ["header", "header"]]) {
      await expect(
        runHostActionAsync({ action: "capture.fields", params: { udid: UDID, fields } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    }
  });

  it("passes the panel's fields to a capture reboot", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = capture.captureRuntime.metaFor(UDID);
    const reboot = spyOn(capture, "rebootWithCapture").mockResolvedValue(meta);
    try {
      const result = await runHostActionAsync(
        { action: "capture.reboot", params: { udid: UDID, enabled: true, fields: ["header"] } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(reboot).toHaveBeenCalledWith(UDID, true, {}, ["header"]);
    } finally {
      reboot.mockRestore();
    }
  });

  it("allows an explicit capture reboot without a startup flag", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = capture.captureRuntime.metaFor(UDID);
    const reboot = spyOn(capture, "rebootWithCapture").mockResolvedValue(meta);
    try {
      const result = await runHostActionAsync(
        { action: "capture.reboot", params: { udid: UDID, enabled: true } },
        BIN,
      );
      expect(result.exitCode).toBe(0);
      expect(reboot).toHaveBeenCalledWith(UDID, true);
    } finally {
      reboot.mockRestore();
    }
  });

  it("reports a reboot whose capture failed to start as a failed action", async () => {
    const capture = await import("../capabilities/network-capture");
    const meta = {
      ...capture.captureRuntime.metaFor(UDID),
      attachment: "failed" as const,
      attachError: "mitmdump is not installed",
    };
    const reboot = spyOn(capture, "rebootWithCapture").mockResolvedValue(meta);
    try {
      const result = await runHostActionAsync(
        { action: "capture.reboot", params: { udid: UDID, enabled: true } },
        BIN,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("mitmdump is not installed");
      expect(JSON.parse(result.stdout).attachment).toBe("failed");
    } finally {
      reboot.mockRestore();
    }
  });

  it("reports no capture session for an unknown device", async () => {
    const result = await runHostActionAsync(
      { action: "capture.clear", params: { udid: UDID } },
      BIN,
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No capture session");
  });

  it("refuses a device name where simctl would read it as every device", async () => {
    for (const udid of ["all", "booted", "iPhone 17 Pro"]) {
      await expect(
        runHostActionAsync({ action: "capture.reboot", params: { udid, enabled: true } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
      await expect(
        runHostActionAsync({ action: "springboard.restart", params: { udid } }, BIN),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
      await expect(
        runHostActionAsync(
          {
            action: "app.approveUrlScheme",
            params: { udid, bundleId: "com.example.app", scheme: "myapp" },
          },
          BIN,
        ),
      ).rejects.toBeInstanceOf(InvalidHostActionError);
    }
  });
});

describe("action catalog", () => {
  const catalog = describeHostActions();

  it("describes each action with its parameters", () => {
    expect(catalog["hardwareKeyboard.set"]).toMatchObject({
      description: "Connect or disconnect the hardware keyboard.",
      type: "object",
      properties: { value: { enum: ["on", "off"] } },
      required: ["udid", "value"],
    });
    expect(Object.keys(catalog["permissions.set"]?.properties ?? {})).toEqual([
      "udid",
      "action",
      "service",
      "bundleId",
    ]);
    expect(Object.keys(catalog["app.approveUrlScheme"]?.properties ?? {})).toEqual([
      "udid",
      "bundleId",
      "scheme",
    ]);
    expect(catalog["springboard.restart"]).toMatchObject({ required: ["udid"] });
  });

  it("gives every listed action a description", () => {
    const missing = Object.entries(catalog).filter(
      ([, entry]) => typeof entry.description !== "string",
    );
    expect(missing.map(([name]) => name)).toEqual([]);
  });

  it("leaves out actions a remote caller has no use for", () => {
    for (const name of [
      "server.detach",
      "server.kill",
      "reveal",
      "home.watch",
      "app.iconPath",
      "camera.listWebcams",
      "camera.stopWebcam",
      "screenshot.thumbnail",
      "upload.append",
      "upload.remove",
      "actions.describe",
    ]) {
      expect(catalog).not.toHaveProperty([name]);
    }
  });

  it("labels the actions that take or return a file", () => {
    expect(catalog["app.install"]).toMatchObject({ args: ["path"], upload: "path" });
    expect(catalog["media.add"]).toMatchObject({ args: ["path"], upload: "path" });
    expect(catalog["camera.inject"]).toMatchObject({
      args: ["mirror", "source", "target"],
      upload: "target",
      uploadWhen: { source: "file" },
      keepUpload: true,
    });
    expect(catalog["camera.switch"]).toMatchObject({
      args: ["source", "target"],
      upload: "target",
      uploadWhen: { source: "file" },
      keepUpload: true,
    });
    expect(catalog["app.file.upload"]).toMatchObject({ upload: "uploadId", uploadAs: "id" });
    expect(catalog["app.file.read"]).toMatchObject({ output: "base64" });
    expect(catalog["screenshot.capture"]).toMatchObject({ output: "path" });
    expect(catalog["file.readBase64"]).toMatchObject({ output: "base64" });
  });

  it("serves the catalog as an action", async () => {
    const result = await runHostActionAsync({ action: "actions.describe" }, BIN);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(catalog);
  });
});

it("logs failed app actions with the validated device and cached name", async () => {
  const log = spyOn(process.stderr, "write").mockImplementation(() => true);
  const name = (udid: string) => (udid === UDID ? "Test iPhone" : undefined);
  try {
    for (const request of [
      { action: "app.install", params: { udid: UDID, path: join(UPLOAD_DIR, "missing.app") } },
      { action: "app.launch", params: { udid: UDID, bundleId: "dev.expo.missing" } },
    ]) {
      const result = await runHostActionAsync(request, BIN, undefined, name);
      expect(result.exitCode).toBe(1);
      expect(Object.keys(result).sort()).toEqual(["exitCode", "stderr", "stdout"]);
      const entries = log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[startup] "))
        .map((line) => JSON.parse(line.slice("[startup] ".length)))
        .filter((entry) => entry.phase === request.action);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        device: UDID,
        deviceName: "Test iPhone",
        status: "started",
      });
      expect(entries[1]).toMatchObject({
        device: UDID,
        deviceName: "Test iPhone",
        status: "failed",
      });
      log.mockClear();
    }
  } finally {
    log.mockRestore();
  }
});

it("device-wide permission reads wait for apps and block later app writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "permission-device-order-"));
  const script = join(dir, "serve-sim.js");
  const events = join(dir, "events");
  cpSync(join(import.meta.dir, "fixtures/permission-order.child.cjs"), script);
  writeFileSync(join(dir, "block-list"), "");
  const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  const waitFor = async (count: number) => {
    const end = Date.now() + 3000;
    while (
      (!existsSync(events) || readFileSync(events, "utf8").trim().split("\n").length < count) &&
      Date.now() < end
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readFileSync(events, "utf8").trim().split("\n")).toHaveLength(count);
  };
  const first = runHostActionAsync(
    { action: "permissions.resetAll", params: { udid, bundleId: "test.first" } },
    script,
  );
  const second = runHostActionAsync(
    { action: "permissions.resetAll", params: { udid, bundleId: "test.second" } },
    script,
  );
  let read: Promise<unknown> | undefined;
  let grant: Promise<unknown> | undefined;
  try {
    await waitFor(2); // Unrelated apps still run concurrently.
    read = runHostActionAsync({ action: "permissions.list", params: { udid } }, script);
    grant = runHostActionAsync(
      {
        action: "permissions.set",
        params: { udid, bundleId: "test.third", action: "grant", service: "camera" },
      },
      script,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await waitFor(2);
    writeFileSync(join(dir, "release"), "");
    await waitFor(3);
    expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(["reset", "reset", "list"]);
    writeFileSync(join(dir, "release-list"), "");
    await Promise.all([first, second, read, grant]);
    expect(readFileSync(events, "utf8").trim().split("\n")).toEqual([
      "reset",
      "reset",
      "list",
      "grant",
    ]);
  } finally {
    writeFileSync(join(dir, "release"), "");
    writeFileSync(join(dir, "release-list"), "");
    await Promise.allSettled([first, second, read, grant]);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("unscoped permission listing resolves shutdown names and prefers a unique booted match", async () => {
  const sim = await import("../simctl");
  const device = await import("../device");
  const shutdown = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  const booted = "BBBBBBBB-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  const lookup = spyOn(sim, "simctl").mockResolvedValue(
    JSON.stringify({
      devices: {
        runtime: [
          { name: "Shared name", udid: shutdown, state: "Shutdown" },
          { name: "Offline phone", udid: shutdown, state: "Shutdown" },
          { name: "Shared name", udid: booted, state: "Booted" },
        ],
      },
    }),
  );
  try {
    expect(
      (
        await runHostActionAsync(
          { action: "permissions.list", params: { udid: "Offline phone" } },
          BIN,
        )
      ).exitCode,
    ).toBe(0);
    expect(lookup.mock.calls[0]?.[0]).toEqual(["list", "devices", "-j"]);
    expect(await device.resolveDeviceAsync("Shared name")).toBe(booted);
  } finally {
    lookup.mockRestore();
  }
});

it("resolves Booted as a literal device name before using the alias", async () => {
  const sim = await import("../simctl");
  const device = await import("../device");
  const literal = {
    name: "Booted",
    udid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    state: "Shutdown",
  };
  const running = {
    name: "Other phone",
    udid: "BBBBBBBB-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    state: "Booted",
  };
  const lookup = spyOn(sim, "simctl").mockImplementation(async (args) => {
    const devices = [literal, running];
    return JSON.stringify({
      devices: {
        runtime: args.includes("booted") ? devices.filter((d) => d.state === "Booted") : devices,
      },
    });
  });
  try {
    const options = { preferLiteralBootedName: true };
    const bootedOnly = { ...options, bootedOnly: true };
    expect(await device.resolveDeviceAsync("booted", options)).toBe(literal.udid);
    await expect(
      runHostActionAsync(
        { action: "permissions.resetAll", params: { udid: "Booted", bundleId: "dev.expo.test" } },
        BIN,
      ),
    ).rejects.toThrow("No booted simulator matches that device name.");
    literal.state = "Booted";
    expect(await device.resolveDeviceAsync("Booted", bootedOnly)).toBe(literal.udid);
    literal.name = "Former literal";
    literal.state = "Shutdown";
    expect(await device.resolveDeviceAsync("booted", bootedOnly)).toBe(running.udid);
  } finally {
    lookup.mockRestore();
  }
});

it("permission readback and later writes wait for an outstanding host mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "permission-order-"));
  const events = join(dir, "events");
  const release = join(dir, "release");
  const script = join(dir, "serve-sim.js");
  cpSync(join(import.meta.dir, "fixtures/permission-order.child.cjs"), script);
  const params = { udid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", bundleId: "test.app" };
  const device = await import("../device");
  let admit!: (udid: string) => void;
  const identity = new Promise<string>((resolve) => {
    admit = resolve;
  });
  const resolve = spyOn(device, "resolveDeviceAsync").mockImplementation(async (value) =>
    value === "delayed-alias"
      ? identity
      : value === "ordered-alias"
        ? params.udid
        : value.toUpperCase(),
  );
  const reset = runHostActionAsync(
    { action: "permissions.resetAll", params: { ...params, udid: "delayed-alias" } },
    script,
  );
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 3000;
    while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };
  try {
    const read = runHostActionAsync(
      { action: "permissions.list", params: { ...params, udid: params.udid.toLowerCase() } },
      script,
    );
    const grant = runHostActionAsync(
      {
        action: "permissions.set",
        params: { ...params, udid: "ordered-alias", action: "grant", service: "camera" },
      },
      script,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(events)).toBe(false);
    admit(params.udid);
    await waitFor(() => existsSync(events));
    expect(readFileSync(events, "utf8").trim()).toBe("reset");
    writeFileSync(release, "done");
    const results = await Promise.all([reset, read, grant]);
    expect(results.every((r) => r.exitCode === 0)).toBe(true);
    expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(["reset", "list", "grant"]);
  } finally {
    admit(params.udid);
    writeFileSync(release, "done");
    await reset;
    resolve.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
