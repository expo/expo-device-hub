type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type SendBeaconLike = (url: string | URL, data?: BodyInit | null) => boolean;
const CLOSE_TIMEOUT_MS = 2_000;
const ICE_UPDATE_TIMEOUT_MS = 2_000;
const ICE_QUEUE_TIMEOUT_MS = 4_000;
const RETRYABLE_OFFER_CONFLICTS = new Set([
  "webrtc_session_busy",
  "webrtc_stream_changed",
  "session_changed",
]);

export class WebRtcSignalingBusyError extends Error {
  constructor() {
    super("WebRTC signaling stayed busy for too long. Reload to try again.");
    this.name = "WebRtcSignalingBusyError";
  }
}

export class WebRtcSignalingTimeoutError extends Error {
  constructor() {
    super("WebRTC signaling timed out.");
    this.name = "WebRtcSignalingTimeoutError";
  }
}

// @ref LLP 0012#signaling-deadlines — post only after the answer has established this session
export function sendLateIceCandidates(
  peer: RTCPeerConnection,
  offeredSdp: string,
  url: string,
  sessionId: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
  onDeliveryTimeout: () => void,
): void {
  if (signal.aborted) return;
  const sent = new Set(offeredSdp.split(/\r?\n/));
  let pending = Promise.resolve();
  let unconfirmed = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const clearDeadline = () => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  signal.addEventListener("abort", clearDeadline, { once: true });
  const flush = () => {
    // localDescription includes candidates gathered while the offer was in flight or busy.
    for (const line of peer.localDescription?.sdp.split(/\r?\n/) ?? []) {
      if (!line.startsWith("a=candidate:") || sent.has(line)) continue;
      sent.add(line);
      // Slow acknowledgements can strand a relay behind the publisher's 10 s deadline.
      // Start the clock at enqueue time and keep it running across failed requests.
      unconfirmed++;
      deadline ??= setTimeout(onDeliveryTimeout, ICE_QUEUE_TIMEOUT_MS);
      pending = pending.then(async () => {
        if (signal.aborted) return;
        try {
          const response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId, candidate: line.slice(2) }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(ICE_UPDATE_TIMEOUT_MS)]),
          });
          if (response.ok) unconfirmed--;
          if (unconfirmed === 0) clearDeadline();
          await response.body?.cancel();
        } catch {
          // The queue deadline covers lost updates while the peer is still connecting.
        }
      });
    }
  };
  flush();
  if (peer.iceGatheringState !== "complete")
    peer.addEventListener("icecandidate", flush, { signal });
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, delayMs);
    function finish() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      reject(
        signal ? abortError(signal) : new DOMException("The operation was aborted", "AbortError"),
      );
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function closeWebRtcSession({
  url,
  beaconUrl = url,
  sessionId,
  keepalive = false,
  sendBeacon,
  fetchImpl = fetch,
}: {
  url: string;
  /** Where the beacon posts. A beacon cannot set a header, so this may carry a query token. */
  beaconUrl?: string;
  sessionId: string;
  keepalive?: boolean;
  sendBeacon?: SendBeaconLike;
  fetchImpl?: FetchLike;
}): Promise<void> {
  const body = JSON.stringify({ sessionId });
  const beacon =
    sendBeacon ??
    (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
      ? navigator.sendBeacon.bind(navigator)
      : undefined);
  if (keepalive && beacon) {
    try {
      // text/plain is CORS-safelisted, so unload does not rely on a preflight.
      if (beacon(beaconUrl, new Blob([body], { type: "text/plain;charset=UTF-8" }))) return;
    } catch {}
  }
  await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive,
    signal: keepalive ? undefined : AbortSignal.timeout(CLOSE_TIMEOUT_MS),
  }).then(
    () => undefined,
    () => undefined,
  );
}

// @ref LLP 0012#signaling-deadlines — retry contention and capture restarts, not permanent conflicts
async function isRetryableOfferConflict(response: Response): Promise<boolean> {
  const text = await response.clone().text();
  let error: unknown;
  let code: unknown;
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown } | null;
    error = body?.error;
    code = body?.code;
  } catch {}
  return (
    (typeof code === "string" && RETRYABLE_OFFER_CONFLICTS.has(code)) ||
    (typeof error === "string" && RETRYABLE_OFFER_CONFLICTS.has(error)) ||
    (code === undefined && error === undefined)
  );
}

/** Post an SDP offer, retrying temporary contention or a capture restart during setup. */
export async function postWebRtcOffer({
  url,
  body,
  signal,
  requestTimeoutMs,
  busyRetryIntervalMs,
  busyRetryCount,
  fetchImpl = fetch,
}: {
  url: string;
  body: string;
  signal?: AbortSignal;
  requestTimeoutMs: number;
  busyRetryIntervalMs: number;
  busyRetryCount: number;
  fetchImpl?: FetchLike;
}): Promise<Response> {
  for (let attempt = 0; attempt <= busyRetryCount; attempt++) {
    if (signal?.aborted) throw abortError(signal);

    const requestController = new AbortController();
    let timedOut = false;
    const abortRequest = () => requestController.abort(signal ? abortError(signal) : undefined);
    signal?.addEventListener("abort", abortRequest, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, requestTimeoutMs);

    let response: Response;
    let retryable: boolean;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: requestController.signal,
        body,
      });
      // A 409 body can stall after headers arrive; keep its read under this deadline.
      retryable = response.status === 409 && (await isRetryableOfferConflict(response));
    } catch (error) {
      if (timedOut && !signal?.aborted) throw new WebRtcSignalingTimeoutError();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortRequest);
    }

    if (!retryable) return response;
    await response.body?.cancel();
    if (attempt === busyRetryCount) throw new WebRtcSignalingBusyError();
    await waitForRetry(busyRetryIntervalMs, signal);
  }
  throw new WebRtcSignalingBusyError();
}
