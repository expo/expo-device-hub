import {
  MAX_CAMERA_WS_FRAME_BYTES,
  messageToString,
  requestHost,
  type SseRequestHandler,
} from "./control-utils";
import { isWebOrigin, originMatches } from "../middleware-utils";
import type { UpgradeHandlerWebSocket } from "./types";
import type { StreamSettings } from "../stream-settings";
import type { CapabilityController } from "../capability-session";
import { InvalidHostActionError, runHostActionAsync } from "../host-actions";
import { screenshotMetadataFromHeaders } from "../screenshot-metadata";
import {
  TOKEN_SUBPROTOCOL_PREFIX,
  acceptedTokenSubprotocol,
  isSameOriginRequest,
  safeEqualString,
  upgradeAuthHeaders,
} from "../session-auth";

// WebSocket control channel for the preview page. Browsers cap HTTP/1.1 at
// six connections per origin, and every preview tab used to hold several
// long-lived requests (MJPEG + 3-4 SSE channels + pooled exec fetches) — with
// two or more tabs open, new requests queue behind them forever. This channel
// carries typed simulator actions, simulator-settings requests, and multiplexed SSE
// subscriptions, so each tab needs just one pooled connection (the video
// stream) plus this socket.
//
// The middleware owns the protocol below, but not the HTTP upgrade. Hosts pass
// an already-accepted websocket into `handleWebSocket`; the bundled Node
// runtime does that with `ws`, while other web runtimes can provide their own
// socket object with the same small shape.
//
// Wire protocol (JSON text frames, except opt-in binary results):
//   client → {token}                  first frame, when no token subprotocol was offered
//   server → {ready:true}             auth accepted
//   client → {id, action, params}      run one typed simulator action
//   server → {id, stdout, stderr, exitCode}
//   client → {id, action:"screenshot.capture",
//             params:{udid?,display?,maxWidth?,format?,quality?,automation?,output:"binary"}}
//   server → binary: uint32 BE id, then PNG or JPEG bytes; errors use {id, error}
//   server → {id, screenshotMetadata}  directly after each binary frame
//   client → {id, ui:{…}}             simulator-settings request (in-process,
//   server → {id, …} | {id, error}     no shell round-trip)
//   client → {sub, path}              subscribe to a same-origin SSE route
//   server → {sub, data}              raw SSE bytes for that subscription
//   server → {sub, end:true}          upstream closed
//   client → {unsub: sub}             cancel a subscription
//
// Binary camera frames: opcode 1, one-byte UDID length, UTF-8 UDID, encoded JPEG.
// Opcode 2 uses the same header without a payload to stop this socket’s feed.
// Frames are dropped when the helper cannot keep up; they have no replies.

const AUTH_TIMEOUT_MS = 10_000;
// A shareable link must not spawn unbounded work: a subscription holds a stream or watcher and an
// action spawns a process, so both are capped per socket.
const MAX_SUBSCRIPTIONS_PER_SOCKET = 16;
const MAX_ACTIONS_IN_FLIGHT_PER_SOCKET = 8;

const MAX_STOPPED_CAMERAS_PER_SOCKET = 64;
const BINARY_CAMERA_FRAME = 1;
const BINARY_CAMERA_STOP = 2;
const BINARY_DEVICE_BYTES = 36;

export interface BinaryCameraFrame {
  udid: string;
  frame: Buffer;
}

function binaryCameraDevice(data: Buffer): string | null {
  if (data.length < 2 + BINARY_DEVICE_BYTES || data[1] !== BINARY_DEVICE_BYTES) return null;
  const udid = data.toString("utf8", 2, 2 + BINARY_DEVICE_BYTES);
  // Claims use the uppercase UDID that camera actions resolve to.
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(udid) ? udid.toUpperCase() : null;
}

const QUEUED_CAMERA_ACTIONS = new Set(["camera.inject", "camera.switch", "camera.stopWebcam"]);

/**
 * Resolves a camera action's device name or UDID to the canonical UDID. The feed claim, the frame
 * header, the helper socket path, and the action queue all key on that one spelling.
 */
async function resolveCameraTarget(
  action: string,
  params: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (!QUEUED_CAMERA_ACTIONS.has(action) || typeof params?.udid !== "string") return params;
  const device = await import("../device");
  try {
    return { ...params, udid: await device.resolveBootedDeviceAsync(params.udid) };
  } catch (error) {
    if (error instanceof device.DeviceResolutionError)
      throw new InvalidHostActionError(error.message);
    throw error;
  }
}

