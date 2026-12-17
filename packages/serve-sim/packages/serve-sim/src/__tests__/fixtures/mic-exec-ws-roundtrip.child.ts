import { afterAll, beforeAll, expect, it, spyOn } from "bun:test";
import { randomUUID } from "crypto";
import { rmSync } from "fs";
import net from "net";
import WebSocket from "ws";

import { micHelperSocketFile } from "../../capabilities/mic/helper";
import { micActionResultForPreview } from "../../capabilities/mic/preview";
import * as hostActions from "../../host-actions";
import { simMiddleware } from "../../middleware";
import { servePreview, type PreviewServer } from "../../runtime";
import { MAX_MIC_PCM_BYTES } from "../../socket/control-utils";
import { freePortAsync, useTempStateDir } from "../helpers";

// The browser's encoder (`client-control.ts`) sends through a real `ws` client to the real `ws`
// server of `servePreview`, and the middleware sends what it gets to a stand-in mic helper.

const TOKEN = "mic-exec-ws-roundtrip-token";
const INSTANCE = "0123456789abcdef";
const SELECTION = `${INSTANCE}-1`;
const UDID = randomUUID().toUpperCase();

let state: ReturnType<typeof useTempStateDir>;
let action: ReturnType<typeof spyOn>;
let preview: PreviewServer;
let helper: net.Server;
const helperPath = micHelperSocketFile(UDID);
const handshakes: Array<Record<string, unknown>> = [];
const helperSockets: net.Socket[] = [];
let received = Buffer.alloc(0);

let client: typeof import("../../socket/client-control");

async function until(check: () => boolean, timeout = 3000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(5);
  }
}

function framedChunks(bytes: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (offset + 4 + length > bytes.length) break;
    chunks.push(bytes.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  return chunks;
}

beforeAll(async () => {
  state = useTempStateDir();
  // As `runHostActionAsync`: stdout has no token, and serve-sim reads it by the result object.
  action = spyOn(hostActions, "runHostActionAsync").mockImplementation(async (msg) =>
    micActionResultForPreview(String(msg.action), msg.params, {
      stdout:
        (msg.params as { source?: unknown } | undefined)?.source === "stream"
          ? JSON.stringify({ ok: true, source: "stream", streamSelection: SELECTION })
          : "",
      stderr: "",
      exitCode: 0,
    }),
  );

  rmSync(helperPath, { force: true });
  helper = net.createServer((socket) => {
    helperSockets.push(socket);
    let handshake = true;
    socket.on("data", (data: Buffer) => {
      if (handshake) {
        handshake = false;
        handshakes.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
        socket.write(`{"ok":true,"audio":true,"helperInstance":"${INSTANCE}"}\n`);
        return;
      }
      received = Buffer.concat([received, data]);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    helper.once("error", reject);
    helper.listen(helperPath, resolve);
  });

  const port = await freePortAsync();
  preview = await servePreview({
    port,
    host: "127.0.0.1",
    middleware: simMiddleware({ basePath: "/", execToken: TOKEN }),
  });

  const globals = globalThis as Record<string, unknown>;
  globals.WebSocket = WebSocket;
  globals.window = {
    __SIM_PREVIEW__: { execToken: TOKEN, basePath: "/" },
    location: {
      href: `http://127.0.0.1:${port}/`,
      protocol: "http:",
      host: `127.0.0.1:${port}`,
      pathname: "/",
    },
  };
  client = await import("../../socket/client-control");
});

afterAll(async () => {
  for (const socket of helperSockets) socket.destroy();
  await new Promise<void>((resolve) => helper.close(() => resolve()));
  rmSync(helperPath, { force: true });
  preview?.stop(true);
  action.mockRestore();
  state.restore();
});

it("opcode 3 audio and opcode 4 stop go from the browser encoder through ws to the helper", async () => {
  let stopped = 0;
  const offStopped = client.onMicStopped(UDID, () => {
    stopped++;
  });
  try {
    const enabled = await client.runHostAction("mic.enable", { udid: UDID, source: "stream" });
    expect(enabled.exitCode).toBe(0);

    // Opcode 3: one 20 ms chunk at 44.1 kHz. The view starts at an odd offset of its buffer.
    const backing = new Uint8Array(1 + 882 * 2);
    const chunk = backing.subarray(1);
    for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7 + 3) & 0xff;
    expect(client.sendMicAudio(UDID, chunk, 44_100)).toBe("sent");
    await until(() => framedChunks(received).length === 1);
    expect(handshakes).toEqual([
      { action: "audio", sampleRate: 44_100, channels: 1, selection: SELECTION },
    ]);
    expect(framedChunks(received)[0]!.equals(Buffer.from(chunk))).toBe(true);

    // The largest chunk that the wire takes passes the server's message limit.
    const large = new Uint8Array(MAX_MIC_PCM_BYTES);
    for (let i = 0; i < large.length; i++) large[i] = (i * 13 + 1) & 0xff;
    expect(client.sendMicAudio(UDID, large, 44_100)).toBe("sent");
    await until(() => framedChunks(received).length === 2, 5000);
    expect(framedChunks(received)[1]!.equals(Buffer.from(large))).toBe(true);
    expect(stopped).toBe(0);

    // Opcode 4: the server ends this socket's claim and closes the helper's audio connection.
    client.stopMicAudio(UDID);
    await until(() => helperSockets[0]!.destroyed || helperSockets[0]!.readableEnded);

    // Audio after the stop gets one `{ micStopped }`, and reaches no helper.
    expect(client.sendMicAudio(UDID, chunk, 44_100)).toBe("sent");
    await until(() => stopped === 1);
    expect(client.sendMicAudio(UDID, chunk, 44_100)).toBe("sent");
    await Bun.sleep(100);
    expect(stopped).toBe(1);
    expect(helperSockets).toHaveLength(1);
    expect(framedChunks(received)).toHaveLength(2);
  } finally {
    offStopped();
  }
});
