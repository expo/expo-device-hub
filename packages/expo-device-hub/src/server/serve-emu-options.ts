import {
  DEFAULT_ANDROID_STREAM_SOURCE,
  DEFAULT_GRPC_IMAGE_MODE,
  DEFAULT_VIDEO_FPS,
  DEFAULT_GRPC_ENCODER,
  DEFAULT_WEBRTC_ICE_POLICY,
  GRPC_ENCODERS,
  type AndroidStreamSource,
  type CliOptions,
  type GrpcImageMode,
  type GrpcEncoder,
  type WebRtcIcePolicy,
} from "./cli/options";
import { emulatorCaptureRequested } from "./emulator-capture";
import { originMatches } from "./origin-match";

export const SERVE_EMU_OPTIONS_ENV = "EXPO_DEVICE_HUB_SERVE_EMU_OPTIONS";

export type StandaloneServeEmuIceServer = {
  urls: string[];
  username?: string;
  credential?: string;
};

export type StandaloneServeEmuStreamSettings =
  | { transport: "websocket" }
  | {
      transport: "webrtc";
      codec: "h264";
      iceServers: StandaloneServeEmuIceServer[];
      iceTransportPolicy: WebRtcIcePolicy;
    };

/** The public STUN defaults used by serve-emu's own standalone CLI. */
export const DEFAULT_SERVE_EMU_ICE_SERVERS: StandaloneServeEmuIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302"] },
  { urls: ["stun:stun1.l.google.com:19302"] },
];

export type StandaloneServeEmuOptions = {
  maxFps?: number;
  bitRate?: number;
  maxSize?: number;
  streamMode?: AndroidStreamSource;
  aimVideo?: { serial: string; socketPath: string };
  grpcImageMode?: GrpcImageMode;
  encoder?: GrpcEncoder;
  streamSettings: StandaloneServeEmuStreamSettings;
  /** `--cors-origin`: pages that may call every route. A loopback page may read, but not change state. */
  allowedOrigins?: string[];
};

/**
 * The Android capture source without `--stream-source`. Turning the experimental emulator
 * capture on makes it the default; serve-emu uses gRPC for an emulator without the agent.
 */
export function defaultAndroidStreamSource(
  env: NodeJS.ProcessEnv = process.env,
): AndroidStreamSource {
  return emulatorCaptureRequested(env) ? "emulator-capture" : DEFAULT_ANDROID_STREAM_SOURCE;
}

function defaultServeEmuOptions(): StandaloneServeEmuOptions {
  return {
    maxFps: DEFAULT_VIDEO_FPS,
    streamMode: defaultAndroidStreamSource(),
    grpcImageMode: DEFAULT_GRPC_IMAGE_MODE,
    encoder: DEFAULT_GRPC_ENCODER,
    streamSettings: { transport: "websocket" },
  };
}

function webRtcIceServers(options: CliOptions): StandaloneServeEmuIceServer[] {
  const iceServers: StandaloneServeEmuIceServer[] = options.stunUrls
    ? [{ urls: options.stunUrls }]
    : DEFAULT_SERVE_EMU_ICE_SERVERS.map((server) => ({
        ...server,
        urls: [...server.urls],
      }));
  if (options.turnUrls) {
    iceServers.push({
      urls: options.turnUrls,
      ...(options.turnUsername !== undefined ? { username: options.turnUsername } : {}),
      ...(options.turnCredential !== undefined ? { credential: options.turnCredential } : {}),
    });
  }
  return iceServers;
}

/** Map the Hub's cross-platform CLI flags onto serve-emu's router defaults. */
export function standaloneServeEmuOptions(options: CliOptions): StandaloneServeEmuOptions {
  return {
    ...(options.videoFps !== undefined ? { maxFps: options.videoFps } : {}),
    ...(options.videoBitrate !== undefined ? { bitRate: options.videoBitrate } : {}),
    ...(options.maxDimension !== undefined ? { maxSize: options.maxDimension } : {}),
    streamMode:
      options.streamSource ?? (options.aimVideoSocket ? "aim" : defaultAndroidStreamSource()),
    ...(options.aimVideoSocket && options.singleDevice
      ? { aimVideo: { serial: options.singleDevice, socketPath: options.aimVideoSocket } }
      : {}),
    grpcImageMode: options.grpcImageMode ?? DEFAULT_GRPC_IMAGE_MODE,
    encoder: options.encoder ?? DEFAULT_GRPC_ENCODER,
    ...(options.corsOrigins && options.corsOrigins.length > 0
      ? { allowedOrigins: options.corsOrigins }
      : {}),
    streamSettings:
      options.transport === "webrtc"
        ? {
            transport: "webrtc",
            // serve-emu publishes the scrcpy H.264 encoder over RTP. The Hub's
            // VP8/VP9 preference remains valid for iOS but cannot be forwarded here.
            codec: "h264",
            iceServers: webRtcIceServers(options),
            iceTransportPolicy: options.webrtcIcePolicy ?? DEFAULT_WEBRTC_ICE_POLICY,
          }
        : { transport: "websocket" },
  };
}

export function encodeStandaloneServeEmuOptions(options: CliOptions): string {
  return JSON.stringify(standaloneServeEmuOptions(options));
}

export function readStandaloneServeEmuOptions(
  value: string | undefined,
): StandaloneServeEmuOptions {
  if (!value) return defaultServeEmuOptions();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return defaultServeEmuOptions();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return defaultServeEmuOptions();
  }

  const rawEncoder = "encoder" in parsed ? parsed.encoder : undefined;
  const normalizedEncoder = typeof rawEncoder === "string" ? rawEncoder.toLowerCase() : undefined;
  const encoder = GRPC_ENCODERS.find((option) => option === normalizedEncoder);
  if (rawEncoder !== undefined && encoder === undefined) {
    throw new Error(`Invalid encoder in ${SERVE_EMU_OPTIONS_ENV}: expected software or hardware`);
  }
  return {
    ...defaultServeEmuOptions(),
    ...(parsed as Partial<StandaloneServeEmuOptions>),
    encoder: encoder ?? DEFAULT_GRPC_ENCODER,
  };
}

// serve-emu's own loopback names, which include `*.localhost` and all of 127/8, unlike serve-sim's.
function isServeEmuLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/**
 * serve-emu's CORS rule: a `--cors-origin` page, the request's own origin, or a loopback page that
 * calls a loopback host.
 */
export function serveEmuAllowsOrigin(
  allowedOrigins: readonly string[],
  origin: URL,
  request: Request,
): boolean {
  const target = new URL(request.url);
  return (
    allowedOrigins.includes("*") ||
    allowedOrigins.some((allowed) => originMatches(allowed, origin)) ||
    origin.origin === target.origin ||
    (isServeEmuLoopbackHost(origin.hostname) && isServeEmuLoopbackHost(target.hostname))
  );
}

/** Parse the video-channel flags that the serve-emu router expects at upgrade time. */
export function serveEmuWebSocketOptions(url: URL): { video: boolean; frameMeta: boolean } {
  const video = url.searchParams.get("video") !== "0";
  return {
    video,
    frameMeta: video && url.searchParams.get("frame-meta") === "1",
  };
}
