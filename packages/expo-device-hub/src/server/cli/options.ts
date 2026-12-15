import { parseSingleDevice } from "../single-device";
import { parseArgs } from "node:util";

import { type WebRtcStreamCodec } from "@expo/serve-sim/state";

import {
  EMULATOR_CAPTURE_ENV,
  EMULATOR_CAPTURE_FLAG,
  emulatorCaptureRequested,
} from "../emulator-capture";
import { isWildcardOrigin } from "../origin-match";
import { parsePlatformFilter, type PlatformFilter } from "../../platform-filter";
import { DEFAULT_TRANSPORT, parseTransport, TRANSPORTS, type Transport } from "../../transport";

export const DEFAULT_PORT = 3400;
export const DEFAULT_VIDEO_FPS = 60;
export const DEFAULT_WEBRTC_CODEC: WebRtcStreamCodec = "h264";
export const WEBRTC_CODECS = ["vp8", "vp9", "h264"] as const satisfies readonly WebRtcStreamCodec[];
export const DEFAULT_WEBRTC_ICE_POLICY = "all";
export const WEBRTC_ICE_POLICIES = ["all", "relay"] as const;
export type WebRtcIcePolicy = (typeof WEBRTC_ICE_POLICIES)[number];
/** `emulator-capture` needs the experimental emulator capture (flag or variable). */
export const ANDROID_STREAM_SOURCES = ["scrcpy", "grpc-screenshot", "emulator-capture"] as const;
export type AndroidStreamSource = (typeof ANDROID_STREAM_SOURCES)[number];
export const DEFAULT_ANDROID_STREAM_SOURCE: AndroidStreamSource = "grpc-screenshot";
export const GRPC_IMAGE_MODES = ["png", "mmap", "rgb888"] as const;
export type GrpcImageMode = (typeof GRPC_IMAGE_MODES)[number];
export const DEFAULT_GRPC_IMAGE_MODE: GrpcImageMode = "rgb888";
export const GRPC_ENCODERS = ["software", "hardware"] as const;
export type GrpcEncoder = (typeof GRPC_ENCODERS)[number];
export const DEFAULT_GRPC_ENCODER: GrpcEncoder = "software";
/** serve-sim capabilities the Hub sets up on each iOS simulator it opens. */
export const HUB_CAPABILITIES = ["clipboard", "keychain"] as const;
export type HubCapability = (typeof HUB_CAPABILITIES)[number];

