import { describe, expect, test } from "bun:test";

import { parseCliOptions } from "../cli/options";
import {
  DEFAULT_SERVE_EMU_ICE_SERVERS,
  defaultAndroidStreamSource,
  encodeStandaloneServeEmuOptions,
  readStandaloneServeEmuOptions,
  serveEmuWebSocketOptions,
  standaloneServeEmuOptions,
} from "../serve-emu-options";

const DEFAULT_ANDROID_STREAM = {
  streamMode: "grpc-screenshot",
  grpcImageMode: "rgb888",
  encoder: "software",
} as const;

describe("defaultAndroidStreamSource", () => {
  test("keeps gRPC capture by default and picks the emulator capture when it is on", () => {
    expect(defaultAndroidStreamSource({})).toBe("grpc-screenshot");
    expect(defaultAndroidStreamSource({ EXPO_DEVICE_HUB_EXPERIMENTAL_EMULATOR_CAPTURE: "1" })).toBe(
      "emulator-capture",
    );
    expect(defaultAndroidStreamSource({ EXPO_DEVICE_HUB_EXPERIMENTAL_EMULATOR_CAPTURE: "0" })).toBe(
      "grpc-screenshot",
    );
  });
});

describe("standaloneServeEmuOptions", () => {
  test("binds the local AIM socket to the single Android device", () => {
    const socket = "/tmp/example-display.h264";
    const serial = "127.0.0.1:5601";
    const args = ["--platform", "android", "--single-device", serial, "--aim-video-socket", socket];
    expect(standaloneServeEmuOptions(parseCliOptions(args))).toMatchObject({
      streamMode: "aim",
      aimVideo: { serial, socketPath: socket },
    });
    expect(parseCliOptions([...args, "--stream-source", "scrcpy"]).streamSource).toBe("scrcpy");
    expect(() => parseCliOptions(["--aim-video-socket", socket])).toThrow("--single-device");
    expect(() => parseCliOptions(["--stream-source", "aim"])).toThrow("--aim-video-socket");
    expect(() => parseCliOptions([...args.slice(0, -1), "relative"])).toThrow("absolute path");
  });

  test("passes RGB888 CLI and programmatic options through the embedded server payload", () => {
    const cli = parseCliOptions(["--grpc-image-mode", "RGB888", "--max-dimension", "0"]);
    expect(cli.grpcImageMode).toBe("rgb888");
    const expected = {
      streamMode: "grpc-screenshot",
      grpcImageMode: "rgb888",
      maxFps: 60,
      encoder: "software",
      maxSize: 0,
      streamSettings: { transport: "websocket" },
    };
    expect(standaloneServeEmuOptions(cli)).toEqual(expected);
    expect(readStandaloneServeEmuOptions(encodeStandaloneServeEmuOptions(cli))).toEqual(expected);
    expect(
      standaloneServeEmuOptions({
        ...parseCliOptions([]),
        grpcImageMode: "rgb888",
        maxDimension: 0,
      }),
    ).toEqual(expected);
  });

  test("allows each --cors-origin page through the embedded server payload", () => {
    const cli = parseCliOptions([
      "--cors-origin",
      "https://example.com",
      "--cors-origin",
      "http://localhost:5173",
      "--cors-origin",
      "https://*.expo.dev",
    ]);
    const allowedOrigins = ["https://example.com", "http://localhost:5173", "https://*.expo.dev"];
    expect(standaloneServeEmuOptions(cli).allowedOrigins).toEqual(allowedOrigins);
    expect(
      readStandaloneServeEmuOptions(encodeStandaloneServeEmuOptions(cli)).allowedOrigins,
    ).toEqual(allowedOrigins);
  });

  test("defaults Android streaming to 60 FPS using gRPC with RGB888", () => {
    expect(standaloneServeEmuOptions(parseCliOptions([]))).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    });
    expect(standaloneServeEmuOptions(parseCliOptions(["--transport", "mjpeg"]))).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    });
    expect(standaloneServeEmuOptions(parseCliOptions(["--transport", "h264"]))).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    });
  });

  test("maps shared encoder flags onto Android startup options", () => {
    expect(
      standaloneServeEmuOptions(
        parseCliOptions([
          "--max-dimension",
          "1280",
          "--video-bitrate",
          "4000000",
          "--video-fps",
          "24",
          "--mjpeg-quality",
          "0.75",
        ]),
      ),
    ).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxSize: 1280,
      bitRate: 4_000_000,
      maxFps: 24,
      streamSettings: { transport: "websocket" },
    });
  });

  test("allows opting out of the gRPC and RGB888 defaults", () => {
    expect(
      standaloneServeEmuOptions(
        parseCliOptions(["--stream-source", "scrcpy", "--grpc-image-mode", "png"]),
      ),
    ).toEqual({
      streamMode: "scrcpy",
      grpcImageMode: "png",
      maxFps: 60,
      encoder: "software",
      streamSettings: { transport: "websocket" },
    });
  });

  test("maps hardware encoding through CLI and Expo plugin JSON options", () => {
    const cli = parseCliOptions(["--platform", "android", "--encoder", "hardware"]);
    const expected = {
      ...DEFAULT_ANDROID_STREAM,
      encoder: "hardware",
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    };
    expect(standaloneServeEmuOptions(cli)).toEqual(expected);
    expect(readStandaloneServeEmuOptions(encodeStandaloneServeEmuOptions(cli))).toEqual(expected);
    expect(readStandaloneServeEmuOptions('{"encoder":"hardware"}')).toEqual(expected);
    expect(readStandaloneServeEmuOptions('{"grpcImageMode":"png"}').encoder).toBe("software");
  });

  test("normalizes plugin JSON encoder names like the CLI", () => {
    expect(readStandaloneServeEmuOptions('{"encoder":"HARDWARE"}').encoder).toBe("hardware");
    expect(readStandaloneServeEmuOptions('{"encoder":"Software"}').encoder).toBe("software");
  });

  test("rejects invalid plugin JSON encoders before opening a device", () => {
    for (const encoder of ["nvenc", "", null, 1, true, {}, []]) {
      expect(() => readStandaloneServeEmuOptions(JSON.stringify({ encoder }))).toThrow(
        "Invalid encoder in EXPO_DEVICE_HUB_SERVE_EMU_OPTIONS: expected software or hardware",
      );
    }
  });

  test("maps host WebRTC settings while keeping Android on H.264", () => {
    expect(
      standaloneServeEmuOptions(
        parseCliOptions([
          "--transport",
          "webrtc",
          "--webrtc-codec",
          "vp9",
          "--stun-url",
          "stun:one.test,stun:two.test",
          "--turn-url",
          "turn:relay.test",
          "--turn-username",
          "alice",
          "--turn-credential",
          "secret",
          "--webrtc-ice-policy",
          "relay",
        ]),
      ),
    ).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: {
        transport: "webrtc",
        codec: "h264",
        iceServers: [
          { urls: ["stun:one.test", "stun:two.test"] },
          {
            urls: ["turn:relay.test"],
            username: "alice",
            credential: "secret",
          },
        ],
        iceTransportPolicy: "relay",
      },
    });
  });

  test("uses serve-emu WebRTC ICE defaults", () => {
    expect(standaloneServeEmuOptions(parseCliOptions(["--transport", "webrtc"]))).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: {
        transport: "webrtc",
        codec: "h264",
        iceServers: DEFAULT_SERVE_EMU_ICE_SERVERS,
        iceTransportPolicy: "all",
      },
    });
  });

  test("keeps the default STUN servers when only TURN is configured", () => {
    expect(
      standaloneServeEmuOptions(
        parseCliOptions([
          "--transport",
          "webrtc",
          "--turn-url",
          "turn:relay.test",
          "--webrtc-ice-policy",
          "relay",
        ]),
      ).streamSettings,
    ).toEqual({
      transport: "webrtc",
      codec: "h264",
      iceServers: [...DEFAULT_SERVE_EMU_ICE_SERVERS, { urls: ["turn:relay.test"] }],
      iceTransportPolicy: "relay",
    });
  });

  test("round-trips the defaults through the standalone server environment payload", () => {
    const options = parseCliOptions(["--transport", "webrtc", "--video-fps", "30"]);
    expect(readStandaloneServeEmuOptions(encodeStandaloneServeEmuOptions(options))).toEqual(
      standaloneServeEmuOptions(options),
    );
  });

  test("uses the defaults when loaded as an Expo CLI plugin without a payload", () => {
    expect(readStandaloneServeEmuOptions(undefined)).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    });
    expect(readStandaloneServeEmuOptions("not json")).toEqual({
      ...DEFAULT_ANDROID_STREAM,
      maxFps: 60,
      streamSettings: { transport: "websocket" },
    });
  });
});

describe("serveEmuWebSocketOptions", () => {
  test("keeps WebRTC input sockets video-free", () => {
    expect(
      serveEmuWebSocketOptions(
        new URL("http://localhost/vendor/serve-emu/ws?video=0&frame-meta=1"),
      ),
    ).toEqual({ video: false, frameMeta: false });
  });

  test("requests metadata only for video sockets", () => {
    expect(
      serveEmuWebSocketOptions(new URL("http://localhost/vendor/serve-emu/ws?frame-meta=1")),
    ).toEqual({ video: true, frameMeta: true });
  });
});
