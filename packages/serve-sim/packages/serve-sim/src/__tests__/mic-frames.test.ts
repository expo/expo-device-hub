import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import net from "net";
import { dirname } from "path";
import {
  applyMicActionResult,
  claimMicAudioStream,
  closeMicAudioStream,
  closeMicAudioStreams,
  micAudioStreamLost,
  ownsMicAudioStream,
  writeMicAudio,
} from "../capabilities/mic/frames";
import { micHelperSocketFile } from "../capabilities/mic/helper";
import { micActionResultForPreview } from "../capabilities/mic/preview";
import {
  MAX_MIC_PCM_BYTES,
  MAX_MIC_SAMPLE_RATE,
  MIN_MIC_SAMPLE_RATE,
} from "../socket/control-utils";

// A stand-in helper process: 16 hex digits, and the tokens of its stream selections.
const INSTANCE = "0123456789abcdef";
const OTHER_INSTANCE = "fedcba9876543210";
const TOKEN = `${INSTANCE}-1`;
// What the helper replies to an `audio` handshake that it accepts.
const ACCEPT = `{"ok":true,"audio":true,"helperInstance":"${INSTANCE}"}\n`;

const owners: symbol[] = [];
const servers: net.Server[] = [];
const peers: net.Socket[] = [];
const socketPaths: string[] = [];

function owner(): symbol {
  const value = Symbol("mic-test-owner");
  owners.push(value);
  return value;
}

function pcmChunk(samples: number, fillValue = 0x1234): Buffer {
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(fillValue, i * 2);
  }
  return buf;
}

async function until(check: () => boolean, timeout = 1500): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("mic transport condition timed out");
    await Bun.sleep(5);
  }
}