export const HELP = `expo-device-hub — manage iOS simulators and Android emulators from the browser

Usage: expo-device-hub [options]

Options:
  -p, --port <port>          Port to listen on (default: ${DEFAULT_PORT}, or the next available port)
      --host <host>          Host to bind (default: 127.0.0.1; use 0.0.0.0 to expose on your local network)
      --require-token        Require the session token to open the Hub or call its API, and print it
                             in the startup link. Use it whenever the Hub is reachable from the network.
      --frame-ancestor <origin> Allow this origin to embed the Hub in a frame (repeatable). Accepts a
                             subdomain wildcard, e.g. https://*.expo.dev. Only applies with --require-token.
      --cors-origin <origin> Allow a page on this origin to use the iOS and Android backends with
                             @expo/hub-client (repeatable). Accepts a subdomain wildcard, e.g.
                             https://*.expo.dev, as serve-sim does.
      --platform <platform>  Show only iOS simulators or Android emulators (ios or android)
      --transport <transport> Preferred transport: ${TRANSPORTS.join(", ")} (default: ${DEFAULT_TRANSPORT}); webrtc allows only WebRTC video
      --webrtc-codec <codec> WebRTC video codec: ${WEBRTC_CODECS.join(", ")} (default: ${DEFAULT_WEBRTC_CODEC})
      --max-dimension <pixels> Maximum captured width or height; 0 keeps native resolution (0-4096)
      --mjpeg-quality <quality> MJPEG quality (0.05-1)
      --video-bitrate <bps>  H.264/WebRTC target bitrate (100000-50000000)
      --video-fps <fps>      H.264/WebRTC frame rate (1-120; default: ${DEFAULT_VIDEO_FPS})
      --stream-source <source> Android capture source: ${ANDROID_STREAM_SOURCES.join(", ")} (default: ${DEFAULT_ANDROID_STREAM_SOURCE}); emulator-capture needs ${EMULATOR_CAPTURE_FLAG}
      --experimental-emulator-capture Experimental: stream Android emulators through the expo-emulator-capture agent (macOS on Apple silicon, Linux x86-64); the default source becomes emulator-capture
      --grpc-image-mode <mode> gRPC frames: ${GRPC_IMAGE_MODES.join(", ")} (default: ${DEFAULT_GRPC_IMAGE_MODE}; used when the gRPC source is active)
      --encoder <encoder>   Android gRPC H.264 encoder: ${GRPC_ENCODERS.join(", ")} (default: ${DEFAULT_GRPC_ENCODER})
      --stun-url <urls>      Comma-separated STUN URL(s) for WebRTC ICE
      --turn-url <urls>      Comma-separated TURN URL(s) for WebRTC ICE
      --turn-username <name> TURN username (requires --turn-credential and --turn-url)
      --turn-credential <credential> TURN credential (requires --turn-username and --turn-url)
      --webrtc-ice-policy <policy> Android ICE policy: ${WEBRTC_ICE_POLICIES.join(", ")} (default: ${DEFAULT_WEBRTC_ICE_POLICY})
      --metrics-cors-origin <origin> Allow an origin to read serve-sim metrics (repeatable)
      --single-device <id>   Lock to one device (requires --platform); hide device lifecycle controls
      --hide-sidebar         Hide the device list and inspector sidebar by default
      --hide-boot-device     Hide controls for booting or creating devices
      --android-recording-directory <path> Record the only booted emulator until shutdown
      --disable <capability> Do not set up this serve-sim capability on iOS simulators:
                             ${HUB_CAPABILITIES.join(", ")} (repeatable)
  -h, --help                 Show this help
`;

export type CliOptions = {
  port?: number;
  host: string;
  platform?: PlatformFilter;
  transport?: Transport;
  webrtcCodec?: WebRtcStreamCodec;
  maxDimension?: number;
  mjpegQuality?: number;
  videoBitrate?: number;
  /** Parsed CLI options default to 60; hand-built options and help may omit this. */
  videoFps?: number;
  streamSource?: AndroidStreamSource;
  grpcImageMode?: GrpcImageMode;
  encoder?: GrpcEncoder;
  stunUrls?: string[];
  turnUrls?: string[];
  turnUsername?: string;
  turnCredential?: string;
  webrtcIcePolicy?: WebRtcIcePolicy;
  metricsCorsOrigins?: string[];
  singleDevice?: string;
  hideSidebar?: boolean;
  /** `--experimental-emulator-capture`: boot emulators with the capture agent. */
  experimentalEmulatorCapture?: boolean;
  hideBootDevice?: boolean;
  /** serve-sim's flag: the CLI mints a session token and the server gates every route with it. */
  requireToken?: boolean;
  /** Origins allowed to frame the Hub; serve-sim ignores them without `--require-token`, too. */
  frameAncestors?: string[];
  /** Origins, or `*.` subdomain wildcards, whose pages may call serve-sim and serve-emu. */
  corsOrigins?: string[];
  androidRecordingDirectory?: string;
  /** `--disable`: capabilities serve-sim's middleware gets as `false`, so it does not set them up. */
  disabledCapabilities?: HubCapability[];
  help: boolean;
};

function parseNumberOption(
  value: string | undefined,
  option: string,
  min: number,
  max: number,
  integer = false,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (
    !Number.isFinite(parsed) ||
    (integer && !Number.isInteger(parsed)) ||
    parsed < min ||
    parsed > max
  ) {
    const kind = integer ? "integer" : "number";
    throw new Error(
      `Invalid ${option}: ${value} (expected a ${kind} from ${min} to ${max})\n\n${HELP}`,
    );
  }
  return parsed;
}

