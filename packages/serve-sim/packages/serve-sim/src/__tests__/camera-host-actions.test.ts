import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "fs";
import net from "net";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";

import {
  applyCameraActionResult,
  closeCameraFrameStreams,
  writeCameraFrame,
} from "../capabilities/camera/frames";
import {
  cameraHelperBundlesFile,
  cameraHelperPidFile,
  cameraHelperSocketFile,
} from "../capabilities/camera/helper";
import { cameraActionStreamSelection } from "../capabilities/camera/preview";
import * as device from "../device";
import { InvalidHostActionError, describeHostActions, runHostActionAsync } from "../host-actions";
import { UPLOAD_ROOT } from "../host-paths";
import { simMiddleware } from "../middleware";
import { SingleDevicePolicy } from "../single-device";
import { createExecWebSocketHandler } from "../socket/server-control";
import { UDID, installShims, pollUntil, useTempStateDir, waitFor } from "./helpers";

const ARGV_SHIM = `#!/bin/sh
{
  printf '%s\\n' "$(basename "$0")"
  for a in "$@"; do printf '%s\\n' "$a"; done
} > "$0.argv"
`;

const OUTPUT_SHIM = `#!/bin/sh
if [ -n "$TEST_CAM_STDOUT" ]; then printf '%s\\n' "$TEST_CAM_STDOUT"; fi
if [ -n "$TEST_CAM_STDERR" ]; then printf '%s\\n' "$TEST_CAM_STDERR" >&2; fi
exit "\${TEST_CAM_EXIT:-0}"
`;

const UPLOADS = join(tmpdir(), "serve-sim-uploads");
const STAGED = join(realpathSync(tmpdir()), "serve-sim-uploads", "serve-sim-camera-fixture.png");
const HOST_DIR = join(homedir(), "Pictures", "PrivateCamera");
const TOKEN = "camera-host-actions-test";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);

let shims: ReturnType<typeof installShims>;
let serveSimBin: string;
let outputBin: string;

beforeAll(() => {
  shims = installShims({ "serve-sim": ARGV_SHIM, "serve-sim-out": OUTPUT_SHIM });
  serveSimBin = join(shims.dir, "serve-sim");
  outputBin = join(shims.dir, "serve-sim-out");
  mkdirSync(UPLOADS, { recursive: true });
});

afterAll(() => {
  shims.restore();
});

async function argv(action: string, params: Record<string, unknown>): Promise<string[]> {
  const result = await runHostActionAsync({ action, params }, serveSimBin);
  expect(result.exitCode).toBe(0);
  return readFileSync(`${serveSimBin}.argv`, "utf8").trimEnd().split("\n");
}

function rejects(action: string, params: Record<string, unknown>) {
  return expect(runHostActionAsync({ action, params }, serveSimBin)).rejects.toBeInstanceOf(
    InvalidHostActionError,
  );
}

