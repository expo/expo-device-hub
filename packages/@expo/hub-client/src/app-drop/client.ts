import { createControlSocket, type ControlSocket } from "../control-socket";
import { runHostAction } from "../exec-ws";
import type { DeviceClient } from "../types";
import { startBundledAppDropWorker } from "./bundled-worker";
import { APP_FOLDER_GUIDANCE } from "./folder";
import { isAppArchiveName, isUnsupportedAppArchive, UNSUPPORTED_INSTALL_FORMAT } from "./format";
import { packAppInWorker, type AppDropWorkerFactory } from "./pack";
import {
  uploadAndInstallAppFolder,
  uploadAndInstallFile,
  type AppDropReply,
  type AppDropTransport,
} from "./upload";

type Backend = NonNullable<DeviceClient["appInstall"]>;

// @ref LLP 0003#installing-a-simulator-app — exit 0 alone does not say the app opened
/**
 * True only when the host says that it opened the app. A host without the
 * `launch` option strips it, installs, and replies exit 0 with no metadata.
 */
function openedApp(reply: AppDropReply): boolean {
  return reply.metadata?.opened === true;
}

/** How long an install connection stays open after the last install ends. */
export const INSTALL_SOCKET_IDLE_MS = 5_000;

export interface AppInstallBackendOptions {
  /** Subprotocols that carry the session token of a gated serve-sim (see `../session-token`). */
  protocols?: string[];
  /** Starts the packing Worker for folder drops. Defaults to the Worker built into the package. */
  createWorker?: AppDropWorkerFactory;
  idleMs?: number;
}

// @ref LLP 0013#shared-ios-control-channel — an install owns its channel, so a device switch cannot end it
/**
 * App installs for one device. Uploads and `app.install` run on a control
 * connection that this backend owns, not on the hook's shared channel: a
 * dashboard can switch devices, which disposes the shared channel, while a
 * queued or running install still needs its own device's host. The connection
 * opens when an install starts and closes {@link INSTALL_SOCKET_IDLE_MS} after
 * the last one ends, so queued items and the `upload.remove` cleanup reuse it.
 */
export function createAppInstallBackend(
  execWsUrl: string,
  execToken: string,
  udid: string,
  {
    protocols,
    createWorker = startBundledAppDropWorker,
    idleMs = INSTALL_SOCKET_IDLE_MS,
  }: AppInstallBackendOptions = {},
): Backend {
  let channel: ControlSocket | null = null;
  let active = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const run = async <T>(install: (transport: AppDropTransport) => Promise<T>): Promise<T> => {
    active++;
    clearTimeout(idleTimer);
    idleTimer = undefined;
    const owned = (channel ??= createControlSocket(execWsUrl, execToken, {
      openSocket: (address) => new WebSocket(address, protocols),
    }));
    const transport: AppDropTransport = (action, params) =>
      runHostAction(execWsUrl, execToken, action, params, protocols, owned);
    try {
      return await install(transport);
    } finally {
      if (--active === 0) {
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          if (active > 0 || channel !== owned) return;
          channel = null;
          owned.dispose();
        }, idleMs);
      }
    }
  };

  return {
    async installFile(file, progress, options) {
      // Device builds and zips get the specific Simulator-build message, as preview drops do.
      if (isUnsupportedAppArchive(file.name)) throw new Error(UNSUPPORTED_INSTALL_FORMAT);
      if (!isAppArchiveName(file.name)) throw new Error(APP_FOLDER_GUIDANCE);
      const reply = await run((transport) =>
        uploadAndInstallFile(file, "app", udid, progress, transport, options),
      );
      return { opened: openedApp(reply) };
    },
    async installFolder(entry, progress, options) {
      const reply = await run((transport) =>
        uploadAndInstallAppFolder(
          entry,
          udid,
          progress,
          transport,
          (folder, onProgress) => packAppInWorker(folder, onProgress, createWorker),
          options,
        ),
      );
      return { opened: openedApp(reply) };
    },
  };
}