export function parseBinaryCameraFrame(data: Buffer): BinaryCameraFrame | null {
  if (data[0] !== BINARY_CAMERA_FRAME) return null;
  const frameStart = 2 + BINARY_DEVICE_BYTES;
  if (data.length <= frameStart || data.length - frameStart > MAX_CAMERA_WS_FRAME_BYTES)
    return null;
  const udid = binaryCameraDevice(data);
  return udid ? { udid, frame: data.subarray(frameStart) } : null;
}

interface ExecMessage {
  token?: string;
  id?: number;
  action?: string;
  params?: unknown;
  ui?: unknown;
  sub?: number;
  path?: string;
  unsub?: number;
}

/** In-process handler for `{id, ui}` requests; resolves to the reply body. */
export type UiRequestHandler = (payload: unknown) => Promise<Record<string, unknown>>;
export type ActionResultHandler = (
  action: string,
  params: Record<string, unknown> | undefined,
  result: { stdout: string; stderr: string; exitCode: number },
  // Null once the socket closed: it can no longer send frames, so it must not claim the feed.
  owner: symbol | null,
) => void;

interface ExecChannelOptions {
  path: string;
  execToken: string;
  /** Origins passed to `--cors-origin`. Loopback is not implied here, unlike the CORS policy. */
  corsOrigins?: readonly string[];
  /** Exact pathnames (query excluded) the channel may proxy as SSE. */
  ssePrefixes?: string[];
  /** In-process handler for `{id, ui}` simulator-settings requests. */
  onUiRequest?: UiRequestHandler;
  /** Reuses the authenticated HTTP screenshot route and its device policy. */
  onScreenshotRequest?: (payload: unknown, request: Request) => Promise<Response>;
  onActionResult?: ActionResultHandler;
  /** False means ownership was lost; temporary delivery drops still return true. */
  onCameraFrame?: (udid: string, frame: Buffer, owner: symbol) => boolean;
  /** May run again after an in-flight action finishes; releasing ownership must be idempotent. */
  onCameraClose?: (owner: symbol) => void;
  onCameraStop?: (udid: string, owner: symbol) => void;
  /** Routes an authenticated subscription back through the owning middleware. */
  onSseRequest?: SseRequestHandler;
  serveSimBinPath?: string;
  singleDevicePolicy?: import("../single-device").SingleDevicePolicy;
  unavailable?: boolean;
  pendingActions?: Set<Promise<unknown>>;
  deviceName?: (udid: string) => string | undefined;
  /** Trusted initial settings from the owning middleware, never from action parameters. */
  streamSettings?: StreamSettings;
  /** Whether the owner permits Keychain Controls for this preview. */
  allowKeychainControls?: (host: string | null) => boolean;
  /** Owning middleware policy/setup, awaited before Keychain actions. */
  prepareKeychain?: (udid: string) => Promise<void>;
  /** The owning middleware's capability sessions, for `capabilities.*`. */
  capabilities?: CapabilityController;
}

/** Runs a host action; `isCancelled` reports that the sending socket has closed. */
type ExecRunAction = (
  ...args: [...Parameters<typeof runHostActionAsync>, isCancelled?: () => boolean]
) => ReturnType<typeof runHostActionAsync>;

