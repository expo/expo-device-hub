import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { mkdirSync, rmSync } from "fs";
import net from "net";
import { dirname, join } from "path";

import {
  applyMicActionResult,
  closeMicAudioStreams,
  ownsMicAudioStream,
  writeMicAudio,
} from "../capabilities/mic/frames";
import { micActionResultForPreview } from "../capabilities/mic/preview";
import * as device from "../device";
import { clearEventLogForTests, readEventLog } from "../event-log";
import * as hostActions from "../host-actions";
import { micHelperSocketFile } from "../capabilities/mic/helper";
import { simMiddleware } from "../middleware";
import { createExecWebSocketHandler } from "../socket/server-control";
import { installShims, useTempStateDir } from "./helpers";

const TOKEN = "mic-frame-middleware-test";
// A stand-in helper process, and the token of its first stream selection.
const INSTANCE = "0123456789abcdef";
const SELECTION = `${INSTANCE}-1`;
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

/** The result of a mic action as `runHostActionAsync` returns it, from the output of the CLI. */
function actionResult(msg: { action?: unknown; params?: unknown }, stdout: string) {
  return micActionResultForPreview(String(msg.action), msg.params, {
    stdout,
    stderr: "",
    exitCode: 0,
  });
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
  // As `runHostActionAsync` for `mic enable --stream --quiet`: stdout has no token, and serve-sim
  // reads the token of the stream selection by the result object.
  action = spyOn(hostActions, "runHostActionAsync").mockImplementation(async (msg) =>
    actionResult(
      msg,
      (msg.params as { source?: unknown } | undefined)?.source === "stream"
        ? JSON.stringify({ ok: true, source: "stream", streamSelection: SELECTION })
        : "",
    ),
  );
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
      socket.write(`{"ok":true,"audio":true,"helperInstance":"${INSTANCE}"}\n`);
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

  expect(mic.handshake()).toEqual({
    action: "audio",
    sampleRate: 48_000,
    channels: 1,
    selection: SELECTION,
  });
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

test("a stream enable for which serve-sim has no token gets micStopped and reaches no helper", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  action.mockImplementation(async (msg: { action?: unknown; params?: unknown }) =>
    actionResult(msg, JSON.stringify({ ok: true, source: "stream" })),
  );
  const socket = await connect(middleware());
  await enableMicStream(socket, udid, 1);

  socket.emit("message", audioMessage(udid, 48_000, PCM), true);
  expect(socket.replies.filter((reply) => "micStopped" in reply)).toEqual([{ micStopped: udid }]);
  await Bun.sleep(50);
  expect(mic.connections).toBe(0);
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

test("a mic action by UDID waits for an earlier action's name lookup", async () => {
  const udid = randomUUID().toUpperCase();
  let finishLookup!: () => void;
  const lookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const resolveBooted = spyOn(device, "resolveBootedDeviceAsync").mockImplementation(
    async (name) => {
      if (name !== "My Test Phone") return name.toUpperCase();
      await lookup;
      return udid;
    },
  );
  const resolveAny = spyOn(device, "resolveDeviceAsync").mockImplementation(async (name) =>
    name === "My Test Phone" ? udid : name.toUpperCase(),
  );
  try {
    const socket = await connect(middleware());
    const send = (id: number, name: string, params: Record<string, unknown>) =>
      socket.emit("message", Buffer.from(JSON.stringify({ id, action: name, params })), false);
    send(1, "mic.enable", { udid: "My Test Phone", source: "silence" });
    send(2, "mic.disable", { udid });
    await Bun.sleep(20);
    expect(action).not.toHaveBeenCalled();
    finishLookup();
    await socket.reply((reply) => reply.id === 2);
    expect(
      action.mock.calls.map((call: unknown[]) => (call[0] as { action: string }).action),
    ).toEqual(["mic.enable", "mic.disable"]);
  } finally {
    resolveAny.mockRestore();
    resolveBooted.mockRestore();
  }
});

test("a mic stream switch still queued when its socket closes never runs", async () => {
  const udid = randomUUID().toUpperCase();
  // Models the helper: each stream selection gets a new token, drops the audio connections of
  // the older one, and refuses a handshake that names an older token.
  let selection = 0;
  const connections = new Set<net.Socket>();
  const chunks: Buffer[] = [];
  const path = micHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  paths.push(path);
  const server = net.createServer((socket) => {
    peers.push(socket);
    socket.once("data", (data: Buffer) => {
      const named = (JSON.parse(data.toString("utf8").split("\n")[0]!) as { selection?: string })
        .selection;
      if (named !== `${INSTANCE}-${selection}`) {
        socket.end(
          '{"ok":false,"error":"The stream source was selected again after this claim."}\n',
        );
        return;
      }
      connections.add(socket);
      socket.write(`{"ok":true,"audio":true,"helperInstance":"${INSTANCE}"}\n`);
      socket.on("data", (pcm: Buffer) => chunks.push(pcm));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });

  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  action.mockImplementation(async (msg: { action?: unknown; params?: { source?: string } }) => {
    if (++calls === 2) await slow;
    if (msg.params?.source !== "stream") return { stdout: "", stderr: "", exitCode: 0 };
    selection++;
    for (const socket of connections) socket.destroy();
    connections.clear();
    return actionResult(msg, JSON.stringify({ streamSelection: `${INSTANCE}-${selection}` }));
  });

  const sim = middleware();
  const owner = await connect(sim);
  const other = await connect(sim);
  await enableMicStream(owner, udid, 1);
  const switchStream = (socket: Socket, id: number) =>
    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ id, action: "mic.switch", params: { udid, source: "stream" } })),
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
  owner.emit("message", audioMessage(udid, 48_000, PCM), true);
  await until(() => Buffer.concat(chunks).length >= 4 + PCM.length);
  expect(owner.replies.filter((reply) => "micStopped" in reply)).toEqual([]);
});

test("mic.play over exec-ws sanitizes external file paths in stdout", async () => {
  const udid = randomUUID().toUpperCase();
  const shim = installShims({
    "serve-sim": `#!/bin/sh
printf '{"ok":true,"source":"file","playbackState":"playing","arg":"/Users/example/Music/secret.wav","udid":"%s"}\\n' "${udid}"
`,
  });
  action.mockRestore();
  try {
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: TOKEN,
      serveSimBinPath: join(shim.dir, "serve-sim"),
    });
    const socket = new Socket();
    sockets.push(socket);
    expect(
      handler(
        new Request("http://localhost/exec-ws", {
          headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
        }),
        socket,
      ),
    ).toBe(true);
    await socket.reply((reply) => reply.ready === true);
    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ id: 1, action: "mic.play", params: { udid } })),
      false,
    );
    const reply = await socket.reply((r) => r.id === 1);
    expect(reply.exitCode).toBe(0);
    expect(JSON.parse(String(reply.stdout))).toMatchObject({
      ok: true,
      source: "file",
      playbackState: "playing",
      arg: "secret.wav",
      udid,
    });
  } finally {
    shim.restore();
  }
});

