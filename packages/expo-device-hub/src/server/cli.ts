import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { WebSocketServer } from "ws";
import { URL } from "node:url";

import {
  discardUnreadBody,
  requestOrigin,
  toFetchRequest,
  toUpgradeRequest,
  writeFetchResponse,
} from "./cli/node-fetch-server";
import { DEFAULT_PORT, HELP, parseCliOptions, type CliOptions } from "./cli/options";
import { startupMessage } from "./cli/startup";
import { localHubUrl, publishHubState } from "./cli/state-file";
import { staticFileHandler } from "./cli/static-files";
import { EMULATOR_CAPTURE_ENV, emulatorCaptureRequested } from "./emulator-capture";
import { encodeStandaloneServeEmuOptions, SERVE_EMU_OPTIONS_ENV } from "./serve-emu-options";
import { encodeStandaloneServeSimOptions, SERVE_SIM_OPTIONS_ENV } from "./serve-sim-options";
import { FRAME_ANCESTORS_ENV, SESSION_TOKEN_ENV } from "./session-token";

type HubServerModule = typeof import("./index");
type WebSocketRouteHandler = (socket: unknown, request: Request, server: WebSocketServer) => void;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** First non-internal IPv4 address, for the Network URL when bound to a wildcard host. */
function lanAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === "IPv4") {
        return address.address;
      }
    }
  }
  return undefined;
}