function wireExecSocket(
  ws: UpgradeHandlerWebSocket,
  request: Request,
  opts: ExecChannelOptions,
  runAction: ExecRunAction,
  resolveTarget: typeof resolveCameraTarget,
): void {
  let closed = false;
  const cameraOwner = Symbol("camera socket");
  const stoppedCameras = new Set<string>();
  // @ref LLP 0003#capability-actions — a Keychain toggle needs the same preview policy as a Keychain action.
  const canUseKeychain = () =>
    opts.allowKeychainControls?.(request.headers.get("host")) === true &&
    isSameOriginRequest(upgradeAuthHeaders(request));
  const keychainRefusal =
    "Keychain Controls require a same-origin request to a local or token-gated preview.";
  const sessions = opts.capabilities;
  const capabilities: CapabilityController | undefined = sessions && {
    ...sessions,
    list(udid) {
      const states = sessions.list(udid);
      return canUseKeychain() ? states : states.filter(({ name }) => name !== "keychain");
    },
    async set(udid, name, enabled) {
      if (name === "keychain" && !canUseKeychain()) throw new Error(keychainRefusal);
      await sessions.set(udid, name, enabled);
    },
  };
  const subscriptions = new Map<number, { destroy: () => void }>();
  let actionsInFlight = 0;
  // A ui request spawns simctl or ax just as an action does, so both draw on the same ceiling.
  const reserveAction = (id: unknown): boolean => {
    if (actionsInFlight >= MAX_ACTIONS_IN_FLIGHT_PER_SOCKET) {
      send({ id, error: "too many actions in flight on this connection" });
      return false;
    }
    actionsInFlight += 1;
    return true;
  };
  const ssePrefixes = opts.ssePrefixes ?? [];

  const send = (value: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
  };

  const offered = request.headers.get("sec-websocket-protocol") ?? undefined;
  let authed =
    acceptedTokenSubprotocol({ "sec-websocket-protocol": offered }, opts.execToken) !== null;
  if (!authed && offered?.includes(TOKEN_SUBPROTOCOL_PREFIX)) {
    ws.close();
    return;
  }

  const authTimer = setTimeout(() => {
    if (!authed) ws.close();
  }, AUTH_TIMEOUT_MS);
  authTimer.unref?.();
  if (authed) {
    clearTimeout(authTimer);
    send({ ready: true });
  }

  const subscribe = (sub: number, path: string) => {
    if (opts.singleDevicePolicy) {
      try {
        const url = new URL(path, "http://localhost");
        for (const device of url.searchParams.getAll("device"))
          opts.singleDevicePolicy.resolveTarget(device);
      } catch {
        send({ sub, end: true, error: "Subscription is outside this single-device session." });
        return;
      }
    }
    // Every other refusal answers; a silent one leaves the client's subscription pending forever.
    if (subscriptions.has(sub)) {
      send({ sub, end: true, error: "subscription id already in use on this connection" });
      return;
    }
    if (subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
      send({ sub, end: true, error: "too many subscriptions on this connection" });
      return;
    }
    // Only this middleware's own SSE routes, and only for an authed socket.
    const pathOnly = path.split("?")[0]!;
    if (!path.startsWith("/") || !ssePrefixes.some((p) => pathOnly === p)) {
      send({ sub, end: true, error: "path not allowed" });
      return;
    }
    if (!opts.onSseRequest) {
      send({ sub, end: true, error: "sse requests not supported" });
      return;
    }

    let active = true;
    let endSent = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const sendEnd = (error?: string) => {
      if (endSent) return;
      endSent = true;
      send(error ? { sub, end: true, error } : { sub, end: true });
    };
    const subscription = {
      destroy() {
        active = false;
        void reader?.cancel().catch(() => {});
      },
    };
    subscriptions.set(sub, subscription);

    void (async () => {
      try {
        const response = await opts.onSseRequest!(path, request);
        if (!active) {
          // `reader` was never taken, and cancelling the body is the only thing that tells the
          // route to tear down: a subrequest here has no socket whose close it could notice.
          void response?.body?.cancel().catch(() => {});
          return;
        }
        if (!response?.body) {
          sendEnd();
          return;
        }
        const textDecoder = new TextDecoder();
        reader = response.body.getReader();
        while (active) {
          const { done, value } = await reader.read();
          if (done) break;
          send({ sub, data: textDecoder.decode(value, { stream: true }) });
        }

        // Flush bytes held back mid-multibyte-sequence when the stream ends.
        if (active) {
          const tail = textDecoder.decode();
          if (tail) send({ sub, data: tail });
        }
      } catch {
        if (active) sendEnd();
        return;
      } finally {
        active = false;
        if (reader) {
          try {
            reader.releaseLock();
          } catch {}
        }
        if (subscriptions.get(sub) === subscription) {
          subscriptions.delete(sub);
          sendEnd();
        }
      }
    })();
  };

  ws.on("message", (data, isBinary) => {
    if (closed) return;
    if (isBinary) {
      if (!authed) return;
      const packet = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (packet[0] === BINARY_CAMERA_STOP && packet.length === 2 + BINARY_DEVICE_BYTES) {
        const udid = binaryCameraDevice(packet);
        if (udid) opts.onCameraStop?.(udid, cameraOwner);
        return;
      }
      const parsed = parseBinaryCameraFrame(packet);
      if (
        parsed &&
        opts.onCameraFrame?.(parsed.udid, parsed.frame, cameraOwner) === false &&
        !stoppedCameras.has(parsed.udid)
      ) {
        if (stoppedCameras.size === MAX_STOPPED_CAMERAS_PER_SOCKET) {
          ws.close();
          return;
        }
        stoppedCameras.add(parsed.udid);
        send({ cameraStopped: parsed.udid });
      }
      return;
    }
    let msg: ExecMessage;
    try {
      msg = JSON.parse(messageToString(data)) as ExecMessage;
    } catch {
      return;
    }
    if (!authed) {
      if (typeof msg.token === "string" && safeEqualString(msg.token, opts.execToken)) {
        authed = true;
        clearTimeout(authTimer);
        send({ ready: true });
      } else {
        ws.close();
      }
      return;
    }
    if (typeof msg.unsub === "number") {
      subscriptions.get(msg.unsub)?.destroy();
      subscriptions.delete(msg.unsub);
      return;
    }
    if (opts.unavailable) {
      send({
        ...(typeof msg.id === "number" ? { id: msg.id } : { sub: msg.sub, end: true }),
        error: "The Simulator session is being configured",
      });
      return;
    }
    if (typeof msg.sub === "number" && typeof msg.path === "string") {
      subscribe(msg.sub, msg.path);
      return;
    }
    if (
      msg.action === "screenshot.capture" &&
      msg.params !== null &&
      typeof msg.params === "object" &&
      (msg.params as { output?: unknown }).output === "binary"
    ) {
      const { id } = msg;
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > 0xffff_ffff) {
        send({ id, error: "Screenshot id must be an unsigned 32-bit integer" });
        return;
      }
      if (!opts.onScreenshotRequest) {
        send({ id, error: "screenshot requests not supported" });
        return;
      }
      if (!reserveAction(id)) return;
      const task = opts
        .onScreenshotRequest(msg.params ?? {}, request)
        .then(async (response) => {
          if (!response.ok) {
            const body = (await response.json()) as { error?: string };
            send({ id, error: body.error ?? "Screenshot failed" });
            return;
          }
          const image = Buffer.from(await response.arrayBuffer());
          if (ws.readyState !== ws.OPEN) return;
          const frame = Buffer.allocUnsafe(4 + image.length);
          frame.writeUInt32BE(id);
          image.copy(frame, 4);
          ws.send(frame);
          // A binary frame has no room for metadata. Send it next, before any other reply for this id.
          send({ id, screenshotMetadata: screenshotMetadataFromHeaders(response.headers) });
        })
        .catch(() => send({ id, error: "Screenshot failed" }))
        .finally(() => {
          actionsInFlight -= 1;
          opts.pendingActions?.delete(task);
        });
      opts.pendingActions?.add(task);
      return;
    }
    if (typeof msg.id === "number" && msg.ui !== undefined) {
      const { id } = msg;
      if (!opts.onUiRequest) {
        send({ id, error: "ui requests not supported" });
        return;
      }
      if (!reserveAction(id)) return;
      const task = opts
        .onUiRequest(msg.ui)
        .then((reply) => send({ id, ...reply }))
        .catch((e: unknown) => send({ id, error: e instanceof Error ? e.message : String(e) }))
        .finally(() => {
          actionsInFlight -= 1;
          opts.pendingActions?.delete(task);
        });
      opts.pendingActions?.add(task);
      return;
    }
    if (typeof msg.id !== "number") {
      return;
    }
    if (typeof msg.action !== "string") {
      // The client keeps a pending promise per id with no timeout, so an unanswered frame hangs it.
      send({ id: msg.id, error: "unsupported request" });
      return;
    }
    const { id, action } = msg;
    if (action.startsWith("capture.") && !isSameOriginRequest(upgradeAuthHeaders(request))) {
      send({ id, error: "Network capture is same-origin only." });
      return;
    }
    if (action.startsWith("keychain.") && !canUseKeychain()) {
      send({ id, error: keychainRefusal });
      return;
    }
    if (!reserveAction(id)) return;
    let params = msg.params as Record<string, unknown> | undefined;
    try {
      if (opts.singleDevicePolicy) params = opts.singleDevicePolicy.scopeAction(action, params);
    } catch (error) {
      actionsInFlight -= 1;
      send({ id, error: error instanceof Error ? error.message : "Invalid device" });
      return;
    }
    const task = resolveTarget(action, params)
      .then((target) => {
        params = target;
        return runAction(
          { ...msg, params },
          opts.serveSimBinPath ?? "serve-sim",
          opts.streamSettings,
          opts.deviceName,
          opts.prepareKeychain,
          capabilities,
          () => closed,
        );
      })
      .then((result) => {
        try {
          opts.onActionResult?.(action, params, result, closed ? null : cameraOwner);
          if (
            result.exitCode === 0 &&
            params?.source === "stream" &&
            typeof params.udid === "string" &&
            (action === "camera.inject" || action === "camera.switch")
          ) {
            stoppedCameras.delete(params.udid);
          }
        } catch (e) {
          console.error("serve-sim action result hook failed:", e);
        }
        send({ id, ...result });
      })
      .catch((e: unknown) => {
        if (!(e instanceof InvalidHostActionError)) {
          console.error(`serve-sim action ${action} failed:`, e);
        }
        send({ id, error: e instanceof InvalidHostActionError ? e.message : "action failed" });
      })
      .finally(() => {
        actionsInFlight -= 1;
        opts.pendingActions?.delete(task);
      });
    opts.pendingActions?.add(task);
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    opts.onCameraClose?.(cameraOwner);
    clearTimeout(authTimer);
    for (const sub of subscriptions.values()) sub.destroy();
    subscriptions.clear();
  };
  ws.on("error", () => {
    cleanup();
    ws.close();
  });
  ws.on("close", cleanup);
}

