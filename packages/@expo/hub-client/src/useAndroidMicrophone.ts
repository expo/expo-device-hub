import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { deviceApiUrl } from "./android-api-url";
import {
  androidMicrophoneAudioPath,
  androidMicrophoneErrorMessage,
  androidMicrophoneLoopPath,
  androidMicrophoneReplayPath,
  applyMicrophoneRead,
  NO_ANDROID_MICROPHONE,
  parseAndroidMicrophoneStatus,
} from "./android-microphone";
import { startBrowserMicrophoneSession } from "./browser-microphone";
import { KeyedWriteTracker } from "./keyed-write-tracker";
import { sessionTokenFetch, type SessionToken } from "./session-token";
import { type DeviceBrowserMicrophoneState } from "./types";

const MICROPHONE_POLL_MS = 2500;
const noop = () => {};

interface UseAndroidMicrophoneOptions {
  active: boolean;
  baseUrl: string | null;
  device: string | null;
  /** Identity of the current connection. A change invalidates in-flight reads and writes. */
  scope: string;
  scopeRef: RefObject<string>;
  /** A gated backend's session token (see `./session-token`). */
  token?: SessionToken;
  /** Starts browser capture. Tests replace it. */
  startSession?: typeof startBrowserMicrophoneSession;
}

/**
 * Audio for an Android emulator's microphone: polls serve-emu for the source, changes the
 * uploaded audio file, and streams this browser's microphone.
 *
 * Only one browser capture runs at a time, and it belongs to one connection. A change of the
 * device, the backend, or the token stops it, so a microphone never stays open for a device
 * that the user left.
 */
