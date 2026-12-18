import http2 from "node:http2";
import type { ServerHttp2Stream } from "node:http2";
import { describe, expect, test } from "bun:test";
import {
  type AudioFormatRequest,
  audioFrameBytes,
  EmulatorGrpcClient,
  encodeAudioFormat,
  encodeAudioPacket,
  findEmulatorBootIdentity,
  findEmulatorInstanceId,
  GrpcMessageParser,
  MAX_AUDIO_PACKET_BYTES,
} from "../src/emulator-grpc.ts";

const REALTIME_44K: AudioFormatRequest = {
  samplingRate: 44_100,
  channels: "mono",
  sampleFormat: "s16",
  mode: "realtime",
};

// samplingRate 44100 (varint c4 d8 02), channels Mono (default, omitted), AUD_FMT_S16, MODE_REAL_TIME.
const REALTIME_44K_BYTES = [0x08, 0xc4, 0xd8, 0x02, 0x18, 0x01, 0x20, 0x01];

describe("emulator audio protobuf", () => {
  test("encodes AudioFormat with proto3 defaults omitted", () => {
    expect(encodeAudioFormat(REALTIME_44K)).toEqual(Buffer.from(REALTIME_44K_BYTES));
    expect(
      encodeAudioFormat({
        samplingRate: 16_000,
        channels: "stereo",
        sampleFormat: "u8",
        mode: "blocking",
      }),
    ).toEqual(Buffer.from([0x08, 0x80, 0x7d, 0x10, 0x01]));
  });

  test("encodes the format, timestamp, and audio of an AudioPacket", () => {
    const audio = Buffer.from([1, 2, 3, 4]);
    expect(encodeAudioPacket({ format: REALTIME_44K, audio })).toEqual(
      Buffer.from([0x0a, 0x08, ...REALTIME_44K_BYTES, 0x1a, 0x04, 1, 2, 3, 4]),
    );
    expect(encodeAudioPacket({ audio, timestampUs: 300n })).toEqual(
      Buffer.from([0x10, 0xac, 0x02, 0x1a, 0x04, 1, 2, 3, 4]),
    );
    expect(encodeAudioPacket({ audio: Buffer.alloc(0) })).toEqual(Buffer.alloc(0));
  });

  test("rejects formats and packets that the emulator would reject", () => {
    expect(() => encodeAudioFormat({ ...REALTIME_44K, samplingRate: 48_001 })).toThrow(RangeError);
    expect(() => encodeAudioFormat({ ...REALTIME_44K, samplingRate: 0 })).toThrow(RangeError);
    expect(() =>
      encodeAudioFormat({ ...REALTIME_44K, mode: "fast" as AudioFormatRequest["mode"] }),
    ).toThrow(RangeError);
    expect(() => encodeAudioPacket({ audio: Buffer.alloc(MAX_AUDIO_PACKET_BYTES + 1) })).toThrow(
      RangeError,
    );
  });

  test("counts the bytes of one sample frame", () => {
    expect(audioFrameBytes(REALTIME_44K)).toBe(2);
    expect(audioFrameBytes({ ...REALTIME_44K, channels: "stereo" })).toBe(4);
    expect(audioFrameBytes({ ...REALTIME_44K, sampleFormat: "u8" })).toBe(1);
  });
});

type InjectServer = {
  client: EmulatorGrpcClient;
  /** Decoded AudioPacket bodies, in order, for each call. */
  calls: Buffer[][];
  headers: http2.IncomingHttpHeaders[];
  close(): Promise<void>;
};