function isAllowedExecOrigin(
  origin: string,
  request: Request,
  corsOrigins: readonly string[],
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!isWebOrigin(parsed)) return false;
  if (parsed.host === requestHost(request)) return true;
  return corsOrigins.some((allowed) => originMatches(allowed, parsed));
}

/**
 * Websocket handler for `<basePath>/exec-ws`. Returns true when the request was
 * for the exec channel, false when the caller should close or route it.
 */
export function createExecWebSocketHandler(opts: ExecChannelOptions) {
  const cameraActions = new Map<string, Promise<void>>();
  const runAction: ExecRunAction = (
    msg,
    binPath,
    streamSettings,
    deviceName,
    prepareKeychain,
    capabilities,
    isCancelled,
  ) => {
    const { action, params } = msg;
    const udid = params && typeof params === "object" && "udid" in params ? params.udid : null;
    if (
      (action !== "camera.inject" &&
        action !== "camera.switch" &&
        action !== "camera.stopWebcam") ||
      typeof udid !== "string"
    ) {
      return runHostActionAsync(
        msg,
        binPath,
        streamSettings,
        deviceName,
        prepareKeychain,
        capabilities,
      );
    }
    const result = (cameraActions.get(udid) ?? Promise.resolve()).then(() => {
      // A closed socket cannot send frames. If its stream selection ran, the helper would refuse
      // the frames of the socket that holds the feed. Checked here, when the action reaches the
      // front of the queue. A queued stop still runs.
      const source = (params as { source?: unknown }).source;
      if (action !== "camera.stopWebcam" && source === "stream" && isCancelled?.()) {
        throw new InvalidHostActionError("connection closed before the camera action ran");
      }
      return runHostActionAsync(
        msg,
        binPath,
        streamSettings,
        deviceName,
        prepareKeychain,
        capabilities,
      );
    });
    const settled = result.then(
      () => {},
      () => {},
    );
    cameraActions.set(udid, settled);
    void settled.then(() => {
      if (cameraActions.get(udid) === settled) cameraActions.delete(udid);
    });
    return result;
  };
  // A name lookup runs simctl, so a later action by UDID could otherwise join a device's queue first.
  // Lookups run one at a time, in arrival order; each action joins its queue before the next lookup starts.
  let cameraAdmission: Promise<unknown> = Promise.resolve();
  const resolveTarget: typeof resolveCameraTarget = (action, params) => {
    if (!QUEUED_CAMERA_ACTIONS.has(action) || typeof params?.udid !== "string") {
      return Promise.resolve(params);
    }
    const target = cameraAdmission.then(() => resolveCameraTarget(action, params));
    // The caller queues the action as `target` settles; the next lookup starts a microtask later.
    cameraAdmission = target.catch(() => {});
    return target;
  };
  return function handleWebSocket(request: Request, websocket: UpgradeHandlerWebSocket): boolean {
    const url = new URL(request.url);
    if (url.pathname !== opts.path && url.pathname !== `${opts.path}/`) return false;

    // Browsers always send Origin on upgrades, so this keeps another site's page off the channel.
    const origin = request.headers.get("origin");
    if (origin && !isAllowedExecOrigin(origin, request, opts.corsOrigins ?? [])) {
      websocket.close();
      return true;
    }

    wireExecSocket(websocket, request, opts, runAction, resolveTarget);
    return true;
  };
}
