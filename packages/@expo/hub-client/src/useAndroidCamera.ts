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
  type ScreenSize,
} from "./types";

const CAMERA_POLL_MS = 3000;
const SOCKET_RETRY_MIN_MS = 1000;
const SOCKET_RETRY_MAX_MS = 30_000;
/**
 * How long a session that this page's accepted source change superseded may own the feed before
 * the page takes the feed back. The backend sends `camera-stopped` before it answers the change,
 * so in the usual order it comes well inside this time.
 */
const HANDOVER_SETTLE_MS = 2000;
/** Socket errors that answer a live frame, not a `select-source`. */
const FRAME_ERROR_CODES: ReadonlySet<string> = new Set(["bad-frame", "not-owner"]);
const CAMERA_SOCKET_UNAUTHORIZED = "This page is not authorized to control the device camera.";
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
  /** The session had sent `start` but did not own the feed yet, so the change can reach the backend first. */
  unowned: boolean;
}

/** The session that this page's own source changes replace. */
interface Handover {
  session: BrowserCameraSession;
  /**
   * One token for each request that has not failed (or failed with `reload-failed`, which still
   * evicts the feed), so an earlier failure never clears a newer request.
   */
  tokens: Set<number>;
  /** The tokens of the requests that have no answer yet. */
  inFlight: Set<number>;
  /**
   * The newest request that succeeded, or that failed with `reload-failed` while the session owned
   * the feed. `restore` is its source when it succeeded and went out while the session did not own
   * the feed. If the backend handled that request before the session's `start`, the `start` then
   * takes the feed from the source the user chose, and no `camera-stopped` follows. The page
   * restores this source. A request that went out while the session owned the feed evicts the
   * session, also when its reload fails, so its `restore` is null.
   */
  confirmed: { token: number; restore: DeviceCameraSourceSpec | null } | null;
}

/** How the backend answered one source change. */
type HandoverAnswer =
  | { accepted: DeviceCameraSourceSpec }
  /** Refused without evicting the feed, so a later loss of the feed is not this change's. */
  | "refused"
  /** @ref LLP 0008#reload-queue — on `reload-failed` the previous browser owner stays evicted */
  | "reload-failed";

/**
 * The source that a handover restores: the newest accepted change's, once no newer change waits
 * for its answer. A newer change decides the source, and if it fails the earlier one still applies.
 */
function handoverRestore(handover: Handover | null): DeviceCameraSourceSpec | null {
  if (!handover?.confirmed?.restore) return null;
  const { confirmed, inFlight } = handover;
  for (const token of inFlight) if (token > confirmed.token) return null;
  return confirmed.restore;
}

/**
 * Whether the handover waits for a `camera-stopped` that may never come: no request waits for its
 * answer, and each answered request failed with `reload-failed` while the session did not own the
 * feed. If the backend handled such a request before the session's `start`, nothing evicts the
 * session.
 */
function handoverExpires(handover: Handover | null): boolean {
  return !!handover && handover.confirmed === null && handover.inFlight.size === 0;
}

