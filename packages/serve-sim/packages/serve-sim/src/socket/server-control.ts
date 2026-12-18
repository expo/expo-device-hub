import { debugCamera } from "../debug";
import {
  MAX_CAMERA_WS_FRAME_BYTES,
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
  messageToString,
  requestHost,
  type SseRequestHandler,
} from "./control-utils";
import { isWebOrigin, originMatches } from "../middleware-utils";
import type { UpgradeHandlerWebSocket } from "./types";
import type { StreamSettings } from "../stream-settings";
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
//
// Binary microphone audio: opcode 3, one-byte UDID length, UTF-8 UDID, uint32 BE sampleRate,
// mono SInt16 LE PCM payload. Opcode 4 uses the opcode + UDID header without a payload to stop
// this socket’s mic feed. Ownership loss replies once per device with `{ micStopped: udid }`.

const AUTH_TIMEOUT_MS = 10_000;
// A shareable link must not spawn unbounded work: a subscription holds a stream or watcher and an
// action spawns a process, so both are capped per socket.
const MAX_SUBSCRIPTIONS_PER_SOCKET = 16;
const MAX_ACTIONS_IN_FLIGHT_PER_SOCKET = 8;

const MAX_STOPPED_CAMERAS_PER_SOCKET = 64;
const MAX_STOPPED_MICS_PER_SOCKET = 64;
const BINARY_CAMERA_FRAME = 1;
const BINARY_CAMERA_STOP = 2;
const BINARY_MIC_AUDIO = 3;
const BINARY_MIC_STOP = 4;
const BINARY_DEVICE_BYTES = 36;
const BINARY_MIC_HEADER_BYTES = 2 + BINARY_DEVICE_BYTES + 4;

export interface BinaryCameraFrame {
  udid: string;
  frame: Buffer;
}

export interface BinaryMicAudio {
  udid: string;
  sampleRate: number;
  pcm: Buffer;
}

const ASCII_UDID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function binaryDevice(data: Buffer): string | null {
  if (data.length < 2 + BINARY_DEVICE_BYTES || data[1] !== BINARY_DEVICE_BYTES) return null;
  const udid = data.toString("utf8", 2, 2 + BINARY_DEVICE_BYTES);
  // Claims use the uppercase UDID that camera actions resolve to.
  return ASCII_UDID.test(udid) ? udid.toUpperCase() : null;
}

const QUEUED_CAMERA_ACTIONS = new Set([
  "camera.enable",
  "camera.inject",
  "camera.switch",
  "camera.disable",
  "camera.stopWebcam",
]);
const QUEUED_MIC_ACTIONS = new Set(["mic.enable", "mic.switch", "mic.play", "mic.disable"]);
const STATUS_DEVICE_ACTIONS = new Set(["camera.status", "mic.status"]);

/**
 * Resolves a camera or mic action's device name or UDID to the canonical UDID. The feed claim,
 * the binary packet header, the helper socket path, and the action queue all key on that spelling.
 */
