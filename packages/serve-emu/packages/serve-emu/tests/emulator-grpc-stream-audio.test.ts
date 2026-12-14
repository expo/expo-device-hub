import http2 from "node:http2";
import type { ServerHttp2Stream } from "node:http2";
import { describe, expect, test } from "bun:test";
import {
  decodeAudioPacket,
  EmulatorGrpcClient,
  type EmulatorAudioPacket,
  GrpcMessageParser,
} from "../src/emulator-grpc.ts";
import { grpcFrame } from "./fixtures/grpc.ts";

const STEREO_48K = { samplingRate: 48_000, channels: "stereo", sampleFormat: "s16" } as const;
// samplingRate 48000 (varint 80 f7 02), Stereo, AUD_FMT_S16; the input-only mode is omitted.
const STEREO_48K_BYTES = [0x08, 0x80, 0xf7, 0x02, 0x10, 0x01, 0x18, 0x01];

function audioPacketBytes(audio: number[], timestampUs = 0x81, format = STEREO_48K_BYTES) {
  // format (field 1), timestamp (field 2, varint 81 01 for 0x81), audio (field 3).
  return Buffer.from([
    0x0a,
    format.length,
    ...format,
    0x10,
    ...(timestampUs === 0x81 ? [0x81, 0x01] : [timestampUs]),
    0x1a,
    audio.length,
    ...audio,
  ]);
}

describe("decodeAudioPacket", () => {
  test("decodes the format, timestamp, and samples", () => {
    expect(decodeAudioPacket(audioPacketBytes([1, 2, 3, 4]))).toEqual({
      format: STEREO_48K,
      timestampUs: 0x81n,
      audio: Buffer.from([1, 2, 3, 4]),
    });
  });

  test("applies the proto3 defaults, and merges a format sent in parts", () => {
    expect(decodeAudioPacket(Buffer.from([0x1a, 0x01, 0x80])).format).toEqual({
      samplingRate: 48_000,
      channels: "mono",
      sampleFormat: "u8",
    });
    // A format in two parts (stereo, then s16) merges, and its sampling rate is the default.
    const parts = Buffer.from([0x0a, 0x02, 0x10, 0x01, 0x0a, 0x02, 0x18, 0x01]);
    expect(decodeAudioPacket(parts).format).toEqual(STEREO_48K);
    // Each part ends at its own length: a varint cut short there is an error.
    const cut = Buffer.from([0x0a, 0x02, 0x08, 0x80, 0x0a, 0x03, 0x01, 0x10, 0x01]);
    expect(() => decodeAudioPacket(cut)).toThrow("truncated protobuf varint");
  });

  test("rejects enum values that this client does not know", () => {
    expect(() => decodeAudioPacket(Buffer.from([0x0a, 0x02, 0x10, 0x07]))).toThrow(
      "unknown audio channels value 7",
    );
    expect(() => decodeAudioPacket(Buffer.from([0x0a, 0x02, 0x18, 0x05]))).toThrow(
      "unknown audio sample format value 5",
    );
    // samplingRate 96000 (varint 80 ee 05), and a 10-byte varint (2^64 - 1).
    expect(() => decodeAudioPacket(Buffer.from([0x0a, 0x04, 0x08, 0x80, 0xee, 0x05]))).toThrow(
      "audio sampling rate 96000 is out of range",
    );
    const huge = [0x08, ...Array(9).fill(0xff), 0x01];
    expect(() => decodeAudioPacket(Buffer.from([0x0a, huge.length, ...huge]))).toThrow(
      "is out of range",
    );
  });
});

type StreamServer = {
  client: EmulatorGrpcClient;
  requests: Buffer[];
  headers: http2.IncomingHttpHeaders[];
  close(): Promise<void>;
};

