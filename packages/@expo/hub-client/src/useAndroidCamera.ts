import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { deviceApiUrl } from "./android-api-url";
import {
  type AndroidCameraState,
  androidCameraErrorMessage,
  androidCameraImagePath,
  applyCameraRead,
  CAMERA_FACINGS,
  NO_ANDROID_CAMERA,
  parseAndroidCameraStatus,
  staleCameraFacings,
} from "./android-camera";
import {
  AndroidCameraChannel,
  type AndroidCameraChannelClose,
  androidCameraErrorCodeMessage,
  type CameraSocketConstructor,
} from "./android-camera-socket";
import {
  BROWSER_CAMERA_NOT_CONNECTED,
  SERVE_EMU_TOO_OLD,
  type BrowserCameraEnvironment,
  type BrowserCameraSession,
  startBrowserCameraSession,
} from "./browser-camera";
import { NO_PENDING_CAMERA_WRITES } from "./device-camera";
import { KeyedWriteTracker } from "./keyed-write-tracker";
import { sessionTokenFetch, type SessionToken, withSessionTokenQuery } from "./session-token";
import {
  type DeviceBrowserCameraState,
  type DeviceCameraFacing,
  type DeviceCameraSourceSpec,
} from "./types";

const CAMERA_POLL_MS = 3000;
const SOCKET_RETRY_MIN_MS = 1000;
const SOCKET_RETRY_MAX_MS = 30_000;
const PERMANENT_ATTACH_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "forbidden-origin",
  "not-emulator",
]);

function isPermanentAttachRefusal(close: AndroidCameraChannelClose): boolean {
  if (close.attached || close.code !== 1008) return false;
  return close.refusal === null || PERMANENT_ATTACH_REFUSAL_CODES.has(close.refusal.code);
}

function payloadErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const code = (payload as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

interface HandoverMark {
  session: BrowserCameraSession;
  token: number;
}

interface UseAndroidCameraOptions {
  active: boolean;
  baseUrl: string | null;
  device: string | null;
  /** Identity of the current connection. A change invalidates in-flight reads and writes. */
  scope: string;
  scopeRef: RefObject<string>;
  /** A gated backend's session token (see `./session-token`). */
  token?: SessionToken;
  /** Tests only: the socket and browser parts. */
  WebSocket?: CameraSocketConstructor;
  browserEnvironment?: Partial<BrowserCameraEnvironment>;
}

// The preview renders these in an <img>, which cannot set a header.
function cameraImageUrl(baseUrl: string, device: string | null, token: SessionToken) {
  return (facing: DeviceCameraFacing, digest: string | null) =>
    withSessionTokenQuery(
      deviceApiUrl(baseUrl, androidCameraImagePath(facing, digest), device),
      token,
    );
}

function codedErrorMessage(status: number, payload: unknown): string {
  const fallback = androidCameraErrorMessage(status, payload);
  const code =
    payload && typeof payload === "object" ? (payload as { code?: unknown }).code : undefined;
  return typeof code === "string" ? androidCameraErrorCodeMessage(code, fallback) : fallback;
}

/**
 * Emulator camera feeds: still images over HTTP, and the live sources over `/ws/camera`.
 *
 * The camera socket opens only while the emulator's cameras are in `environment` mode. While it
 * is attached, its `camera-status` messages replace the HTTP poll. When it closes, the poll
 * takes over again and the socket reconnects with a backoff.
 */
export function useAndroidCamera({
  active,
  baseUrl,
  device,
  scope,
  scopeRef,
  token = null,
  WebSocket: SocketConstructor,
  browserEnvironment,
}: UseAndroidCameraOptions) {
  const sessionFetch = useMemo(() => sessionTokenFetch(token), [token]);
  // Tagged with its scope, so the render after a device change already shows no camera. Else the
  // old device's `environment` mode would open a socket to the new device for one render.
  const [cameraSnapshot, setCameraSnapshot] = useState({ scope, state: NO_ANDROID_CAMERA });
  const camera = cameraSnapshot.scope === scope ? cameraSnapshot.state : NO_ANDROID_CAMERA;
  /** Updates the camera state of `forScope`. An update for a scope that is gone does nothing. */
  const setCamera = useCallback(
    (forScope: string, update: (current: AndroidCameraState) => AndroidCameraState) => {
      if (scopeRef.current !== forScope) return;
      setCameraSnapshot((current) => ({
        scope: forScope,
        state: update(current.scope === forScope ? current.state : NO_ANDROID_CAMERA),
      }));
    },
    [scopeRef],
  );
  const [cameraPending, setCameraPending] =
    useState<ReadonlySet<DeviceCameraFacing>>(NO_PENDING_CAMERA_WRITES);
  // Tagged with scope so switching devices never bleeds the previous device's state or error for 1 render.
  const [cameraErrorSnapshot, setCameraErrorSnapshot] = useState<{
    scope: string;
    value: string | null;
  }>({ scope, value: null });
  const cameraError = cameraErrorSnapshot.scope === scope ? cameraErrorSnapshot.value : null;
  const setCameraError = useCallback(
    (forScope: string, value: string | null) => {
      if (scopeRef.current !== forScope) return;
      setCameraErrorSnapshot({ scope: forScope, value });
    },
    [scopeRef],
  );
  const [browserCameraSnapshot, setBrowserCameraSnapshot] = useState<{
    scope: string;
    state: DeviceBrowserCameraState;
  }>({ scope, state: "idle" });
  const browserCameraState =
    browserCameraSnapshot.scope === scope ? browserCameraSnapshot.state : "idle";
  const setBrowserCameraState = useCallback(
    (forScope: string, state: DeviceBrowserCameraState) => {
      if (scopeRef.current !== forScope) return;
      setBrowserCameraSnapshot({ scope: forScope, state });
    },
    [scopeRef],
  );
  const writeTrackerRef = useRef(new KeyedWriteTracker<DeviceCameraFacing>());
  // Bumped as a write starts, so a poll that spans an entire write still holds its facing.
  const writeVersionsRef = useRef<Record<DeviceCameraFacing, number>>({ back: 0, front: 0 });
  const cameraRef = useRef<AndroidCameraState>(NO_ANDROID_CAMERA);
  cameraRef.current = camera;
  const channelRef = useRef<AndroidCameraChannel | null>(null);
  const sessionRef = useRef<BrowserCameraSession | null>(null);
  /**
   * The session that this page's own source change replaces, keyed by per-request tokens so an
   * earlier failed change never clears the handover of a newer in-flight change.
   */
  const handoverRef = useRef<{ session: BrowserCameraSession; tokens: Set<number> } | null>(null);
  const handoverTokenRef = useRef(0);
  /** Monotonic count of attached socket `camera-status` frames so older HTTP replies never clobber them. */
  const socketStatusSeqRef = useRef(0);
  /** Only the latest source change applies its answer. */
  const sourceRequestRef = useRef(0);

  const liveCapable = camera.supported && camera.status?.mode === "environment";

  /**
   * Prepares an active browser session for this page's own source change. If `start` has not yet
   * gone on the wire, cancels the session locally so a late permission grant cannot hijack the
   * new source. Once `start` is on the wire (or the session owns the feed), leaves it alive with
   * a handover token so the HTTP source change evicts it cleanly without racing a WS `stop`.
   */
  const prepareHandover = useCallback((): HandoverMark | null => {
    const session = sessionRef.current;
    if (!session) return null;
    if (session.cancelIfPending()) return null;
    const token = ++handoverTokenRef.current;
    if (handoverRef.current && handoverRef.current.session === session) {
      handoverRef.current.tokens.add(token);
    } else {
      handoverRef.current = { session, tokens: new Set([token]) };
    }
    return { session, token };
  }, []);

  /** Releases one request's handover token when the backend refused the change without evicting the feed. */
  const unmarkHandover = useCallback((mark: HandoverMark | null) => {
    if (!mark) return;
    if (handoverRef.current && handoverRef.current.session === mark.session) {
      handoverRef.current.tokens.delete(mark.token);
      if (handoverRef.current.tokens.size === 0) handoverRef.current = null;
    }
  }, []);

  const writeCameraImage = useCallback(
    (facing: DeviceCameraFacing, init: RequestInit) => {
      if (!baseUrl) return;
      const tracker = writeTrackerRef.current;
      const request = tracker.start(facing);
      if (!request) return;
      writeVersionsRef.current[facing]++;
      const imageUrl = cameraImageUrl(baseUrl, device, token);
      const statusUrl = deviceApiUrl(baseUrl, "/api/camera", device);
      const sharedImage = cameraRef.current.status?.mode === "environment";
      const seqBefore = socketStatusSeqRef.current;

      // A write response is authoritative for its own facing only. Another facing
      // may already hold a later write, so the response never replaces it. In `environment`
      // mode both facings show the one stored image, so they update or hold together.
      const applyStatus = (payload: unknown) => {
        if (channelRef.current?.attached && socketStatusSeqRef.current !== seqBefore) return;
        const heldFacings = sharedImage
          ? CAMERA_FACINGS.some((other) => other !== facing && tracker.pending.has(other))
            ? new Set(CAMERA_FACINGS)
            : NO_PENDING_CAMERA_WRITES
          : new Set(CAMERA_FACINGS.filter((other) => other !== facing));
        setCamera(scope, (current) =>
          applyCameraRead(current, parseAndroidCameraStatus(payload, imageUrl), heldFacings),
        );
      };

      // In `environment` mode a new image replaces this page's live feed, so the backend's
      // `camera-stopped` for it is expected. Clearing the image does not change a live source.
      const replaced = sharedImage && init.method === "POST" ? prepareHandover() : null;
      setCameraError(scope, null);
      setCameraPending(tracker.pending);

      void sessionFetch(deviceApiUrl(baseUrl, androidCameraImagePath(facing, null), device), init)
        .then(async (response) => {
          const payload: unknown = await response.json().catch(() => null);
          if (!response.ok && payloadErrorCode(payload) !== "reload-failed") {
            unmarkHandover(replaced);
          }
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          if (response.ok) {
            applyStatus(payload);
            return;
          }
          setCameraError(scope, codedErrorMessage(response.status, payload));
          const refreshed: unknown = await sessionFetch(statusUrl, { cache: "no-store" })
            .then((refresh) => (refresh.ok ? refresh.json() : null))
            .catch(() => null);
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          applyStatus(refreshed);
        })
        .catch(() => {
          unmarkHandover(replaced);
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          setCameraError(scope, "Camera update failed");
        })
        .finally(() => {
          if (tracker.finish(request)) setCameraPending(tracker.pending);
        });
    },
    [
      baseUrl,
      device,
      prepareHandover,
      scope,
      scopeRef,
      sessionFetch,
      setCamera,
      setCameraError,
      token,
      unmarkHandover,
    ],
  );

  const setCameraImage = useCallback(
    (facing: DeviceCameraFacing, png: Blob) =>
      writeCameraImage(facing, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: png,
      }),
    [writeCameraImage],
  );

  const clearCameraImage = useCallback(
    (facing: DeviceCameraFacing) => writeCameraImage(facing, { method: "DELETE" }),
    [writeCameraImage],
  );

  const stopBrowserCamera = useCallback(() => {
    setCameraError(scope, null);
    sessionRef.current?.stop();
  }, [scope, setCameraError]);

  const startBrowserCamera = useCallback(() => {
    if (!active || !baseUrl || sessionRef.current) return;
    const { status, supported, olderServer } = cameraRef.current;
    if (status && (!supported || status.mode !== "environment" || !status.liveSupported)) {
      setCameraError(
        scope,
        !supported
          ? androidCameraErrorCodeMessage("not-emulator", "")
          : olderServer
            ? SERVE_EMU_TOO_OLD
            : androidCameraErrorCodeMessage(
                status.emulatorRestartRequired ? "emulator-restart-required" : "live-unsupported",
                "",
              ),
      );
      return;
    }
    const channel = channelRef.current;
    if (!channel || channel.closed) {
      setCameraError(scope, BROWSER_CAMERA_NOT_CONNECTED);
      return;
    }
    const forScope = scope;
    setCameraError(forScope, null);
    setBrowserCameraState(forScope, "requesting");
    const session = startBrowserCameraSession({
      channel,
      environment: browserEnvironment,
      onState: (state) => {
        if (sessionRef.current === session) setBrowserCameraState(forScope, state);
      },
      onError: (message) => {
        if (sessionRef.current === session) setCameraError(forScope, message);
      },
      onEnd: ({ reason, error }) => {
        const handover =
          handoverRef.current?.session === session && handoverRef.current.tokens.size > 0;
        if (handoverRef.current?.session === session) handoverRef.current = null;
        if (sessionRef.current !== session) return;
        sessionRef.current = null;
        setBrowserCameraState(forScope, "idle");
        // This page's own source change took the feed. That is not an error.
        if (handover && (reason === "replaced" || reason === "stopped")) return;
        if (error) setCameraError(forScope, error);
      },
    });
    sessionRef.current = session;
  }, [active, baseUrl, browserEnvironment, scope, setBrowserCameraState, setCameraError]);

  /**
   * Shows another source. It uses `PUT /api/camera/source` and not `select-source`, so each
   * request gets its own answer, also while the camera socket is closed.
   *
   * This page's own feed runs on until the backend accepts the change. Then the backend sends
   * the feed's `camera-stopped` before it reloads, and drops frames that come after it, so no
   * frame replaces the new source and no `stop` puts the placeholder in between. A refused change
   * leaves the feed running, so no request can leave this socket the owner with no frames.
   * @ref LLP 0008#reload-queue — the backend evicts the old owner when it accepts the change
   */
  const setCameraSource = useCallback(
    (source: DeviceCameraSourceSpec) => {
      if (!active || !baseUrl) return;
      const { status, supported, olderServer } = cameraRef.current;
      if (status && (!supported || olderServer)) {
        setCameraError(
          scope,
          !supported ? androidCameraErrorCodeMessage("not-emulator", "") : SERVE_EMU_TOO_OLD,
        );
        return;
      }
      const request = ++sourceRequestRef.current;
      const seqBefore = socketStatusSeqRef.current;
      const replaced = prepareHandover();
      setCameraError(scope, null);
      const imageUrl = cameraImageUrl(baseUrl, device, token);
      const current = () => scopeRef.current === scope && sourceRequestRef.current === request;
      void sessionFetch(deviceApiUrl(baseUrl, "/api/camera/source", device), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(source),
      })
        .then(async (response) => {
          const payload: unknown = await response.json().catch(() => null);
          // @ref LLP 0008#reload-queue — on reload-failed the previous browser owner stays evicted
          if (!response.ok && payloadErrorCode(payload) !== "reload-failed") {
            unmarkHandover(replaced);
          }
          if (!current()) return;
          if (!response.ok) {
            setCameraError(scope, codedErrorMessage(response.status, payload));
            return;
          }
          if (channelRef.current?.attached && socketStatusSeqRef.current !== seqBefore) return;
          const read = parseAndroidCameraStatus(payload, imageUrl);
          setCamera(scope, (state) => {
            const pending = writeTrackerRef.current.pending;
            const heldFacings =
              (state.status?.mode === "environment" || read?.status.mode === "environment") &&
              pending.size > 0
                ? new Set(CAMERA_FACINGS)
                : pending;
            return applyCameraRead(state, read, heldFacings);
          });
        })
        .catch(() => {
          unmarkHandover(replaced);
          if (!current()) return;
          setCameraError(scope, "Camera update failed");
        });
    },
    [
      active,
      baseUrl,
      device,
      prepareHandover,
      scope,
      scopeRef,
      sessionFetch,
      setCamera,
      setCameraError,
      token,
      unmarkHandover,
    ],
  );

  // HTTP status: the first read, and the fallback while no camera socket is attached.
  useEffect(() => {
    const tracker = writeTrackerRef.current;
    tracker.reset();
    for (const facing of CAMERA_FACINGS) writeVersionsRef.current[facing]++;
    setCameraPending(NO_PENDING_CAMERA_WRITES);
    setCameraSnapshot({ scope, state: NO_ANDROID_CAMERA });
    setCameraErrorSnapshot({ scope, value: null });
    handoverRef.current = null;
    if (!active || !baseUrl) {
      return;
    }

    let cancelled = false;
    let polling = false;
    let controller: AbortController | null = null;
    const imageUrl = cameraImageUrl(baseUrl, device, token);
    const url = deviceApiUrl(baseUrl, "/api/camera", device);

    const poll = async () => {
      if (cancelled || polling || channelRef.current?.attached) return;
      polling = true;
      const pendingAtStart = tracker.pending;
      const versionsAtStart = { ...writeVersionsRef.current };
      const next = new AbortController();
      controller = next;
      try {
        const response = await sessionFetch(url, { cache: "no-store", signal: next.signal });
        const read = response.ok ? parseAndroidCameraStatus(await response.json(), imageUrl) : null;
        // A socket that attached while the read was in flight has fresher status.
        if (cancelled || scopeRef.current !== scope || channelRef.current?.attached) return;
        const heldFacings = staleCameraFacings(
          pendingAtStart,
          tracker.pending,
          versionsAtStart,
          writeVersionsRef.current,
        );
        setCamera(scope, (current) => applyCameraRead(current, read, heldFacings));
      } catch {
      } finally {
        polling = false;
      }
    };

    void poll();
    const timer = setInterval(() => void poll(), CAMERA_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      controller?.abort();
      tracker.reset();
    };
  }, [active, baseUrl, device, scope, scopeRef, sessionFetch, setCamera, token]);

  // The camera socket: live status, and the channel that a browser feed uses.
  useEffect(() => {
    if (!active || !baseUrl || !liveCapable) return;
    let disposed = false;
    let retryMs = SOCKET_RETRY_MIN_MS;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const imageUrl = cameraImageUrl(baseUrl, device, token);

    const connect = () => {
      retryTimer = null;
      if (disposed) return;
      let channel: AndroidCameraChannel;
      try {
        channel = new AndroidCameraChannel({
          baseUrl,
          device,
          token,
          imageUrl,
          WebSocket: SocketConstructor,
        });
      } catch {
        scheduleRetry();
        return;
      }
      channelRef.current = channel;
      channel.subscribe({
        status: (read, owner) => {
          if (disposed || scopeRef.current !== scope) return;
          socketStatusSeqRef.current++;
          retryMs = SOCKET_RETRY_MIN_MS;
          setCamera(scope, (current) => {
            const heldFacings =
              current.status?.mode === "environment" || read.status.mode === "environment"
                ? NO_PENDING_CAMERA_WRITES
                : writeTrackerRef.current.pending;
            return applyCameraRead(current, read, heldFacings);
          });
          // A `start` that answered after its session ended leaves a feed with no frames. A
          // session that this page's source change replaces runs until its `camera-stopped`, and
          // the backend sends that before the `camera-status` with `owner: false`. So an owner
          // status with no session (and no stop already awaiting release) is never part of a
          // source change.
          if (owner && !sessionRef.current && !channel.awaitingStopRelease) channel.stop();
        },
        closed: (close) => {
          if (channelRef.current === channel) channelRef.current = null;
          if (!disposed && !isPermanentAttachRefusal(close)) scheduleRetry();
        },
      });
    };
    const scheduleRetry = () => {
      if (disposed || retryTimer) return;
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, SOCKET_RETRY_MAX_MS);
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      const session = sessionRef.current;
      sessionRef.current = null;
      session?.stop();
      setBrowserCameraSnapshot((current) =>
        current.scope === scope ? { scope, state: "idle" } : current,
      );
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [active, baseUrl, device, liveCapable, scope, scopeRef, setCamera, token, SocketConstructor]);

  return {
    camera: camera.status,
    cameraSupported: camera.supported,
    cameraPending,
    cameraError,
    setCameraImage,
    clearCameraImage,
    browserCameraState,
    startBrowserCamera,
    stopBrowserCamera,
    setCameraSource,
  };
}
