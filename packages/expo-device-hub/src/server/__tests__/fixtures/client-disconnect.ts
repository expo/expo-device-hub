// Run as a plain script under Node and under Bun: each runtime has its own `node:http`, and Bun's
// does not close `res` when the client leaves. Exits non-zero on the first failed check.
import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import {
  clientDisconnectSignal,
  toFetchRequest,
  writeFetchResponse,
} from "../../cli/node-fetch-server";

type Seen = {
  received: PromiseWithResolvers<void>;
  aborted: PromiseWithResolvers<void>;
  cancelled: PromiseWithResolvers<void>;
  signal?: AbortSignal;
  socketCloseListeners?: number;
};
const seen = new Map<string, Seen>();
function track(path: string): Seen {
  const entry: Seen = {
    received: Promise.withResolvers(),
    aborted: Promise.withResolvers(),
    cancelled: Promise.withResolvers(),
  };
  seen.set(path, entry);
  return entry;
}

/** A stream that never ends by itself, like an SSE route. */
function endlessStream(entry: Seen): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull: (controller) =>
      new Promise((resolve) =>
        setTimeout(() => {
          try {
            controller.enqueue(new TextEncoder().encode("data: tick\n\n"));
          } catch {}
          resolve();
        }, 20),
      ),
    cancel: () => entry.cancelled.resolve(),
  });
}

const server = createServer(async (req, res) => {
  const path = req.url ?? "/";
  const entry = seen.get(path) ?? track(path);
  entry.socketCloseListeners = req.socket.listenerCount("close");
  // As in cli.ts. The Hub's routes then rewrap the request, which must keep the signal.
  const signal = clientDisconnectSignal(req, res);
  const bridged = toFetchRequest(req, signal);
  const fetchRequest = new Request(bridged.url, bridged);
  entry.signal = fetchRequest.signal;
  fetchRequest.signal.addEventListener("abort", () => entry.aborted.resolve());
  entry.received.resolve();
  if (path === "/early") {
    // The route is still preparing its answer when the client leaves.
    await entry.aborted.promise;
    writeFetchResponse(new Response(endlessStream(entry)), res, signal);
  } else if (path === "/stream") {
    writeFetchResponse(new Response(endlessStream(entry)), res, signal);
  } else if (path === "/echo") {
    writeFetchResponse(new Response(fetchRequest.body), res, signal);
  } else {
    writeFetchResponse(new Response("ready"), res, signal);
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = (server.address() as AddressInfo).port;

async function read(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out waiting for: ${what}`)), 2000),
    ),
  ]);
}

const checks: [string, () => Promise<void>][] = [
  [
    "a client that leaves before the route answers aborts request.signal and cancels the late stream",
    async () => {
      const entry = track("/early");
      const client = request({
        host: "127.0.0.1",
        port,
        path: "/early",
        agent: false,
      });
      client.on("error", () => {});
      client.end();
      await withTimeout(entry.received.promise, "request received");
      client.destroy();
      await withTimeout(entry.aborted.promise, "request.signal abort");
      await withTimeout(entry.cancelled.promise, "stream cancel");
    },
  ],
  [
    "a client that leaves during a stream aborts request.signal and cancels the stream",
    async () => {
      const entry = track("/stream");
      const client = request({
        host: "127.0.0.1",
        port,
        path: "/stream",
        agent: false,
      });
      client.on("error", () => {});
      client.end();
      const [response] = (await withTimeout(once(client, "response"), "response")) as [
        IncomingMessage,
      ];
      await withTimeout(once(response, "data"), "first chunk");
      client.destroy();
      await withTimeout(entry.aborted.promise, "request.signal abort");
      await withTimeout(entry.cancelled.promise, "stream cancel");
    },
  ],
  [
    "a finished response and a streamed upload do not abort request.signal",
    async () => {
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      try {
        const socketCloseListeners: (number | undefined)[] = [];
        for (let index = 0; index < 3; index++) {
          const entry = track("/ready");
          const ready = request({
            host: "127.0.0.1",
            port,
            path: "/ready",
            agent,
          });
          ready.end();
          const [response] = (await once(ready, "response")) as [IncomingMessage];
          assert.equal(await read(response), "ready");
          assert.equal(entry.signal?.aborted, false, "finished GET");
          socketCloseListeners.push(entry.socketCloseListeners);
        }
        // One socket served all three: the watch of each finished request was removed.
        assert.deepEqual(
          socketCloseListeners,
          socketCloseListeners.map(() => socketCloseListeners[0]),
          "close listeners per keep-alive request",
        );
        const entry = track("/echo");
        const upload = request({
          host: "127.0.0.1",
          port,
          path: "/echo",
          method: "POST",
          agent,
        });
        upload.write("first chunk");
        const [response] = (await once(upload, "response")) as [IncomingMessage];
        const body = read(response);
        upload.end("last chunk");
        assert.equal(await body, "first chunklast chunk");
        assert.equal(entry.signal?.aborted, false, "finished upload");
      } finally {
        agent.destroy();
      }
      // A late abort would show up here.
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(seen.get("/ready")?.signal?.aborted, false, "GET after its socket closed");
      assert.equal(seen.get("/echo")?.signal?.aborted, false, "upload after its socket closed");
    },
  ],
];

let failed = false;
for (const [name, check] of checks) {
  try {
    await check();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed = true;
    console.log(`not ok - ${name}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
}
server.closeAllConnections();
server.close();
process.exit(failed ? 1 : 0);