describe("camera action catalog", () => {
  const catalog = describeHostActions();

  test("lists camera.enable, camera.status, and camera.disable alongside camera.switch, camera.inject, and camera.mirror", () => {
    expect(catalog["camera.enable"]).toMatchObject({
      args: ["source", "target"],
      upload: "target",
      uploadWhen: { source: "file" },
      keepUpload: true,
    });
    expect(catalog["camera.enable"]?.description).toContain("webcam");
    expect(catalog["camera.enable"]?.description).toContain("/exec-ws");

    expect(catalog["camera.switch"]?.description).toContain("webcam");
    expect(catalog["camera.switch"]?.description).toContain("/exec-ws");

    expect(catalog["camera.inject"]).toMatchObject({
      args: ["mirror", "source", "target"],
      upload: "target",
      uploadWhen: { source: "file" },
      keepUpload: true,
    });
    expect(catalog["camera.inject"]?.description).toContain("camera.enable");
    expect(catalog["camera.inject"]?.description).toContain("/exec-ws");

    expect(catalog["camera.status"]).toMatchObject({
      description: "Read the state of the simulated camera feed for the device.",
      type: "object",
      required: ["udid"],
    });
    expect(catalog["camera.status"]).not.toHaveProperty("upload");

    expect(catalog["camera.disable"]).toMatchObject({
      description: "Stop the simulated camera feed for the device.",
      type: "object",
      required: ["udid"],
    });
    expect(catalog["camera.disable"]).not.toHaveProperty("upload");

    expect(catalog).not.toHaveProperty(["camera.stopWebcam"]);
    expect(catalog).not.toHaveProperty(["camera.listWebcams"]);
  });

  test("camera.enable makes mirror optional with default auto and documents non-CLI sources", () => {
    type Shape = {
      description?: string;
      required?: string[];
      properties?: Record<string, Record<string, unknown>>;
    };
    const shapes = (catalog["camera.enable"] as { oneOf?: Shape[] }).oneOf ?? [];
    expect(shapes.map((shape) => shape.properties?.source?.const).sort()).toEqual([
      "file",
      "placeholder",
      "stream",
      "webcam",
    ]);

    for (const shape of shapes) {
      expect(shape.required).not.toContain("mirror");
      expect(shape.properties?.mirror).toMatchObject({
        enum: ["auto", "on", "off"],
        default: "auto",
      });
    }

    const fileShape = shapes.find((shape) => shape.properties?.source?.const === "file");
    expect(fileShape?.required).toEqual(["udid", "source", "target"]);

    const webcamShape = shapes.find((shape) => shape.properties?.source?.const === "webcam");
    expect(webcamShape?.required).toEqual(["udid", "source"]);
    expect(webcamShape?.description).toMatch(/physical camera|hosted VM/i);

    const streamShape = shapes.find((shape) => shape.properties?.source?.const === "stream");
    expect(streamShape?.required).toEqual(["udid", "source"]);
    expect(streamShape?.description).toContain("/exec-ws");
  });

  test("mic.enable and mic.switch clarify stream requires a persistent /exec-ws connection", () => {
    for (const name of ["mic.enable", "mic.switch"] as const) {
      expect(catalog[name]?.description).toContain("/exec-ws");
      const shapes = (
        catalog[name] as {
          oneOf?: Array<{ description?: string; properties?: Record<string, { const?: string }> }>;
        }
      ).oneOf;
      const streamShape = shapes?.find((shape) => shape.properties?.source?.const === "stream");
      expect(streamShape?.description).toContain("/exec-ws");
    }
  });
});

describe("camera action validation", () => {
  test("validates camera.enable parameters and rejects invalid sources, mirrors, and paths", async () => {
    await rejects("camera.enable", { udid: UDID });
    await rejects("camera.enable", { udid: UDID, source: "bogus" });
    await rejects("camera.enable", { udid: UDID, source: "placeholder", mirror: "bogus" });
    await rejects("camera.enable", { udid: UDID, source: "file" });
    await rejects("camera.enable", { udid: UDID, source: "file", target: "/etc/passwd" });
    await rejects("camera.enable", { udid: "--quiet", source: "placeholder" });
  });

  test("validates camera.status and camera.disable device parameter", async () => {
    for (const action of ["camera.status", "camera.disable"]) {
      await rejects(action, {});
      await rejects(action, { udid: "-d" });
    }
  });
});

describe("camera action argv", () => {
  test("builds camera.enable for every source with default and explicit mirror", async () => {
    expect(await argv("camera.enable", { udid: UDID, source: "placeholder" })).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--mirror",
      "auto",
    ]);
    expect(await argv("camera.enable", { udid: UDID, source: "stream", mirror: "off" })).toEqual([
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
      await argv("camera.enable", { udid: UDID, source: "file", target: STAGED, mirror: "on" }),
    ).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--file",
      STAGED,
      "--mirror",
      "on",
    ]);
    expect(await argv("camera.enable", { udid: UDID, source: "webcam" })).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--webcam",
      "--mirror",
      "auto",
    ]);
    expect(
      await argv("camera.enable", {
        udid: UDID,
        source: "webcam",
        target: "Studio Display Camera",
      }),
    ).toEqual([
      "serve-sim",
      "camera",
      "enable",
      "-d",
      UDID,
      "--quiet",
      "--webcam",
      "Studio Display Camera",
      "--mirror",
      "auto",
    ]);
  });

  test("builds camera.disable and camera.status", async () => {
    expect(await argv("camera.disable", { udid: UDID })).toEqual([
      "serve-sim",
      "camera",
      "disable",
      "-d",
      UDID,
      "--quiet",
    ]);
    expect(await argv("camera.status", { udid: UDID })).toEqual([
      "serve-sim",
      "camera",
      "status",
      "-d",
      UDID,
    ]);
  });
});

