import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { mkdirSync, rmSync } from "fs";
import net from "net";
import { dirname } from "path";

import { cameraHelperSocketFile } from "../capabilities/camera/helper";
import * as device from "../device";
import { clearEventLogForTests, readEventLog } from "../event-log";
import * as hostActions from "../host-actions";
import { simMiddleware } from "../middleware";
import { useTempStateDir } from "./helpers";

const TOKEN = "camera-frame-middleware-test";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);

class Socket extends EventEmitter {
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

interface Helper {
  connections: number;
  received: () => Buffer;
}

let state: ReturnType<typeof useTempStateDir>;
let action: ReturnType<typeof spyOn>;
const sockets: Socket[] = [];
const servers: net.Server[] = [];
const peers: net.Socket[] = [];
const paths: string[] = [];

beforeEach(() => {
  state = useTempStateDir();
  clearEventLogForTests();
  action = spyOn(hostActions, "runHostActionAsync").mockResolvedValue({
    stdout: "",
    stderr: "",
    exitCode: 0,
  });
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const peer of peers.splice(0)) peer.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  for (const path of paths.splice(0)) rmSync(path, { force: true });
  action.mockRestore();
  state.restore();
});

async function helper(udid: string): Promise<Helper> {
  const path = cameraHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  paths.push(path);
  const chunks: Buffer[] = [];
  const result: Helper = { connections: 0, received: () => Buffer.concat(chunks) };
  const server = net.createServer((socket) => {
    result.connections++;
    peers.push(socket);
    socket.once("data", () => {
      socket.write('{"ok":true}\n');
      socket.on("data", (data: Buffer) => chunks.push(data));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return result;
}

async function connect(middleware: ReturnType<typeof simMiddleware>): Promise<Socket> {
  const socket = new Socket();
  sockets.push(socket);
  expect(
    middleware.handleWebSocket!(
      new Request("http://localhost/exec-ws", {
        headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
      }),
      socket,
    ),
  ).toBe(true);
  await socket.reply((reply) => reply.ready === true);
  return socket;
}

function frameMessage(udid: string, frame: Buffer): Buffer {
  const device = Buffer.from(udid, "utf-8");
  return Buffer.concat([Buffer.from([1, device.length]), device, frame]);
}

async function injectStream(socket: Socket, udid: string, id: number): Promise<void> {
  socket.emit(
    "message",
    Buffer.from(
      JSON.stringify({ id, action: "camera.inject", params: { udid, source: "stream" } }),
    ),
    false,
  );
  expect(await socket.reply((reply) => reply.id === id)).toMatchObject({ id, exitCode: 0 });
}

async function until(check: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(5);
  }
}

function middleware() {
  return simMiddleware({ basePath: "/", execToken: TOKEN, loopbackOnly: true });
}

test("a stream inject claims the feed, records the action, and its frames reach the helper", async () => {
  const udid = randomUUID().toUpperCase();
  const camera = await helper(udid);
  const socket = await connect(middleware());
  await injectStream(socket, udid, 1);
  expect(action).toHaveBeenCalledTimes(1);
  expect(readEventLog({ device: udid })).toEqual([
    expect.objectContaining({ kind: "camera", summary: "Camera inject", status: "ok" }),
  ]);

  const packet = frameMessage(udid, JPEG);
  // The first frame opens the helper connection; later frames go out once it answers.
  await until(() => {
    socket.emit("message", packet, true);
    return camera.received().length >= 4 + JPEG.length;
  });
  const bytes = camera.received();
  expect(bytes.readUInt32BE(0)).toBe(JPEG.length);
  expect(bytes.subarray(4, 4 + JPEG.length)).toEqual(JPEG);
  expect(camera.connections).toBe(1);
  expect(socket.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);
});

test("a frame from a socket that did not run the inject is refused and stops that socket", async () => {
  const udid = randomUUID().toUpperCase();
  const camera = await helper(udid);
  const sim = middleware();
  const owner = await connect(sim);
  const stranger = await connect(sim);
  await injectStream(owner, udid, 1);

  stranger.emit("message", frameMessage(udid, JPEG), true);
  expect(stranger.replies.filter((reply) => "cameraStopped" in reply)).toEqual([
    { cameraStopped: udid },
  ]);
  await Bun.sleep(50);
  expect(camera.connections).toBe(0);
  expect(owner.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);
});

test("a frame after the helper socket is gone stops the stream for its owner", async () => {
  const udid = randomUUID().toUpperCase();
  const camera = await helper(udid);
  const socket = await connect(middleware());
  await injectStream(socket, udid, 1);
  const packet = frameMessage(udid, JPEG);
  await until(() => {
    socket.emit("message", packet, true);
    return camera.received().length > 0;
  });
  expect(socket.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);

  for (const server of servers.splice(0)) server.close();
  rmSync(cameraHelperSocketFile(udid), { force: true });
  socket.emit("message", packet, true);
  expect(socket.replies.filter((reply) => "cameraStopped" in reply)).toEqual([
    { cameraStopped: udid },
  ]);
});

test("a frame addressed to a device name that is not a UDID never reaches a helper", async () => {
  const udid = randomUUID().toUpperCase();
  const camera = await helper(udid);
  const socket = await connect(middleware());
  await injectStream(socket, udid, 1);
  // Same length as a UDID, so only the device check refuses it.
  const device = "../../../../../../../../tmp/cam.sock";
  expect(device.length).toBe(36);
  socket.emit("message", frameMessage(device, JPEG), true);
  await Bun.sleep(50);
  expect(camera.connections).toBe(0);
  expect(socket.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);
});

async function expectFramesReachHelper(socket: Socket, camera: Helper, address: string) {
  const packet = frameMessage(address, JPEG);
  const start = camera.received().length;
  await until(() => {
    socket.emit("message", packet, true);
    return camera.received().length >= start + 4 + JPEG.length;
  });
  expect(camera.received().subarray(start + 4, start + 4 + JPEG.length)).toEqual(JPEG);
  expect(socket.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);
}

test("a stream inject by device name claims the feed under the resolved UDID", async () => {
  const udid = randomUUID().toUpperCase();
  const resolve = spyOn(device, "resolveBootedDeviceAsync").mockImplementation(async (name) =>
    name === "My Test Phone" ? udid : name.toUpperCase(),
  );
  try {
    const camera = await helper(udid);
    const socket = await connect(middleware());
    await injectStream(socket, "My Test Phone", 1);
    expect(action.mock.calls[0]![0]).toMatchObject({ params: { udid, source: "stream" } });
    expect(readEventLog({ device: udid })).toHaveLength(1);
    await expectFramesReachHelper(socket, camera, udid);
  } finally {
    resolve.mockRestore();
  }
});

test("a stream inject by lowercase UDID accepts frames addressed in either case", async () => {
  const udid = randomUUID().toUpperCase();
  const camera = await helper(udid);
  const socket = await connect(middleware());
  await injectStream(socket, udid.toLowerCase(), 1);
  expect(action.mock.calls[0]![0]).toMatchObject({ params: { udid } });
  await expectFramesReachHelper(socket, camera, udid.toLowerCase());
  await expectFramesReachHelper(socket, camera, udid);
});

test("a camera action for an unknown device name fails without running", async () => {
  const resolve = spyOn(device, "resolveBootedDeviceAsync").mockRejectedValue(
    new device.DeviceResolutionError("No booted simulator matches that device name."),
  );
  try {
    const socket = await connect(middleware());
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id: 1,
          action: "camera.inject",
          params: { udid: "Missing Phone", source: "stream" },
        }),
      ),
      false,
    );
    expect(await socket.reply((reply) => reply.id === 1)).toEqual({
      id: 1,
      error: "No booted simulator matches that device name.",
    });
    expect(action).not.toHaveBeenCalled();
  } finally {
    resolve.mockRestore();
  }
});