function parseIceUrls(value: string | undefined, kind: "stun" | "turn"): string[] | undefined {
  if (value === undefined) return undefined;
  const urls = value
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const scheme = kind === "stun" ? /^stuns?:/i : /^turns?:/i;
  if (
    urls.length === 0 ||
    urls.length > 16 ||
    urls.some((url) => url.length > 2_048 || !scheme.test(url))
  ) {
    throw new Error(
      `Invalid --${kind}-url: ${value} (expected one or more comma-separated ${kind.toUpperCase()} URLs)\n\n${HELP}`,
    );
  }
  return urls;
}

// `scheme://host[:port]` and an optional final slash, checked on the raw text: the URL parser
// would drop `/a/..`, an empty `?` or `#`, and an empty `@` without a trace, and decode `%2A` to
// a `*`. The host may start with serve-sim's `*.` wildcard label, and has no other `*`.
const ORIGIN_SHAPE = /^https?:\/\/(?:\*\.)?[^/?#@\\*%\x00-\x20\x7f]+\/?$/i;

/**
 * An `http(s)` origin, or a subdomain wildcard such as `https://*.expo.dev`: the values serve-sim's
 * `--cors-origin` matches, which both backends match the same way. Anything beyond the origin is
 * refused, not dropped: `https://a.example@b.example` names b.example, and a path would allow the
 * whole site without saying so. So is a wildcard that serve-sim would ignore, such as `*.com`.
 */
function parseCorsOrigin(value: string): string {
  let url: URL | undefined;
  if (ORIGIN_SHAPE.test(value)) {
    try {
      url = new URL(value);
    } catch {}
  }
  // Check the parsed host too: URL turns full-width and small stars (U+FF0A, U+FE61) into `*`.
  const star = url?.hostname.includes("*");
  if (!url || (star && (!/^https?:\/\/\*\./i.test(value) || !isWildcardOrigin(url.href)))) {
    throw new Error(
      `Invalid --cors-origin: ${value} (expected an http(s) origin, such as https://example.com, or a subdomain wildcard, such as https://*.expo.dev)\n\n${HELP}`,
    );
  }
  return url.origin;
}

export function parseCliOptions(args: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let values: {
    port?: string;
    host: string;
    platform?: string;
    transport?: string;
    "webrtc-codec"?: string;
    "max-dimension"?: string;
    "mjpeg-quality"?: string;
    "video-bitrate"?: string;
    "video-fps"?: string;
    "stream-source"?: string;
    "grpc-image-mode"?: string;
    encoder?: string;
    "stun-url"?: string;
    "turn-url"?: string;
    "turn-username"?: string;
    "turn-credential"?: string;
    "webrtc-ice-policy"?: string;
    "metrics-cors-origin": string[];
    "single-device"?: string;
    "hide-sidebar": boolean;
    "experimental-emulator-capture": boolean;
    "hide-boot-device": boolean;
    "share-url"?: string;
    "disable-share": boolean;
    "require-token": boolean;
    "frame-ancestor": string[];
    "cors-origin": string[];
    "android-recording-directory"?: string;
    disable: string[];
    help: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        port: { type: "string", short: "p" },
        // Bind the IPv4 loopback explicitly: 'localhost' resolves to ::1 first on
        // macOS, but serve-sim's in-process state mints 127.0.0.1 URLs, so a
        // v6-only listener leaves the advertised stream/ws endpoints unreachable.
        host: { type: "string", default: "127.0.0.1" },
        platform: { type: "string" },
        transport: { type: "string" },
        "webrtc-codec": { type: "string" },
        "max-dimension": { type: "string" },
        "mjpeg-quality": { type: "string" },
        "video-bitrate": { type: "string" },
        "video-fps": { type: "string" },
        "stream-source": { type: "string" },
        "grpc-image-mode": { type: "string" },
        encoder: { type: "string" },
        "stun-url": { type: "string" },
        "turn-url": { type: "string" },
        "turn-username": { type: "string" },
        "turn-credential": { type: "string" },
        "webrtc-ice-policy": { type: "string" },
        "metrics-cors-origin": { type: "string", multiple: true, default: [] },
        "single-device": { type: "string" },
        "hide-sidebar": { type: "boolean", default: false },
        "experimental-emulator-capture": { type: "boolean", default: false },
        "hide-boot-device": { type: "boolean", default: false },
        // Undocumented no-ops: the Hub has no Share button, but the EAS worker may pass
        // serve-sim's share flags to either CLI.
        "share-url": { type: "string" },
        "disable-share": { type: "boolean", default: false },
        "require-token": { type: "boolean", default: false },
        "frame-ancestor": { type: "string", multiple: true, default: [] },
        "cors-origin": { type: "string", multiple: true, default: [] },
        "android-recording-directory": { type: "string" },
        disable: { type: "string", multiple: true, default: [] },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}\n\n${HELP}`);
  }

  if (values.help) return { host: values.host, help: true };

  const port = values.port !== undefined ? Number(values.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`Invalid --port: ${values.port}\n\n${HELP}`);
  }

  const platform = parsePlatformFilter(values.platform);
  const androidRecordingDirectory = values["android-recording-directory"];
  if (
    androidRecordingDirectory !== undefined &&
    (!androidRecordingDirectory.trim() || platform !== "android")
  ) {
    throw new Error(
      "--android-recording-directory requires --platform android and a nonempty path.",
    );
  }
  if (values.platform !== undefined && platform === undefined) {
    throw new Error(`Invalid --platform: ${values.platform}\n\n${HELP}`);
  }

  const singleDevice = parseSingleDevice(values["single-device"], platform)?.id;
  const transport = parseTransport(values.transport);
  if (values.transport !== undefined && transport === undefined) {
    throw new Error(`Invalid --transport: ${values.transport}\n\n${HELP}`);
  }

  const normalizedWebRtcCodec = values["webrtc-codec"]?.toLowerCase();
  const webrtcCodec = WEBRTC_CODECS.includes(normalizedWebRtcCodec as WebRtcStreamCodec)
    ? (normalizedWebRtcCodec as WebRtcStreamCodec)
    : undefined;
  if (values["webrtc-codec"] !== undefined && webrtcCodec === undefined) {
    throw new Error(`Invalid --webrtc-codec: ${values["webrtc-codec"]}\n\n${HELP}`);
  }

  const maxDimension = parseNumberOption(values["max-dimension"], "--max-dimension", 0, 4096, true);
  const mjpegQuality = parseNumberOption(values["mjpeg-quality"], "--mjpeg-quality", 0.05, 1);
  const videoBitrate = parseNumberOption(
    values["video-bitrate"],
    "--video-bitrate",
    100_000,
    50_000_000,
    true,
  );
  const videoFps =
    parseNumberOption(values["video-fps"], "--video-fps", 1, 120, true) ?? DEFAULT_VIDEO_FPS;
  const normalizedStreamSource = values["stream-source"]?.toLowerCase();
  const streamSource = ANDROID_STREAM_SOURCES.includes(
    normalizedStreamSource as AndroidStreamSource,
  )
    ? (normalizedStreamSource as AndroidStreamSource)
    : undefined;
  if (values["stream-source"] !== undefined && streamSource === undefined) {
    throw new Error(`Invalid --stream-source: ${values["stream-source"]}\n\n${HELP}`);
  }
  if (
    streamSource === "emulator-capture" &&
    !values["experimental-emulator-capture"] &&
    !emulatorCaptureRequested(env)
  ) {
    throw new Error(
      `--stream-source emulator-capture needs ${EMULATOR_CAPTURE_FLAG} (or ${EMULATOR_CAPTURE_ENV}=1).\n\n${HELP}`,
    );
  }
  const normalizedGrpcImageMode = values["grpc-image-mode"]?.toLowerCase();
  const grpcImageMode = GRPC_IMAGE_MODES.includes(normalizedGrpcImageMode as GrpcImageMode)
    ? (normalizedGrpcImageMode as GrpcImageMode)
    : undefined;
  if (values["grpc-image-mode"] !== undefined && grpcImageMode === undefined) {
    throw new Error(`Invalid --grpc-image-mode: ${values["grpc-image-mode"]}\n\n${HELP}`);
  }
  if ((streamSource !== undefined || grpcImageMode !== undefined) && platform === "ios") {
    throw new Error(
      `--stream-source and --grpc-image-mode are supported only for Android.\n\n${HELP}`,
    );
  }
  const normalizedEncoder = values.encoder?.toLowerCase();
  const encoder = GRPC_ENCODERS.includes(normalizedEncoder as GrpcEncoder)
    ? (normalizedEncoder as GrpcEncoder)
    : undefined;
  if (values.encoder !== undefined && encoder === undefined) {
    throw new Error(`Invalid --encoder: ${values.encoder}\n\n${HELP}`);
  }
  if (encoder !== undefined && platform === "ios") {
    throw new Error(`--encoder is supported only for Android.\n\n${HELP}`);
  }
  const stunUrls = parseIceUrls(values["stun-url"], "stun");
  const turnUrls = parseIceUrls(values["turn-url"], "turn");
  const turnUsername = values["turn-username"];
  const turnCredential = values["turn-credential"];
  const normalizedWebRtcIcePolicy = values["webrtc-ice-policy"]?.toLowerCase();
  const webrtcIcePolicy = WEBRTC_ICE_POLICIES.includes(normalizedWebRtcIcePolicy as WebRtcIcePolicy)
    ? (normalizedWebRtcIcePolicy as WebRtcIcePolicy)
    : undefined;
  if (values["webrtc-ice-policy"] !== undefined && webrtcIcePolicy === undefined) {
    throw new Error(`Invalid --webrtc-ice-policy: ${values["webrtc-ice-policy"]}\n\n${HELP}`);
  }
  if (values["webrtc-ice-policy"] !== undefined && platform === "ios") {
    throw new Error(`--webrtc-ice-policy is supported only for Android.\n\n${HELP}`);
  }

  const webRtcOptionProvided =
    values["webrtc-codec"] !== undefined ||
    stunUrls !== undefined ||
    turnUrls !== undefined ||
    turnUsername !== undefined ||
    turnCredential !== undefined ||
    values["webrtc-ice-policy"] !== undefined;
  if (webRtcOptionProvided && transport !== "webrtc") {
    throw new Error(`WebRTC options require --transport webrtc.\n\n${HELP}`);
  }
  if ((turnUsername === undefined) !== (turnCredential === undefined)) {
    throw new Error(`--turn-username and --turn-credential must be provided together.\n\n${HELP}`);
  }
  if ((turnUsername !== undefined || turnCredential !== undefined) && turnUrls === undefined) {
    throw new Error(`--turn-username and --turn-credential require --turn-url.\n\n${HELP}`);
  }
  if (webrtcIcePolicy === "relay" && turnUrls === undefined) {
    throw new Error(`--webrtc-ice-policy relay requires --turn-url.\n\n${HELP}`);
  }
  const corsOrigins = values["cors-origin"].map(parseCorsOrigin);
  const disabledCapabilities = values.disable.map((value) => {
    const name = value.toLowerCase();
    if (!HUB_CAPABILITIES.includes(name as HubCapability)) {
      throw new Error(
        `Invalid --disable: ${value} (expected ${HUB_CAPABILITIES.join(" or ")})\n\n${HELP}`,
      );
    }
    return name as HubCapability;
  });

  return {
    port,
    host: values.host,
    platform,
    transport,
    webrtcCodec,
    maxDimension,
    mjpegQuality,
    videoBitrate,
    videoFps,
    streamSource,
    grpcImageMode,
    encoder,
    stunUrls,
    turnUrls,
    turnUsername,
    turnCredential,
    webrtcIcePolicy,
    metricsCorsOrigins: values["metrics-cors-origin"],
    ...(singleDevice ? { singleDevice } : {}),
    hideSidebar: values["hide-sidebar"],
    ...(values["experimental-emulator-capture"] ? { experimentalEmulatorCapture: true } : {}),
    hideBootDevice: values["hide-boot-device"],
    requireToken: values["require-token"],
    frameAncestors: values["frame-ancestor"],
    corsOrigins,
    ...(androidRecordingDirectory !== undefined ? { androidRecordingDirectory } : {}),
    ...(disabledCapabilities.length > 0 ? { disabledCapabilities } : {}),
    help: false,
  };
}