async function resolveStreamTarget(
  action: string,
  params: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (
    (!QUEUED_CAMERA_ACTIONS.has(action) &&
      !QUEUED_MIC_ACTIONS.has(action) &&
      !STATUS_DEVICE_ACTIONS.has(action)) ||
    typeof params?.udid !== "string"
  ) {
    return params;
  }
  const device = await import("../device");
  try {
    // Disabling a camera or mic stops a host helper and cleans up launch state even after the
    // simulator shuts down, and status reads also work for shut-down devices, so they resolve by
    // name without requiring a booted simulator. A shut-down simulator can have the name "Booted":
    // without the literal-name option, that name gives the one running simulator instead.
    // @ref LLP 0026#ios-browser-microphone-transport — rule 7: `mic.disable` takes "Booted" as a device name first
    // @ref LLP 0003#camera-actions — camera.disable and status actions resolve shut-down devices and take "Booted" literally
    const udid =
      action === "mic.disable" || action === "camera.disable" || STATUS_DEVICE_ACTIONS.has(action)
        ? await device.resolveDeviceAsync(params.udid, { preferLiteralBootedName: true })
        : await device.resolveBootedDeviceAsync(params.udid);
    // Mic and status actions that named the UDID in another case keep the client's spelling: their
    // reply gives it back, and every key of the mic/camera paths (queue, claim, stop, helper files)
    // is normalized to upper case. A device name becomes the UDID that it gave.
    // @ref LLP 0026#ios-cli-host-actions-and-status — rule 5: a reply keeps the client's spelling of the UDID
    if (
      (QUEUED_MIC_ACTIONS.has(action) || STATUS_DEVICE_ACTIONS.has(action)) &&
      ASCII_UDID.test(params.udid) &&
      udid.toUpperCase() === params.udid.toUpperCase()
    ) {
      return params;
    }
    return { ...params, udid };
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
  const udid = binaryDevice(data);
  return udid ? { udid, frame: data.subarray(frameStart) } : null;
}

export function parseBinaryMicAudio(data: Buffer): BinaryMicAudio | null {
  if (data[0] !== BINARY_MIC_AUDIO) return null;
  if (data.length <= BINARY_MIC_HEADER_BYTES) return null;
  const pcmLength = data.length - BINARY_MIC_HEADER_BYTES;
  if (pcmLength > MAX_MIC_PCM_BYTES || pcmLength % 2 !== 0) return null;
  const udid = binaryDevice(data);
  if (!udid) return null;
  const sampleRate = data.readUInt32BE(2 + BINARY_DEVICE_BYTES);
  if (sampleRate < MIN_MIC_SAMPLE_RATE || sampleRate > MAX_MIC_SAMPLE_RATE) return null;
  return { udid, sampleRate, pcm: data.subarray(BINARY_MIC_HEADER_BYTES) };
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
  /** False means ownership was lost; temporary delivery drops still return true. */
  onMicAudio?: (udid: string, sampleRate: number, pcm: Buffer, owner: symbol) => boolean;
  /** May run again after an in-flight action finishes; releasing ownership must be idempotent. */
  onMicClose?: (owner: symbol) => void;
  onMicStop?: (udid: string, owner: symbol) => void;
  /** Routes an authenticated subscription back through the owning middleware. */
  onSseRequest?: SseRequestHandler;
  serveSimBinPath?: string;
  singleDevicePolicy?: import("../single-device").SingleDevicePolicy;
  unavailableReason?: string;
  pendingActions?: Set<Promise<unknown>>;
  deviceName?: (udid: string) => string | undefined;
  /** Trusted initial settings from the owning middleware, never from action parameters. */
  streamSettings?: StreamSettings;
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
  resolveTarget: typeof resolveStreamTarget,
): void {
  let closed = false;
  const socketOwner = Symbol("exec socket");
  const stoppedCameras = new Set<string>();
  const stoppedMics = new Set<string>();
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
        const udid = binaryDevice(packet);
        if (udid) opts.onCameraStop?.(udid, socketOwner);
        return;
      }
      if (packet[0] === BINARY_MIC_STOP && packet.length === 2 + BINARY_DEVICE_BYTES) {
        const udid = binaryDevice(packet);
        if (udid) opts.onMicStop?.(udid, socketOwner);
        return;
      }
      if (packet[0] === BINARY_MIC_AUDIO) {
        const parsed = parseBinaryMicAudio(packet);
        if (
          parsed &&
          opts.onMicAudio?.(parsed.udid, parsed.sampleRate, parsed.pcm, socketOwner) === false
        ) {
          const micKey = parsed.udid.toUpperCase();
          if (!stoppedMics.has(micKey)) {
            if (stoppedMics.size === MAX_STOPPED_MICS_PER_SOCKET) {
              ws.close();
              return;
            }
            stoppedMics.add(micKey);
            send({ micStopped: parsed.udid });
          }
        }
        return;
      }
      const parsed = parseBinaryCameraFrame(packet);
      if (!parsed) {
        debugCamera(
          "exec-ws ignored malformed binary packet (opcode=%d bytes=%d)",
          packet[0] ?? -1,
          packet.length,
        );
        return;
      }
      if (
        opts.onCameraFrame?.(parsed.udid, parsed.frame, socketOwner) === false &&
        !stoppedCameras.has(parsed.udid)
      ) {
        if (stoppedCameras.size === MAX_STOPPED_CAMERAS_PER_SOCKET) {
          debugCamera(
            "exec-ws closing socket after %d stopped-camera rejections",
            MAX_STOPPED_CAMERAS_PER_SOCKET,
          );
          ws.close();
          return;
        }
        debugCamera("exec-ws notifying client cameraStopped for %s", parsed.udid);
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
    const unavailable = opts.unavailableReason;
    if (unavailable) {
      if (typeof msg.id === "number") send({ id: msg.id, error: unavailable });
      else if (typeof msg.sub === "number") send({ sub: msg.sub, end: true, error: unavailable });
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
    if (!reserveAction(id)) return;
    let params = msg.params as Record<string, unknown> | undefined;
    const requestedUdid = typeof params?.udid === "string" ? params.udid : undefined;
    try {
      if (opts.singleDevicePolicy) params = opts.singleDevicePolicy.scopeAction(action, params);
    } catch (error) {
      actionsInFlight -= 1;
      send({ id, error: error instanceof Error ? error.message : "Invalid device" });
      return;
    }
    if (
      requestedUdid !== undefined &&
      ASCII_UDID.test(requestedUdid) &&
      (QUEUED_MIC_ACTIONS.has(action) || STATUS_DEVICE_ACTIONS.has(action)) &&
      typeof params?.udid === "string" &&
      params.udid.toUpperCase() === requestedUdid.toUpperCase()
    ) {
      params = { ...params, udid: requestedUdid };
    }
    const task = resolveTarget(action, params)
      .then((target) => {
        params = target;
        return runAction(
          { ...msg, params },
          opts.serveSimBinPath ?? "serve-sim",
          opts.streamSettings,
          opts.deviceName,
          () => closed,
        );
      })
      .then((result) => {
        try {
          // The hook gets the object that `runHostActionAsync` returned, and the client gets a
          // copy of its fields: serve-sim reads the token of a mic stream selection by the object.
          // @ref LLP 0026#ios-cli-host-actions-and-status — rule 7: the token of a stream selection stays in serve-sim
          opts.onActionResult?.(action, params, result, closed ? null : socketOwner);
          if (
            result.exitCode === 0 &&
            params?.source === "stream" &&
            typeof params.udid === "string"
          ) {
            if (
              action === "camera.enable" ||
              action === "camera.inject" ||
              action === "camera.switch"
            ) {
              stoppedCameras.delete(params.udid.toUpperCase());
            } else if (action === "mic.enable" || action === "mic.switch") {
              stoppedMics.delete(params.udid.toUpperCase());
            }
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
    try {
      opts.onCameraClose?.(socketOwner);
    } catch (e) {
      console.error("serve-sim camera close hook failed:", e);
    }
    try {
      opts.onMicClose?.(socketOwner);
    } catch (e) {
      console.error("serve-sim mic close hook failed:", e);
    }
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

// The mic queue and the mic name lookups are for the whole process, not for one handler. The
// claims in `capabilities/mic/frames.ts` are for the whole process too, because a device has one
// mic helper. With a queue for each handler, two mounted middlewares could select the stream of
// one device at the same time and apply their results in the other order: the claim then had the
// token of the older selection, and the helper refused its audio.
// @ref LLP 0026#ios-browser-microphone-transport — rule 5: one mic action at a time for a device
const micActions = new Map<string, Promise<void>>();
let micAdmission: Promise<unknown> = Promise.resolve();

/**
 * Websocket handler for `<basePath>/exec-ws`. Returns true when the request was
 * for the exec channel, false when the caller should close or route it.
 */
export function createExecWebSocketHandler(opts: ExecChannelOptions) {
  const cameraActions = new Map<string, Promise<void>>();
  const serializeDeviceAction = (
    queue: Map<string, Promise<void>>,
    key: string,
    execute: () => ReturnType<typeof runHostActionAsync>,
  ): ReturnType<typeof runHostActionAsync> => {
    const result = (queue.get(key) ?? Promise.resolve()).then(() => {
      // Shutdown can begin while a camera or mic action waits behind another action.
      const unavailable = opts.unavailableReason;
      if (unavailable) throw new InvalidHostActionError(unavailable);
      return execute();
    });
    const settled = result.then(
      () => {},
      () => {},
    );
    queue.set(key, settled);
    void settled.then(() => {
      if (queue.get(key) === settled) queue.delete(key);
    });
    return result;
  };
  const runAction: ExecRunAction = (msg, binPath, streamSettings, deviceName, isCancelled) => {
    const { action, params } = msg;
    const udid = params && typeof params === "object" && "udid" in params ? params.udid : null;
    if (typeof udid === "string") {
      if (typeof action === "string" && QUEUED_CAMERA_ACTIONS.has(action)) {
        return serializeDeviceAction(cameraActions, udid.toUpperCase(), () => {
          // A closed socket cannot send frames. If its stream selection ran, the helper would refuse
          // the frames of the socket that holds the feed. Checked here, when the action reaches the
          // front of the queue. A queued stop still runs.
          const source = (params as { source?: unknown }).source;
          if (
            action !== "camera.stopWebcam" &&
            action !== "camera.disable" &&
            source === "stream" &&
            isCancelled?.()
          ) {
            throw new InvalidHostActionError("connection closed before the camera action ran");
          }
          return runHostActionAsync(msg, binPath, streamSettings, deviceName);
        });
      }
      if (typeof action === "string" && QUEUED_MIC_ACTIONS.has(action)) {
        return serializeDeviceAction(micActions, udid.toUpperCase(), () => {
          const source = (params as { source?: unknown }).source;
          if (action !== "mic.disable" && source === "stream" && isCancelled?.()) {
            throw new InvalidHostActionError("connection closed before the mic action ran");
          }
          return runHostActionAsync(msg, binPath, streamSettings, deviceName);
        });
      }
    }
    return runHostActionAsync(msg, binPath, streamSettings, deviceName);
  };
  // A name lookup runs simctl, so a later action by UDID could otherwise join a device's queue first.
  // Lookups run one at a time, in arrival order; each action joins its queue before the next lookup starts.
  let cameraAdmission: Promise<unknown> = Promise.resolve();
  const resolveTarget: typeof resolveStreamTarget = (action, params) => {
    if (typeof params?.udid !== "string") return Promise.resolve(params);
    if (QUEUED_CAMERA_ACTIONS.has(action)) {
      const target = cameraAdmission.then(() => resolveStreamTarget(action, params));
      cameraAdmission = target.catch(() => {});
      return target;
    }
    if (QUEUED_MIC_ACTIONS.has(action)) {
      const target = micAdmission.then(() => resolveStreamTarget(action, params));
      micAdmission = target.catch(() => {});
      return target;
    }
    if (STATUS_DEVICE_ACTIONS.has(action)) {
      return resolveStreamTarget(action, params);
    }
    return Promise.resolve(params);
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
