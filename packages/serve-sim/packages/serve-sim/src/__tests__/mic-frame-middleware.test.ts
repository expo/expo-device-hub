import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { mkdirSync, rmSync } from "fs";
import net from "net";
import { dirname } from "path";

import { clearEventLogForTests, readEventLog } from "../event-log";
import * as hostActions from "../host-actions";
import { micHelperSocketFile } from "../mic-helper";
import { simMiddleware } from "../middleware";
import { useTempStateDir } from "./helpers";

const TOKEN = "mic-frame-middleware-test";
const PCM = Buffer.from([0x10, 0x00, 0x20, 0x00, 0x30, 0x00, 0x40, 0x00]);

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
  handshake: () => Record<string, unknown> | null;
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
  const path = micHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  paths.push(path);
  const chunks: Buffer[] = [];
  let parsedHandshake: Record<string, unknown> | null = null;
  const result: Helper = {
    connections: 0,
    handshake: () => parsedHandshake,
    received: () => Buffer.concat(chunks),
  };
  const server = net.createServer((socket) => {
    result.connections++;
    peers.push(socket);
    socket.once("data", (line) => {
      parsedHandshake = JSON.parse(line.toString()) as Record<string, unknown>;
      socket.write('{"ok":true,"audio":true}\n');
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

function audioMessage(udid: string, sampleRate: number, pcm: Buffer): Buffer {
  const device = Buffer.from(udid, "utf-8");
  const rate = Buffer.allocUnsafe(4);
  rate.writeUInt32BE(sampleRate >>> 0, 0);
  return Buffer.concat([Buffer.from([3, device.length]), device, rate, pcm]);
}

async function enableMicStream(socket: Socket, udid: string, id: number): Promise<void> {
  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ id, action: "mic.enable", params: { udid, source: "stream" } })),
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

function middleware(singleDevice?: string) {
  return simMiddleware({
    basePath: "/",
    execToken: TOKEN,
    loopbackOnly: true,
    ...(singleDevice ? { singleDevice } : {}),
  });
}

test("mic.enable stream claims feed, logs mic event, and routes binary PCM to helper", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  const socket = await connect(middleware());

  await enableMicStream(socket, udid, 1);
  expect(action).toHaveBeenCalledTimes(1);
  expect(readEventLog({ device: udid })).toEqual([
    expect.objectContaining({
      kind: "mic",
      action: "toggle",
      summary: "Mic enable",
      status: "ok",
    }),
  ]);

  socket.emit("message", audioMessage(udid, 48_000, PCM), true);
  await until(() => mic.received().length >= 4 + PCM.length);

  expect(mic.handshake()).toEqual({ action: "audio", sampleRate: 48_000, channels: 1 });
  const bytes = mic.received();
  expect(bytes.readUInt32BE(0)).toBe(PCM.length);
  expect(bytes.subarray(4, 4 + PCM.length)).toEqual(PCM);
  expect(mic.connections).toBe(1);
  expect(socket.replies.filter((reply) => "micStopped" in reply)).toEqual([]);

  // Switch and disable also record mic event log entries.
  socket.emit(
    "message",
    Buffer.from(
      JSON.stringify({ id: 2, action: "mic.switch", params: { udid, source: "silence" } }),
    ),
    false,
  );
  expect(await socket.reply((reply) => reply.id === 2)).toMatchObject({ id: 2, exitCode: 0 });
  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ id: 3, action: "mic.disable", params: { udid } })),
    false,
  );
  expect(await socket.reply((reply) => reply.id === 3)).toMatchObject({ id: 3, exitCode: 0 });
  expect(readEventLog({ device: udid }).map((e) => ({ kind: e.kind, summary: e.summary }))).toEqual(
    [
      { kind: "mic", summary: "Mic enable" },
      { kind: "mic", summary: "Mic switch" },
      { kind: "mic", summary: "Mic disable" },
    ],
  );
});

test("audio from a socket that did not claim the mic is refused with micStopped", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  const sim = middleware();
  const owner = await connect(sim);
  const stranger = await connect(sim);
  await enableMicStream(owner, udid, 1);

  stranger.emit("message", audioMessage(udid, 48_000, PCM), true);
  expect(stranger.replies.filter((reply) => "micStopped" in reply)).toEqual([{ micStopped: udid }]);
  await Bun.sleep(50);
  expect(mic.connections).toBe(0);
  expect(owner.replies.filter((reply) => "micStopped" in reply)).toEqual([]);
});

test("audio after the helper socket is removed triggers micStopped for the owner", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  const socket = await connect(middleware());
  await enableMicStream(socket, udid, 1);

  const packet = audioMessage(udid, 48_000, PCM);
  socket.emit("message", packet, true);
  await until(() => mic.received().length >= 4 + PCM.length);
  expect(socket.replies.filter((reply) => "micStopped" in reply)).toEqual([]);

  for (const server of servers.splice(0)) server.close();
  rmSync(micHelperSocketFile(udid), { force: true });

  socket.emit("message", packet, true);
  expect(socket.replies.filter((reply) => "micStopped" in reply)).toEqual([{ micStopped: udid }]);
});

test("audio addressed to a 36-char non-UUID never reaches a helper", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  const socket = await connect(middleware());
  await enableMicStream(socket, udid, 1);

  const device = "../../../../../../../../tmp/mic.sock";
  expect(device.length).toBe(36);
  socket.emit("message", audioMessage(device, 48_000, PCM), true);
  await Bun.sleep(50);
  expect(mic.connections).toBe(0);
  expect(socket.replies.filter((reply) => "micStopped" in reply)).toEqual([]);
});

test("singleDevice policy rejects mic.enable and binary audio for another device", async () => {
  const allowed = randomUUID().toUpperCase();
  const other = randomUUID().toUpperCase();
  const otherMic = await helper(other);
  const socket = await connect(middleware(allowed));

  socket.emit(
    "message",
    Buffer.from(
      JSON.stringify({ id: 1, action: "mic.enable", params: { udid: other, source: "stream" } }),
    ),
    false,
  );
  const reply = await socket.reply((r) => r.id === 1);
  expect(reply.error).toContain("single-device");
  expect(action).toHaveBeenCalledTimes(0);

  socket.emit("message", audioMessage(other, 48_000, PCM), true);
  expect(socket.replies.filter((r) => "micStopped" in r)).toEqual([{ micStopped: other }]);
  await Bun.sleep(50);
  expect(otherMic.connections).toBe(0);
});
