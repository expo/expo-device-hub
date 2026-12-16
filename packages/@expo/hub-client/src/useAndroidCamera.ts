import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { deviceApiUrl } from "./android-api-url";
import {
  androidCameraErrorMessage,
  androidCameraImagePath,
  applyCameraRead,
  CAMERA_FACINGS,
  NO_ANDROID_CAMERA,
  parseAndroidCameraStatus,
  staleCameraFacings,
} from "./android-camera";
import { NO_PENDING_CAMERA_WRITES } from "./device-camera";
import { KeyedWriteTracker } from "./keyed-write-tracker";
import { sessionTokenFetch, type SessionToken, withSessionTokenQuery } from "./session-token";
import { type DeviceCameraFacing } from "./types";

const CAMERA_POLL_MS = 3000;

interface UseAndroidCameraOptions {
  active: boolean;
  baseUrl: string | null;
  device: string | null;
  /** Identity of the current connection. A change invalidates in-flight reads and writes. */
  scope: string;
  scopeRef: RefObject<string>;
  /** A gated backend's session token (see `./session-token`). */
  token?: SessionToken;
}

// The preview renders these in an <img>, which cannot set a header.
function cameraImageUrl(baseUrl: string, device: string | null, token: SessionToken) {
  return (facing: DeviceCameraFacing, digest: string | null) =>
    withSessionTokenQuery(
      deviceApiUrl(baseUrl, androidCameraImagePath(facing, digest), device),
      token,
    );
}

/** Host-fed emulator camera images: polls serve-emu for the feeds and replaces them. */
export function useAndroidCamera({
  active,
  baseUrl,
  device,
  scope,
  scopeRef,
  token = null,
}: UseAndroidCameraOptions) {
  const sessionFetch = useMemo(() => sessionTokenFetch(token), [token]);
  const [camera, setCamera] = useState(NO_ANDROID_CAMERA);
  const [cameraPending, setCameraPending] =
    useState<ReadonlySet<DeviceCameraFacing>>(NO_PENDING_CAMERA_WRITES);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const writeTrackerRef = useRef(new KeyedWriteTracker<DeviceCameraFacing>());
  // Bumped as a write starts, so a poll that spans an entire write still holds its facing.
  const writeVersionsRef = useRef<Record<DeviceCameraFacing, number>>({ back: 0, front: 0 });

  const writeCameraImage = useCallback(
    (facing: DeviceCameraFacing, init: RequestInit) => {
      if (!active || !baseUrl) return;
      const tracker = writeTrackerRef.current;
      const request = tracker.start(facing);
      if (!request) return;
      writeVersionsRef.current[facing]++;
      const imageUrl = cameraImageUrl(baseUrl, device, token);
      const statusUrl = deviceApiUrl(baseUrl, "/api/camera", device);
      const heldFacings = new Set(CAMERA_FACINGS.filter((other) => other !== facing));

      // A write response is authoritative for its own facing only. Another facing
      // may already hold a later write, so the response never replaces it.
      const applyStatus = (payload: unknown) => {
        setCamera((current) =>
          applyCameraRead(current, parseAndroidCameraStatus(payload, imageUrl), heldFacings),
        );
      };

      setCameraError(null);
      setCameraPending(tracker.pending);

      void sessionFetch(deviceApiUrl(baseUrl, androidCameraImagePath(facing, null), device), init)
        .then(async (response) => {
          const payload: unknown = await response.json().catch(() => null);
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          if (response.ok) {
            applyStatus(payload);
            return;
          }
          setCameraError(androidCameraErrorMessage(response.status, payload));
          const refreshed: unknown = await sessionFetch(statusUrl, { cache: "no-store" })
            .then((refresh) => (refresh.ok ? refresh.json() : null))
            .catch(() => null);
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          applyStatus(refreshed);
        })
        .catch(() => {
          if (!tracker.isCurrent(request) || scopeRef.current !== scope) return;
          setCameraError("Camera update failed");
        })
        .finally(() => {
          if (tracker.finish(request)) setCameraPending(tracker.pending);
        });
    },
    [active, baseUrl, device, scope, scopeRef, sessionFetch, token],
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

  useEffect(() => {
    const tracker = writeTrackerRef.current;
    for (const facing of CAMERA_FACINGS) writeVersionsRef.current[facing]++;
    setCameraPending(NO_PENDING_CAMERA_WRITES);
    setCamera(NO_ANDROID_CAMERA);
    setCameraError(null);
    return () => tracker.reset();
  }, [scope, token]);

  useEffect(() => {
    const tracker = writeTrackerRef.current;
    if (!active || !baseUrl) {
      return;
    }

    let cancelled = false;
    let polling = false;
    let controller: AbortController | null = null;
    const imageUrl = cameraImageUrl(baseUrl, device, token);
    const url = deviceApiUrl(baseUrl, "/api/camera", device);

    const poll = async () => {
      if (cancelled || polling) return;
      polling = true;
      const pendingAtStart = tracker.pending;
      const versionsAtStart = { ...writeVersionsRef.current };
      const next = new AbortController();
      controller = next;
      try {
        const response = await sessionFetch(url, { cache: "no-store", signal: next.signal });
        const read = response.ok ? parseAndroidCameraStatus(await response.json(), imageUrl) : null;
        if (cancelled || scopeRef.current !== scope) return;
        const heldFacings = staleCameraFacings(
          pendingAtStart,
          tracker.pending,
          versionsAtStart,
          writeVersionsRef.current,
        );
        setCamera((current) => applyCameraRead(current, read, heldFacings));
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
    };
  }, [active, baseUrl, device, scope, scopeRef, sessionFetch, token]);

  return {
    camera: active ? camera.status : null,
    cameraSupported: active && camera.supported,
    cameraPending,
    cameraError: active ? cameraError : null,
    setCameraImage,
    clearCameraImage,
  };
}