async function helper(connected: (socket: net.Socket) => void): Promise<string> {
  const udid = randomUUID().toUpperCase();
  const path = micHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  socketPaths.push(path);
  const server = net.createServer((socket) => {
    peers.push(socket);
    connected(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return udid;
}

function parseFramedChunks(bytes: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    if (offset + 4 + len > bytes.length) break;
    chunks.push(bytes.subarray(offset + 4, offset + 4 + len));
    offset += 4 + len;
  }
  return chunks;
}

afterEach(async () => {
  for (const value of owners.splice(0)) closeMicAudioStreams(value);
  for (const socket of peers.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  for (const path of socketPaths.splice(0)) rmSync(path, { force: true });
});

test("accepts a split handshake, queues PCM during handshake, and flushes length-prefixed chunks", async () => {
  let peer: net.Socket | undefined;
  let handshake = "";
  const received: Buffer[] = [];
  const udid = await helper((socket) => {
    peer = socket;
    socket.once("data", (chunk) => {
      handshake = chunk.toString();
      socket.write(ACCEPT.slice(0, 6));
      socket.on("data", (data: Buffer) => received.push(data));
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  const first = pcmChunk(8, 100);
  const second = pcmChunk(8, 200);
  expect(writeMicAudio(udid, 48_000, first, sender)).toBe(true);
  await until(() => handshake.length > 0);
  expect(JSON.parse(handshake)).toEqual({
    action: "audio",
    sampleRate: 48_000,
    channels: 1,
    selection: TOKEN,
  });
  expect(writeMicAudio(udid, 48_000, second, sender)).toBe(true);
  expect(received).toHaveLength(0);

  peer!.write(ACCEPT.slice(6));
  await until(() => Buffer.concat(received).length >= 2 * (4 + first.length));
  const chunks = parseFramedChunks(Buffer.concat(received));
  expect(chunks).toHaveLength(2);
  expect(chunks[0]!.equals(first)).toBe(true);
  expect(chunks[1]!.equals(second)).toBe(true);
});

test("changing sampleRate closes the old socket and reopens with a fresh handshake", async () => {
  const handshakes: Array<Record<string, unknown>> = [];
  const sockets: net.Socket[] = [];
  const receivedByConn: Buffer[][] = [];

  const udid = await helper((socket) => {
    sockets.push(socket);
    const bucket: Buffer[] = [];
    receivedByConn.push(bucket);
    socket.once("data", (chunk) => {
      handshakes.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      socket.write(ACCEPT);
      socket.on("data", (data: Buffer) => bucket.push(data));
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);

  const chunk44k = pcmChunk(16, 441);
  expect(writeMicAudio(udid, 44_100, chunk44k, sender)).toBe(true);
  await until(() => Buffer.concat(receivedByConn[0] ?? []).length >= 4 + chunk44k.length);
  expect(handshakes[0]).toEqual({
    action: "audio",
    sampleRate: 44_100,
    channels: 1,
    selection: TOKEN,
  });

  const chunk48k = pcmChunk(16, 480);
  expect(writeMicAudio(udid, 48_000, chunk48k, sender)).toBe(true);
  await until(() => sockets.length === 2);
  await until(() => sockets[0]!.destroyed);
  await until(() => Buffer.concat(receivedByConn[1] ?? []).length >= 4 + chunk48k.length);

  // A subsequent write after the old socket's close must reuse the replacement stream.
  const second48k = pcmChunk(16, 481);
  expect(writeMicAudio(udid, 48_000, second48k, sender)).toBe(true);
  await until(
    () =>
      Buffer.concat(receivedByConn[1] ?? []).length >= 4 + chunk48k.length + 4 + second48k.length,
  );

  expect(sockets).toHaveLength(2);
  expect(handshakes[1]).toEqual({
    action: "audio",
    sampleRate: 48_000,
    channels: 1,
    selection: TOKEN,
  });
  const received48k = parseFramedChunks(Buffer.concat(receivedByConn[1]!));
  expect(received48k).toHaveLength(2);
  expect(received48k[0]!.equals(chunk48k)).toBe(true);
  expect(received48k[1]!.equals(second48k)).toBe(true);
});

test("rejects empty, odd-byte, oversized, and invalid-sampleRate chunks without opening the helper socket", async () => {
  let connections = 0;
  const udid = await helper((socket) => {
    connections++;
    socket.once("data", () => socket.write(ACCEPT));
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);

  expect(writeMicAudio(udid, 48_000, Buffer.alloc(0), sender)).toBe(false);
  expect(writeMicAudio(udid, 48_000, Buffer.alloc(3), sender)).toBe(false);
  expect(writeMicAudio(udid, 48_000, Buffer.alloc(MAX_MIC_PCM_BYTES + 2), sender)).toBe(false);
  expect(writeMicAudio(udid, MIN_MIC_SAMPLE_RATE - 1, pcmChunk(8), sender)).toBe(false);
  expect(writeMicAudio(udid, MAX_MIC_SAMPLE_RATE + 1, pcmChunk(8), sender)).toBe(false);
  expect(writeMicAudio(udid, 48_000.5, pcmChunk(8), sender)).toBe(false);
  expect(writeMicAudio(udid, Number.NaN, pcmChunk(8), sender)).toBe(false);
  await Bun.sleep(50);
  expect(connections).toBe(0);

  expect(writeMicAudio(udid, 48_000, Buffer.alloc(MAX_MIC_PCM_BYTES, 1), sender)).toBe(true);
  await until(() => connections === 1);
  expect(connections).toBe(1);
});

test("queues normal chunks during backpressure and flushes in FIFO order on drain", async () => {
  let peer: net.Socket | undefined;
  const received: Buffer[] = [];
  let handshakeDone = false;

  const udid = await helper((socket) => {
    peer = socket;
    socket.once("data", () => {
      socket.write(ACCEPT);
      handshakeDone = true;
      socket.on("data", (data: Buffer) => received.push(data));
      socket.pause();
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);

  // Fill kernel + stream write buffer so socket enters draining mode.
  const filler = pcmChunk(128 * 1024, 1); // 256 KiB (MAX_MIC_PCM_BYTES)
  expect(writeMicAudio(udid, 48_000, filler, sender)).toBe(true);
  await until(() => handshakeDone);
  await Bun.sleep(20);
  for (let i = 0; i < 8; i++) {
    expect(writeMicAudio(udid, 48_000, filler, sender)).toBe(true);
  }

  // Push small marked chunks while draining; they should queue in FIFO order without dropping.
  const markers = [11, 22, 33, 44].map((v) => pcmChunk(1024, v)); // 4 * 2 KiB = 8 KiB
  for (const marker of markers) {
    expect(writeMicAudio(udid, 48_000, marker, sender)).toBe(true);
  }

  peer!.resume();
  const expectedTail = markers.length * (4 + markers[0]!.length);
  await until(() => {
    const chunks = parseFramedChunks(Buffer.concat(received));
    return chunks.length >= markers.length && chunks.at(-1)!.readInt16LE(0) === 44;
  }, 5000);

  const chunks = parseFramedChunks(Buffer.concat(received));
  const tailValues = chunks.slice(-markers.length).map((c) => c.readInt16LE(0));
  expect(tailValues).toEqual([11, 22, 33, 44]);
  expect(Buffer.concat(received).length).toBeGreaterThanOrEqual(expectedTail);
  expect(peer!.destroyed).toBe(false);
});

test("drops oldest queued chunks when pending buffer overflows during handshake", async () => {
  let peer: net.Socket | undefined;
  let handshakeSeen = false;
  const received: Buffer[] = [];

  const udid = await helper((socket) => {
    peer = socket;
    socket.once("data", () => {
      handshakeSeen = true;
      socket.on("data", (data: Buffer) => received.push(data));
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);

  // Each chunk is 16 KiB (8192 samples). Queueing 6 chunks = 96 KiB > 64 KiB cap,
  // so the oldest 2 chunks (values 1 and 2) must be dropped and 3, 4, 5, 6 preserved.
  for (let i = 1; i <= 6; i++) {
    expect(writeMicAudio(udid, 48_000, pcmChunk(8192, i), sender)).toBe(true);
  }
  await until(() => handshakeSeen);
  peer!.write(ACCEPT);

  await until(() => parseFramedChunks(Buffer.concat(received)).length >= 4, 3000);
  await Bun.sleep(30);
  const values = parseFramedChunks(Buffer.concat(received)).map((c) => c.readInt16LE(0));
  expect(values).toEqual([3, 4, 5, 6]);
});

test("keeps a single chunk larger than MAX_PENDING_BYTES by dropping older queued chunks", async () => {
  let peer: net.Socket | undefined;
  let handshakeSeen = false;
  const received: Buffer[] = [];

  const udid = await helper((socket) => {
    peer = socket;
    socket.once("data", () => {
      handshakeSeen = true;
      socket.on("data", (data: Buffer) => received.push(data));
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);

  const older = pcmChunk(1024, 1);
  const oversizedPending = pcmChunk(40 * 1024, 9); // 80 KiB > 64 KiB pending cap, <= 256 KiB max chunk
  expect(writeMicAudio(udid, 48_000, older, sender)).toBe(true);
  expect(writeMicAudio(udid, 48_000, oversizedPending, sender)).toBe(true);

  await until(() => handshakeSeen);
  peer!.write(ACCEPT);

  await until(() => Buffer.concat(received).length >= 4 + oversizedPending.length, 3000);
  await Bun.sleep(30);
  const chunks = parseFramedChunks(Buffer.concat(received));
  expect(chunks).toHaveLength(1);
  expect(chunks[0]!.length).toBe(oversizedPending.length);
  expect(chunks[0]!.readInt16LE(0)).toBe(9);
});

test("a helper that stops reading is dropped at the idle deadline while audio chunks keep coming", async () => {
  let connections = 0;
  const udid = await helper((socket) => {
    connections++;
    socket.once("data", () => {
      socket.write(ACCEPT);
      socket.pause();
    });
  });

  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  const large = Buffer.alloc(MAX_MIC_PCM_BYTES, 1);
  // Queue a full 256 KiB chunk that flushes once the paused peer answers the handshake, putting
  // the socket into draining=true so subsequent chunks queue instead of refreshing idle.
  writeMicAudio(udid, 48_000, large, sender);

  const small = pcmChunk(480, 7);
  const sending = setInterval(() => writeMicAudio(udid, 48_000, small, sender), 100);
  try {
    // Must reconnect once the idle timeout drops the hung socket (~10s), even though writes keep arriving.
    await until(() => connections > 1, 13_000);
  } finally {
    clearInterval(sending);
  }
}, 16_000);

test("old owner teardown cannot disconnect a replacement stream", async () => {
  let connections = 0;
  let latest: net.Socket | undefined;
  const udid = await helper((socket) => {
    connections++;
    latest = socket;
    socket.once("data", () => socket.write(ACCEPT));
  });

  const first = owner();
  const second = owner();
  const chunk = pcmChunk(32, 5);

  claimMicAudioStream(udid, first, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, first)).toBe(true);
  await until(() => connections === 1);

  claimMicAudioStream(udid, second, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, second)).toBe(true);
  await until(() => connections === 2);

  for (let i = 0; i < 5; i++) expect(writeMicAudio(udid, 48_000, chunk, first)).toBe(false);
  closeMicAudioStreams(first);
  closeMicAudioStream(udid, first);
  await Bun.sleep(20);
  expect(ownsMicAudioStream(udid, second)).toBe(true);
  expect(writeMicAudio(udid, 48_000, chunk, second)).toBe(true);
  expect(connections).toBe(2);
  expect(latest!.destroyed).toBe(false);

  closeMicAudioStream(udid, second);
  await until(() => latest!.destroyed);
  expect(writeMicAudio(udid, 48_000, chunk, second)).toBe(false);
});

test("normalizes mixed-case UDIDs across claim, ownership, write, lost, and close", async () => {
  let connections = 0;
  const received: Buffer[] = [];
  const upper = await helper((socket) => {
    connections++;
    socket.once("data", () => {
      socket.write(ACCEPT);
      socket.on("data", (data: Buffer) => received.push(data));
    });
  });
  const lower = upper.toLowerCase();
  const sender = owner();
  const chunk = pcmChunk(16, 99);

  claimMicAudioStream(lower, sender, TOKEN);
  expect(ownsMicAudioStream(upper, sender)).toBe(true);
  expect(ownsMicAudioStream(lower, sender)).toBe(true);
  expect(micAudioStreamLost(lower)).toBe(false);
  expect(micAudioStreamLost(upper)).toBe(false);

  expect(writeMicAudio(upper, 48_000, chunk, sender)).toBe(true);
  expect(writeMicAudio(lower, 48_000, chunk, sender)).toBe(true);
  await until(() => parseFramedChunks(Buffer.concat(received)).length === 2);
  expect(connections).toBe(1);

  closeMicAudioStream(upper, sender);
  expect(ownsMicAudioStream(lower, sender)).toBe(false);
});

test("a handshake reply past its bound ends the claim instead of a reconnect for every chunk", async () => {
  let connections = 0;
  let peer: net.Socket | undefined;
  const udid = await helper((socket) => {
    connections++;
    peer = socket;
    socket.once("data", () => socket.write(Buffer.alloc(4097, 32)));
  });
  const sender = owner();
  const chunk = pcmChunk(8);
  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(true);
  await until(() => !!peer?.destroyed);
  await until(() => micAudioStreamLost(udid));
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
  for (let i = 0; i < 5; i++) expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
  await Bun.sleep(50);
  expect(connections).toBe(1);
});

test("closes an incomplete handshake at its deadline", async () => {
  let peer: net.Socket | undefined;
  const udid = await helper((socket) => {
    peer = socket;
    socket.once("data", () => socket.write('{"ok":'));
  });
  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8), sender)).toBe(true);
  await until(() => !!peer?.destroyed, 4000);
}, 5000);

test("unclaimed senders cannot open a stream, and a mid-stream socket close preserves the claim", async () => {
  let connections = 0;
  let latest: net.Socket | undefined;
  const udid = await helper((socket) => {
    connections++;
    latest = socket;
    socket.once("data", () => socket.write(ACCEPT));
  });
  const sender = owner();
  const stranger = owner();
  const chunk = pcmChunk(8, 12);

  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
  await Bun.sleep(20);
  expect(connections).toBe(0);

  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(true);
  await until(() => connections === 1);

  latest!.destroy();
  await Bun.sleep(20);
  expect(writeMicAudio(udid, 48_000, chunk, stranger)).toBe(false);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(true);
  await until(() => connections === 2);
});

test("a helper that refuses the stream marks it lost instead of retrying every chunk", async () => {
  let handshakes = 0;
  const udid = await helper((socket) => {
    socket.once("data", () => {
      handshakes++;
      socket.write('{"ok":false,"error":"Select the stream source before sending audio."}\n');
    });
  });
  const sender = owner();
  const chunk = pcmChunk(8, 3);
  claimMicAudioStream(udid, sender, TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);

  writeMicAudio(udid, 48_000, chunk, sender);
  await until(() => micAudioStreamLost(udid));
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
  for (let i = 0; i < 5; i++) expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
  await Bun.sleep(50);
  expect(handshakes).toBe(1);

  claimMicAudioStream(udid, owner(), TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);
});

test("the handshake names the stream selection of the claim", async () => {
  let handshake = "";
  const udid = await helper((socket) => {
    socket.once("data", (chunk) => {
      handshake = chunk.toString();
    });
  });
  const sender = owner();
  expect(claimMicAudioStream(udid, sender, `${INSTANCE}-42`)).toBe(true);
  writeMicAudio(udid, 48_000, pcmChunk(8, 1), sender);
  await until(() => handshake.length > 0);
  expect(JSON.parse(handshake)).toEqual({
    action: "audio",
    sampleRate: 48_000,
    channels: 1,
    selection: `${INSTANCE}-42`,
  });
});

test("a claim without a stream selection token is not made, and ends an earlier claim", async () => {
  let connections = 0;
  const udid = await helper(() => {
    connections++;
  });
  const first = owner();
  const second = owner();
  expect(claimMicAudioStream(udid, first, TOKEN)).toBe(true);

  // Not a token: no helper instance, a counter of an earlier helper revision, an uppercase
  // instance, and a count of 0.
  for (const selection of ["", "1", "0123456789abcde-1", "0123456789ABCDEF-1", `${INSTANCE}-0`]) {
    expect(claimMicAudioStream(udid, second, selection)).toBe(false);
    expect(ownsMicAudioStream(udid, second)).toBe(false);
  }
  expect(ownsMicAudioStream(udid, first)).toBe(false);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8, 1), first)).toBe(false);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8, 1), second)).toBe(false);
  await Bun.sleep(30);
  expect(connections).toBe(0);
});

test("a handshake that another helper process accepts ends the claim", async () => {
  // A process that does not check the token replies ok. Its reply has its own instance, not the
  // instance that made the token of this claim.
  let handshakes = 0;
  const udid = await helper((socket) => {
    socket.once("data", () => {
      handshakes++;
      socket.write(`{"ok":true,"audio":true,"helperInstance":"${OTHER_INSTANCE}"}\n`);
    });
  });
  const sender = owner();
  const chunk = pcmChunk(8, 6);
  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(true);
  await until(() => micAudioStreamLost(udid));
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
  for (let i = 0; i < 5; i++) expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
  await Bun.sleep(50);
  expect(handshakes).toBe(1);
});

test("a handshake reply with no helper instance ends the claim", async () => {
  const udid = await helper((socket) => {
    socket.once("data", () => socket.write('{"ok":true,"audio":true}\n'));
  });
  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8, 6), sender)).toBe(true);
  await until(() => micAudioStreamLost(udid));
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
});

test("a claim ends when its helper is gone and another helper process has the socket", async () => {
  // Models the helper: it accepts only its own current token.
  let instance = INSTANCE;
  const handshakes: unknown[] = [];
  const sockets: net.Socket[] = [];
  const udid = await helper((socket) => {
    sockets.push(socket);
    socket.once("data", (chunk) => {
      const named = (JSON.parse(chunk.toString()) as { selection?: unknown }).selection;
      handshakes.push(named);
      socket.write(
        named === `${instance}-1`
          ? `{"ok":true,"audio":true,"helperInstance":"${instance}"}\n`
          : `{"ok":false,"error":"This stream selection is from another mic helper process.","helperInstance":"${instance}"}\n`,
      );
    });
  });
  const sender = owner();
  const chunk = pcmChunk(8, 7);
  claimMicAudioStream(udid, sender, TOKEN);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(true);
  await until(() => handshakes.length === 1);
  expect(ownsMicAudioStream(udid, sender)).toBe(true);

  // The helper restarts. The first selection of the new process has the count 1 again.
  instance = OTHER_INSTANCE;
  sockets[0]!.destroy();
  await Bun.sleep(20);
  expect(ownsMicAudioStream(udid, sender)).toBe(true);
  writeMicAudio(udid, 48_000, chunk, sender);
  await until(() => micAudioStreamLost(udid));
  expect(handshakes).toEqual([TOKEN, TOKEN]);
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
  expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
});

test("stale dropped stream socket events do not poison a replacement stream", async () => {
  const handshakes: Array<Record<string, unknown>> = [];
  const sockets: net.Socket[] = [];
  const received: Buffer[] = [];
  const udid = await helper((socket) => {
    sockets.push(socket);
    const connIndex = sockets.length;
    socket.once("data", (chunk) => {
      handshakes.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      if (connIndex === 2) {
        socket.write(ACCEPT);
        socket.on("data", (data: Buffer) => received.push(data));
      }
    });
  });

  const first = owner();
  const second = owner();
  claimMicAudioStream(udid, first, `${INSTANCE}-1`);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8, 1), first)).toBe(true);
  await until(() => handshakes.length === 1);

  // Replace the claim while the first socket's handshake is still pending.
  claimMicAudioStream(udid, second, `${INSTANCE}-2`);
  const secondChunk = pcmChunk(8, 22);
  expect(writeMicAudio(udid, 48_000, secondChunk, second)).toBe(true);
  await until(() => handshakes.length === 2);

  // Late refusal and close on the old socket must not mark the new stream lost or clear its claim.
  sockets[0]!.write(
    '{"ok":false,"error":"The stream source was selected again after this claim."}\n',
  );
  sockets[0]!.end();
  await until(() => parseFramedChunks(Buffer.concat(received)).length >= 1);
  await Bun.sleep(30);

  expect(micAudioStreamLost(udid)).toBe(false);
  expect(ownsMicAudioStream(udid, second)).toBe(true);
  const thirdChunk = pcmChunk(8, 33);
  expect(writeMicAudio(udid, 48_000, thirdChunk, second)).toBe(true);
  await until(() => parseFramedChunks(Buffer.concat(received)).length >= 2);
  expect(handshakes).toEqual([
    { action: "audio", sampleRate: 48_000, channels: 1, selection: `${INSTANCE}-1` },
    { action: "audio", sampleRate: 48_000, channels: 1, selection: `${INSTANCE}-2` },
  ]);
});

test("a non-JSON handshake reply marks the stream lost instead of retrying every chunk", async () => {
  let handshakes = 0;
  const udid = await helper((socket) => {
    socket.once("data", () => {
      handshakes++;
      socket.write("not json\n");
    });
  });
  const sender = owner();
  const chunk = pcmChunk(8, 4);
  claimMicAudioStream(udid, sender, TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);

  writeMicAudio(udid, 48_000, chunk, sender);
  await until(() => micAudioStreamLost(udid));
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
  for (let i = 0; i < 5; i++) expect(writeMicAudio(udid, 48_000, chunk, sender)).toBe(false);
  await Bun.sleep(50);
  expect(handshakes).toBe(1);

  claimMicAudioStream(udid, owner(), TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);
});

test("a socket file left by a crashed helper marks the stream lost", async () => {
  const udid = randomUUID().toUpperCase();
  const path = micHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  const crashed = spawn(
    process.execPath,
    [
      "-e",
      'require("net").createServer().listen(process.argv[1], () => console.log("ready"))',
      path,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise((resolve) => crashed.stdout!.once("data", resolve));
  crashed.kill("SIGKILL");
  await new Promise((resolve) => crashed.once("exit", resolve));
  expect(existsSync(path)).toBe(true);
  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);
  try {
    writeMicAudio(udid, 48_000, pcmChunk(8, 1), sender);
    await until(() => micAudioStreamLost(udid));
    // The claim ends with the stream: a later helper at this path is another process.
    expect(ownsMicAudioStream(udid, sender)).toBe(false);
  } finally {
    rmSync(path, { force: true });
  }
});

test("a non-socket file at the helper socket path marks the stream lost", async () => {
  const udid = randomUUID().toUpperCase();
  const path = micHelperSocketFile(udid);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  expect(micAudioStreamLost(udid)).toBe(false);
  try {
    writeMicAudio(udid, 48_000, pcmChunk(8, 1), sender);
    await until(() => micAudioStreamLost(udid));
    expect(ownsMicAudioStream(udid, sender)).toBe(false);
  } finally {
    rmSync(path, { force: true });
  }
});

test("a device with no helper socket has lost its stream", () => {
  expect(micAudioStreamLost(randomUUID())).toBe(true);
});

test("audio for a device with no helper socket ends the claim", () => {
  const udid = randomUUID();
  const sender = owner();
  claimMicAudioStream(udid, sender, TOKEN);
  expect(ownsMicAudioStream(udid, sender)).toBe(true);
  expect(writeMicAudio(udid, 48_000, pcmChunk(8, 1), sender)).toBe(false);
  expect(micAudioStreamLost(udid)).toBe(true);
  expect(ownsMicAudioStream(udid, sender)).toBe(false);
});

/**
 * The result of a stream selection as `runHostActionAsync` returns it: `stdout` is what
 * `serve-sim mic` printed. The result has no token in its stdout, and serve-sim reads the token by
 * the object.
 */
function selectionResult(
  action: "mic.enable" | "mic.switch",
  udid: string,
  stdout: string,
  exitCode = 0,
) {
  return micActionResultForPreview(
    action,
    { udid, source: "stream" },
    { stdout, stderr: "", exitCode },
  );
}

const cliOutput = (count: number) =>
  JSON.stringify({ ok: true, source: "stream", streamSelection: `${INSTANCE}-${count}` });

test("applyMicActionResult claims on stream enable/switch and closes on disable or non-stream source", () => {
  const udid = randomUUID();
  const first = owner();
  const second = owner();
  const enable = (count: number, exitCode = 0) =>
    selectionResult("mic.enable", udid, cliOutput(count), exitCode);
  const switched = (count: number) => selectionResult("mic.switch", udid, cliOutput(count));

  applyMicActionResult("mic.enable", { udid, source: "stream" }, enable(1, 1), first);
  expect(ownsMicAudioStream(udid, first)).toBe(false);

  applyMicActionResult("mic.enable", { udid, source: "stream" }, enable(1), null);
  expect(ownsMicAudioStream(udid, first)).toBe(false);

  applyMicActionResult("mic.enable", { udid, source: "stream" }, enable(1), first);
  expect(ownsMicAudioStream(udid, first)).toBe(true);

  applyMicActionResult(
    "mic.switch",
    { udid: udid.toUpperCase(), source: "stream" },
    switched(2),
    second,
  );
  expect(ownsMicAudioStream(udid, first)).toBe(false);
  expect(ownsMicAudioStream(udid, second)).toBe(true);

  applyMicActionResult("mic.switch", { udid, source: "silence" }, { exitCode: 0 }, first);
  expect(ownsMicAudioStream(udid, second)).toBe(false);

  applyMicActionResult("mic.enable", { udid, source: "stream" }, enable(3), first);
  expect(ownsMicAudioStream(udid, first)).toBe(true);

  // A successful stream switch whose sending socket closed (owner === null) clears the old claim.
  applyMicActionResult("mic.switch", { udid, source: "stream" }, switched(4), null);
  expect(ownsMicAudioStream(udid, first)).toBe(false);

  applyMicActionResult("mic.enable", { udid, source: "stream" }, enable(5), first);
  expect(ownsMicAudioStream(udid, first)).toBe(true);

  applyMicActionResult("mic.disable", { udid }, { exitCode: 0 }, null);
  expect(ownsMicAudioStream(udid, first)).toBe(false);
});

test("a stream selection for which serve-sim has no token makes no claim and ends the earlier claim", () => {
  const udid = randomUUID();
  const first = owner();
  const second = owner();
  const enable = (stdout: string, sender: symbol) =>
    applyMicActionResult(
      "mic.enable",
      { udid, source: "stream" },
      selectionResult("mic.enable", udid, stdout),
      sender,
    );

  for (const stdout of [
    "",
    "null",
    "not json",
    JSON.stringify({ ok: true, source: "stream" }),
    // The counter of helper revision 1: the same number in every helper process.
    JSON.stringify({ ok: true, source: "stream", streamSelection: 1 }),
    // serve-sim keeps this string, and the relay refuses it: it does not have the token's form.
    JSON.stringify({ ok: true, source: "stream", streamSelection: "1" }),
  ]) {
    enable(JSON.stringify({ streamSelection: TOKEN }), first);
    expect(ownsMicAudioStream(udid, first)).toBe(true);
    // The helper made a new selection for `second`, so the token of `first` is not valid.
    enable(stdout, second);
    expect(ownsMicAudioStream(udid, second)).toBe(false);
    expect(ownsMicAudioStream(udid, first)).toBe(false);
  }
});

test("applyMicActionResult takes no token from stdout, and none from a copy of the result", () => {
  const udid = randomUUID();
  const first = owner();
  const second = owner();
  const claimed = () => {
    applyMicActionResult(
      "mic.enable",
      { udid, source: "stream" },
      selectionResult("mic.enable", udid, cliOutput(1)),
      first,
    );
    expect(ownsMicAudioStream(udid, first)).toBe(true);
  };

  // What a client can send back, or a caller that did not use `runHostActionAsync`: the token is
  // in the text, and serve-sim did not keep it for this object.
  claimed();
  const handMade = { exitCode: 0, stdout: cliOutput(2), stderr: "" };
  applyMicActionResult("mic.switch", { udid, source: "stream" }, handMade, second);
  expect(ownsMicAudioStream(udid, second)).toBe(false);
  expect(ownsMicAudioStream(udid, first)).toBe(false);

  // What the exec channel sends to a client: a copy of the fields of the result.
  claimed();
  const result = selectionResult("mic.switch", udid, cliOutput(2));
  expect(result.stdout).not.toContain("streamSelection");
  applyMicActionResult("mic.switch", { udid, source: "stream" }, { ...result }, second);
  expect(ownsMicAudioStream(udid, second)).toBe(false);
  expect(ownsMicAudioStream(udid, first)).toBe(false);

  // The object itself has the token.
  applyMicActionResult("mic.switch", { udid, source: "stream" }, result, second);
  expect(ownsMicAudioStream(udid, second)).toBe(true);
});

test("applyMicActionResult forwards the token that serve-sim kept to the helper handshake", async () => {
  let handshake = "";
  const udid = await helper((socket) => {
    socket.once("data", (chunk) => {
      handshake = chunk.toString();
    });
  });
  const sender = owner();
  applyMicActionResult(
    "mic.switch",
    { udid, source: "stream" },
    selectionResult("mic.switch", udid, cliOutput(9)),
    sender,
  );
  writeMicAudio(udid, 48_000, pcmChunk(8, 5), sender);
  await until(() => handshake.length > 0);
  expect(JSON.parse(handshake)).toEqual({
    action: "audio",
    sampleRate: 48_000,
    channels: 1,
    selection: `${INSTANCE}-9`,
  });
});