/** An HTTP/2 server that collects injectAudio packets, then answers with `respond`. */
async function injectServer(
  respond: (stream: ServerHttp2Stream, packets: Buffer[]) => void = (stream) => {
    stream.respond(
      { ":status": 200, "content-type": "application/grpc" },
      { waitForTrailers: true },
    );
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end();
  },
  onPacket?: (stream: ServerHttp2Stream, packets: Buffer[]) => void,
): Promise<InjectServer> {
  const calls: Buffer[][] = [];
  const headers: http2.IncomingHttpHeaders[] = [];
  const server = http2.createServer();
  server.on("stream", (stream: ServerHttp2Stream, requestHeaders) => {
    headers.push(requestHeaders);
    const packets: Buffer[] = [];
    calls.push(packets);
    const parser = new GrpcMessageParser(1024 * 1024, (message) => {
      packets.push(message);
      onPacket?.(stream, packets);
    });
    stream.on("data", (chunk: Buffer) => parser.push(chunk));
    stream.on("end", () => {
      if (!stream.headersSent && !stream.closed && !stream.destroyed) {
        respond(stream, packets);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  const client = new EmulatorGrpcClient({ port: address.port, token: "t", avdName: null });
  return {
    client,
    calls,
    headers,
    close: async () => {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

describe("EmulatorGrpcClient.injectAudio", () => {
  test("sends the format in the first packet only, then half-closes", async () => {
    const server = await injectServer();
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([1, 0, 2, 0]));
      await call.write(Buffer.from([3, 0]));
      await call.end();
      expect(server.headers[0]?.[":path"]).toBe(
        "/android.emulation.control.EmulatorController/injectAudio",
      );
      expect(server.headers[0]?.authorization).toBe("Bearer t");
      expect(server.calls[0]).toEqual([
        encodeAudioPacket({ format: REALTIME_44K, audio: Buffer.from([1, 0, 2, 0]) }),
        encodeAudioPacket({ audio: Buffer.from([3, 0]) }),
      ]);
      await expect(call.write(Buffer.from([4, 0]))).rejects.toThrow("call has ended");
    } finally {
      await server.close();
    }
  });

  test("rejects a packet that splits a sample frame", async () => {
    const server = await injectServer();
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await expect(call.write(Buffer.from([1, 2, 3]))).rejects.toThrow(RangeError);
      await call.end();
      expect(server.calls[0]).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test("reports a non-zero grpc-status from the emulator", async () => {
    const server = await injectServer((stream) => {
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      stream.on("wantTrailers", () =>
        stream.sendTrailers({
          "grpc-status": "9",
          "grpc-message": encodeURIComponent("another microphone is active"),
        }),
      );
      stream.end();
    });
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([0, 0]));
      await expect(call.end()).rejects.toThrow(
        "injectAudio: grpc-status 9 (another microphone is active)",
      );
    } finally {
      await server.close();
    }
  });

  test("cancels the call on abort", async () => {
    let cancelled = false;
    const server = await injectServer();
    try {
      const abort = new AbortController();
      const call = server.client.injectAudio(REALTIME_44K, abort.signal);
      await call.write(Buffer.from([0, 0]));
      abort.abort(new Error("source stopped"));
      await call.done.catch((error: Error) => {
        cancelled = error.message === "source stopped";
      });
      expect(cancelled).toBe(true);
      await expect(call.write(Buffer.from([0, 0]))).rejects.toThrow("call has ended");
    } finally {
      await server.close();
    }
  });

  test("settles early when the server rejects after the first packet without end()", async () => {
    const server = await injectServer(undefined, (stream, packets) => {
      if (packets.length !== 1) return;
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      stream.on("wantTrailers", () =>
        stream.sendTrailers({
          "grpc-status": "9",
          "grpc-message": encodeURIComponent("another microphone is active"),
        }),
      );
      stream.end();
    });
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([0, 0]));
      await expect(call.done).rejects.toThrow(
        "injectAudio: grpc-status 9 (another microphone is active)",
      );
      await expect(call.write(Buffer.from([1, 0]))).rejects.toThrow("call has ended");
    } finally {
      await server.close();
    }
  });

  test("settles early on a trailers-only rejection without end()", async () => {
    const server = await injectServer(undefined, (stream, packets) => {
      if (packets.length !== 1) return;
      stream.respond(
        {
          ":status": 200,
          "content-type": "application/grpc",
          "grpc-status": "9",
          "grpc-message": encodeURIComponent("already active"),
        },
        { endStream: true },
      );
    });
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([0, 0]));
      await expect(call.done).rejects.toThrow("injectAudio: grpc-status 9 (already active)");
      await expect(call.write(Buffer.from([1, 0]))).rejects.toThrow("call has ended");
    } finally {
      await server.close();
    }
  });

  test("settles early when the server ends cleanly without end()", async () => {
    const server = await injectServer(undefined, (stream, packets) => {
      if (packets.length !== 1) return;
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    });
    try {
      const call = server.client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([0, 0]));
      await expect(call.done).resolves.toBeUndefined();
      await expect(call.write(Buffer.from([1, 0]))).rejects.toThrow("call has ended");
    } finally {
      await server.close();
    }
  });

  test("refuses an aborted signal and an invalid format before it opens a call", async () => {
    const server = await injectServer();
    try {
      const abort = new AbortController();
      abort.abort();
      expect(() => server.client.injectAudio(REALTIME_44K, abort.signal)).toThrow();
      expect(() => server.client.injectAudio({ ...REALTIME_44K, samplingRate: 96_000 })).toThrow(
        RangeError,
      );
      expect(server.calls).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test("keeps an accepted injectAudio stream alive past the GOAWAY(NO_ERROR) drain deadline while rejecting new calls", async () => {
    let firstPacketSeen!: () => void;
    const firstPacketPromise = new Promise<void>((resolve) => {
      firstPacketSeen = resolve;
    });
    let acceptedStreamId = 0;
    const server = http2.createServer();
    server.on("stream", (stream: ServerHttp2Stream) => {
      acceptedStreamId = stream.id ?? 1;
      const parser = new GrpcMessageParser(1024 * 1024, () => {
        firstPacketSeen();
      });
      stream.on("data", (chunk: Buffer) => parser.push(chunk));
      stream.on("end", () => {
        if (stream.closed || stream.destroyed) return;
        stream.respond(
          { ":status": 200, "content-type": "application/grpc" },
          { waitForTrailers: true },
        );
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
        stream.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const sessionErrors: string[] = [];
    let clientSession!: http2.ClientHttp2Session;
    const client = new EmulatorGrpcClient(
      { port: address.port, token: "t", avdName: null },
      {
        goawayDrainTimeoutMs: 30,
        connect: (authority, options) => {
          clientSession = http2.connect(authority, options);
          return clientSession;
        },
      },
    );
    client.onSessionError((error) => sessionErrors.push(error.message));
    try {
      const call = client.injectAudio(REALTIME_44K);
      await call.write(Buffer.from([1, 2]));
      await firstPacketPromise;

      // Simulate RFC 9113 GOAWAY(NO_ERROR) keeping the connection open for the accepted stream.
      clientSession.emit("goaway", http2.constants.NGHTTP2_NO_ERROR, acceptedStreamId);
      expect(() => client.injectAudio(REALTIME_44K)).toThrow(/GOAWAY/);

      // Wait well past goawayDrainTimeoutMs (30ms): accepted injectAudio must NOT be cancelled.
      await new Promise((r) => setTimeout(r, 80));
      expect(sessionErrors).toEqual([]);

      // Accepted injectAudio still writes and finishes cleanly, then the drained session closes.
      await call.write(Buffer.from([3, 4]));
      await expect(call.end()).resolves.toBeUndefined();
      expect(sessionErrors).toHaveLength(1);
      expect(sessionErrors[0]).toMatch(/GOAWAY/);
    } finally {
      client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("findEmulatorBootIdentity matches findEmulatorInstanceId and stays stable across grpc activation", () => {
    let mtime = 1000;
    let ini = "port.serial=5554\navd.dir=/avds/Pixel_9.avd\n";
    const deps = {
      discoveryDirs: () => ["/tmp/avd"],
      readDirectory: () => ["pid_4321.ini"],
      processIsAlive: () => true,
      readText: () => ini,
      modifiedMs: () => mtime,
    };
    const before = findEmulatorBootIdentity("emulator-5554", deps);
    expect(before).toBe(findEmulatorInstanceId("emulator-5554", deps));
    expect(before).toBe("pid:4321:/avds/Pixel_9.avd");

    // Activating gRPC rewrites the ini with a new mtime and grpc.port; identity must stay stable.
    mtime = 2000;
    ini = "port.serial=5554\navd.dir=/avds/Pixel_9.avd\ngrpc.port=8554\ngrpc.token=tok\n";
    expect(findEmulatorBootIdentity("emulator-5554", deps)).toBe(before);
  });
});