/** Resolves true once listening, false if the port is taken, rejects on any other error. */
function tryListen(server: Server, port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      if (error.code === "EADDRINUSE") {
        resolve(false);
      } else {
        reject(error);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseCliOptions(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (options.help) {
    console.log(HELP);
    return;
  }

  process.env.EXPO_DEVICE_HUB_BASE_PATH = "";
  if (options.singleDevice) process.env.EXPO_DEVICE_HUB_SINGLE_DEVICE = options.singleDevice;
  else delete process.env.EXPO_DEVICE_HUB_SINGLE_DEVICE;
  if (options.platform) {
    process.env.EXPO_DEVICE_HUB_PLATFORM = options.platform;
  } else {
    delete process.env.EXPO_DEVICE_HUB_PLATFORM;
  }
  if (options.transport) {
    process.env.EXPO_DEVICE_HUB_TRANSPORT = options.transport;
  } else {
    delete process.env.EXPO_DEVICE_HUB_TRANSPORT;
  }
  if (options.hideSidebar) {
    process.env.EXPO_DEVICE_HUB_HIDE_SIDEBAR = "true";
  } else {
    delete process.env.EXPO_DEVICE_HUB_HIDE_SIDEBAR;
  }
  if (options.hideBootDevice) {
    process.env.EXPO_DEVICE_HUB_HIDE_BOOT_DEVICE = "true";
  } else {
    delete process.env.EXPO_DEVICE_HUB_HIDE_BOOT_DEVICE;
  }
  // The server reads the variable at import, as the Expo CLI plugin path does.
  if (options.experimentalEmulatorCapture && !emulatorCaptureRequested(process.env)) {
    process.env[EMULATOR_CAPTURE_ENV] = "1";
  }
  process.env[SERVE_EMU_OPTIONS_ENV] = encodeStandaloneServeEmuOptions(options);
  process.env[SERVE_SIM_OPTIONS_ENV] = encodeStandaloneServeSimOptions(options);
  // Minted here, not in the server, because the operator has to be told what it is.
  const sessionToken = options.requireToken ? randomBytes(32).toString("base64url") : undefined;
  if (sessionToken) {
    process.env[SESSION_TOKEN_ENV] = sessionToken;
    process.env[FRAME_ANCESTORS_ENV] = JSON.stringify(options.frameAncestors ?? []);
  } else {
    delete process.env[SESSION_TOKEN_ENV];
    delete process.env[FRAME_ANCESTORS_ENV];
  }
  // @ts-ignore — built sibling of this bundle (dist/server/index.mjs), kept external at build time
  const hubServer = (await import("./index.mjs")) as HubServerModule;
  const handler = hubServer.default;
  // The server read it at import. The processes it starts later have no use for it.
  delete process.env[SESSION_TOKEN_ENV];

  const serveStaticFile = staticFileHandler(new URL("../client/", import.meta.url));

  const server = createServer(async (req, res) => {
    let request: Request | undefined;
    try {
      request = toFetchRequest(req);
      const response = await handler(request);
      if (response) {
        writeFetchResponse(response, res);
        return;
      }
      if (req.method === "GET") {
        for (const [name, value] of Object.entries(hubServer.staticFileHeaders))
          res.setHeader(name, value);
        if (await serveStaticFile(req, res)) return;
      }
      writeFetchResponse(new Response("Not Found", { status: 404 }), res);
    } catch (error) {
      console.error(error);
      if (res.headersSent) {
        res.destroy();
      } else {
        writeFetchResponse(new Response("Internal Server Error", { status: 500 }), res);
      }
    } finally {
      // An answer or a failure that left the upload unread would pause the connection.
      if (request) discardUnreadBody(request);
    }
  });

  // Pre-listen errors are handled by tryListen (EADDRINUSE retry) — only fail
  // hard on errors that surface after we are actually serving.
  server.on("error", (error) => {
    if (server.listening) fail(String(error));
  });

  // Match standalone serve-emu's 512 KiB ceiling so mic-ws.ts closes >256 KiB frames with 1009
  // without buffering ws's 100 MiB default payload limit.
  const MIC_WS_MAX_PAYLOAD_BYTES = 512 * 1024;
  const webSocketRoutes = new Map<string, WebSocketServer>();
  for (const [route, wsHandler] of Object.entries(
    hubServer.webSocketHandlers as Record<string, WebSocketRouteHandler>,
  )) {
    const normalizedRoute = route.startsWith("/") ? route : `/${route}`;
    const wss = new WebSocketServer({
      noServer: true,
      ...(normalizedRoute.endsWith("/ws/microphone")
        ? { maxPayload: MIC_WS_MAX_PAYLOAD_BYTES }
        : {}),
    });
    wss.on("connection", (socket, request) =>
      wsHandler(socket, toUpgradeRequest(request, normalizedRoute), wss),
    );
    webSocketRoutes.set(normalizedRoute, wss);
  }

  server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", requestOrigin(request)).pathname;
    const wss = webSocketRoutes.get(pathname);
    if (!wss) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  let shutdownTask: Promise<void> | null = null;
  let withdrawHubState: (() => void) | null = null;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (shutdownTask) return;
      // Before the listener closes, so nothing finds a Hub that no longer accepts connections while
      // the Android recording finishes.
      withdrawHubState?.();
      server.close();
      // Notify live microphone sockets with `mic-stopped: shutdown` synchronously before the
      // generic close loop terminates remaining sockets, and wait for gRPC teardown before exit.
      let microphoneDisposal: Promise<void> = Promise.resolve();
      try {
        microphoneDisposal = Promise.resolve(hubServer.disposeAndroidMicrophones?.());
      } catch (error) {
        microphoneDisposal = Promise.reject(error);
      }
      for (const wss of webSocketRoutes.values()) {
        for (const client of wss.clients) client.close(1001, "Server stopping");
      }
      const deadline = setTimeout(() => process.exit(1), 60_000);
      shutdownTask = Promise.allSettled([
        hubServer.shutdownAndroid(),
        hubServer.shutdownServeSim(),
        microphoneDisposal,
      ]).then(([android, serveSim, microphones]) => {
        if (android.status === "rejected")
          console.error("Android recording shutdown failed:", android.reason);
        // serve-sim's exit listener retries the release; a deleted simulator also fails here.
        if (serveSim.status === "rejected")
          console.error("serve-sim shutdown failed:", serveSim.reason);
        if (microphones.status === "rejected")
          console.error("Android microphone shutdown failed:", microphones.reason);
        clearTimeout(deadline);
        process.exit(android.status === "rejected" ? 1 : 0);
      });
    });
  }

  if (options.androidRecordingDirectory) {
    try {
      const start = await hubServer.startAndroidScreenRecording(options.androidRecordingDirectory);
      if (!start.started) console.warn(`Android recording skipped: ${start.reason}`);
    } catch (error) {
      await hubServer.shutdownAndroid().catch(() => {});
      throw error;
    }
  }

  if (options.port !== undefined) {
    if (!(await tryListen(server, options.port, options.host))) {
      fail(`Port ${options.port} is already in use — pick another with --port.`);
    }
  } else {
    let candidate = DEFAULT_PORT;
    while (!(await tryListen(server, candidate, options.host))) {
      candidate++;
      if (candidate > 65535) {
        fail(`No available port found starting from ${DEFAULT_PORT}.`);
      }
    }
  }

  const { port } = server.address() as AddressInfo;
  // Before any request is handled, so a process that waits for /readyz finds the token.
  withdrawHubState = publishHubState({
    pid: process.pid,
    port,
    url: localHubUrl(options.host, port),
    ...(sessionToken ? { token: sessionToken } : {}),
  });
  process.once("exit", () => withdrawHubState?.());

  console.log(
    startupMessage({
      host: options.host,
      port,
      lanAddress: lanAddress(),
      sessionToken,
      ignoredFrameAncestors: sessionToken ? [] : options.frameAncestors,
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
