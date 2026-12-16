import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subscribeAimVideo } from "../src/aim-video.ts";
import { FramedReader } from "../src/scrcpy.ts";

describe.skipIf(process.platform === "win32")("AIM compositor subscription", () => {
  let directory: string;
  let path: string;
  let server: Server;
  let peer: Socket | undefined;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "aim-"));
    path = join(directory, "video");
    server = createServer((socket) => {
      peer = socket;
    });
    server.listen(path);
    await once(server, "listening");
  });
  afterEach(async () => {
    peer?.destroy();
    peer = undefined;
    await new Promise<void>((done) => server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  });

  test("subscribes with capture settings, reads v4 video and requests an IDR on the same socket", async () => {
    const accepted = once(server, "connection");
    const opening = subscribeAimVideo(path, {
      serial: "example-device",
      maxSize: 1920,
      maxFps: 120,
      bitRate: 8_000_000,
    });
    const [socket] = (await accepted) as [Socket];
    const incoming = new FramedReader(socket);
    expect((await incoming.read(20, "header")).toString("hex")).toBe(
      "41494d56000000010000078000000078007a1200",
    );

    const name = Buffer.alloc(65);
    name.write("Example display", 1);
    socket.write(name);
    socket.write(
      Buffer.from("68323634800000000000043800000780200000000000002a000000050000000165", "hex"),
    );
    const session = await opening;
    try {
      expect(session.meta).toEqual({
        deviceName: "Example display",
        codecId: "h264",
        width: 1080,
        height: 1920,
      });
      expect(await session.readFrame()).toMatchObject({ type: "frame", pts: 42n, isKey: true });
      await session.resetVideo(new AbortController().signal);
      expect(await incoming.read(1, "header")).toEqual(Buffer.from([17]));
    } finally {
      session.close();
    }
    socket.resume();
    await once(socket, "close");
  });

  test("cancels a connected producer that never sends its preamble", async () => {
    const cancel = new AbortController();
    const accepted = once(server, "connection");
    const opening = subscribeAimVideo(path, { serial: "example-device", signal: cancel.signal });
    const [socket] = (await accepted) as [Socket];
    socket.resume();
    const closed = once(socket, "close");
    cancel.abort();
    await expect(opening).rejects.toThrow("AIM video handshake cancelled");
    await closed;
  });

  test("closes a producer that offers a different codec", async () => {
    const accepted = once(server, "connection");
    const opening = subscribeAimVideo(path, { serial: "example-device" });
    const [socket] = (await accepted) as [Socket];
    await new FramedReader(socket).read(20, "header");
    const closed = once(socket, "close");
    const preamble = Buffer.alloc(81);
    preamble.write("h265", 65);
    preamble.writeUInt32BE(0x80000000, 69);
    preamble.writeUInt32BE(1080, 73);
    preamble.writeUInt32BE(1920, 77);
    socket.write(preamble);
    await expect(opening).rejects.toThrow("expected scrcpy v4 H.264");
    await closed;
  });
});