test("a camera action by UDID waits for an earlier action's name lookup", async () => {
  const udid = randomUUID().toUpperCase();
  let finishLookup!: () => void;
  const lookup = new Promise<void>((resolve) => (finishLookup = resolve));
  const resolve = spyOn(device, "resolveBootedDeviceAsync").mockImplementation(async (name) => {
    if (name !== "My Test Phone") return name.toUpperCase();
    await lookup;
    return udid;
  });
  try {
    const socket = await connect(middleware());
    const send = (id: number, action: string, params: Record<string, unknown>) =>
      socket.emit("message", Buffer.from(JSON.stringify({ id, action, params })), false);
    send(1, "camera.inject", { udid: "My Test Phone", source: "placeholder" });
    send(2, "camera.stopWebcam", { udid });
    await Bun.sleep(20);
    expect(action).not.toHaveBeenCalled();
    finishLookup();
    await socket.reply((reply) => reply.id === 2);
    expect(
      action.mock.calls.map((call: unknown[]) => (call[0] as { action: string }).action),
    ).toEqual(["camera.inject", "camera.stopWebcam"]);
  } finally {
    resolve.mockRestore();
  }
});

test("a stream switch still queued when its socket closes never runs", async () => {
  const udid = randomUUID().toUpperCase();
  // Models the helper: each stream selection gets a new ID, drops the frame connections of the
  // older one, and refuses a handshake that names an older ID.
  let selection = 0;
  const connections = new Set<net.Socket>();
  const chunks: Buffer[] = [];
  const path = cameraHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  paths.push(path);
  const server = net.createServer((socket) => {
    peers.push(socket);
    socket.once("data", (data: Buffer) => {
      const named = (JSON.parse(data.toString("utf8").split("\n")[0]!) as { selection?: number })
        .selection;
      if (named !== selection) {
        socket.end('{"ok":false}\n');
        return;
      }
      connections.add(socket);
      socket.write('{"ok":true}\n');
      socket.on("data", (frame: Buffer) => chunks.push(frame));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });

  let release!: () => void;
  const slow = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  action.mockImplementation(async (msg: { params?: { source?: string } }) => {
    if (++calls === 2) await slow;
    if (msg.params?.source !== "stream") return { stdout: "", stderr: "", exitCode: 0 };
    selection++;
    for (const socket of connections) socket.destroy();
    connections.clear();
    return { stdout: JSON.stringify({ streamSelection: selection }), stderr: "", exitCode: 0 };
  });

  const sim = middleware();
  const owner = await connect(sim);
  const other = await connect(sim);
  await injectStream(owner, udid, 1);
  const switchStream = (socket: Socket, id: number) =>
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({ id, action: "camera.switch", params: { udid, source: "stream" } }),
      ),
      false,
    );
  switchStream(owner, 2);
  switchStream(other, 1);
  await Bun.sleep(20);
  other.close();
  release();
  expect(await owner.reply((reply) => reply.id === 2)).toMatchObject({ exitCode: 0 });
  await Bun.sleep(20);

  expect(calls).toBe(2);
  expect(selection).toBe(2);
  const packet = frameMessage(udid, JPEG);
  await until(() => {
    owner.emit("message", packet, true);
    return Buffer.concat(chunks).length >= 4 + JPEG.length;
  });
  expect(owner.replies.filter((reply) => "cameraStopped" in reply)).toEqual([]);
});
