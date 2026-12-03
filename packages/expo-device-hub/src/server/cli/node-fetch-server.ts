import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

/** `http(s)://host` origin of an incoming request, for absolutizing its URL. */
export function requestOrigin(request: IncomingMessage): string {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const clientProto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)
    ?.split(",", 1)[0]
    ?.trim()
    .toLowerCase();
  const socketProto = "encrypted" in request.socket && request.socket.encrypted ? "https" : "http";
  const proto = clientProto === "http" || clientProto === "https" ? clientProto : socketProto;
  return `${proto}://${request.headers.host ?? "localhost"}`;
}

function convertHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  const { rawHeaders } = request;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name != null && value != null) headers.append(name, value);
  }
  return headers;
}

/** Keep body cancellation separate from the socket that must still deliver the response. */
function requestBody(request: IncomingMessage): ReadableStream<Uint8Array> {
  let stopped = false;
  let stopReading = () => {};
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const onData = (chunk: Buffer) => {
          if (stopped) return;
          controller.enqueue(chunk);
          if ((controller.desiredSize ?? 0) <= 0) request.pause();
        };
        const cleanup = () => {
          request.off("data", onData);
          request.off("end", onEnd);
          request.off("error", onError);
          request.off("close", onClose);
        };
        const onEnd = () => {
          if (!stopped) {
            stopped = true;
            controller.close();
          }
          cleanup();
        };
        const onError = (error: Error) => {
          if (!stopped) {
            stopped = true;
            controller.error(error);
          }
          cleanup();
        };
        const onClose = () => onError(new Error("Request closed before its body completed"));
        stopReading = () => {
          request.off("data", onData);
        };
        request.pause();
        request.on("data", onData);
        request.once("end", onEnd);
        request.once("error", onError);
        request.once("close", onClose);
        if (request.readableEnded) onEnd();
        else if (request.destroyed) onClose();
      },
      pull() {
        if (!stopped) request.resume();
      },
      cancel() {
        // Readable.toWeb destroys the IncomingMessage on cancellation. After Request forwarding,
        // Node can still deliver data to its closed controller (ERR_INVALID_STATE). Detach first,
        // then discard the unread upload so an early rejection can finish and keep-alive can work.
        stopped = true;
        stopReading();
        request.resume();
      },
    },
    new ByteLengthQueuingStrategy({
      highWaterMark: request.readableHighWaterMark,
    }),
  );
}

/**
 * Aborts when the client leaves before its response has finished. Routes read this as
 * `request.signal` to stop the work they started for that client, such as a log stream.
 *
 * Node closes `res` when the client leaves. Bun's `node:http` does not: it never emits "close" on
 * `res` and leaves `res.destroyed` unset, but it closes the socket. `req` is no sign: it closes
 * once a finished upload is read, while the response can still be streaming.
 */
export function clientDisconnectSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  const socket = req.socket;
  const onClose = () => {
    // Both runtimes close `res` after a finished response too, so a keep-alive socket does not
    // collect one listener per request.
    socket.off("close", onClose);
    res.off("close", onClose);
    if (!res.writableFinished) controller.abort();
  };
  if (socket.destroyed) controller.abort();
  else {
    socket.once("close", onClose);
    res.once("close", onClose);
  }
  return controller.signal;
}

export function toFetchRequest(request: IncomingMessage, signal?: AbortSignal): Request {
  const method = request.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : requestBody(request);
  return new Request(new URL(request.url ?? "/", requestOrigin(request)).href, {
    method,
    headers: convertHeaders(request),
    body,
    signal,
    // Stream bodies require explicit half-duplex (absent from lib.dom's RequestInit).
    ...(body ? { duplex: "half" } : null),
  } as RequestInit);
}

/**
 * Discards an upload that no handler read, such as one the token gate refused. The bridge pauses an
 * upload when its queue fills, so without this a large refused POST would never finish arriving,
 * and the next request on the same keep-alive connection would wait forever. A body that was
 * forwarded or read is left alone.
 */
export function discardUnreadBody(request: Request): void {
  if (request.body && !request.bodyUsed && !request.body.locked) {
    void request.body.cancel().catch(() => {});
  }
}

/** The upgrade Request shape the Expo CLI hands plugin `webSocketHandlers`. */
export function toUpgradeRequest(request: IncomingMessage, route: string): Request {
  const url = new URL(request.url ?? "/", requestOrigin(request));
  url.pathname = route;
  return new Request(url.href, {
    method: request.method ?? "GET",
    headers: convertHeaders(request),
  });
}

/**
 * Writes `response` to `res`. With the `signal` from `clientDisconnectSignal`, a stream body is
 * cancelled when the client has left, before or during the write, so its producer stops.
 */
export function writeFetchResponse(
  response: Response,
  res: ServerResponse,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) {
    res.end();
    return;
  }
  // Piped rather than buffered: preview video streams (MJPEG) never end.
  const body = Readable.fromWeb(response.body as unknown as NodeReadableStream);
  body.pipe(res);
  body.once("error", () => res.destroy());
  const stop = () => body.destroy();
  res.once("close", stop);
  // Bun never closes `res` when the client leaves; only the signal says so.
  signal?.addEventListener("abort", stop, { once: true });
  body.once("close", () => signal?.removeEventListener("abort", stop));
}