function handoverAnswer(
  response: Response,
  payload: unknown,
  source: DeviceCameraSourceSpec,
): HandoverAnswer {
  if (response.ok) return { accepted: source };
  return payloadErrorCode(payload) === "reload-failed" ? "reload-failed" : "refused";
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
  /**
   * The size of the streamed display, or null before the first frame. A browser feed reads it on
   * each frame while the backend does not know the physical rotation.
   */
  getScreenSize?: () => ScreenSize | null;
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
  getScreenSize,
  WebSocket: SocketConstructor,
  browserEnvironment,
}: UseAndroidCameraOptions) {
  // Read on each frame, so a new display size needs no new session, socket, or poll.
  const getScreenSizeRef = useRef(getScreenSize);
  getScreenSizeRef.current = getScreenSize;
  const browserEnvironmentRef = useRef(browserEnvironment);
  browserEnvironmentRef.current = browserEnvironment;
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
  const [cameraPendingSnapshot, setCameraPendingSnapshot] = useState<{
    scope: string;
    pending: ReadonlySet<DeviceCameraFacing>;
  }>({ scope, pending: NO_PENDING_CAMERA_WRITES });
  const cameraPending =
    cameraPendingSnapshot.scope === scope
      ? cameraPendingSnapshot.pending
      : NO_PENDING_CAMERA_WRITES;
  const setCameraPending = useCallback(
    (forScope: string, pending: ReadonlySet<DeviceCameraFacing>) => {
      if (scopeRef.current !== forScope) return;
      setCameraPendingSnapshot({ scope: forScope, pending });
    },
    [scopeRef],
  );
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
  const handoverRef = useRef<Handover | null>(null);
  const handoverTokenRef = useRef(0);
  /**
   * The timer that takes the feed back from a superseded session (see `Handover.confirmed`), or
   * that ends a handover that no `camera-stopped` came for (see `handoverExpires`).
   */
  const handoverTimerRef = useRef<{ session: BrowserCameraSession; handle: unknown } | null>(null);
  /** The channel whose `select-source` restores a superseded source, until the backend answers. */
  const restoringChannelRef = useRef<AndroidCameraChannel | null>(null);
  /** Why the socket was refused for good, so a start can say so instead of "try again". */
  const socketRefusalRef = useRef<string | null>(null);
  /** Monotonic count of attached socket `camera-status` frames so older HTTP replies never clobber them. */
  const socketStatusSeqRef = useRef(0);
  /** Only the latest source change applies its answer. */
  const sourceRequestRef = useRef(0);
  /** The kind that the latest `setCameraSource` asked for, so clearing the image can supersede it. */
  const sourceRequestKindRef = useRef<DeviceCameraSourceSpec["kind"] | null>(null);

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
    const unowned = !channelRef.current?.owner;
    if (handoverRef.current && handoverRef.current.session === session) {
      // An earlier accepted change stays recorded: it applies again if this newer one fails.
      handoverRef.current.tokens.add(token);
      handoverRef.current.inFlight.add(token);
    } else {
      handoverRef.current = {
        session,
        tokens: new Set([token]),
        inFlight: new Set([token]),
        confirmed: null,
      };
    }
    return { session, token, unowned };
  }, []);

  const clearHandoverTimer = useCallback(() => {
    const timer = handoverTimerRef.current;
    if (!timer) return;
    handoverTimerRef.current = null;
    (browserEnvironmentRef.current?.clearTimeout ?? clearTimeout)(
      timer.handle as ReturnType<typeof setTimeout>,
    );
  }, []);

  /**
   * Takes the feed back from a session whose `start` reached the backend after this page's
   * accepted source change, and shows that change's source again. It acts only while the session
   * owns the feed and the change still has no `camera-stopped` for it. When no `camera-stopped` is
   * sure to come (see `handoverExpires`), it ends the handover instead, so a later loss of the
   * feed shows its message.
   * @ref LLP 0008#reload-queue — `camera-stopped` comes before the answer when the change evicts this page
   */
  const settleHandover = useCallback(() => {
    const handover = handoverRef.current;
    const session = sessionRef.current;
    const channel = channelRef.current;
    if (!handover || handover.session !== session || !channel?.owner) return;
    // An armed timer reads the handover when it fires, so it applies to a newer answer too.
    if (handoverTimerRef.current?.session === session) return;
    if (!handoverRestore(handover) && !handoverExpires(handover)) return;
    // A timer of an earlier session does nothing, so do not leave it pending.
    clearHandoverTimer();
    const setTimer = browserEnvironmentRef.current?.setTimeout ?? setTimeout;
    const handle = setTimer(() => {
      if (handoverTimerRef.current?.handle !== handle) return;
      handoverTimerRef.current = null;
      const current = handoverRef.current;
      if (!current || current.session !== session || sessionRef.current !== session) return;
      const source = handoverRestore(current);
      if (!source) {
        // No change of this page evicted the session, so a later loss of the feed is not one.
        // A newer change that still waits for its answer arms the timer again when it answers.
        if (handoverExpires(current)) handoverRef.current = null;
        return;
      }
      if (channelRef.current !== channel || !channel.owner) return;
      handoverRef.current = null;
      if (source.kind === "placeholder") {
        // The same as the user's change: a Disable, over the ordered socket.
        session.stop();
        return;
      }
      // Release the camera without a `stop`, so the placeholder does not come in between.
      restoringChannelRef.current = channel;
      session.release();
      channel.selectSource(source);
    }, HANDOVER_SETTLE_MS);
    handoverTimerRef.current = { session, handle };
  }, [clearHandoverTimer]);

  /** Records the answer of one source change. See `Handover.confirmed`. */
  const answerHandover = useCallback(
    (mark: HandoverMark | null, answer: HandoverAnswer) => {
      const handover = handoverRef.current;
      if (!mark || handover?.session !== mark.session) return;
      handover.inFlight.delete(mark.token);
      if (answer === "refused") {
        handover.tokens.delete(mark.token);
        if (handover.tokens.size === 0) {
          handoverRef.current = null;
          return;
        }
      } else if (
        mark.token > (handover.confirmed?.token ?? 0) &&
        (answer !== "reload-failed" || !mark.unowned)
      ) {
        // @ref LLP 0008#reload-queue — a `reload-failed` still evicts the owner, so it cancels an earlier restore
        const restore = answer !== "reload-failed" && mark.unowned ? answer.accepted : null;
        handover.confirmed = { token: mark.token, restore };
        // The `camera-stopped` of this change ends the handover, so no timer may restore or end it.
        if (!restore && handoverTimerRef.current?.session === handover.session) {
          clearHandoverTimer();
        }
      }
      // An earlier accepted change applies again when this newer one fails.
      settleHandover();
    },
    [clearHandoverTimer, settleHandover],
  );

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

      // In `environment` mode a new image selects the `image` source and replaces this page's live
      // feed, so the backend's `camera-stopped` for it is expected. Clearing the image does not
      // change a live source.
      const selectsImage = sharedImage && init.method === "POST";
      // A new image supersedes an in-flight source change, whose answer then must not apply.
      // Clearing the image supersedes an in-flight change to the `image` source.
      if (
        selectsImage ||
        (sharedImage && init.method === "DELETE" && sourceRequestKindRef.current === "image")
      ) {
        sourceRequestRef.current++;
      }
      const replaced = selectsImage ? prepareHandover() : null;
      setCameraError(scope, null);
      setCameraPending(scope, tracker.pending);

      void sessionFetch(deviceApiUrl(baseUrl, androidCameraImagePath(facing, null), device), init)
        .then(async (response) => {
          const payload: unknown = await response.json().catch(() => null);
          answerHandover(replaced, handoverAnswer(response, payload, { kind: "image" }));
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
          answerHandover(replaced, "refused");
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          setCameraError(scope, "Camera update failed");
        })
        .finally(() => {
          if (tracker.finish(request)) setCameraPending(scope, tracker.pending);
        });
    },
    [
      answerHandover,
      baseUrl,
      device,
      prepareHandover,
      scope,
      scopeRef,
      sessionFetch,
      setCamera,
      setCameraError,
      setCameraPending,
      token,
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
      setCameraError(scope, socketRefusalRef.current ?? BROWSER_CAMERA_NOT_CONNECTED);
      return;
    }
    const forScope = scope;
    // The feed supersedes an in-flight source change, whose answer then must not apply.
    sourceRequestRef.current++;
    // The feed also supersedes a restore that has no answer yet, so the restore's error handling
    // must not act on the new session. While the socket still owns the feed, stop it: the new
    // `start` then waits for the release, so an owner status from before the restore cannot give
    // the new session the feed. And if the new session ends before its `start`, the feed is not
    // left with no frames.
    if (restoringChannelRef.current === channel) {
      restoringChannelRef.current = null;
      if (channel.owner && !channel.awaitingStopRelease) channel.stop();
    }
    setCameraError(forScope, null);
    setBrowserCameraState(forScope, "requesting");
    const session = startBrowserCameraSession({
      channel,
      environment: browserEnvironment,
      // @ref LLP 0030#portrait-crop — an unknown rotation follows the display's aspect ratio
      fallbackPortrait: () => {
        const size = getScreenSizeRef.current?.();
        return size ? size.width <= size.height : true;
      },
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
        if (handoverTimerRef.current?.session === session) clearHandoverTimer();
        if (sessionRef.current !== session) return;
        sessionRef.current = null;
        setBrowserCameraState(forScope, "idle");
        // This page's own source change took the feed. That is not an error.
        if (handover && (reason === "replaced" || reason === "stopped")) return;
        if (error) setCameraError(forScope, error);
      },
    });
    sessionRef.current = session;
  }, [
    active,
    baseUrl,
    browserEnvironment,
    clearHandoverTimer,
    scope,
    setBrowserCameraState,
    setCameraError,
  ]);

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
      sourceRequestKindRef.current = source.kind;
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
          answerHandover(replaced, handoverAnswer(response, payload, source));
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
          answerHandover(replaced, "refused");
          if (!current()) return;
          setCameraError(scope, "Camera update failed");
        });
    },
    [
      active,
      answerHandover,
      baseUrl,
      device,
      prepareHandover,
      scope,
      scopeRef,
      sessionFetch,
      setCamera,
      setCameraError,
      token,
    ],
  );

  // HTTP status: the first read, and the fallback while no camera socket is attached.
  useEffect(() => {
    const tracker = writeTrackerRef.current;
    tracker.reset();
    // A source change of the previous connection must not apply its answer to this one.
    const sourceRequests = sourceRequestRef;
    sourceRequests.current++;
    for (const facing of CAMERA_FACINGS) writeVersionsRef.current[facing]++;
    setCameraPendingSnapshot({ scope, pending: NO_PENDING_CAMERA_WRITES });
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
        const staleFacings = staleCameraFacings(
          pendingAtStart,
          tracker.pending,
          versionsAtStart,
          writeVersionsRef.current,
        );
        // In `environment` mode both facings show the one stored image, so they hold together.
        setCamera(scope, (current) => {
          const heldFacings =
            staleFacings.size > 0 &&
            (current.status?.mode === "environment" || read?.status.mode === "environment")
              ? new Set(CAMERA_FACINGS)
              : staleFacings;
          return applyCameraRead(current, read, heldFacings);
        });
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
      sourceRequests.current++;
    };
  }, [active, baseUrl, device, scope, scopeRef, sessionFetch, setCamera, token]);

  // The camera socket: live status, and the channel that a browser feed uses.
  useEffect(() => {
    socketRefusalRef.current = null;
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
          socketRefusalRef.current = null;
          if (!owner && restoringChannelRef.current === channel) restoringChannelRef.current = null;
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
          // While a restored source is on its way, an owner status is from before it, and a `stop`
          // would replace that source with the placeholder.
          if (
            owner &&
            !sessionRef.current &&
            !channel.awaitingStopRelease &&
            restoringChannelRef.current !== channel
          ) {
            channel.stop();
          }
          // The status listener runs before the session's, so read the channel, not the session.
          if (owner) settleHandover();
        },
        error: (code, message) => {
          if (disposed || restoringChannelRef.current !== channel || FRAME_ERROR_CODES.has(code)) {
            return;
          }
          // @ref LLP 0008#reload-queue — an accepted change sends `camera-stopped` before its `reload-failed`
          // While this socket still owns the feed, a `reload-failed` answers one of its live frames,
          // not the `select-source`.
          if (code === "reload-failed" && channel.owner) return;
          // The backend refused the restored source. Do not keep a feed with no frames.
          restoringChannelRef.current = null;
          setCameraError(scope, message);
          if (channel.owner && !sessionRef.current && !channel.awaitingStopRelease) channel.stop();
        },
        closed: (close) => {
          if (channelRef.current === channel) channelRef.current = null;
          if (restoringChannelRef.current === channel) restoringChannelRef.current = null;
          if (disposed) return;
          if (isPermanentAttachRefusal(close)) {
            socketRefusalRef.current = close.refusal?.message ?? CAMERA_SOCKET_UNAUTHORIZED;
            return;
          }
          scheduleRetry();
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
      clearHandoverTimer();
      restoringChannelRef.current = null;
      socketRefusalRef.current = null;
      const session = sessionRef.current;
      sessionRef.current = null;
      session?.stop();
      setBrowserCameraSnapshot((current) =>
        current.scope === scope ? { scope, state: "idle" } : current,
      );
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [
    active,
    baseUrl,
    clearHandoverTimer,
    device,
    liveCapable,
    scope,
    scopeRef,
    setCamera,
    setCameraError,
    settleHandover,
    token,
    SocketConstructor,
  ]);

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
