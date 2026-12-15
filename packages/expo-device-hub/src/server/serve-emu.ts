// @ts-ignore vendored module, absent until `bun run build:vendor`
import {
  cameraLaunchArgs,
  createRouter,
  fromWsMicSocket,
  fromWsSocket,
  seedCameraFeeds,
  SESSION_TOKEN_SUBPROTOCOL_PREFIX,
  type WsWebSocketLike,
} from "../../vendor/serve-emu/dist/middleware.js";

import { listAndroidEmulators } from "./devices";
import {
  SERVER_SINGLE_DEVICE,
  isSessionDevice,
  scopeEmuRequest,
  singleDeviceRefusal,
  refuseSingleDeviceSocket,
} from "./single-device";
import { type EmulatorCameraFeeds } from "./device-actions";
import {
  emulatorCaptureMissingAgentReason,
  emulatorCaptureOffReason,
  readEmulatorCapture,
} from "./emulator-capture";
import { AndroidSession, type RecordingFinish, type RecordingStart } from "./android-session";
import { recordingEncodingFromEnv, recordingLimitsFromEnv } from "./recording-limits";
import {
  readStandaloneServeEmuOptions,
  SERVE_EMU_OPTIONS_ENV,
  serveEmuAllowsOrigin,
  serveEmuWebSocketOptions,
} from "./serve-emu-options";
import { SESSION_TOKEN } from "./session-token";

export const EMU_PREFIX = "/vendor/serve-emu";
/** The subprotocol prefix a browser names serve-emu's session token under. */
export const EMU_TOKEN_SUBPROTOCOL_PREFIX: string = SESSION_TOKEN_SUBPROTOCOL_PREFIX;

/** The `ws` socket the transport hands over; `on('error')` lets the Hub guard it. */
type EmuSocket = WsWebSocketLike & { on(event: "error", listener: () => void): unknown };

const serveEmuOptions = readStandaloneServeEmuOptions(process.env[SERVE_EMU_OPTIONS_ENV]);
/** Experimental emulator capture for the emulators this Hub boots; null when off. */
export const emulatorCapture = readEmulatorCapture(process.env);
const router = createRouter({
  ...serveEmuOptions,
  // The UI shows the emulator capture source in every Hub: offered, or with how to turn it on.
  emulatorCapture: emulatorCapture
    ? {
        socketDirectory: emulatorCapture.socketDirectory,
        missingAgentReason: (serial: string) =>
          emulatorCaptureMissingAgentReason(emulatorCapture, serial),
      }
    : { unavailableReason: emulatorCaptureOffReason() },
  ...(SERVER_SINGLE_DEVICE?.platform === "android" ? { serial: SERVER_SINGLE_DEVICE.id } : {}),
  // The Hub's gate runs first and passes an authorized request on with the token as a bearer.
  ...(SESSION_TOKEN ? { sessionToken: SESSION_TOKEN } : {}),
});

/** Whether serve-emu lets a page on `origin` read its response to `request`. */
export const emuAllowsOrigin = (origin: URL, request: Request): boolean =>
  serveEmuAllowsOrigin(serveEmuOptions.allowedOrigins ?? [], origin, request);

export const emuCameraFeeds: EmulatorCameraFeeds = {
  launchArgs: cameraLaunchArgs,
  seedPlaceholders: seedCameraFeeds,
};

const androidSession = new AndroidSession(
  router,
  async () => {
    const listed = await listAndroidEmulators();
    return {
      ...listed,
      devices: listed.devices.filter((device) =>
        isSessionDevice(SERVER_SINGLE_DEVICE, device.platform, device.id),
      ),
    };
  },
  serveEmuOptions.streamMode === "aim" ? serveEmuOptions.aimVideo : undefined,
);

export const startAndroidScreenRecording = async (directory: string): Promise<RecordingStart> =>
  // Both throw before any disk write, naming the variable to fix.
  await androidSession.startRecording(directory, {
    ...recordingLimitsFromEnv(process.env),
    encoding: recordingEncodingFromEnv(process.env),
  });

export const finishAndroidScreenRecording = (): Promise<RecordingFinish> =>
  androidSession.finishRecording();

export const shutdownAndroid = (): Promise<void> => androidSession.shutdown();

/** Releases any microphone injector and live socket bound to a stopped Android emulator serial. */
export const disposeAndroidMicrophone = (serial: string): Promise<void> =>
  router.disposeMicrophone(serial);

/** Releases all Android microphone injectors and notifies live sockets before server shutdown. */
export const disposeAndroidMicrophones = (): Promise<void> => router.disposeAllMicrophones();

// Preserve embedded-host cleanup. The CLI awaits the same shutdown promise before exiting.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdownAndroid().catch(() => {});
  });
}
process.once("exit", () => {
  void router.stopAll();
});

export function handleEmuRequest(request: Request): Promise<Response> {
  const scoped = scopeEmuRequest(request);
  if (!scoped) return Promise.resolve(singleDeviceRefusal());
  request = scoped;
  const url = new URL(request.url);
  const rest = `${url.pathname.slice(EMU_PREFIX.length) || "/"}${url.search}`;
  const forwarded = new Request(`${url.origin}${rest}`, request);
  return router.handleRequest(forwarded);
}

async function attachEmuSocket(socket: EmuSocket, request: Request): Promise<void> {
  const scoped = scopeEmuRequest(request);
  if (!scoped) {
    refuseSingleDeviceSocket(socket);
    return;
  }
  request = scoped;
  // Before `ensure`, which starts the device.
  if (!router.authorizeUpgrade(request)) {
    socket.close(1008, "Unauthorized");
    return;
  }
  const url = new URL(request.url);
  let serial: string;
  try {
    serial = (await router.ensure(url.searchParams.get("device"))).serial;
  } catch {
    try {
      socket.close();
    } catch {}
    return;
  }
  const { video, frameMeta } = serveEmuWebSocketOptions(url);
  // The router checks the token again here and closes the socket without it.
  router.attachWebSocket(fromWsSocket(socket), { serial, video, frameMeta, request });
}

export const emuWebSocketHandler = (socket: EmuSocket, request: Request): void => {
  void attachEmuSocket(socket, request);
};

/**
 * `/ws/microphone`: live PCM into the emulator's microphone. It never calls `ensure`, because the
 * microphone needs no video session. serve-emu resolves the device and refuses a physical one.
 */
export const emuMicWebSocketHandler = (socket: EmuSocket, request: Request): void => {
  // Always guard against protocol errors (e.g. unmasked frames) even when SESSION_TOKEN is unset.
  socket.on("error", () => {
    try {
      socket.close();
    } catch {}
  });
  const scoped = scopeEmuRequest(request);
  if (!scoped) {
    refuseSingleDeviceSocket(socket);
    return;
  }
  if (!router.authorizeUpgrade(scoped)) {
    socket.close(1008, "Unauthorized");
    return;
  }
  const device = new URL(scoped.url).searchParams.get("device");
  // The router checks the token again and closes the socket without it.
  void router
    .attachMicrophoneWebSocket(fromWsMicSocket(socket), { serial: device, request: scoped })
    .catch(() => {
      try {
        socket.close(1011, "microphone unavailable");
      } catch {}
    });
};