export function useAndroidMicrophone({
  active,
  baseUrl,
  device,
  scope,
  scopeRef,
  token = null,
  startSession = startBrowserMicrophoneSession,
}: UseAndroidMicrophoneOptions) {
  const sessionFetch = useMemo(() => sessionTokenFetch(token), [token]);
  // Object identity guarantees a saved callback stays invalid even after switching A → B → A
  // with the same token.
  const connectionIdentity = useMemo(
    () => ({ active, baseUrl, device, scope, token }),
    [active, baseUrl, device, scope, token],
  );
  const connectionIdentityRef = useRef<typeof connectionIdentity | null>(connectionIdentity);
  useLayoutEffect(() => {
    connectionIdentityRef.current = connectionIdentity;
    return () => {
      connectionIdentityRef.current = null;
    };
  }, [connectionIdentity]);
  const [microphone, setMicrophone] = useState(NO_ANDROID_MICROPHONE);
  const [microphonePending, setMicrophonePending] = useState(false);
  const [microphoneError, setMicrophoneError] = useState<string | null>(null);
  const [browserMicrophoneState, setBrowserMicrophoneState] =
    useState<DeviceBrowserMicrophoneState>("idle");
  const writeTrackerRef = useRef(new KeyedWriteTracker<"microphone">());
  // Bumped by everything that is newer than a read in flight: a write that starts or ends, a
  // status from the socket, and a capture that starts or ends. A read that spans a bump is stale.
  const versionRef = useRef(0);
  /** The live browser capture. Its identity tells a late callback that it is not current. */
  const sessionRef = useRef<{
    stop: () => void;
    state: "requesting" | "streaming";
    onClosed?: () => void;
  } | null>(null);
  /** True while our own audio upload is replacing an active browser capture on the server. */
  const replacingSessionRef = useRef(false);
  /** Reads the status now, in place of a read in flight. */
  const refreshRef = useRef<() => void>(noop);

  /** Stops browser capture and releases the microphone. False when there was none. */
  const stopSession = useCallback((refreshAfterClose = false) => {
    const session = sessionRef.current;
    if (!session) return false;
    // Cleared first, so the callbacks that `stop()` makes are not current.
    sessionRef.current = null;
    const stopVersion = ++versionRef.current;
    const expectedConnection = connectionIdentityRef.current;
    if (refreshAfterClose) {
      session.onClosed = () => {
        if (
          versionRef.current === stopVersion &&
          connectionIdentityRef.current === expectedConnection
        ) {
          refreshRef.current();
        }
      };
    }
    session.stop();
    setBrowserMicrophoneState("idle");
    if (refreshAfterClose && session.state === "streaming") {
      // Clear local stream display immediately so UI does not stall on "stream" while WS closes.
      setMicrophone((current) =>
        current.status?.source.kind === "stream"
          ? {
              ...current,
              status: { ...current.status, source: { kind: "silence" } },
            }
          : current,
      );
    }
    return true;
  }, []);

  const write = useCallback(
    (
      path: string,
      init: RequestInit,
      sessionMode: "keep" | "stop-before" | "replace-on-success" = "keep",
    ) => {
      if (
        !active ||
        !baseUrl ||
        scopeRef.current !== scope ||
        connectionIdentityRef.current !== connectionIdentity
      ) {
        return;
      }
      const tracker = writeTrackerRef.current;
      const request = tracker.start("microphone");
      if (!request) return;
      // Clear stops capture at once. An upload keeps an established live stream running until
      // the server accepts the clip (so a rejected file never cuts live recording), while still
      // cancelling a pending permission request so a later grant cannot overtake the clip.
      if (sessionMode === "stop-before") {
        stopSession(false);
      } else if (sessionMode === "replace-on-success") {
        if (sessionRef.current?.state === "requesting") stopSession(false);
        replacingSessionRef.current = true;
      }
      versionRef.current++;
      const statusUrl = deviceApiUrl(baseUrl, "/api/microphone", device);
      const isCurrent = () =>
        tracker.isCurrent(request) &&
        scopeRef.current === scope &&
        connectionIdentityRef.current === connectionIdentity;
      const applyStatus = (payload: unknown, stale = false) => {
        setMicrophone((current) =>
          applyMicrophoneRead(current, parseAndroidMicrophoneStatus(payload), stale),
        );
      };

      setMicrophoneError(null);
      setMicrophonePending(true);
      let refreshAfterFinish = false;

      void sessionFetch(deviceApiUrl(baseUrl, path, device), init)
        .then(async (response) => {
          const payload: unknown = await response.json().catch(() => null);
          if (!isCurrent()) return;
          if (sessionMode === "replace-on-success") replacingSessionRef.current = false;
          if (response.ok) {
            if (sessionMode === "replace-on-success") stopSession(false);
            applyStatus(payload);
            return;
          }
          setMicrophoneError(androidMicrophoneErrorMessage(response.status, payload));
          const versionBeforeRefresh = versionRef.current;
          const refreshed: unknown = await sessionFetch(statusUrl, { cache: "no-store" })
            .then((refresh) => (refresh.ok ? refresh.json() : null))
            .catch(() => null);
          if (!isCurrent()) return;
          applyStatus(refreshed, versionBeforeRefresh !== versionRef.current);
        })
        .catch(() => {
          if (!isCurrent()) return;
          if (sessionMode === "replace-on-success") replacingSessionRef.current = false;
          setMicrophoneError("Microphone update failed");
          // If another source displaced our stream while this upload was in flight, onEnd skipped
          // its refresh assuming the upload response would update status; reconcile after finish.
          if (sessionMode === "replace-on-success" && !sessionRef.current) {
            refreshAfterFinish = true;
          }
        })
        .finally(() => {
          if (!tracker.finish(request)) return;
          if (sessionMode === "replace-on-success") replacingSessionRef.current = false;
          versionRef.current++;
          setMicrophonePending(false);
          if (
            refreshAfterFinish &&
            scopeRef.current === scope &&
            connectionIdentityRef.current === connectionIdentity
          ) {
            refreshRef.current();
          }
        });
    },
    [active, baseUrl, connectionIdentity, device, scope, scopeRef, sessionFetch, stopSession],
  );

  const setMicrophoneAudio = useCallback(
    (audio: Blob, options?: { loop?: boolean; label?: string }) =>
      write(
        androidMicrophoneAudioPath(options),
        {
          method: "POST",
          headers: { "Content-Type": audio.type || "application/octet-stream" },
          body: audio,
        },
        "replace-on-success",
      ),
    [write],
  );

  const setMicrophoneLoop = useCallback(
    (loop: boolean) => write(androidMicrophoneLoopPath(loop), { method: "PATCH" }),
    [write],
  );

  const replayMicrophoneAudio = useCallback(
    (options?: { loop?: boolean }) =>
      write(androidMicrophoneReplayPath(options), { method: "POST" }),
    [write],
  );

  const clearMicrophoneAudio = useCallback(
    () => write("/api/microphone/audio", { method: "DELETE" }, "stop-before"),
    [write],
  );

  const startBrowserMicrophone = useCallback(() => {
    // A callback from an earlier render must not open a microphone for the device it was made for.
    if (
      !active ||
      !baseUrl ||
      scopeRef.current !== scope ||
      connectionIdentityRef.current !== connectionIdentity ||
      sessionRef.current ||
      writeTrackerRef.current.pending.size > 0
    ) {
      return;
    }
    const handle: {
      stop: () => void;
      state: "requesting" | "streaming";
      onClosed?: () => void;
    } = { stop: noop, state: "requesting" };
    const isCurrent = () =>
      sessionRef.current === handle &&
      scopeRef.current === scope &&
      connectionIdentityRef.current === connectionIdentity;
    sessionRef.current = handle;
    versionRef.current++;
    setMicrophoneError(null);
    setBrowserMicrophoneState("requesting");
    const session = startSession({
      baseUrl,
      device,
      token,
      onStreaming: () => {
        if (!isCurrent()) return;
        handle.state = "streaming";
        setBrowserMicrophoneState("streaming");
      },
      onStatus: (read) => {
        if (!isCurrent()) return;
        versionRef.current++;
        setMicrophone((current) => applyMicrophoneRead(current, read, false));
      },
      onError: (message) => {
        if (isCurrent()) setMicrophoneError(message);
      },
      onEnd: ({ reason, error }) => {
        if (!isCurrent()) return;
        sessionRef.current = null;
        versionRef.current++;
        setBrowserMicrophoneState("idle");
        // Our own upload replaced the server's stream just before the HTTP response landed.
        if (reason === "replaced" && replacingSessionRef.current) return;
        if (error) setMicrophoneError(error);
        refreshRef.current();
      },
      onClosed: () => {
        handle.onClosed?.();
      },
    });
    handle.stop = () => session.stop();
  }, [active, baseUrl, connectionIdentity, device, scope, scopeRef, startSession, token]);

  const stopBrowserMicrophone = useCallback(() => {
    if (
      !active ||
      !baseUrl ||
      scopeRef.current !== scope ||
      connectionIdentityRef.current !== connectionIdentity
    ) {
      return;
    }
    stopSession(true);
  }, [active, baseUrl, connectionIdentity, scope, scopeRef, stopSession]);

  /** Resets per-connection state on teardown so child effects on a new connection stay intact. */
  const resetConnection = useCallback(() => {
    writeTrackerRef.current.reset();
    replacingSessionRef.current = false;
    versionRef.current++;
    stopSession();
    setMicrophonePending(false);
    setMicrophone(NO_ANDROID_MICROPHONE);
    setMicrophoneError(null);
    setBrowserMicrophoneState("idle");
  }, [stopSession]);

  useEffect(() => {
    if (!active || !baseUrl) {
      return;
    }

    const tracker = writeTrackerRef.current;
    let cancelled = false;
    let controller: AbortController | null = null;
    const url = deviceApiUrl(baseUrl, "/api/microphone", device);

    const poll = async (replace: boolean) => {
      if (cancelled) return;
      if (controller) {
        if (!replace) return;
        controller.abort();
      }
      const own = new AbortController();
      controller = own;
      const versionAtStart = versionRef.current;
      try {
        const response = await sessionFetch(url, { cache: "no-store", signal: own.signal });
        const read = response.ok ? parseAndroidMicrophoneStatus(await response.json()) : null;
        if (
          cancelled ||
          controller !== own ||
          scopeRef.current !== scope ||
          connectionIdentityRef.current !== connectionIdentity
        ) {
          return;
        }
        const stale = versionAtStart !== versionRef.current || tracker.pending.size > 0;
        setMicrophone((current) => applyMicrophoneRead(current, read, stale));
      } catch {
      } finally {
        if (controller === own) controller = null;
      }
    };

    refreshRef.current = () => void poll(true);
    void poll(false);
    const timer = setInterval(() => void poll(false), MICROPHONE_POLL_MS);
    return () => {
      // Reset on teardown of the leaving connection rather than at the start of the new effect,
      // so operations initiated by a child's mount/update effect for the new connection survive.
      cancelled = true;
      clearInterval(timer);
      controller?.abort();
      refreshRef.current = noop;
      resetConnection();
    };
  }, [
    active,
    baseUrl,
    connectionIdentity,
    device,
    resetConnection,
    scope,
    scopeRef,
    sessionFetch,
    token,
  ]);

  return {
    microphone: microphone.status,
    microphoneSupported: microphone.supported,
    microphonePending,
    microphoneError,
    browserMicrophoneState,
    setMicrophoneAudio,
    setMicrophoneLoop,
    replayMicrophoneAudio,
    clearMicrophoneAudio,
    startBrowserMicrophone,
    stopBrowserMicrophone,
  };
}
