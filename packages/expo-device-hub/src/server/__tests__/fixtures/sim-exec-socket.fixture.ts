import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { WebSocketServer } from "ws";

import { toUpgradeRequest } from "../../cli/node-fetch-server";

// serve-sim's real middleware and exec channel, from source, in place of the vendored build. Loaded
// through a variable, so the Hub's type check does not compile serve-sim, which uses another
// `tsconfig`.
const SIM_SOURCE = "../../../../../serve-sim/packages/serve-sim/src/middleware.ts";
const { simMiddleware: realSimMiddleware } = (await import(SIM_SOURCE)) as {
  simMiddleware: (options: Record<string, unknown>) => unknown;
};
mock.module("../../../../vendor/serve-sim/dist/middleware.js", () => ({
  simMiddleware: realSimMiddleware,
}));
mock.module("../../../../vendor/serve-emu/dist/middleware.js", () => ({
  cameraLaunchArgs: () => [],
  seedCameraFeeds: async () => {},
  fromWsSocket: (socket: unknown) => socket,
  fromWsMicSocket: (socket: unknown) => socket,
  SESSION_TOKEN_SUBPROTOCOL_PREFIX: "serve-emu.token.",
  createRouter: () => ({
    handleRequest: async () => new Response("emu"),
    authorizeUpgrade: () => false,
    ensure: async () => null,
    attachWebSocket: () => {},
    startScreenRecording: async () => {},
    finishScreenRecording: async () => null,
    stopAll: async () => {},
  }),
}));
mock.module("../../devices", () => ({
  listDevices: async () => ({ simulators: [], emulators: [], errors: [] }),
  listAndroidEmulators: async () => [],
}));

const TOKEN = "hub-exec-socket-token";
const ROUTE = "/vendor/serve-sim/exec-ws";
// A Simulator UDID that no camera feed has claimed.
const UDID = "0B5F5A2E-3C1D-4E6F-8A9B-1C2D3E4F5A6B";

const previousEnv = { ...process.env };
process.env.EXPO_DEVICE_HUB_BASE_PATH = "";
process.env.EXPO_DEVICE_HUB_SESSION_TOKEN = TOKEN;
const server = await import("../../index");

function cameraPacket(opcode: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([opcode, UDID.length]), Buffer.from(UDID), payload]);
}

describe("serve-sim's exec channel through the Hub's socket route", () => {
  let http: Server;
  let wss: WebSocketServer;
  let port = 0;

  beforeAll(async () => {
    const handler = server.webSocketHandlers[ROUTE] as (
      socket: unknown,
      request: Request,
      wss: WebSocketServer,
    ) => void;
    // As Expo CLI mounts a plugin's `webSocketHandlers` (`loadWebSocketServerAsync` in
    // @expo/cli's DevToolsPluginServerHelpers): one `ws` server in `noServer` mode per route.
    wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (socket, incoming) =>
      handler(socket, toUpgradeRequest(incoming, ROUTE), wss),
    );
    http = createServer();
    http.on("upgrade", (incoming, socket, head) =>
      wss.handleUpgrade(incoming, socket, head, (ws) => wss.emit("connection", ws, incoming)),
    );
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    process.env = previousEnv;
  });

  async function openExecSocket() {
    const replies: Array<Record<string, unknown>> = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}${ROUTE}`, [`serve-sim.token.${TOKEN}`]);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") replies.push(JSON.parse(event.data));
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("exec socket failed to open")));
      socket.addEventListener("close", () => reject(new Error("exec socket closed")));
    });
    const waitFor = async (check: () => boolean, budgetMs = 2000) => {
      const deadline = Date.now() + budgetMs;
      while (!check() && Date.now() < deadline) await Bun.sleep(20);
      return check();
    };
    expect(await waitFor(() => replies.some((reply) => reply.ready === true))).toBe(true);
    return { socket, replies, waitFor };
  }

  // A binary frame read as text would fail JSON parsing and be dropped without a reply. Only the
  // binary branch answers a frame for a device whose feed this socket does not own.
  test("a binary camera frame reaches serve-sim's camera frame path", async () => {
    const { socket, replies, waitFor } = await openExecSocket();
    try {
      socket.send(cameraPacket(1, Buffer.from([0xff, 0xd8, 0xff, 0xd9])));
      expect(await waitFor(() => replies.some((reply) => "cameraStopped" in reply))).toBe(true);
      expect(replies.filter((reply) => "cameraStopped" in reply)).toEqual([
        { cameraStopped: UDID },
      ]);
    } finally {
      socket.close();
    }
  });
});