/** An HTTP/2 server that reads one request message, then lets `respond` answer the call. */
async function streamServer(
  respond: (stream: ServerHttp2Stream) => void,
  clientOptions: { streamInactivityTimeoutMs?: number } = {},
): Promise<StreamServer> {
  const requests: Buffer[] = [];
  const headers: http2.IncomingHttpHeaders[] = [];
  const server = http2.createServer();
  server.on("stream", (stream: ServerHttp2Stream, requestHeaders) => {
    headers.push(requestHeaders);
    const parser = new GrpcMessageParser(1024, (message) => requests.push(message));
    stream.on("data", (chunk: Buffer) => parser.push(chunk));
    stream.on("error", () => {});
    stream.on("end", () => respond(stream));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  const client = new EmulatorGrpcClient(
    { port: address.port, token: "t", avdName: null },
    clientOptions,
  );
  return {
    client,
    requests,
    headers,
    close: async () => {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendPackets(stream: ServerHttp2Stream, packets: Buffer[], status: string, message = "") {
  stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
  stream.on("wantTrailers", () =>
    stream.sendTrailers({
      "grpc-status": status,
      ...(message ? { "grpc-message": encodeURIComponent(message) } : {}),
    }),
  );
  for (const packet of packets) stream.write(grpcFrame(packet));
  stream.end();
}

describe("EmulatorGrpcClient.streamAudio", () => {
  test("refuses an endpoint without a token, before it connects", async () => {
    const client = new EmulatorGrpcClient({ port: 1, token: null, avdName: null });
    const call = client.streamAudio(STEREO_48K, () => {}, new AbortController().signal);
    await expect(call).rejects.toThrow("streamAudio needs a gRPC endpoint with a token");
    client.close();
  });

  test("asks for 48 kHz stereo s16 with the token, and delivers each packet", async () => {
    const server = await streamServer((stream) =>
      sendPackets(stream, [audioPacketBytes([1, 0, 2, 0]), audioPacketBytes([3, 0, 4, 0])], "0"),
    );
    try {
      const packets: EmulatorAudioPacket[] = [];
      await server.client.streamAudio(
        STEREO_48K,
        (packet) => packets.push(packet),
        new AbortController().signal,
      );
      expect(server.headers[0]?.[":path"]).toBe(
        "/android.emulation.control.EmulatorController/streamAudio",
      );
      expect(server.headers[0]?.authorization).toBe("Bearer t");
      expect(server.requests).toEqual([Buffer.from(STEREO_48K_BYTES)]);
      expect(packets.map((packet) => [...packet.audio])).toEqual([
        [1, 0, 2, 0],
        [3, 0, 4, 0],
      ]);
    } finally {
      await server.close();
    }
  });

  test("rejects with the grpc-status when the emulator fails the call", async () => {
    const server = await streamServer((stream) =>
      sendPackets(stream, [], "14", "emulator shutting down"),
    );
    try {
      await expect(
        server.client.streamAudio(STEREO_48K, () => {}, new AbortController().signal),
      ).rejects.toThrow("streamAudio: grpc-status 14 (emulator shutting down)");
    } finally {
      await server.close();
    }
  });

  test("rejects a packet that it cannot decode, and cancels the call", async () => {
    let closed!: Promise<void>;
    const server = await streamServer((stream) => {
      closed = new Promise((resolve) => stream.on("close", () => resolve()));
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      // The emulator keeps the call open; the client must end it.
      stream.write(grpcFrame(Buffer.from([0x0a, 0x02, 0x10, 0x07])));
    });
    try {
      await expect(
        server.client.streamAudio(STEREO_48K, () => {}, new AbortController().signal),
      ).rejects.toThrow("unknown audio channels value 7");
      await closed;
    } finally {
      await server.close();
    }
  });

  test("rejects a message above the audio size bound", async () => {
    const server = await streamServer((stream) => {
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      const header = Buffer.alloc(5);
      header.writeUInt32BE(1024 * 1024, 1);
      stream.write(header);
    });
    try {
      await expect(
        server.client.streamAudio(STEREO_48K, () => {}, new AbortController().signal),
      ).rejects.toThrow(/exceeds/);
    } finally {
      await server.close();
    }
  });

  test("rejects when the stream ends without a grpc-status", async () => {
    const server = await streamServer((stream) => {
      // An emulator that exits mid-call: data, then the stream ends with no trailers.
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      stream.write(grpcFrame(audioPacketBytes([1, 0, 2, 0])));
      stream.end();
    });
    try {
      const packets: EmulatorAudioPacket[] = [];
      await expect(
        server.client.streamAudio(
          STEREO_48K,
          (packet) => packets.push(packet),
          new AbortController().signal,
        ),
      ).rejects.toThrow("streamAudio: stream closed without grpc status");
      expect(packets).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  test("stays open through silence longer than the stream inactivity timeout", async () => {
    const server = await streamServer(
      (stream) => {
        // The emulator sends nothing while the device plays nothing.
        stream.respond({ ":status": 200, "content-type": "application/grpc" });
      },
      { streamInactivityTimeoutMs: 25 },
    );
    try {
      const abort = new AbortController();
      let settled = false;
      const call = server.client.streamAudio(STEREO_48K, () => {}, abort.signal);
      void call.finally(() => (settled = true));
      await Bun.sleep(150);
      expect(settled).toBe(false);
      abort.abort();
      await expect(call).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("resolves without an error when the caller aborts an open call", async () => {
    let serverStream: ServerHttp2Stream | null = null;
    let closed!: Promise<void>;
    const server = await streamServer((stream) => {
      serverStream = stream;
      closed = new Promise((resolve) => stream.on("close", () => resolve()));
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      stream.write(grpcFrame(audioPacketBytes([5, 0, 6, 0])));
      // Keep the call open, as the emulator does while the device plays nothing.
    });
    try {
      const abort = new AbortController();
      const packets: EmulatorAudioPacket[] = [];
      const call = server.client.streamAudio(
        STEREO_48K,
        (packet) => {
          packets.push(packet);
          abort.abort(new Error("no listeners"));
        },
        abort.signal,
      );
      await expect(call).resolves.toBeUndefined();
      expect(packets).toHaveLength(1);
      expect(serverStream).not.toBeNull();
      // The abort cancels the HTTP/2 stream, so the emulator stops sending.
      await closed;
    } finally {
      await server.close();
    }
  });
});