describe("camera.status preview sanitization", () => {
  async function runStatus(
    udid: string,
    opts: { stdout?: object | string; stderr?: string; exit?: number },
  ) {
    if (opts.stdout !== undefined) {
      process.env.TEST_CAM_STDOUT =
        typeof opts.stdout === "string" ? opts.stdout : JSON.stringify(opts.stdout);
    } else {
      delete process.env.TEST_CAM_STDOUT;
    }
    if (opts.stderr !== undefined) process.env.TEST_CAM_STDERR = opts.stderr;
    else delete process.env.TEST_CAM_STDERR;
    if (opts.exit !== undefined) process.env.TEST_CAM_EXIT = String(opts.exit);
    else delete process.env.TEST_CAM_EXIT;

    try {
      return await runHostActionAsync({ action: "camera.status", params: { udid } }, outputBin);
    } finally {
      delete process.env.TEST_CAM_STDOUT;
      delete process.env.TEST_CAM_STDERR;
      delete process.env.TEST_CAM_EXIT;
    }
  }

  test("strips host pids, streamSelection, initialError, and unknown fields, and redacts non-upload paths", async () => {
    const result = await runStatus(UDID, {
      stdout: {
        udid: UDID,
        alive: true,
        ok: true,
        connected: true,
        source: "image",
        arg: `${HOST_DIR}/secret-face.png`,
        mirror: "auto",
        frameSeq: 42,
        ringBusyDrops: 1,
        streamRejectedFrames: 0,
        surfacesInUse: 2,
        protocol: 3,
        helperRevision: 1,
        bundleIds: ["com.example.app"],
        helperPid: 4321,
        pid: 4321,
        streamSelection: 7,
        initialError: `could not open ${HOST_DIR}/secret-face.png`,
        unexpectedField: "secret",
        error: `failed to read ${HOST_DIR}/secret-face.png (pid 4321)`,
      },
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      udid: UDID,
      alive: true,
      ok: true,
      connected: true,
      source: "image",
      arg: "secret-face.png",
      mirror: "auto",
      frameSeq: 42,
      ringBusyDrops: 1,
      streamRejectedFrames: 0,
      surfacesInUse: 2,
      protocol: 3,
      helperRevision: 1,
      bundleIds: ["com.example.app"],
      error: "failed to read secret-face.png (pid <pid>)",
    });
  });

  test("keeps staged upload paths and webcam device names intact, and preserves client UDID case", async () => {
    const lower = UDID.toLowerCase();
    const stagedResult = await runStatus(lower, {
      stdout: { udid: UDID, alive: true, ok: true, source: "video", arg: STAGED },
    });
    expect(JSON.parse(stagedResult.stdout)).toEqual({
      udid: lower,
      alive: true,
      ok: true,
      source: "video",
      arg: STAGED,
    });

    const webcamResult = await runStatus("My Simulator", {
      stdout: {
        udid: UDID,
        alive: true,
        ok: true,
        source: "webcam",
        arg: "Studio Display / Front Camera",
      },
    });
    expect(JSON.parse(webcamResult.stdout)).toEqual({
      udid: UDID,
      alive: true,
      ok: true,
      source: "webcam",
      arg: "Studio Display / Front Camera",
    });

    const evilPath = await runStatus(UDID, {
      stdout: {
        udid: UDID,
        alive: true,
        ok: true,
        source: "image",
        arg: `${UPLOAD_ROOT}-evil/secret/photo.png`,
      },
    });
    expect(JSON.parse(evilPath.stdout).arg).toBe("photo.png");
  });

  test("redacts non-JSON stdout and stderr on failure", async () => {
    const failed = await runStatus(UDID, {
      stdout: `helper pid 4321 at ${HOST_DIR}/clip.mp4`,
      stderr: `kill 4321 failed on ${HOST_DIR}/clip.mp4`,
      exit: 1,
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).not.toContain("4321");
    expect(failed.stdout).not.toContain("PrivateCamera");
    expect(failed.stderr).not.toContain("4321");
    expect(failed.stderr).not.toContain("PrivateCamera");
  });

  test("redacts host paths in --quiet JSON error replies from camera.enable", async () => {
    process.env.TEST_CAM_STDOUT = JSON.stringify({
      error: `state dir ${HOST_DIR}/private-state is not writable`,
    });
    delete process.env.TEST_CAM_STDERR;
    process.env.TEST_CAM_EXIT = "1";
    try {
      const result = await runHostActionAsync(
        { action: "camera.enable", params: { udid: UDID, source: "placeholder" } },
        outputBin,
      );
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        error: "state dir private-state is not writable",
      });
      expect(result.stdout).not.toContain("PrivateCamera");
    } finally {
      delete process.env.TEST_CAM_STDOUT;
      delete process.env.TEST_CAM_EXIT;
    }
  });

  test("sanitizes camera.enable, camera.inject, camera.switch, camera.disable, and camera.mirror while keeping streamSelection out of band", async () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ["camera.enable", { udid: UDID, source: "stream" }, true],
      ["camera.inject", { udid: UDID, mirror: "auto", source: "stream" }, true],
      ["camera.switch", { udid: UDID, source: "stream" }, true],
      ["camera.disable", { udid: UDID }, false],
      ["camera.mirror", { udid: UDID, value: "on" }, false],
    ];
    for (const [action, params, expectsSelection] of cases) {
      process.env.TEST_CAM_STDOUT = JSON.stringify({
        udid: UDID,
        ok: true,
        enabled: true,
        stopped: false,
        present: true,
        source: "stream",
        arg: `${HOST_DIR}/secret.png`,
        mirror: "auto",
        shm: "/serve-sim-cam-deadbeef",
        helperPid: 4321,
        pid: 4321,
        streamSelection: 17,
        helperRelaunched: false,
        hotSwapped: false,
        initialError: `failed reading ${HOST_DIR}/secret.png (pid 4321)`,
        secretExtra: "nope",
      });
      process.env.TEST_CAM_STDERR = `camera helper exited early — see log at ${HOST_DIR}/${UDID}.log (pid 4321)`;
      delete process.env.TEST_CAM_EXIT;
      try {
        const result = await runHostActionAsync({ action, params }, outputBin);
        expect(result.exitCode).toBe(0);
        const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(parsed).toEqual({
          udid: UDID,
          ok: true,
          enabled: true,
          stopped: false,
          present: true,
          source: "stream",
          arg: "secret.png",
          mirror: "auto",
          helperRelaunched: false,
          hotSwapped: false,
          initialError: "failed reading secret.png (pid <pid>)",
        });
        expect(parsed).not.toHaveProperty("helperPid");
        expect(parsed).not.toHaveProperty("pid");
        expect(parsed).not.toHaveProperty("shm");
        expect(parsed).not.toHaveProperty("streamSelection");
        expect(parsed).not.toHaveProperty("secretExtra");
        expect(result.stderr).not.toContain("4321");
        expect(result.stderr).not.toContain("PrivateCamera");
        expect(cameraActionStreamSelection(result)).toBe(expectsSelection ? 17 : undefined);
        // A copied result object never carries the stream selection token.
        expect(cameraActionStreamSelection({ ...result })).toBeUndefined();
      } finally {
        delete process.env.TEST_CAM_STDOUT;
        delete process.env.TEST_CAM_STDERR;
      }
    }
  });
});

class FakeExecSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  replies: Record<string, unknown>[] = [];
  send(data: string | Buffer) {
    this.replies.push(JSON.parse(String(data)));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  async reply(match: (reply: Record<string, unknown>) => boolean) {
    for (let i = 0; i < 200; i++) {
      const found = this.replies.find(match);
      if (found) return found;
      await Bun.sleep(5);
    }
    throw new Error("Exec socket did not reply");
  }
}

describe("camera.enable and camera.disable over exec-ws", () => {
  let state: ReturnType<typeof useTempStateDir> | undefined;
  const sockets: FakeExecSocket[] = [];
  const servers: net.Server[] = [];
  const peers: net.Socket[] = [];
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    for (const p of peers.splice(0)) p.destroy();
    await Promise.all(
      servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
    for (const p of cleanupPaths.splice(0)) rmSync(p, { force: true });
    state?.restore();
    state = undefined;
  });

  function frameMessage(udid: string, frame: Buffer): Buffer {
    const dev = Buffer.from(udid, "utf-8");
    return Buffer.concat([Buffer.from([1, dev.length]), dev, frame]);
  }

  test("camera.enable with stream claims the feed and camera.disable releases it", async () => {
    state = useTempStateDir();
    const udid = randomUUID().toUpperCase();
    const sockPath = cameraHelperSocketFile(udid);
    mkdirSync(dirname(sockPath), { recursive: true });
    cleanupPaths.push(sockPath);

    const chunks: Buffer[] = [];
    const server = net.createServer((socket) => {
      peers.push(socket);
      socket.once("data", () => {
        socket.write('{"ok":true}\n');
        socket.on("data", (data: Buffer) => chunks.push(data));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, resolve);
    });

    const sim = simMiddleware({ basePath: "/", execToken: TOKEN, loopbackOnly: true });
    const hostActions = await import("../host-actions");
    const runSpy = spyOn(hostActions, "runHostActionAsync").mockResolvedValue({
      stdout: JSON.stringify({ udid, ok: true, streamSelection: 1 }),
      stderr: "",
      exitCode: 0,
    });
    try {
      const ws = new FakeExecSocket();
      sockets.push(ws);
      expect(
        sim.handleWebSocket!(
          new Request("http://localhost/exec-ws", {
            headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
          }),
          ws,
        ),
      ).toBe(true);
      await ws.reply((r) => r.ready === true);

      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({ id: 1, action: "camera.enable", params: { udid, source: "stream" } }),
        ),
        false,
      );
      expect(await ws.reply((r) => r.id === 1)).toMatchObject({ id: 1, exitCode: 0 });

      const packet = frameMessage(udid, JPEG);
      await waitFor(
        () => {
          ws.emit("message", packet, true);
          return Buffer.concat(chunks).length >= 4 + JPEG.length;
        },
        { timeoutMs: 2000, intervalMs: 5, message: "frames did not reach camera helper" },
      );

      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 2, action: "camera.disable", params: { udid } })),
        false,
      );
      expect(await ws.reply((r) => r.id === 2)).toMatchObject({ id: 2, exitCode: 0 });

      ws.emit("message", packet, true);
      expect(ws.replies.filter((r) => "cameraStopped" in r)).toEqual([{ cameraStopped: udid }]);

      // Re-enabling stream via camera.enable clears the stoppedCameras latch so a second loss notifies again.
      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({ id: 3, action: "camera.enable", params: { udid, source: "stream" } }),
        ),
        false,
      );
      expect(await ws.reply((r) => r.id === 3)).toMatchObject({ id: 3, exitCode: 0 });
      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 4, action: "camera.disable", params: { udid } })),
        false,
      );
      expect(await ws.reply((r) => r.id === 4)).toMatchObject({ id: 4, exitCode: 0 });
      ws.emit("message", packet, true);
      expect(ws.replies.filter((r) => "cameraStopped" in r)).toEqual([
        { cameraStopped: udid },
        { cameraStopped: udid },
      ]);
    } finally {
      runSpy.mockRestore();
    }
  });

  test("camera.enable keeps streamSelection out of the client reply while forwarding it to the helper handshake", async () => {
    state = useTempStateDir();
    const udid = randomUUID().toUpperCase();
    const sockPath = cameraHelperSocketFile(udid);
    mkdirSync(dirname(sockPath), { recursive: true });
    cleanupPaths.push(sockPath);

    const handshakes: Array<Record<string, unknown>> = [];
    const server = net.createServer((socket) => {
      peers.push(socket);
      socket.once("data", (data: Buffer) => {
        const line = data.toString("utf8").split("\n")[0]!;
        handshakes.push(JSON.parse(line) as Record<string, unknown>);
        socket.write('{"ok":true}\n');
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, resolve);
    });

    process.env.TEST_CAM_STDOUT = JSON.stringify({
      udid,
      ok: true,
      enabled: true,
      source: "stream",
      arg: null,
      helperPid: 4321,
      shm: "/serve-sim-cam-12345678",
      streamSelection: 23,
    });
    delete process.env.TEST_CAM_STDERR;
    delete process.env.TEST_CAM_EXIT;

    try {
      const handleWebSocket = createExecWebSocketHandler({
        path: "/exec-ws",
        execToken: TOKEN,
        serveSimBinPath: outputBin,
        onActionResult: applyCameraActionResult,
        onCameraFrame: writeCameraFrame,
        onCameraClose: closeCameraFrameStreams,
      });
      const ws = new FakeExecSocket();
      sockets.push(ws);
      expect(
        handleWebSocket(
          new Request("http://localhost/exec-ws", {
            headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
          }),
          ws,
        ),
      ).toBe(true);
      await ws.reply((r) => r.ready === true);

      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({ id: 1, action: "camera.enable", params: { udid, source: "stream" } }),
        ),
        false,
      );
      const reply = await ws.reply((r) => r.id === 1);
      expect(reply).toMatchObject({ id: 1, exitCode: 0 });
      const clientPayload = JSON.parse(String(reply.stdout)) as Record<string, unknown>;
      expect(clientPayload).not.toHaveProperty("streamSelection");
      expect(clientPayload).not.toHaveProperty("helperPid");
      expect(clientPayload).not.toHaveProperty("shm");

      ws.emit("message", frameMessage(udid, JPEG), true);
      await waitFor(() => handshakes.length === 1, {
        timeoutMs: 2000,
        intervalMs: 5,
        message: "camera helper did not receive frames handshake",
      });
      expect(handshakes[0]).toEqual({ action: "frames", selection: 23 });
    } finally {
      delete process.env.TEST_CAM_STDOUT;
    }
  });

  test("camera.status and mic.status resolve device names on the server while preserving client UDID case", async () => {
    const resolvedUdid = randomUUID().toUpperCase();
    const resolveSpy = spyOn(device, "resolveDeviceAsync").mockImplementation(
      async (name, options) => {
        expect(options).toEqual({ preferLiteralBootedName: true });
        if (/^[0-9a-f-]{36}$/i.test(name)) return name.toUpperCase();
        return resolvedUdid;
      },
    );
    const dispatched: Array<{ action: unknown; params: unknown }> = [];
    const hostActions = await import("../host-actions");
    const runSpy = spyOn(hostActions, "runHostActionAsync").mockImplementation(async (msg) => {
      dispatched.push({ action: msg.action, params: msg.params });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    try {
      const handler = createExecWebSocketHandler({
        path: "/exec-ws",
        execToken: TOKEN,
        serveSimBinPath: serveSimBin,
      });
      const ws = new FakeExecSocket();
      sockets.push(ws);
      expect(
        handler(
          new Request("http://localhost/exec-ws", {
            headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
          }),
          ws,
        ),
      ).toBe(true);
      await ws.reply((r) => r.ready === true);

      const lower = resolvedUdid.toLowerCase();
      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 1, action: "camera.status", params: { udid: "booted" } })),
        false,
      );
      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 2, action: "camera.status", params: { udid: lower } })),
        false,
      );
      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 3, action: "mic.status", params: { udid: "iPhone 16" } })),
        false,
      );
      await pollUntil(() => dispatched.length === 3, 2000);
      expect(dispatched).toEqual([
        { action: "camera.status", params: { udid: resolvedUdid } },
        { action: "camera.status", params: { udid: lower } },
        { action: "mic.status", params: { udid: resolvedUdid } },
      ]);
    } finally {
      resolveSpy.mockRestore();
      runSpy.mockRestore();
    }
  });

  test("single-device camera.status preserves explicitly supplied lowercase UDID while defaulting omitted UDID to canonical uppercase", async () => {
    const pinned = "FF000000-0000-4000-8000-000000000001";
    const lower = pinned.toLowerCase();
    const other = randomUUID().toUpperCase();
    // Unicode ligature U+FB00 uppercases to "FF" and must never pass device pinning or name lookup.
    const ligatureSpoof = "\uFB00000000-0000-4000-8000-000000000001";
    expect(ligatureSpoof.toUpperCase()).toBe(pinned);
    process.env.TEST_CAM_STDOUT = JSON.stringify({ udid: pinned, alive: false });
    delete process.env.TEST_CAM_STDERR;
    delete process.env.TEST_CAM_EXIT;

    try {
      const handler = createExecWebSocketHandler({
        path: "/exec-ws",
        execToken: TOKEN,
        serveSimBinPath: outputBin,
        singleDevicePolicy: new SingleDevicePolicy(pinned),
      });
      const ws = new FakeExecSocket();
      sockets.push(ws);
      expect(
        handler(
          new Request("http://localhost/exec-ws", {
            headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
          }),
          ws,
        ),
      ).toBe(true);
      await ws.reply((r) => r.ready === true);

      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 1, action: "camera.status", params: { udid: lower } })),
        false,
      );
      const lowerReply = await ws.reply((r) => r.id === 1);
      expect(lowerReply).toMatchObject({ id: 1, exitCode: 0 });
      expect(JSON.parse(String(lowerReply.stdout))).toEqual({ udid: lower, alive: false });

      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 2, action: "camera.status", params: {} })),
        false,
      );
      const omittedReply = await ws.reply((r) => r.id === 2);
      expect(omittedReply).toMatchObject({ id: 2, exitCode: 0 });
      expect(JSON.parse(String(omittedReply.stdout))).toEqual({ udid: pinned, alive: false });

      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ id: 3, action: "camera.status", params: { udid: other } })),
        false,
      );
      const otherReply = await ws.reply((r) => r.id === 3);
      expect(otherReply).toEqual({
        id: 3,
        error: "This single-device session cannot access another device.",
      });

      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({ id: 4, action: "camera.status", params: { udid: ligatureSpoof } }),
        ),
        false,
      );
      const spoofReply = await ws.reply((r) => r.id === 4);
      expect(spoofReply).toEqual({
        id: 4,
        error: "This single-device session cannot access another device.",
      });
    } finally {
      delete process.env.TEST_CAM_STDOUT;
    }
  });

  test("camera.disable resolves shut-down simulator names and prefers literal Booted name", async () => {
    const literal = { udid: randomUUID().toUpperCase(), name: "Booted", state: "Shutdown" };
    const running = { udid: randomUUID().toUpperCase(), name: "iPhone 17", state: "Booted" };
    const resolveSpy = spyOn(device, "resolveDeviceAsync").mockImplementation(
      async (name, options) => {
        expect(options).toEqual({ preferLiteralBootedName: true });
        return name === "Booted" ? literal.udid : running.udid;
      },
    );
    const dispatched: Array<{ action: unknown; params: unknown }> = [];
    const hostActions = await import("../host-actions");
    const runSpy = spyOn(hostActions, "runHostActionAsync").mockImplementation(async (msg) => {
      dispatched.push({ action: msg.action, params: msg.params });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    try {
      const handler = createExecWebSocketHandler({
        path: "/exec-ws",
        execToken: TOKEN,
        serveSimBinPath: serveSimBin,
      });
      const ws = new FakeExecSocket();
      sockets.push(ws);
      expect(
        handler(
          new Request("http://localhost/exec-ws", {
            headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
          }),
          ws,
        ),
      ).toBe(true);
      await ws.reply((r) => r.ready === true);

      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({ id: 1, action: "camera.disable", params: { udid: "Booted" } }),
        ),
        false,
      );
      await pollUntil(() => dispatched.length === 1, 2000);
      expect(dispatched).toEqual([{ action: "camera.disable", params: { udid: literal.udid } }]);
    } finally {
      resolveSpy.mockRestore();
      runSpy.mockRestore();
    }
  });

  test("GET /helper/<lowercase-udid>/camera/status finds the helper and strips host pid and raw paths", async () => {
    state = useTempStateDir();
    const udid = randomUUID().toUpperCase();
    const lower = udid.toLowerCase();
    const pidFile = cameraHelperPidFile(udid);
    const bundlesFile = cameraHelperBundlesFile(udid);
    const sockPath = cameraHelperSocketFile(udid);
    mkdirSync(dirname(pidFile), { recursive: true });
    cleanupPaths.push(pidFile, bundlesFile, sockPath);

    const server = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end(
          JSON.stringify({
            ok: true,
            connected: true,
            source: "image",
            arg: `${HOST_DIR}/private.png`,
            mirror: "auto",
            protocol: 3,
            helperRevision: 1,
            streamSelection: 9,
            initialError: `bad path ${HOST_DIR}/private.png`,
          }) + "\n",
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, resolve);
    });
    writeFileSync(pidFile, String(process.pid));
    writeFileSync(
      bundlesFile,
      JSON.stringify({ helperPid: process.pid, bundleIds: ["com.example.app"] }),
    );

    const middleware = simMiddleware({ basePath: "/", proxyHelpers: true });
    const response = await middleware(
      new Request(`http://localhost/helper/${lower}/camera/status`),
    );
    expect(response?.status).toBe(200);
    const body = (await response!.json()) as Record<string, unknown>;
    expect(body).toEqual({
      udid: lower,
      alive: true,
      ok: true,
      connected: true,
      source: "image",
      arg: "private.png",
      mirror: "auto",
      protocol: 3,
      helperRevision: 1,
      bundleIds: ["com.example.app"],
    });
    expect(body).not.toHaveProperty("helperPid");
    expect(body).not.toHaveProperty("streamSelection");
    expect(body).not.toHaveProperty("initialError");
    try {
      unlinkSync(sockPath);
    } catch {}
  });
});