test("mic.enable over exec-ws gives the viewer no token and no process of the host, and the relay the token", async () => {
  const udid = randomUUID().toUpperCase();
  const mic = await helper(udid);
  // What `mic enable --stream --quiet` prints on the host, with fields that are not for a viewer.
  const shim = installShims({
    "serve-sim": `#!/bin/sh
printf '{"ok":true,"enabled":true,"source":"stream","arg":null,"streamSelection":"${SELECTION}","helperInstance":"${INSTANCE}","pid":4242,"helperPid":4242,"initialError":"could not open /Users/example/Music/secret.wav"}\\n'
`,
  });
  action.mockRestore();
  let owner: symbol | null = null;
  try {
    const handler = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: TOKEN,
      serveSimBinPath: join(shim.dir, "serve-sim"),
      onActionResult: (name, params, result, socketOwner) => {
        owner = socketOwner;
        applyMicActionResult(name, params, result, socketOwner);
      },
      onMicClose: closeMicAudioStreams,
    });
    const socket = new Socket();
    sockets.push(socket);
    expect(
      handler(
        new Request("http://localhost/exec-ws", {
          headers: { host: "localhost", "sec-websocket-protocol": `serve-sim.token.${TOKEN}` },
        }),
        socket,
      ),
    ).toBe(true);
    await socket.reply((reply) => reply.ready === true);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({ id: 1, action: "mic.enable", params: { udid, source: "stream" } }),
      ),
      false,
    );
    const reply = await socket.reply((r) => r.id === 1);
    expect(reply.exitCode).toBe(0);
    expect(JSON.parse(String(reply.stdout))).toEqual({
      ok: true,
      enabled: true,
      source: "stream",
      arg: null,
      initialError: "could not open secret.wav",
    });
    // No part of the message has the token, or the helper process that is its secret part.
    const message = JSON.stringify(reply);
    expect(message).not.toContain("streamSelection");
    expect(message).not.toContain("helperInstance");
    expect(message).not.toContain(SELECTION);
    expect(message).not.toContain(INSTANCE);

    // The relay made its claim with the token that serve-sim kept for that action: the helper
    // gets the token that the CLI printed.
    expect(owner).not.toBeNull();
    expect(ownsMicAudioStream(udid, owner!)).toBe(true);
    expect(writeMicAudio(udid, 48_000, PCM, owner!)).toBe(true);
    await until(() => mic.received().length >= 4 + PCM.length);
    expect(mic.handshake()).toMatchObject({ action: "audio", selection: SELECTION });
  } finally {
    shim.restore();
  }
});
