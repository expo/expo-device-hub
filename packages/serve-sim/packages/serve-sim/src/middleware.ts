import { ScreenshotImageOptions } from "./screenshot-options";
import { convertScreenshot } from "./native";
import { SCREENSHOT_METADATA_HEADER, screenshotMetadataHeaders } from "./screenshot-metadata";
import { startDeviceInProcess, stopDeviceInProcess } from "./device-lifecycle";
export { startDeviceInProcess } from "./device-lifecycle";
export { gridDeviceState } from "./state";
import { SingleDevicePolicy } from "./single-device";
import { captureScreenshotPngAsync } from "./http-screenshot";
import { ScreenshotParams } from "./host-actions";
import { redactAbsolutePaths, redactHostProcessIds } from "./host-actions-utils";
import { ScreenshotDisplay, SCREENSHOT_DISPLAY_CHANGED } from "./screenshot-store";
import { createReadinessReporter } from "./startup-timing";
import { isRunningOnEAS } from "./environment";
import { openSseStream } from "./sse-stream";
import { parseCaptureProxy } from "./capabilities/network-capture";
import { execFile, execSync } from "child_process";
import { validatedAdditionalDylibs } from "./capabilities/runtime/additional-dylibs";
import type { CapabilityOverrides } from "./capabilities/runtime/capability";
import { applyDefaultCapabilities, CapabilityRollbackError } from "./capabilities/runtime/manager";
import { assertNoResidentEgress } from "./egress-resources";
import {
  createReadStream,
  readdirSync,
  readFileSync,
  existsSync,
  unlinkSync,
  watch,
  type FSWatcher,
} from "fs";
import { join } from "path";
import { serveSimCliPath } from "./cli-path";
import { createServer as createNetServer } from "net";
import { createHash, randomBytes } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import type { Socket } from "net";
import { z } from "zod";
import { type SessionConfiguration } from "./session-configuration";
import {
  SCREENSHOT_ARTIFACT_ERROR_HEADER,
  SCREENSHOT_ARTIFACT_HEADER,
  saveScreenshotArtifact,
  screenshotArtifactHeaders,
  type ScreenshotOutcome,
} from "./screenshot-artifacts";
import { createAxStreamerCache } from "./ax";
import { readMicStatusForPreview } from "./capabilities/mic/preview";
import {
  applyCameraActionResult,
  cameraFrameStreamLost,
  closeCameraFrameStream,
  closeCameraFrameStreams,
  ownsCameraFrameStream,
  writeCameraFrame,
} from "./capabilities/camera/frames";
import { readCameraStatus } from "./capabilities/camera/helper";
import {
  applyMicActionResult,
  closeMicAudioStream,
  closeMicAudioStreams,
  micAudioStreamLost,
  ownsMicAudioStream,
  writeMicAudio,
} from "./capabilities/mic/frames";
import {
  captureRuntime,
  rebootedWithCaptureSince,
  startCaptureForDevice,
  type CaptureRuntime,
} from "./capabilities/network-capture";
import {
  createMetricsSamplerCache,
  MetricsSampler,
  type MetricsSamplerCache,
} from "./metrics-sampler";
import { handleAppIconRequest } from "./app-icon";
import { foregroundAppEvents } from "./foreground-app-details";
import {
  foregroundTracker,
  type ForegroundApp,
  type ForegroundTrackerCache,
} from "./foreground-tracker";
import { corsAllowOriginHeaders, frameAncestorsPolicy, isAllowedOrigin } from "./middleware-utils";
import {
  closeDeviceSession,
  retireDeviceSession,
  startDeviceSession,
  getDeviceSession,
  peekDeviceSession,
  retainDeviceSession,
  withDeviceSessionTask,
} from "./device-session";
import {
  assertBearerAccess,
  assertCaptureAccess,
  assertPreviewAccess,
  assertUpgradeAccess,
  isUsableSessionToken,
  matchesBearerToken,
  upgradeAuthHeaders,
} from "./session-auth";
import {
  eventLogEventForAction,
  eventLogEventForScreenshot,
  readEventLog,
  recordEventLogEvent,
  subscribeEventLog,
} from "./event-log";
import { stateDir, type ServeSimDeviceState, type StreamSettings } from "./state";
import { debugMw } from "./debug";
import {
  resolveDevicePlaceholderAsset,
  resolveDeviceKitChrome,
  serveDeviceKitChromeAsset,
  serveDevicePlaceholderAsset,
  type DeviceKitChromeDescriptor,
} from "./devicekit-chrome";
import { serveDeviceKitModelAsset } from "./devicekit-model";
import { validatePanelRoute } from "./panel-route";
import { isAllowedHost, refusedHostMessage } from "./host-allowlist";
import { createExecWebSocketHandler, type UiRequestHandler } from "./socket/server-control";
import { crashRuntime } from "./crash/runtime";
import { handleCrashesRequestAfter, handleCrashReportRequest } from "./crash/routes";
export { handleCrashesRequest, handleCrashReportRequest } from "./crash/routes";
import { booleanParam } from "./request-params";
import { logBufferCache, type LogBufferCache, type LogLine } from "./log-buffer";
import { bridgeWebSocketFrames } from "./socket/server-devtools";
import { writeWebSocketAccept } from "./socket/server-upgrade";
import { claimHelperHidSocket, isHidWebSocketPath, rawHidSocket } from "./socket/server-input";
import type { UpgradeHandlerWebSocket } from "./socket/types";
import { UI_OPTIONS, getUiStatus, normalizeUiValue, setUiOption } from "./ui-settings";
import { UiInputError } from "./ui-input-error";
import {
  readRequestBodyAsync,
  RequestBodyTooLargeError,
  type WebMiddleware,
} from "./runtime-utils";
import { connectToFetch, type ConnectMiddleware } from "./connect-to-fetch";
import {
  MAX_PASTEBOARD_TEXT_BYTES,
  PasteboardBusyError,
  PasteboardCopyTimeoutError,
  PasteboardTooLargeError,
  PasteboardUnavailableError,
  cleanupWarningOf,
  createClipboardSession,
  readSimPasteboardResult,
  writeSimPasteboard,
} from "./capabilities/clipboard";

/** Captured traffic is decrypted credentials and clipboard text is user data; `no-cache` would still let a cache keep a copy. */
const NO_STORE = { "Cache-Control": "no-store, private", Pragma: "no-cache" } as const;

type SimReq = IncomingMessage;
type SimRes = ServerResponse;
type SimNext = (err?: unknown) => Promise<void>;
export type SimMiddleware = WebMiddleware & {
  handleUpgrade(req: SimReq, socket: Socket, head: Buffer): void;
  /** Stop admitting new HTTP/WebSocket work that can arm devices once shutdown begins. */
  stopAdmitting(): void;
  /**
   * Waits for a clipboard setup that still runs, then releases what the `clipboard` option set up.
   * `releaseClipboard: false` skips the release. The serve-sim CLI passes it, because it releases
   * its whole capability session on each device next.
   */
  dispose(options?: { releaseClipboard?: boolean }): Promise<void>;
  /** In-process owner call only; never routed over HTTP or WebSockets. */
  configureSession(
    configuration: SessionConfiguration,
    signal?: AbortSignal,
    verifyBoot?: () => Promise<void>,
  ): Promise<void | (() => void)>;
};

// Injected at build time as a base64-encoded string via `define`
declare const __PREVIEW_HTML_B64__: string;
// Last logged result of a GET /api selection, used to suppress the
// once-every-poll duplicate debugMw lines (the UI polls /api every ~2s).
let lastApiLogKey: string | undefined;
const DEVTOOLS_FRONTEND_REV = "854a02be78c7ffea104cb523636efa991bef5c5b";
const INSPECT_WEBKIT_START_PORT = 9222;

type WebKitBridgeTarget = {
  id: string;
  title: string;
  url: string;
  type: string;
  appName?: string;
  bundleId?: string;
  /** udid of the simulator hosting the target, when known. */
  udid?: string;
  inUseByOtherInspector?: boolean;
};

export type WebKitBridge = {
  port: number;
  cdpUrl: string;
  listTargets(): Promise<WebKitBridgeTarget[]>;
  highlightTarget?(targetId: string, on: boolean): Promise<void>;
  releaseHighlight?(targetId?: string): void;
};

type InspectWebKitBridgeTarget = {
  targetId: string;
  title?: string;
  appName?: string;
  url?: string;
  type?: string;
  bundleId?: string;
  inUseByOtherInspector?: boolean;
  source?: { kind?: string; id?: string };
};

type CdpHttpListEntry = {
  id: string;
  title: string;
  url: string;
  type: string;
  description?: string;
};

type CdpHttpVersion = { Browser?: string };

type SimctlBootedList = {
  devices: Record<
    string,
    Array<{ udid: string; state: string; name: string; deviceTypeIdentifier?: string }>
  >;
};

type SimctlAllList = {
  devices: Record<string, Array<Omit<SimctlDevice, "runtime">>>;
};

type DeviceLifecycleRequestBody = { udid?: unknown };
type ReleaseRequestBody = { targetId?: string };
type HighlightRequestBody = { targetId?: string; on?: boolean };
/** Re-exported alias for the canonical device-state record in `./state`. */
export type ServeSimState = ServeSimDeviceState;

const axStreamerCache = createAxStreamerCache();
// One shared cpu/mem sampler per udid; every /metrics viewer subscribes. Stamp the device name
// (from the last booted-device snapshot) into the sampler's meta frame when we know it.
// Host network counters look idle under capture (loopback); proxy totals win via networkRateOverride.
const metricsSamplerCache = createMetricsSamplerCache(
  (udid) =>
    new MetricsSampler({
      udid,
      deviceName: bootedDeviceName(udid),
      networkRateOverride: () => captureRuntime.throughputFor(udid),
    }),
);

let inspectWebKitBridge: Promise<WebKitBridge> | null = null;

function eventLogLimit(rawUrl: string): number | undefined {
  const value = new URL(rawUrl, "http://x").searchParams.get("limit");
  if (!value) return undefined;
  const limit = Number(value);
  return Number.isFinite(limit) ? limit : undefined;
}

function eventLogSinceId(rawUrl: string): number | undefined {
  const value = new URL(rawUrl, "http://x").searchParams.get("since");
  if (!value) return undefined;
  const since = Number(value);
  return Number.isFinite(since) ? since : undefined;
}

function recordActionEvent(
  action: string,
  params: Record<string, unknown> | undefined,
  result: { exitCode?: number },
): void {
  try {
    const event = eventLogEventForAction(action, params, result);
    if (event) recordEventLogEvent(event);
  } catch {
    // Event-log recording is diagnostic; it must never break the action path.
  }
}

function recordScreenshotEvent(udid: string, outcome: ScreenshotOutcome): void {
  try {
    recordEventLogEvent(eventLogEventForScreenshot(udid, outcome));
  } catch {
    // Event-log recording is diagnostic; it must never break the screenshot response.
  }
}

function isSimulatorUdid(value: string): boolean {
  return /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(value);
}

const PasteboardWriteBody = z.object({ text: z.string() });

/** What to do with a persisted device state when reaping during a grid poll. */
type StaleStateAction = "keep" | "recycle-self" | "recycle-helper";

/**
 * Decide how to reap a state record whose backing simulator may have been shut
 * down. A booted device (or a non-simulator/unknown `booted` set) is kept.
 *
 * The critical distinction is `recycle-self` vs `recycle-helper`: in in-process
 * mode `inProcessServeSimState` records the *server's own* pid, so SIGTERMing it
 * (as we do for a separate stale helper) would kill the whole server — and
 * index.ts converts SIGTERM into `process.exit`. When the dead device is ours,
 * we stop just that device's capture session instead of signalling the pid.
 */
function classifyStaleState(
  state: { pid: number; device: string },
  booted: Set<string> | null,
  selfPid: number,
): StaleStateAction {
  if (booted && isSimulatorUdid(state.device) && !booted.has(state.device.toUpperCase())) {
    return state.pid === selfPid ? "recycle-self" : "recycle-helper";
  }
  return "keep";
}

type InstalledApp = {
  CFBundleDisplayName?: string;
  CFBundleExecutable?: string;
  CFBundleIdentifier?: string;
  CFBundleName?: string;
};

function normalizeAppName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function matchInstalledAppByDisplayName(
  apps: Record<string, InstalledApp>,
  displayName: string,
): string | null {
  const wanted = normalizeAppName(displayName);
  if (!wanted) return null;

  for (const [bundleId, app] of Object.entries(apps)) {
    const names = [app.CFBundleDisplayName, app.CFBundleName, app.CFBundleExecutable].filter(
      (value): value is string => typeof value === "string",
    );
    if (names.some((name) => normalizeAppName(name) === wanted)) {
      return app.CFBundleIdentifier || bundleId;
    }
  }
  return null;
}

// Cache simctl's booted-device set briefly so per-request cost stays bounded.
// The middleware runs inside the user's dev server (Metro etc.) and
// The window has to outlast the logs drawer's poll interval.
const BOOTED_CACHE_TTL_MS = 5_000;
let bootedGeneration = 0;
let bootedSnapshot: {
  at: number;
  booted: Set<string> | null;
  names: Map<string, string>;
  deviceTypes: Map<string, string>;
} = {
  at: 0,
  booted: null,
  names: new Map(),
  deviceTypes: new Map(),
};
async function getBootedUdids(): Promise<Set<string> | null> {
  const generation = bootedGeneration;
  const now = Date.now();
  if (bootedSnapshot.booted && now - bootedSnapshot.at < BOOTED_CACHE_TTL_MS) {
    return bootedSnapshot.booted;
  }
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "xcrun",
        ["simctl", "list", "devices", "booted", "-j"],
        { encoding: "utf-8", timeout: 3_000 },
        (err, stdout) => {
          if (err) {
            reject(err);
          } else {
            resolve(stdout);
          }
        },
      );
    });
    if (generation !== bootedGeneration) return getBootedUdids();
    const data = JSON.parse(stdout) as SimctlBootedList;
    const booted = new Set<string>();
    const names = new Map<string, string>();
    const deviceTypes = new Map<string, string>();
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.state === "Booted") {
          // simctl's JSON is uppercase; canonicalize so Map/Set lookups stay case-insensitive.
          const udid = device.udid.toUpperCase();
          booted.add(udid);
          names.set(udid, device.name);
          if (device.deviceTypeIdentifier) deviceTypes.set(udid, device.deviceTypeIdentifier);
        }
      }
    }
    bootedSnapshot = { at: now, booted, names, deviceTypes };
    return booted;
  } catch {
    return null;
  }
}

/** Look up a display name in a simctl udid→name map. Keys are stored uppercase. */
export function deviceNameFromBootedNames(
  names: Map<string, string>,
  udid: string,
): string | undefined {
  return names.get(udid.toUpperCase());
}

// Display name for a booted udid, from the last simctl snapshot (refreshed on grid polls).
// Undefined until the first snapshot lands or if the device isn't booted.
function bootedDeviceName(udid: string): string | undefined {
  return deviceNameFromBootedNames(bootedSnapshot.names, udid);
}

function bootedDeviceChrome(udid: string): DeviceKitChromeDescriptor | null {
  const name = bootedDeviceName(udid);
  if (!name) return null;
  return resolveDeviceKitChrome({
    name,
    deviceTypeIdentifier: bootedSnapshot.deviceTypes.get(udid.toUpperCase()),
  });
}

// The device the user most recently opened in Simulator.app, regardless of
// which tool launched it. Simulator.app persists this as CurrentDeviceUDID, so
// it's the best signal for "the device this user actually cares about" — we
// surface it near the top of the grid the way Xcode's Devices window does.
let preferredSnapshot: { at: number; udid: string | null } = { at: 0, udid: null };
function getPreferredDeviceUdid(): string | null {
  const now = Date.now();
  if (now - preferredSnapshot.at < 1500) return preferredSnapshot.udid;
  let udid: string | null = null;
  try {
    udid =
      execSync("defaults read com.apple.iphonesimulator CurrentDeviceUDID", {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim() || null;
  } catch {
    udid = null;
  }
  preferredSnapshot = { at: now, udid };
  return udid;
}

export async function readServeSimStates(device?: string): Promise<ServeSimState[]> {
  let files: string[];
  try {
    files = readdirSync(stateDir()).filter((f) => f.startsWith("server-") && f.endsWith(".json"));
  } catch {
    return [];
  }
  const booted = await getBootedUdids();
  const bootedAt = bootedSnapshot.at;
  void retryPendingCaptureCleanup({}, device);
  const states: ServeSimState[] = [];
  for (const f of files) {
    const path = join(stateDir(), f);
    try {
      const state: ServeSimState = JSON.parse(readFileSync(path, "utf-8"));
      if (device && state.device.toUpperCase() !== device.toUpperCase()) continue;
      try {
        process.kill(state.pid, 0);
      } catch {
        debugMw("helper pid=%d gone, removing %s", state.pid, path);
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      // Helper alive but its simulator was shut down — the MJPEG stream
      // would accept connections yet never produce frames, leaving the
      // preview stuck on "Connecting...". Recycle the stale state so the
      // caller can spawn a fresh helper bound to whatever is booted.
      const action = classifyStaleState(state, booted, process.pid);
      if (action !== "keep" && rebootedWithCaptureSince(state.device, bootedAt)) {
        states.push(state);
        continue;
      }
      if (action !== "keep") {
        if (action === "recycle-self") {
          // This device is streamed in-process by *us* (the close button just
          // shut its sim down). SIGTERMing state.pid would kill the whole
          // server; instead stop just this device's capture session.
          debugMw(
            "closing in-process session for shut-down device %s (own pid %d)",
            state.device,
            state.pid,
          );
          closeDeviceSession(state.device);
          void disableNetworkCaptureForStoppedDevice(state.device);
        } else {
          debugMw(
            "recycling stale helper pid=%d (device %s no longer booted)",
            state.pid,
            state.device,
          );
          try {
            process.kill(state.pid, "SIGTERM");
          } catch {}
        }
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      states.push(state);
    } catch {}
  }
  return states;
}

export function selectServeSimState(
  states: ServeSimState[],
  device?: string | null,
): ServeSimState | null {
  if (device) {
    return states.find((state) => state.device.toUpperCase() === device.toUpperCase()) ?? null;
  }
  return states[0] ?? null;
}

function queryDevice(rawUrl: string): string | null {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return null;
  return new URLSearchParams(rawUrl.slice(qIndex + 1)).get("device");
}

/**
 * Parse `/grid/api` pagination params. `limit` absent → return the whole list
 * (back-compat for embedded mounts that expect every device in one response).
 * The full DeviceKit `chrome` descriptor is only resolved for the returned
 * page, so a remote viewer over a tunnel fetches a small first page instead of
 * the whole simulator catalog (~150KB) up front.
 */
export function parseGridPaging(rawUrl: string): { limit: number | null; offset: number } {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return { limit: null, offset: 0 };
  const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
  const rawLimit = params.get("limit");
  const rawOffset = params.get("offset");
  // Clamp to sane bounds; ignore non-numeric/negative input rather than erroring.
  const limit =
    rawLimit == null || !/^\d+$/.test(rawLimit)
      ? null
      : Math.min(Math.max(Number(rawLimit), 1), 1000);
  const offset = rawOffset == null || !/^\d+$/.test(rawOffset) ? 0 : Math.max(Number(rawOffset), 0);
  return { limit, offset };
}

function hostForRequest(req: SimReq): string | undefined {
  const host = req.headers?.host;
  if (host) return host;
  const port = req.socket.localPort;
  return port ? `localhost:${port}` : undefined;
}

function endpoint(base: string, path: string, device: string): string {
  const value = `${base}${path}`;
  return `${value}?device=${encodeURIComponent(device)}`;
}

function streamSettingsEndpointFrom(streamUrl: string): string {
  const url = new URL(streamUrl);
  url.pathname = `${url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1)}stream-settings`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Rewrite the helper URLs in a state for the requesting browser.
 *
 * When `proxy` is set (standalone `serve-sim`, which owns its server and wires
 * WebSocket upgrades), the URLs point at the preview's same-origin `/helper`
 * proxy so remote viewers only need the one preview port. When it's off — the
 * default for embedded `app.use(simMiddleware(...))` mounts, where the host's
 * server doesn't forward `upgrade` events to `handleUpgrade` — the helper's
 * loopback URLs are emitted directly (with `127.0.0.1` swapped for the request
 * hostname so LAN/tunnel viewers can still reach the separate helper port).
 */
export function rewriteStateForRequestHost(
  state: ServeSimState,
  hostHeader: string | undefined,
  base = "",
  protocol: "http" | "https" = "http",
  proxy = false,
): ServeSimState {
  if (!hostHeader) {
    return state;
  }
  if (!proxy) {
    let hostname: string;
    try {
      hostname = new URL(`http://${hostHeader}`).hostname;
    } catch {
      return state;
    }
    // `URL.hostname` keeps brackets around IPv6 literals, so the IPv6 loopback
    // comparison is against the bracketed form rather than `::1`.
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") {
      return state;
    }
    const rewrite = (s: string) => s.replace("127.0.0.1", hostname);
    return {
      ...state,
      url: rewrite(state.url),
      streamUrl: rewrite(state.streamUrl),
      wsUrl: rewrite(state.wsUrl),
    };
  }
  const normalizedBase = base === "/" ? "" : base.replace(/\/+$/, "");
  const helperBase = `${normalizedBase}/helper`;
  const devicePath = `${helperBase}/${encodeURIComponent(state.device)}`;
  // Match the request's scheme so an HTTPS-served preview doesn't hand the
  // browser `http`/`ws` helper URLs (blocked as mixed content). Behind a proxy
  // the original scheme arrives via `x-forwarded-proto`.
  const origin = `${protocol}://${hostHeader}`;
  const wsOrigin = `${protocol === "https" ? "wss" : "ws"}://${hostHeader}`;
  return {
    ...state,
    url: `${origin}${devicePath}`,
    streamUrl: `${origin}${devicePath}/stream.mjpeg`,
    wsUrl: `${wsOrigin}${devicePath}/ws`,
  };
}

function helperProxyPrefix(base: string): string {
  return `${base === "/" ? "" : base}/helper`;
}

function devtoolsProxyPrefix(base: string): string {
  return `${base === "/" ? "" : base}/devtools`;
}

function devtoolsProxyTarget(rawUrl: string, prefix: string): { upstreamPath: string } | null {
  const parsed = new URL(rawUrl, "http://serve-sim.local");
  if (!parsed.pathname.startsWith(`${prefix}/page/`)) {
    return null;
  }
  const suffix = parsed.pathname.slice(prefix.length);
  return { upstreamPath: `/devtools${suffix}${parsed.search}` };
}

function helperProxyTarget(
  rawUrl: string,
  prefix: string,
): { device: string | null; upstreamPath: string } | null {
  const parsed = new URL(rawUrl, "http://serve-sim.local");
  if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  const rawSuffix = parsed.pathname.slice(prefix.length);
  const segments = rawSuffix.replace(/^\/+/, "").split("/").filter(Boolean);
  const directHelperEndpoints = new Set([
    "ax",
    "config",
    "foreground",
    "health",
    "panel",
    "stream.avcc",
    "stream.mjpeg",
    "webrtc",
    "ws",
  ]);
  let device = parsed.searchParams.get("device");
  let upstreamSegments = segments;
  if (segments[0] && !directHelperEndpoints.has(segments[0])) {
    device = decodeURIComponent(segments[0]);
    upstreamSegments = segments.slice(1);
  }
  const suffix = upstreamSegments.length > 0 ? `/${upstreamSegments.join("/")}` : "/";
  parsed.searchParams.delete("device");
  return { device, upstreamPath: `${suffix}${parsed.search}` };
}

type HelperStatus = { udid: string; alive: boolean };

/** Serve a camera or mic helper's state without opening the simulator capture session. */
async function handleHelperStatus(
  req: SimReq,
  res: SimRes,
  device: string,
  readStatus: (udid: string) => Promise<HelperStatus>,
): Promise<void> {
  if (!isSimulatorUdid(device)) {
    res.writeHead(400, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ error: "invalid_device" }));
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405, {
      Allow: "GET",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }
  try {
    const status = await readStatus(device);
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(status));
  } catch (error) {
    res.writeHead(500, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        udid: device,
        alive: false,
        // The route is open to every viewer of the preview, so the text has no path and no
        // process ID of the host.
        error: redactHostProcessIds(
          redactAbsolutePaths(error instanceof Error ? error.message : String(error)),
        ),
      }),
    );
  }
}

/**
 * Serve a device-scoped helper endpoint in-process. Camera and mic status read
 * the helper's persisted state; stream and input routes lazily create a
 * DeviceSession. Returns false for paths this function doesn't own or when a
 * session-backed route cannot open the requested simulator.
 */
function serveHelperInProcess(
  req: SimReq,
  res: SimRes,
  device: string | null,
  upstreamPath: string,
  initialStreamSettings?: StreamSettings,
): boolean {
  if (!device) return false;
  const endpoint = upstreamPath.split("?")[0];
  const panelRoute = /^\/panel\/([^/]+)\/(.+)$/.exec(endpoint ?? "");
  if (panelRoute) {
    const route = validatePanelRoute(panelRoute[1]!, panelRoute[2]!, req.method);
    if ("error" in route) {
      res.writeHead(route.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: route.error }));
      return true;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
  }
  if (endpoint === "/camera/status") {
    void handleHelperStatus(req, res, device, readCameraStatus);
    return true;
  }
  if (endpoint === "/mic/status") {
    void handleHelperStatus(req, res, device, readMicStatusForPreview);
    return true;
  }
  // Polled once a second by the panel and the recorder, so creating a session here would start a
  // capture nothing asked for, and re-create one every tick after the simulator is shut down.
  if (endpoint === "/webrtc/stats") {
    const live = peekDeviceSession(device);
    if (!live) return false;
    void live.handleWebRTCStats(req, res);
    return true;
  }
  if (endpoint === "/recording/video" && req.method === "GET") {
    const live = peekDeviceSession(device);
    if (live) {
      void live.handleVideoRecording(req, res);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"active":false}');
    }
    return true;
  }
  let session;
  if (panelRoute && (panelRoute[2] === "webrtc/stats" || panelRoute[2] === "webrtc/close")) {
    const live = peekDeviceSession(device);
    if (!live) {
      res.writeHead(panelRoute[2] === "webrtc/close" ? 204 : 404);
      res.end();
      return true;
    }
    void live.handlePanel(req, res, Number(panelRoute[1]), panelRoute[2]!);
    return true;
  }
  // Unknown and one-shot helper reads must not claim screenshot-owned capture.
  if (
    !panelRoute &&
    ![
      "/stream.mjpeg",
      "/stream.avcc",
      "/stream-settings",
      "/config",
      "/health",
      "/webrtc/offer",
      "/webrtc/close",
      "/recording/video",
      "/ax",
      "/foreground",
    ].includes(endpoint ?? "")
  )
    return false;
  const retainsCapture =
    Boolean(panelRoute) ||
    ((endpoint === "/stream.mjpeg" || endpoint === "/stream.avcc") && req.method === "GET") ||
    ((endpoint === "/webrtc/offer" || endpoint === "/recording/video") && req.method === "POST");
  try {
    session = getDeviceSession(device, initialStreamSettings, retainsCapture);
  } catch {
    return false; // not booted / capture unavailable → 404
  }
  if (panelRoute) {
    void session.handlePanel(req, res, Number(panelRoute[1]), panelRoute[2]!);
    return true;
  }
  switch (endpoint) {
    case "/stream.mjpeg":
      session.handleMjpeg(req, res);
      return true;
    case "/stream.avcc":
      session.handleAvcc(req, res);
      return true;
    case "/stream-settings":
      void withDeviceSessionTask(session, async () => {
        if (await session.handleStreamSettings(req, res)) retainDeviceSession(session);
      });
      return true;
    case "/config":
      session.handleConfig(req, res);
      return true;
    case "/health":
      session.handleHealth(req, res);
      return true;
    case "/webrtc/offer":
      void session.handleWebRTCOffer(req, res);
      return true;
    case "/webrtc/close":
      void session.handleWebRTCClose(req, res);
      return true;
    case "/recording/video":
      void session.handleVideoRecording(req, res);
      return true;
    case "/ax":
      session.handleAx(req, res);
      return true;
    case "/foreground":
      session.handleForeground(req, res);
      return true;
    default:
      return false;
  }
}

/**
 * The token a grid device's state file carries: the standalone server's rule, written only where
 * capture commands can use it (under the token gate, or on loopback; a public ungated host refuses
 * capture).
 */
export function gridStateToken(
  execToken: string,
  opts: { requirePreviewToken: boolean; loopbackOnly?: boolean },
): string | undefined {
  return opts.requirePreviewToken || opts.loopbackOnly ? execToken : undefined;
}

export async function enableNetworkCaptureForStartedDevice(
  udid: string,
  enabled: boolean,
  deps: {
    enable?: (udid: string) => Promise<{ proxyAddress: string | null }>;
    log?: (message: string) => void;
    error?: (message: string) => void;
  } = {},
): Promise<void> {
  if (!captureRuntime.shouldCaptureDevice(udid, enabled)) return;
  const enable = deps.enable ?? (async (id) => captureRuntime.enableForDevice(id));
  const log = deps.log ?? ((message) => console.log(message));
  const error = deps.error ?? ((message) => console.error(message));
  await startCaptureForDevice(udid, {
    enable,
    onStarted: (meta) =>
      log(
        `Network capture on for ${udid} via ${meta.proxyAddress}. HTTP(S) from third-party apps on ` +
          "this device is recorded from now on (Apple system apps like Safari are left unproxied; " +
          "apps already running may keep existing sessions); HTTPS is decrypted, so " +
          "certificate-pinned apps will refuse to connect.",
      ),
    onFailed: (reason) => error(`Network capture could not start for ${udid}. ${reason}`),
  });
}

// Capture sessions whose cleanup failed after their device stopped, keyed by device. The value is
// the session's store, which names that session: a retry only touches it while it is still there,
// so a newer session on the same device (after a reboot with capture on) is never disabled.
const pendingCaptureCleanup = new Map<string, unknown>();
// Polls come often; one retry per device at a time keeps a failing cleanup from piling up.
const retryingCaptureCleanup = new Set<string>();

interface CaptureCleanupDeps {
  disable?: (udid: string) => Promise<void>;
  /** The device's current capture session, or null. */
  session?: (udid: string) => unknown;
}

export async function disableNetworkCaptureForStoppedDevice(
  udid: string,
  deps: CaptureCleanupDeps = {},
): Promise<boolean> {
  const disable =
    deps.disable ??
    (async (id) => {
      await captureRuntime.disableForDevice(id);
    });
  const sessionOf = deps.session ?? ((id: string) => captureRuntime.storeFor(id));
  const session = sessionOf(udid);
  try {
    await disable(udid);
    pendingCaptureCleanup.delete(udid);
    return true;
  } catch (err) {
    if (session) pendingCaptureCleanup.set(udid, session);
    console.warn(
      `Network capture: disable for ${udid} failed; it is retried on the next device poll:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

/** Retry failed cleanups until the session that failed is gone; a newer session is left alone. */
export async function retryPendingCaptureCleanup(
  deps: CaptureCleanupDeps = {},
  device?: string,
): Promise<void> {
  const sessionOf = deps.session ?? ((id: string) => captureRuntime.storeFor(id));
  await Promise.all(
    [...pendingCaptureCleanup].map(async ([udid, session]) => {
      if (device && udid.toUpperCase() !== device.toUpperCase()) return;
      if (sessionOf(udid) !== session) {
        pendingCaptureCleanup.delete(udid);
        return;
      }
      if (retryingCaptureCleanup.has(udid)) return;
      retryingCaptureCleanup.add(udid);
      try {
        await disableNetworkCaptureForStoppedDevice(udid, deps);
      } finally {
        retryingCaptureCleanup.delete(udid);
      }
    }),
  );
}

/** Upgrade an in-process HID `/ws` socket onto a DeviceSession. Returns false when no session can serve it. */
function attachHidInProcess(
  req: SimReq,
  socket: Socket,
  execToken: string,
  head: Buffer,
  device: string | null,
  initialStreamSettings?: StreamSettings,
): boolean {
  if (!device) return false;
  let session;
  try {
    session = getDeviceSession(device, initialStreamSettings);
  } catch {
    return false;
  }
  if (!writeWebSocketAccept(req, socket, execToken)) return true; // bad request handled
  session.attachHidSocket(rawHidSocket(socket, head));
  return true;
}

// Keep the exec bridge allowlist aligned with preview SSE endpoints.
export function sseStreamPaths(base: string): string[] {
  return [
    `${base}/api/events`,
    `${base}/api/event-log/events`,
    `${base}/grid/api/status/events`,
    `${base}/appstate`,
    `${base}/logs`,
    `${base}/crashes`,
    `${base}/metrics`,
    `${base}/network-capture`,
    `${base}/ax`,
  ];
}

export function previewConfigForState(
  state: ServeSimState,
  base: string,
  execToken: string,
  streamSettingsOrCodec?: StreamSettings | string,
  proxyHelpers = false,
  requirePreviewToken = false,
  shareUrl?: string,
  disableShare = false,
  singleDevice?: string,
): ServeSimState & {
  basePath: string;
  isRunningOnEAS: boolean;
  logsEndpoint: string;
  crashesEndpoint: string;
  appStateEndpoint: string;
  appIconEndpoint: string;
  eventLogEndpoint: string;
  eventLogEventsEndpoint: string;
  metricsEndpoint: string;
  captureEndpoint: string;
  axEndpoint: string;
  cameraStatusEndpoint: string;
  micStatusEndpoint: string;
  devtoolsEndpoint: string;
  streamSettingsEndpoint: string;
  gridApiEndpoint: string;
  gridCatalogEndpoint: string;
  gridStatusEndpoint: string;
  gridStatusEventsEndpoint: string;
  gridStartEndpoint: string;
  gridShutdownEndpoint: string;
  gridMemoryEndpoint: string;
  previewEndpoint: string;
  execToken: string;
  /** Inlined so the first paint has the bezel instead of reflowing into it. */
  chrome: DeviceKitChromeDescriptor | null;
  /** @deprecated Use streamSettings. */
  codec?: string;
  streamSettings?: StreamSettings;
  proxyHelpers?: boolean;
  requireToken?: boolean;
  shareUrl?: string;
  disableShare?: boolean;
  singleDevice?: string;
} {
  const gridApiBase = (base === "" ? "" : base) + "/grid/api";
  const legacyCodec = typeof streamSettingsOrCodec === "string" ? streamSettingsOrCodec : undefined;
  const streamSettings =
    typeof streamSettingsOrCodec === "object"
      ? streamSettingsOrCodec
      : httpStreamSettingsFromLegacyCodec(legacyCodec);
  // Every serve-sim's state file is readable here and ?device= is caller-supplied, so neither the
  // token nor the TURN credentials may ride along: that hands one instance's secrets to another.
  const { token: _sessionToken, streamSettings: _foreignStreamSettings, ...publicState } = state;
  return {
    ...publicState,
    ...(singleDevice ? { singleDevice } : {}),
    basePath: base,
    isRunningOnEAS: isRunningOnEAS(),
    logsEndpoint: endpoint(base, "/logs", state.device),
    crashesEndpoint: endpoint(base, "/crashes", state.device),
    appStateEndpoint: endpoint(base, "/appstate", state.device),
    appIconEndpoint: endpoint(base, "/api/apps/icon", state.device),
    eventLogEndpoint: endpoint(base, "/api/event-log", state.device),
    eventLogEventsEndpoint: endpoint(base, "/api/event-log/events", state.device),
    metricsEndpoint: endpoint(base, "/metrics", state.device),
    captureEndpoint: endpoint(base, "/network-capture", state.device),
    axEndpoint: endpoint(base, "/ax", state.device),
    cameraStatusEndpoint: `${base === "/" ? "" : base}/helper/${encodeURIComponent(state.device)}/camera/status`,
    micStatusEndpoint: `${base === "/" ? "" : base}/helper/${encodeURIComponent(state.device)}/mic/status`,
    devtoolsEndpoint: endpoint(base, "/devtools", state.device),
    streamSettingsEndpoint: streamSettingsEndpointFrom(state.streamUrl),
    gridApiEndpoint: gridApiBase,
    gridCatalogEndpoint: gridApiBase + "/catalog",
    gridStatusEndpoint: gridApiBase + "/status",
    gridStatusEventsEndpoint: gridApiBase + "/status/events",
    gridStartEndpoint: gridApiBase + "/start",
    gridShutdownEndpoint: gridApiBase + "/shutdown",
    gridMemoryEndpoint: gridApiBase + "/memory",
    previewEndpoint: base === "" ? "/" : base,
    execToken,
    chrome: bootedDeviceChrome(state.device),
    ...(legacyCodec ? { codec: legacyCodec } : {}),
    ...(streamSettings ? { streamSettings } : {}),
    ...(proxyHelpers ? { proxyHelpers: true } : {}),
    ...(requirePreviewToken ? { requireToken: true } : {}),
    ...(shareUrl ? { shareUrl } : {}),
    ...(disableShare ? { disableShare: true } : {}),
  };
}

async function isLocalPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function existingInspectWebKitBridge(port: number): Promise<WebKitBridge | null> {
  const cdpUrl = `http://127.0.0.1:${port}`;
  try {
    const versionRes = await fetch(`${cdpUrl}/json/version`);
    if (!versionRes.ok) return null;
    const version = (await versionRes.json()) as CdpHttpVersion;
    if (version.Browser !== "Safari/inspect-webkit") return null;
    return {
      port,
      cdpUrl,
      async listTargets() {
        // Hitting the bridge over HTTP loses the rich fields available to
        // an in-process consumer (appName, inUseByOtherInspector). The id
        // shape `sim:<udid>:<appId>:<pageId>` and the description string
        // `<deviceLabel> (<bundleId>)` are all we have here.
        const listRes = await fetch(`${cdpUrl}/json/list`);
        const targets = (await listRes.json()) as CdpHttpListEntry[];
        return targets
          .filter((target) => target.id.startsWith("sim:"))
          .map((target) => {
            const idParts = target.id.split(":");
            const udid = idParts[1];
            const bundleId = target.description?.match(/\(([^)]+)\)/)?.[1];
            return {
              id: target.id,
              title: target.title || target.url || "Untitled",
              url: /^https?:/i.test(target.url) ? target.url : "about:blank",
              type: target.type || "page",
              udid,
              bundleId,
            };
          });
      },
    };
  } catch {
    return null;
  }
}

async function ensureInspectWebKitBridge(): Promise<WebKitBridge> {
  if (inspectWebKitBridge) {
    try {
      // Probe so a dead bridge gets retired instead of poisoning every call.
      await (await inspectWebKitBridge).listTargets();
      return inspectWebKitBridge;
    } catch {
      inspectWebKitBridge = null;
    }
  }
  inspectWebKitBridge = (async () => {
    const { startCdpServer } = await import("inspect-webkit");
    for (let port = INSPECT_WEBKIT_START_PORT; port < INSPECT_WEBKIT_START_PORT + 50; port++) {
      if (!(await isLocalPortFree(port))) {
        const existing = await existingInspectWebKitBridge(port);
        if (existing) return existing;
        continue;
      }
      try {
        // Bind explicitly to IPv4 127.0.0.1 so the preview's DevTools
        // websocket proxy has a stable loopback upstream. `localhost` resolves
        // to ::1 first on some setups, which would leave the bridge unreachable.
        const server = (await startCdpServer({ host: "127.0.0.1", port })) as Awaited<
          ReturnType<typeof startCdpServer>
        > & {
          highlightTarget?(targetId: string, on: boolean): Promise<void>;
          releaseHighlight?(targetId?: string): void;
        };
        return {
          port,
          cdpUrl: `http://127.0.0.1:${port}`,
          async listTargets() {
            return (server.getTargets() as InspectWebKitBridgeTarget[])
              .filter((target) => target.source?.kind === "simulator")
              .map((target) => {
                const url = target.url ?? "";
                return {
                  id: target.targetId,
                  title: target.title || target.appName || url || "Untitled",
                  url: /^https?:/i.test(url) ? url : "about:blank",
                  type: target.type || "page",
                  appName: target.appName,
                  bundleId: target.bundleId,
                  udid: target.source?.id,
                  inUseByOtherInspector: !!target.inUseByOtherInspector,
                };
              });
          },
          highlightTarget: server.highlightTarget?.bind(server),
          releaseHighlight: server.releaseHighlight?.bind(server),
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
          const existing = await existingInspectWebKitBridge(port);
          if (existing) return existing;
          continue;
        }
        throw err;
      }
    }
    throw new Error(
      `No available inspect-webkit port found in ${INSPECT_WEBKIT_START_PORT}-${INSPECT_WEBKIT_START_PORT + 49}`,
    );
  })().catch((err) => {
    inspectWebKitBridge = null;
    throw err;
  });
  return inspectWebKitBridge;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function forwardedProtoForRequest(req: SimReq): string | undefined {
  return firstHeaderValue(req.headers["x-forwarded-proto"])?.split(",", 1)[0]?.trim().toLowerCase();
}

function websocketProtocolForRequest(req: SimReq): "ws" | "wss" {
  return forwardedProtoForRequest(req) === "https" ? "wss" : "ws";
}

function httpProtocolForRequest(req: SimReq): "http" | "https" {
  return forwardedProtoForRequest(req) === "https" ? "https" : "http";
}

function devtoolsFrontendUrl(
  frontendBase: string,
  wsParamName: "ws" | "wss",
  wsTargetBase: string,
  targetId: string,
): string {
  const url = new URL(`${frontendBase}/inspector.html`, "http://serve-sim.local");
  url.searchParams.set(wsParamName, `${wsTargetBase}/page/${encodeURIComponent(targetId)}`);
  return `${url.pathname}${url.search}`;
}

let _html: string | null = null;

function loadHtml(): string {
  if (!_html) {
    _html = Buffer.from(__PREVIEW_HTML_B64__, "base64").toString("utf-8");
  }
  return _html;
}

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
  runtime: string;
}

type GridHelperStatus = Pick<ServeSimState, "port" | "url" | "streamUrl" | "wsUrl">;

type GridCatalogDevice = {
  device: string;
  name: string;
  runtime: string;
  chrome: ReturnType<typeof resolveDeviceKitChrome>;
  placeholderAsset: ReturnType<typeof resolveDevicePlaceholderAsset>;
};

type GridDeviceStatus = {
  device: string;
  state: string;
  helper: GridHelperStatus | null;
};

// DeviceKit lookups are static for a simulator profile. Keep their descriptors
// in-process so catalog page refreshes do not repeatedly rebuild the large
// objects before JSON serialization.
const gridCatalogDeviceCache = new Map<string, { signature: string; device: GridCatalogDevice }>();

function catalogDeviceForSimulator(device: SimctlDevice): GridCatalogDevice {
  const signature = [device.name, device.runtime, device.deviceTypeIdentifier ?? ""].join("\0");
  const cached = gridCatalogDeviceCache.get(device.udid);
  if (cached?.signature === signature) return cached.device;
  const catalogDevice: GridCatalogDevice = {
    device: device.udid,
    name: device.name,
    runtime: device.runtime,
    chrome: resolveDeviceKitChrome(device),
    placeholderAsset: resolveDevicePlaceholderAsset(device),
  };
  gridCatalogDeviceCache.set(device.udid, { signature, device: catalogDevice });
  return catalogDevice;
}

function sortGridSimulators(
  simulators: SimctlDevice[],
  helperByUdid: ReadonlyMap<string, ServeSimState>,
  selectedDevice: string | null,
): SimctlDevice[] {
  const preferredUdid = getPreferredDeviceUdid();
  const familyRank = (name: string): number => {
    if (/iphone/i.test(name)) return 0;
    if (/ipad/i.test(name)) return 1;
    if (/watch/i.test(name)) return 2;
    if (/(apple\s*tv|^tv\b)/i.test(name)) return 3;
    if (/vision|reality/i.test(name)) return 4;
    return 5;
  };
  const stateRank = (device: SimctlDevice): number => {
    if (helperByUdid.has(device.udid.toUpperCase())) return 0;
    if (selectedDevice && device.udid === selectedDevice) return 1;
    if (device.state === "Booted") return 2;
    if (device.udid === preferredUdid) return 3;
    return 4;
  };
  const runtimeRank = (runtime: string): number => {
    const match = runtime.match(/-(\d+)-(\d+)/);
    const major = match ? Number(match[1]) : 0;
    const minor = match ? Number(match[2]) : 0;
    return -(major * 1000 + minor);
  };
  return simulators.sort(
    (a, b) =>
      stateRank(a) - stateRank(b) ||
      familyRank(a.name) - familyRank(b.name) ||
      a.name.localeCompare(b.name) ||
      runtimeRank(a.runtime) - runtimeRank(b.runtime),
  );
}

function listAllSimulators(): Promise<SimctlDevice[]> {
  return new Promise((resolve) => {
    execFile(
      "xcrun",
      ["simctl", "list", "devices", "-j"],
      { encoding: "utf-8", timeout: 3_000 },
      (err, stdout) => {
        if (err) return resolve([]);
        try {
          const data = JSON.parse(stdout) as SimctlAllList;
          const out: SimctlDevice[] = [];
          for (const [runtime, devices] of Object.entries(data.devices)) {
            // Keep this to touch-capable simulator families that serve-sim can
            // frame and inject into. tvOS is intentionally left out for now.
            if (!/SimRuntime\.(iOS|watchOS|visionOS|xrOS)-/i.test(runtime)) continue;
            for (const d of devices) {
              if (d.isAvailable === false) continue;
              out.push({ ...d, runtime: runtime.replace(/^.*SimRuntime\./, "") });
            }
          }
          resolve(out);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function readGridSnapshot(
  selectedDevice: string | null,
  deviceScope?: string,
): Promise<{
  simulators: SimctlDevice[];
  helperByUdid: Map<string, ServeSimState>;
}> {
  const [states, simulators] = await Promise.all([
    readServeSimStates(deviceScope),
    listAllSimulators(),
  ]);
  const helperByUdid = new Map(states.map((state) => [state.device.toUpperCase(), state] as const));
  return {
    simulators: sortGridSimulators(simulators, helperByUdid, selectedDevice),
    helperByUdid,
  };
}

function gridStatusesForRequest(
  simulators: readonly SimctlDevice[],
  helperByUdid: ReadonlyMap<string, ServeSimState>,
  req: SimReq,
  base: string,
  proxyHelpers: boolean,
): GridDeviceStatus[] {
  return simulators.map((simulator) => {
    const helper = helperByUdid.get(simulator.udid.toUpperCase());
    const remoteHelper = helper
      ? rewriteStateForRequestHost(
          helper,
          hostForRequest(req),
          base,
          httpProtocolForRequest(req),
          proxyHelpers,
        )
      : null;
    return {
      device: simulator.udid,
      state: simulator.state,
      helper: remoteHelper
        ? {
            port: remoteHelper.port,
            url: remoteHelper.url,
            streamUrl: remoteHelper.streamUrl,
            wsUrl: remoteHelper.wsUrl,
          }
        : null,
    };
  });
}

// Default per-simulator footprint when we have no running sim to measure
// from — a fresh booted iOS sim with one app launched typically sits in
// the 1.2–1.8 GB range. Used as a fallback only.
const DEFAULT_PER_SIM_BYTES = 1.5 * 1024 * 1024 * 1024;

interface MemoryReport {
  totalBytes: number;
  availableBytes: number;
  runningSimulators: number;
  perSimAvgBytes: number;
  perSimSource: "measured" | "estimated";
  estimatedAdditional: number;
}

function readSystemMemory(): { totalBytes: number; availableBytes: number } {
  try {
    const totalBytes = Number(
      execSync("sysctl -n hw.memsize", {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim(),
    );
    const pageSize = Number(
      execSync("sysctl -n hw.pagesize", {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim(),
    );
    const vmStat = execSync("vm_stat", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    const pages = (re: RegExp) => {
      const m = vmStat.match(re);
      return m ? Number(m[1]) : 0;
    };
    // "Available" mirrors what Activity Monitor treats as reclaimable: free
    // + inactive + speculative pages. Excludes wired and active.
    const availablePages =
      pages(/Pages free:\s+(\d+)/) +
      pages(/Pages inactive:\s+(\d+)/) +
      pages(/Pages speculative:\s+(\d+)/);
    return {
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
      availableBytes: availablePages * (Number.isFinite(pageSize) ? pageSize : 4096),
    };
  } catch {
    return { totalBytes: 0, availableBytes: 0 };
  }
}

// Sum RSS across every process whose argv path includes a CoreSimulator
// device directory. Groups by UDID so we get a real per-sim footprint that
// covers launchd_sim plus all child processes the runtime spawns.
function readSimulatorMemoryUsage(): { perUdid: Record<string, number>; totalBytes: number } {
  try {
    const output = execSync("ps -axo rss=,args=", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const perUdid: Record<string, number> = {};
    let totalBytes = 0;
    const re = /\/Devices\/([0-9A-F-]{36})\//i;
    for (const raw of output.split("\n")) {
      const line = raw.trimStart();
      if (!line) continue;
      const m = re.exec(line);
      if (!m) continue;
      const rssKb = Number(line.split(/\s+/, 1)[0]);
      if (!Number.isFinite(rssKb)) continue;
      const bytes = rssKb * 1024;
      const udid = m[1]!.toUpperCase();
      perUdid[udid] = (perUdid[udid] ?? 0) + bytes;
      totalBytes += bytes;
    }
    return { perUdid, totalBytes };
  } catch {
    return { perUdid: {}, totalBytes: 0 };
  }
}

function buildMemoryReport(): MemoryReport {
  const { totalBytes, availableBytes } = readSystemMemory();
  const usage = readSimulatorMemoryUsage();
  const runningSimulators = Object.keys(usage.perUdid).length;
  const measuredAvg = runningSimulators > 0 ? usage.totalBytes / runningSimulators : 0;
  // Below ~256MB, the measurement is almost certainly catching a sim mid-boot
  // before its app processes are resident — fall back to the default so we
  // don't over-promise capacity.
  const perSimSource: MemoryReport["perSimSource"] =
    measuredAvg >= 256 * 1024 * 1024 ? "measured" : "estimated";
  const perSimAvgBytes = perSimSource === "measured" ? measuredAvg : DEFAULT_PER_SIM_BYTES;
  const estimatedAdditional =
    perSimAvgBytes > 0 ? Math.max(0, Math.floor(availableBytes / perSimAvgBytes)) : 0;
  return {
    totalBytes,
    availableBytes,
    runningSimulators,
    perSimAvgBytes,
    perSimSource,
    estimatedAdditional,
  };
}

// The default capabilities that a grid start arms. The others arm once per session, or need a
// boot that the grid does not make.
const GRID_START_CAPABILITIES = ["mic"] as const;

export interface SimMiddlewareOptions {
  /** Standalone process handoff; omitted by embedded servers. */
  configureResources?: (
    configuration: SessionConfiguration,
    signal?: AbortSignal,
    verifyBoot?: () => Promise<void>,
  ) => Promise<void>;
  /** Keep an orphan restricted to its startup device until its private ownership claim. */
  prepareForAdoption?: boolean;
  /** Base path to serve the preview at. Default: "/.sim" */
  basePath?: string;
  /** Pin this preview server to a specific simulator UDID. */
  device?: string;
  /** Restrict every route and control action to this simulator UDID. */
  singleDevice?: string;
  /**
   * Per-session bearer token gating `/exec` and network-capture HTTP routes.
   * Auto-generated if omitted. The token is injected into the preview HTML
   * so the in-page UI can call those routes same-origin; LAN attackers and
   * cross-origin pages cannot read it.
   */
  execToken?: string;
  /** Off by default: a loopback-only server is already reachable to whoever is on the machine. */
  requirePreviewToken?: boolean;
  /** Stream transport and codec settings for the preview. */
  streamSettings?: StreamSettings;
  /**
   * Origins allowed to read this preview cross-origin (e.g. a hosted dashboard).
   * Every route answers with the policy, so the token gate stays the thing that
   * decides access. Loopback is always allowed.
   */
  corsOrigins?: string[];
  frameAncestors?: string[];
  /** Public page the Share button copies instead of this preview's address. */
  shareUrl?: string;
  /** Hide the Share button without hiding the other preview controls. */
  disableShare?: boolean;
  /**
   * Without the token gate, the preview answers only for `localhost` and IP addresses; other `Host`
   * headers get 403, which stops DNS rebinding from reading the session token. Set this to answer
   * for any host (a `.local` name, a tunnel) without the gate. Insecure: a rebinding page can then
   * read the token. Ignored under `requirePreviewToken`, where the gate already stops it.
   */
  allowAnyHostWhenInsecure?: boolean;
  /** Enable capture for devices started through this middleware. */
  networkCapture?: boolean;
  /** Process-wide HTTP upstream proxy URL, optionally with Basic credentials. Unset resets new captures to direct. */
  networkCaptureProxy?: string;
  /**
   * The clipboard reader on devices this middleware opens or starts. `true` (default) sets it up.
   * `false` removes a reader that is already there and republishes the capability loader config.
   * Await `dispose()` to release what either one set up. `"unmanaged"` changes nothing: serve-sim's
   * stream helpers pass it, because they can outlive the session that owns the capability loader.
   */
  clipboard?: boolean | "unmanaged";
  /**
   * The capability overrides of the session that owns this middleware. When set, a device that
   * the grid starts gets the default `mic` capability, as at session start: a restart ended
   * launchd's environment, and an app must load the mic image when it starts. Only the serve-sim
   * CLI registers the `mic` capability, so an embedded server omits this. serve-sim's stream
   * helpers omit it too: they can outlive the session that owns the capability loader.
   */
  startupCapabilities?: CapabilityOverrides;
  /**
   * The server listens on loopback only. Without the token gate, network capture is refused unless
   * this is set: anyone who can load the preview could otherwise read captured traffic. An embedder
   * that does not set it gets capture refused on an ungated preview.
   */
  loopbackOnly?: boolean;
  /** @deprecated Use `streamSettings: { transport: "http", codec }`. */
  codec?: string;
  /**
   * Route the browser's helper stream/control and DevTools sockets through the
   * preview's same-origin `/helper` and `/devtools` proxies instead of the
   * helper's own loopback port — so a single exposed preview port is enough for
   * remote viewers. Requires the mounting server to forward WebSocket `upgrade`
   * events to {@link SimMiddleware.handleUpgrade}. Standalone `serve-sim`
   * enables this; plain `app.use(simMiddleware(...))` mounts leave it off (and
   * keep direct helper URLs) unless they also wire upgrades. See the README's
   * "Embed in your dev server" section.
   */
  proxyHelpers?: boolean;
  /** Test hook for supplying a fake inspect-webkit bridge. */
  inspectWebKitBridge?: () => Promise<WebKitBridge>;
}

function httpStreamSettingsFromLegacyCodec(codec: string | undefined): StreamSettings | undefined {
  if (codec === "auto" || codec === "h264" || codec === "mjpeg") {
    return { transport: "http", codec };
  }
  return undefined;
}

export function handleLogsRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  rawUrl: string,
  cache: LogBufferCache = logBufferCache,
): void {
  if (!state) {
    res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: "No serve-sim device" }));
    return;
  }

  const params = new URL(rawUrl, "http://127.0.0.1").searchParams;
  const scope = params.get("scope") ?? "all";
  if (scope !== "all" && scope !== "user-apps") {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid log scope. Use all or user-apps." }));
    return;
  }
  res.setHeader("X-Serve-Sim-Log-Scope", scope);
  const intQuery = (name: string): number | undefined => {
    const raw = params.get(name)?.trim();
    const n = Number(raw);
    return raw && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const since = intQuery("since");
  const limit = intQuery("limit");
  const snapshot = params.get("snapshot");
  const wantsJson =
    snapshot === null
      ? (req.headers.accept ?? "").includes("application/json")
      : booleanParam(params, "snapshot");
  const wantsEnvelope = booleanParam(params, "envelope");
  const wantsFollow = booleanParam(params, "follow");

  if (wantsJson) {
    const buffer = wantsFollow
      ? cache.ensure(state.device, scope)
      : cache.peek(state.device, scope);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        device: state.device,
        latestSeq: buffer?.latestSeq ?? 0,
        oldestSeq: buffer?.oldestSeq ?? 0,
        bufferedBytes: buffer?.byteLength ?? 0,
        status: buffer?.status ?? "stopped",
        streamError: buffer?.error ?? null,
        lines: buffer?.read({ since, limit }) ?? [],
      }),
    );
    return;
  }

  const buffer = cache.ensure(state.device, scope);
  const stream = openSseStream(req, res);

  const frame = (line: LogLine): string =>
    "data: " +
    (wantsEnvelope ? JSON.stringify({ seq: line.seq, at: line.at, raw: line.raw }) : line.raw) +
    "\n\n";

  let lastSent = since ?? 0;
  for (const line of buffer.read({ since, limit })) {
    if (!stream.isOpen()) break;
    stream.write(frame(line));
    lastSent = line.seq;
  }

  stream.onClose(
    buffer.subscribeBatch(
      (lines) => {
        let chunk = "";
        for (const line of lines) {
          if (line.seq <= lastSent) continue;
          lastSent = line.seq;
          chunk += frame(line);
        }
        if (chunk) stream.write(chunk);
      },
      () => {
        if (stream.isOpen()) res.end();
      },
    ),
  );
}

async function selectDeviceAndReap(
  selectedDevice: string | null,
  deviceScope?: string,
): Promise<ServeSimState | null> {
  const states = await readServeSimStates(deviceScope);
  const state = selectServeSimState(states, selectedDevice);
  const live = states.map((s) => s.device);
  if (!deviceScope) {
    crashRuntime.prune(live);
    logBufferCache.prune(live);
  }
  return state;
}

/**
 * Connect-style middleware that serves the simulator preview UI.
 *
 * Routes handled under `basePath` (default `/.sim`):
 *   GET  {basePath}         — the preview HTML page
 *   GET  {basePath}/api     — serve-sim state JSON
 *   GET  {basePath}/logs    — simctl logs, JSON snapshot or SSE (bearer token)
 *   GET  {basePath}/crashes — crash reports (bearer token)
 *   GET  {basePath}/ax      — SSE stream of normalized accessibility snapshots
 */
export function handleMetricsRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  samplerCache: MetricsSamplerCache = metricsSamplerCache,
  tracker: ForegroundTrackerCache = foregroundTracker,
): void {
  if (!state) {
    res.writeHead(404);
    res.end("No serve-sim device");
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    ...NO_STORE,
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(":\n\n");
  // Keep the foreground tail warm for this stream's lifetime so the sampler can scope to the
  // current app even when no /appstate client is open.
  const foreground = tracker.subscribe(state.device);
  const { meta, unsubscribe } = samplerCache.subscribe(state.device, (sample) => {
    if (!res.writableEnded) res.write("data: " + JSON.stringify(sample) + "\n\n");
  });
  res.write("event: meta\ndata: " + JSON.stringify(meta) + "\n\n");
  // Heartbeat keeps an idle stream alive through buffering proxies.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(":\n\n");
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    foreground.unsubscribe();
  });
}

/** Capture SSE (read-only; does not start/stop capture). */
export function handleNetworkCaptureRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  runtime: CaptureRuntime = captureRuntime,
): void {
  if (!state) {
    res.writeHead(404, NO_STORE);
    res.end("No serve-sim device");
    return;
  }
  // HEAD gets the stream's headers only. Subscribing would leave a listener and a heartbeat that
  // nothing closes, since a HEAD response ends without the client closing the stream.
  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    res.writeHead(200, { "Content-Type": "text/event-stream", ...NO_STORE });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    ...NO_STORE,
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(":\n\n");

  const { meta, unsubscribe } = runtime.subscribe(state.device, (event) => {
    if (!res.writableEnded) res.write("data: " + JSON.stringify(event) + "\n\n");
  });

  // "initial" tells a reconnecting viewer that the full list follows, so it can drop its old one.
  res.write("data: " + JSON.stringify({ type: "meta", meta, initial: true }) + "\n\n");
  for (const request of runtime.storeFor(state.device)?.list() ?? []) {
    if (res.writableEnded) break;
    // In-flight rows (null status) replay as started.
    const type = request.status == null && request.failure == null ? "started" : "finished";
    res.write("data: " + JSON.stringify({ type, request }) + "\n\n");
  }

  // Re-verify injection on open + heartbeat (restart drops boot injection).
  void runtime.refreshForDevice(state.device);
  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(":\n\n");
    void runtime.refreshForDevice(state.device);
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

/**
 * Captured data is exported only for a device this process serves. The state directory is shared by
 * every serve-sim server, so a caller could otherwise name another server's device.
 */
function capturedHere(state: ServeSimState | null): ServeSimState | null {
  return state && state.pid === process.pid ? state : null;
}

/** On-demand headers/bodies (omitted from the live stream). */
export function handleCaptureBodyRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  id: string,
  runtime: CaptureRuntime = captureRuntime,
): void {
  const owned = capturedHere(state);
  const store = owned ? runtime.storeFor(owned.device) : null;
  // Ids restart at r1 in each capture session. A caller that names the start time it saw (the HAR
  // follower, which can process a frame after capture restarted) never gets a newer session's body.
  const rawUrl = req.url ?? "";
  const qIndex = rawUrl.indexOf("?");
  const expected =
    qIndex === -1 ? null : new URLSearchParams(rawUrl.slice(qIndex + 1)).get("startedAt");
  const sameRequest = expected === null || store?.startedAt(id) === Number(expected);
  const body = sameRequest ? (store?.body(id) ?? null) : null;
  if (!body) {
    res.writeHead(404, { "Content-Type": "application/json", ...NO_STORE });
    res.end(JSON.stringify({ error: "No captured body for that request" }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json", ...NO_STORE });
  res.end(JSON.stringify(body));
}

function waitForResponseDrain(res: SimRes): Promise<void> {
  if (res.destroyed)
    return Promise.reject(new Error("Capture download closed before it finished."));
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", drained);
      res.off("error", failed);
      res.off("close", closed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const closed = () => failed(new Error("Capture download closed before it finished."));
    res.once("drain", drained);
    res.once("error", failed);
    res.once("close", closed);
  });
}

/** The session's capture.har from disk, rebuilt on demand. `capture har` keeps its own file. */
export async function handleCaptureHarRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  runtime: CaptureRuntime = captureRuntime,
): Promise<void> {
  state = capturedHere(state);
  if (!state) {
    res.writeHead(404, { "Content-Type": "application/json", ...NO_STORE });
    res.end(JSON.stringify({ error: "No capture session" }));
    return;
  }
  let harPath: string | null;
  try {
    harPath = await runtime.flushHarPathFor(state.device);
  } catch (error) {
    res.writeHead(500, { "Content-Type": "application/json", ...NO_STORE });
    res.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return;
  }
  if (!harPath || !existsSync(harPath)) {
    res.writeHead(404, { "Content-Type": "application/json", ...NO_STORE });
    res.end(JSON.stringify({ error: "No capture session" }));
    return;
  }
  const filename = `serve-sim-${state.device.slice(0, 8)}.har`;
  const headers = {
    "Content-Type": "application/json",
    "Content-Disposition": `attachment; filename="${filename}"`,
    ...NO_STORE,
  };
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  try {
    res.writeHead(200, headers);
    for await (const chunk of createReadStream(harPath)) {
      if (res.destroyed) return;
      if (!res.write(chunk)) await waitForResponseDrain(res);
    }
    res.end();
  } catch (error) {
    if (!res.destroyed) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/**
 * The session's completed entries as NDJSON, one HAR entry per line. `capture har` seeds from it
 * so it can stream a large recording instead of parsing one HAR document.
 */
export async function handleCaptureEntriesRequest(
  req: SimReq,
  res: SimRes,
  state: ServeSimState | null,
  runtime: CaptureRuntime = captureRuntime,
): Promise<void> {
  state = capturedHere(state);
  let entriesPath: string | null = null;
  try {
    if (state) entriesPath = await runtime.flushEntriesPathFor(state.device);
  } catch (error) {
    res.writeHead(500, { "Content-Type": "application/json", ...NO_STORE });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    return;
  }
  if (!entriesPath || !existsSync(entriesPath)) {
    res.writeHead(404, { "Content-Type": "application/json", ...NO_STORE });
    res.end(JSON.stringify({ error: "No capture session" }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/x-ndjson", ...NO_STORE });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  try {
    for await (const chunk of createReadStream(entriesPath)) {
      if (res.destroyed) return;
      if (!res.write(chunk)) await waitForResponseDrain(res);
    }
    res.end();
  } catch (error) {
    if (!res.destroyed) res.destroy(error instanceof Error ? error : new Error(String(error)));
  }
}

export function simMiddleware(options?: SimMiddlewareOptions): SimMiddleware {
  const initialPolicy =
    options?.singleDevice === undefined ? null : new SingleDevicePolicy(options.singleDevice);
  let policy = initialPolicy;
  let selectedSessionDevice = options?.device;
  let configuringSession = false;
  let awaitingAdoption = !!options?.prepareForAdoption;
  const disposal = new AbortController();
  const stopAdmitting = () => {
    if (!disposal.signal.aborted) {
      disposal.abort(new Error("The Simulator session is stopping"));
    }
  };
  const unavailableReason = () => {
    if (disposal.signal.aborted) return "The Simulator session is stopping";
    if (configuringSession || awaitingAdoption) return "The Simulator session is being configured";
  };
  const execSockets = new Set<UpgradeHandlerWebSocket>();
  const pendingActions = new Set<Promise<unknown>>();
  if (options?.prepareForAdoption) {
    if (!options.device) throw new Error("Prepared adoption requires one device");
    policy ??= new SingleDevicePolicy(options.device);
  }
  if (policy && options?.device) policy.resolveTarget(options.device);
  const readSessionGridSnapshot = async (selectedDevice: string | null) => {
    const sessionDevice = policy?.device;
    const snapshot = await readGridSnapshot(selectedDevice, sessionDevice);
    if (sessionDevice)
      snapshot.simulators = snapshot.simulators.filter(
        (d) => d.udid.toUpperCase() === sessionDevice,
      );
    return snapshot;
  };
  const requestDeviceAllowed = (rawUrl: string): boolean => {
    if (!policy) return true;
    try {
      const parsed = new URL(rawUrl, "http://localhost");
      for (const device of parsed.searchParams.getAll("device")) policy.resolveTarget(device);
      const helper = helperProxyTarget(rawUrl, helperPrefix);
      if (helper?.device != null) policy.resolveTarget(helper.device);
      // inspect-webkit cannot reconcile its targets with a simulator UDID.
      return (
        parsed.pathname !== devtoolsPrefix && !parsed.pathname.startsWith(`${devtoolsPrefix}/`)
      );
    } catch {
      return false;
    }
  };
  const reportReadiness = createReadinessReporter();
  validatedAdditionalDylibs();
  const streamSettings =
    options?.streamSettings ?? httpStreamSettingsFromLegacyCodec(options?.codec);
  const base = (options?.basePath ?? "/.sim").replace(/\/+$/, "");
  const helperPrefix = helperProxyPrefix(base);
  const devtoolsPrefix = devtoolsProxyPrefix(base);
  const proxyHelpers = policy ? true : (options?.proxyHelpers ?? false);
  const getInspectWebKitBridge = options?.inspectWebKitBridge ?? ensureInspectWebKitBridge;
  // Per-process random token. Anyone who can read the preview HTML same-origin
  // can call /exec and network-capture; cross-origin pages and LAN clients cannot,
  // because they can't read this value (it's only injected into the preview page).
  const execToken = options?.execToken ?? randomBytes(32).toString("base64url");
  const requirePreviewToken = options?.requirePreviewToken ?? false;
  // The exec channel compares a client's `token` frame with this value, so an
  // empty token would accept the empty frame any client can send.
  if (execToken === "") throw new Error("execToken must not be empty. Omit it to generate one.");
  // Under the gate it is also the session token, which a client may send as a
  // bearer, a query, a cookie, or a subprotocol. Without the gate the exec
  // client sends a token outside that set in its first frame instead.
  if (requirePreviewToken && !isUsableSessionToken(execToken)) {
    throw new Error(
      "Under requirePreviewToken, execToken must be one or more letters, digits, '-', '.', '_', or '~'.",
    );
  }
  const corsOrigins = [...(options?.corsOrigins ?? [])];
  const frameAncestors = options?.frameAncestors ?? [];
  let shareUrl = options?.shareUrl;
  let disableShare = !!options?.disableShare;
  const allowAnyHostWhenInsecure = options?.allowAnyHostWhenInsecure ?? false;
  // Under the token gate a rebinding page has no cookie and cannot read the token, so only an
  // ungated preview needs its Host checked.
  const hostAllowed = (host: string | readonly string[] | undefined | null): boolean =>
    requirePreviewToken || allowAnyHostWhenInsecure || isAllowedHost(host);
  // An embedded WebSocket adapter must preserve Host; accepting an omitted one bypasses this guard.
  const upgradeHostAllowed = (host: string | readonly string[] | undefined | null): boolean =>
    requirePreviewToken ||
    allowAnyHostWhenInsecure ||
    (host != null && host !== "" && isAllowedHost(host));
  // The proxied DevTools frontend sits behind the same cookie, so its document needs the policy too.
  const framePolicyHeaders: Record<string, string> = requirePreviewToken
    ? { "Content-Security-Policy": frameAncestorsPolicy(frameAncestors) }
    : {};
  let networkCapture = options?.networkCapture ?? false;
  let sessionConfigured = false;
  captureRuntime.setUpstream(parseCaptureProxy(options?.networkCaptureProxy));
  const clipboardOption = options?.clipboard ?? true;
  const clipboard =
    clipboardOption === "unmanaged" ? null : createClipboardSession(clipboardOption);
  const initializeClipboard = async (udid: string, rebooted = false): Promise<void> => {
    try {
      await clipboard?.initialize(udid, rebooted);
    } catch (error) {
      console.error(`[serve-sim] Could not initialize the simulator clipboard on ${udid}:`, error);
    }
  };
  // @ref LLP 0026#ios-host-side-helper-lifecycle — rule 7: a grid start arms the default mic again
  const armStartupCapabilities = async (udid: string): Promise<void> => {
    const overrides = options?.startupCapabilities;
    if (!overrides) return;
    try {
      await applyDefaultCapabilities(udid, null, overrides, { only: GRID_START_CAPABILITIES });
    } catch (error) {
      // A failed rollback leaves the launch environment unknown, so the start must fail.
      if (error instanceof CapabilityRollbackError) throw error;
      console.error(
        `[serve-sim] Could not arm the default capabilities on ${udid}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  };
  // Every host that mounts this middleware gets the same rule, so capture never runs on an ungated
  // preview that others can reach. The refusal covers the panel, the exec socket, and the CLI.
  captureRuntime.refuseCapture(
    requirePreviewToken || options?.loopbackOnly
      ? null
      : "Network capture needs a token-gated preview when the preview is reachable beyond loopback. " +
          "Without the gate, anyone who can load the preview could read captured traffic. Serve on " +
          "localhost, or turn on the token gate.",
  );

  crashRuntime.arm();

  // Simulator-settings requests run in-process (just the underlying simctl /
  // ax-tool spawn) instead of round-tripping a full `node <cli>` exec per
  // sidebar interaction.
  /** Validation messages are the caller's own input. A child's failure carries host paths. */
  const sanitizeUiFailure = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (err) {
      if (err instanceof UiInputError) throw err;
      console.error("serve-sim ui request failed:", err);
      throw new Error("the simulator rejected this UI request");
    }
  };

  const resolveLifecycleDevice = (body: string, res: SimRes): string | null => {
    const refuse = (status: number, error: string): null => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error }));
      return null;
    };
    let udid: unknown;
    try {
      udid = (JSON.parse(body) as DeviceLifecycleRequestBody | null)?.udid;
    } catch {}
    if (
      typeof udid !== "string" ||
      !/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(udid)
    ) {
      return refuse(400, "Invalid or missing udid");
    }
    try {
      return policy?.resolveTarget(udid) ?? udid;
    } catch {
      return refuse(403, "Device is outside this single-device session.");
    }
  };

  const handleUiRequest: UiRequestHandler = async (payload) => {
    const p = { ...(payload as object) } as { device?: string; option?: string; value?: string };
    if (policy) p.device = policy.resolveTarget(p.device);
    // Must start alphanumeric and stay bounded: a leading "-" is parsed as a flag by simctl.
    if (typeof p.device !== "string" || !/^[0-9A-Za-z][0-9A-Za-z-]{0,255}$/.test(p.device)) {
      throw new Error("missing or invalid device udid");
    }
    if (p.option === undefined) {
      return { status: await sanitizeUiFailure(getUiStatus(p.device)) };
    }
    if (!Object.hasOwn(UI_OPTIONS, p.option)) throw new Error(`unknown option: ${p.option}`);
    const value = typeof p.value === "string" ? normalizeUiValue(p.option, p.value) : null;
    if (value === null) throw new Error(`invalid value for ${p.option}: ${p.value}`);
    await sanitizeUiFailure(setUiOption(p.device, p.option, value));
    try {
      recordEventLogEvent({
        device: p.device,
        source: "ui",
        kind: "ui-setting",
        action: p.option,
        status: "ok",
        summary: `UI ${p.option} ${value}`,
        details: { option: p.option, value },
      });
    } catch {
      // Event-log recording is diagnostic; it must not fail the UI request.
    }
    return { ok: true };
  };
  /** Reachable without the session token: liveness probes cannot carry one. */
  const UNGATED_PATHS = ["/healthz", "/readyz"];
  // Capture routes always require authentication, including future subroutes.
  const ALWAYS_GATED_PREFIX = "/network-capture";

  const connectMiddleware = (async (req: SimReq, res: SimRes, next?: SimNext) => {
    const requestStarted = performance.now();
    const rawUrl: string = req.url ?? "";
    const qIndex = rawUrl.indexOf("?");
    const url = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
    const ownPath = url === base || url.startsWith(`${base}/`);
    // Whole-middleware, so a new route is reachable cross-origin without opting in.
    if (ownPath) {
      // Unconditional, including when the origin is refused: a cached copy carrying no policy
      // would otherwise be replayed to an origin that is allowed one.
      res.setHeader("Vary", "Origin");
      const corsHeaders = corsAllowOriginHeaders(req.headers.origin, corsOrigins);
      for (const [name, value] of Object.entries(corsHeaders)) res.setHeader(name, value);
    }
    // After CORS, so a configured origin can read why its host was refused.
    const hostHeader = req.headers.host;
    if (ownPath && !hostAllowed(hostHeader)) {
      res.writeHead(403, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(refusedHostMessage(String(hostHeader)));
      return;
    }
    // A preflight carries no cookie and no token, so it has to be answered before the gate.
    if (ownPath && req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, x-recording-id",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }
    if (ownPath && !requestDeviceAllowed(rawUrl)) {
      res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          error: "This single-device session cannot access another device or WebKit targets.",
        }),
      );
      return;
    }
    const requestedDevice = policy?.device ?? queryDevice(rawUrl);
    const selectedDevice = requestedDevice ?? selectedSessionDevice ?? null;
    const devtoolsFrontendBase = base === "/" ? "/devtools-frontend" : `${base}/devtools-frontend`;

    const unavailable = unavailableReason();
    const probe =
      ["GET", "HEAD"].includes(req.method ?? "GET") &&
      (url === base + "/healthz" ||
        (!configuringSession &&
          !disposal.signal.aborted &&
          [base + "/readyz", base + "/api"].includes(url)));
    if (unavailable && !probe) {
      res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: unavailable }));
      return;
    }

    // Gated as a whole rather than per route, so a new route is protected by default.
    if (
      !UNGATED_PATHS.some((path) => url === base + path) &&
      !assertPreviewAccess(req, res, execToken, {
        required: requirePreviewToken || url.startsWith(base + ALWAYS_GATED_PREFIX),
        basePath: base,
        htmlHeaders: framePolicyHeaders,
        allowQueryToken: !url.startsWith(base + ALWAYS_GATED_PREFIX),
      })
    ) {
      return;
    }

    if (url.startsWith(base + ALWAYS_GATED_PREFIX) && !assertCaptureAccess(req, res)) {
      return;
    }

    // Capture routes only read; a write-shaped request gets 405 rather than a read response.
    if (url.startsWith(base + ALWAYS_GATED_PREFIX)) {
      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "GET, HEAD", ...NO_STORE });
        res.end(JSON.stringify({ error: "Network capture routes accept GET and HEAD only." }));
        return;
      }
    }

    const helperTarget = helperProxyTarget(rawUrl, helperPrefix);
    if (helperTarget) {
      if (
        requirePreviewToken &&
        helperTarget.upstreamPath.split("?")[0] === "/recording/video" &&
        !assertBearerAccess(req, res, execToken)
      )
        return;
      const device = helperTarget.device ?? selectedDevice;
      // The device's helper endpoints are served from an in-process
      // NativeCapture/NativeHid DeviceSession.
      if (serveHelperInProcess(req, res, device, helperTarget.upstreamPath, streamSettings)) return;
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("No serve-sim device");
      return;
    }

    // Same-origin proxy for Chrome DevTools frontend assets. Loading the
    // appspot-hosted frontend directly works as a top-level tab, but is flaky
    // inside embedded browser iframes. Serving it from the preview origin keeps
    // the frontend's relative assets and CSP on the local page.
    if (url === devtoolsFrontendBase || url.startsWith(`${devtoolsFrontendBase}/`)) {
      const assetPath =
        url === devtoolsFrontendBase
          ? "inspector.html"
          : url.slice(devtoolsFrontendBase.length + 1);
      // Reject path-traversal segments before they reach the upstream URL.
      if (assetPath.split("/").some((seg) => seg === "..")) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid asset path");
        return;
      }
      try {
        // The gate accepts `?token=` here, so forward the rest of the query but never that.
        const upstreamQuery = new URLSearchParams(qIndex === -1 ? "" : rawUrl.slice(qIndex + 1));
        upstreamQuery.delete("token");
        const upstreamSuffix = upstreamQuery.size === 0 ? "" : `?${upstreamQuery.toString()}`;
        const upstream = await fetch(
          `https://chrome-devtools-frontend.appspot.com/serve_rev/@${DEVTOOLS_FRONTEND_REV}/${assetPath}${upstreamSuffix}`,
        );
        const contentType = upstream.headers.get("content-type");
        const isDocument = contentType?.startsWith("text/html") ?? false;
        const headers: Record<string, string> = {
          // A cached copy would otherwise outlive the policy it was fetched under.
          "Cache-Control": isDocument ? "no-store" : "public, max-age=604800",
          ...(isDocument ? framePolicyHeaders : {}),
        };
        if (contentType) headers["Content-Type"] = contentType;
        res.writeHead(upstream.status, headers);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch (err) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : "Failed to load DevTools frontend");
      }
      return;
    }

    // Serve the preview page
    if (url === base || url === base + "/") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      if (state && !awaitingAdoption) void initializeClipboard(state.device);
      let html = loadHtml();

      if (!state) {
        // Empty-state UI still polls /exec (boot/list helpers), so the page
        // needs the bearer token even before a helper attaches. Inject a
        // minimal config with the basePath, token, and session context.
        const minimal = JSON.stringify({
          basePath: base,
          execToken,
          isRunningOnEAS: isRunningOnEAS(),
          ...(policy ? { singleDevice: policy.device } : {}),
          ...(shareUrl ? { shareUrl } : {}),
          ...(disableShare ? { disableShare: true } : {}),
        });
        html = html.replace(
          "<!--__SIM_PREVIEW_CONFIG__-->",
          `<script>window.__SIM_PREVIEW__=${minimal}</script>`,
        );
      }

      if (state) {
        const remoteState = rewriteStateForRequestHost(
          state,
          hostForRequest(req),
          base,
          httpProtocolForRequest(req),
          proxyHelpers,
        );
        const config = JSON.stringify(
          previewConfigForState(
            remoteState,
            base,
            execToken,
            streamSettings,
            proxyHelpers,
            requirePreviewToken,
            shareUrl,
            disableShare,
            policy?.device,
          ),
        );
        const configScript = `<script>window.__SIM_PREVIEW__=${config}</script>`;
        html = html.replace("<!--__SIM_PREVIEW_CONFIG__-->", configScript);
      }

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...framePolicyHeaders,
      });
      res.end(html);
      return;
    }

    // Memory capacity estimate: how much room is left to boot more sims.
    if (url === base + "/grid/api/memory") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(buildMemoryReport()));
      return;
    }

    if (url === base + "/grid/api/devicekit-chrome") {
      serveDeviceKitChromeAsset(new URL(rawUrl || "/", "http://serve-sim.local"), res);
      return;
    }

    if (url === base + "/grid/api/device-placeholder-asset") {
      serveDevicePlaceholderAsset(new URL(rawUrl || "/", "http://serve-sim.local"), res);
      return;
    }

    if (url === base + "/grid/api/devicekit-model") {
      serveDeviceKitModelAsset(req, res);
      return;
    }

    // Static simulator metadata. The browser keeps this catalog in memory and
    // receives state/helper changes through the compact status feed below.
    if (url === base + "/grid/api/catalog") {
      const { simulators } = await readSessionGridSnapshot(selectedDevice);
      const total = simulators.length;
      const { limit, offset } = parseGridPaging(rawUrl);
      const page = limit == null ? simulators : simulators.slice(offset, offset + limit);
      const body = JSON.stringify({
        devices: page.map(catalogDeviceForSimulator),
        total,
        offset: limit == null ? 0 : offset,
        limit: limit ?? total,
      });
      const etag = `"${createHash("sha1").update(body).digest("base64url")}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, {
          "Cache-Control": "private, no-cache",
          ETag: etag,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-cache",
        ETag: etag,
      });
      res.end(body);
      return;
    }

    const computeGridStatuses = async (): Promise<string> => {
      const { simulators, helperByUdid } = await readSessionGridSnapshot(selectedDevice);
      return JSON.stringify({
        statuses: gridStatusesForRequest(simulators, helperByUdid, req, base, proxyHelpers),
      });
    };

    // Compact point-in-time form used only while waiting for a start action.
    if (url === base + "/grid/api/status") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(await computeGridStatuses());
      return;
    }

    // Change-only live grid state. It travels through the existing control
    // WebSocket, so it does not consume another long-lived browser connection.
    if (url === base + "/grid/api/status/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");

      let closed = false;
      let computing = false;
      let debounce: ReturnType<typeof setTimeout> | null = null;
      let watcher: FSWatcher | null = null;
      let watcherRetry: ReturnType<typeof setTimeout> | null = null;
      let statusPoll: ReturnType<typeof setInterval> | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      req.on("close", () => {
        closed = true;
        if (debounce) clearTimeout(debounce);
        if (watcherRetry) clearTimeout(watcherRetry);
        if (statusPoll) clearInterval(statusPoll);
        if (heartbeat) clearInterval(heartbeat);
        watcher?.close();
      });

      let lastSent = await computeGridStatuses();
      if (closed || res.writableEnded) return;
      res.write("data: " + lastSent + "\n\n");
      const sendIfChanged = async () => {
        if (closed || computing || res.writableEnded) return;
        computing = true;
        try {
          const next = await computeGridStatuses();
          if (next === lastSent || closed || res.writableEnded) return;
          lastSent = next;
          res.write("data: " + next + "\n\n");
        } finally {
          computing = false;
        }
      };

      // Filesystem notifications make helper start/stop immediate; the slow
      // poll catches simctl changes made by Xcode or Simulator.app.
      const onFsEvent = () => {
        if (debounce) return;
        debounce = setTimeout(() => {
          debounce = null;
          void sendIfChanged();
        }, 150);
      };
      const ensureWatcher = () => {
        if (closed || res.writableEnded || watcher || watcherRetry) return;
        watcherRetry = setTimeout(() => {
          watcherRetry = null;
          if (closed || res.writableEnded || watcher) return;
          try {
            watcher = watch(stateDir(), onFsEvent);
            watcher.on("error", () => {
              watcher?.close();
              watcher = null;
              ensureWatcher();
            });
            void sendIfChanged();
          } catch {
            ensureWatcher();
          }
        }, 250);
      };
      ensureWatcher();
      statusPoll = setInterval(() => void sendIfChanged(), 3_000);
      heartbeat = setInterval(() => {
        if (closed || res.writableEnded) return;
        res.write(":\n\n");
        ensureWatcher();
      }, 15_000);
      return;
    }

    // Grid JSON: every supported simulator, annotated with running helper info if any.
    if (url === base + "/grid/api") {
      const { simulators, helperByUdid } = await readSessionGridSnapshot(selectedDevice);
      const total = simulators.length;
      const { limit, offset } = parseGridPaging(rawUrl);
      const page = limit == null ? simulators : simulators.slice(offset, offset + limit);
      const statuses = gridStatusesForRequest(page, helperByUdid, req, base, proxyHelpers);
      const devices = page.map((device, index) => ({
        ...catalogDeviceForSimulator(device),
        state: statuses[index]!.state,
        helper: statuses[index]!.helper,
      }));
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      // `total` lets the client show "X of Y" and know when to stop paging;
      // older clients that read only `devices` are unaffected.
      res.end(
        JSON.stringify({
          devices,
          total,
          offset: limit == null ? 0 : offset,
          limit: limit ?? total,
        }),
      );
      return;
    }

    // Shutdown a booted simulator. Any running helper for the device is reaped
    // by readServeSimStates() on the next status sample (it kills helpers
    // whose backing simulator is no longer in the booted set).
    if (url === base + "/grid/api/shutdown" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
      });
      req.on("end", async () => {
        const udid = resolveLifecycleDevice(body, res);
        if (udid === null) return;

        try {
          assertNoResidentEgress(udid, "Simulator shutdown");
        } catch (error) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          return;
        }
        bootedGeneration++;
        bootedSnapshot = { at: 0, booted: null, names: new Map(), deviceTypes: new Map() };
        try {
          await stopDeviceInProcess(udid);
          await disableNetworkCaptureForStoppedDevice(udid);
          bootedGeneration++;
          bootedSnapshot = { at: 0, booted: null, names: new Map(), deviceTypes: new Map() };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
      return;
    }

    // Start streaming a device in-process (auto-boots if needed). The preview
    // server serves its /helper routes directly — no spawned helper.
    if (url === base + "/grid/api/start" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
      });
      req.on("end", () => {
        const stopReason = unavailableReason();
        if (stopReason) {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, error: stopReason }));
          return;
        }
        const udid = resolveLifecycleDevice(body, res);
        if (udid === null) return;
        const port = req.socket.localPort ?? 0;
        void startDeviceInProcess(
          udid,
          port,
          base,
          streamSettings,
          gridStateToken(execToken, { requirePreviewToken, loopbackOnly: options?.loopbackOnly }),
          async () => {
            await initializeClipboard(udid, true);
            disposal.signal.throwIfAborted();
            await armStartupCapabilities(udid);
            disposal.signal.throwIfAborted();
            await enableNetworkCaptureForStartedDevice(udid, networkCapture);
          },
          { signal: disposal.signal },
        )
          .then(() => {
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          })
          .catch((error: unknown) => {
            if (res.writableEnded || res.destroyed) return;
            const status = disposal.signal.aborted ? 503 : 500;
            res.writeHead(status, {
              "Content-Type": "application/json",
              ...(status === 503 ? { "Cache-Control": "no-store" } : {}),
            });
            res.end(
              JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          });
      });
      return;
    }

    // JSON API: start the inspect-webkit CDP bridge and list WebKit targets
    // for the selected simulator. The bridge itself serves /json/list and
    // /devtools/page/:id on localhost; the preview adds iframe-safe frontend
    // URLs so the browser UI can embed Chrome DevTools.
    if (url === base + "/devtools") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No serve-sim device" }));
        return;
      }
      try {
        const bridge = await getInspectWebKitBridge();
        const bridgeTargets = await bridge.listTargets();
        // Proxy mode routes the inspector socket through the preview's
        // same-origin `/devtools` proxy; otherwise the browser talks to the
        // bridge's loopback port directly (the pre-proxy behavior).
        const wsProtocol = proxyHelpers ? websocketProtocolForRequest(req) : "ws";
        const wsTargetBase = proxyHelpers
          ? `${hostForRequest(req) ?? `127.0.0.1:${bridge.port}`}${devtoolsPrefix}`
          : `127.0.0.1:${bridge.port}/devtools`;
        // inspect-webkit@0.0.3 only exposes `sim:<webinspectord-pid>` for
        // simulator targets, which can't be reconciled against a sim UDID.
        // Surface every booted sim's targets (Safari Develop-menu behavior)
        // until inspect-webkit grows a real UDID we can filter on.
        const targets = bridgeTargets.map((target) => ({
          ...target,
          webSocketDebuggerUrl: `${wsProtocol}://${wsTargetBase}/page/${encodeURIComponent(target.id)}`,
          devtoolsFrontendUrl: devtoolsFrontendUrl(
            devtoolsFrontendBase,
            wsProtocol,
            wsTargetBase,
            target.id,
          ),
        }));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            port: bridge.port,
            targets,
          }),
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Failed to start inspect-webkit",
          }),
        );
      }
      return;
    }

    // POST /devtools/release — drop hover-highlight CDP sessions so we don't
    // sit on a WIR slot when the picker is dismissed (or the tab is closed).
    // Optional body { targetId } releases just one; empty body releases all.
    if (url === base + "/devtools/release" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed: ReleaseRequestBody = body ? JSON.parse(body) : {};
          const bridge = await getInspectWebKitBridge();
          bridge.releaseHighlight?.(parsed.targetId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Failed to release",
            }),
          );
        }
      });
      return;
    }

    // POST /devtools/highlight — flash an inspectable target in the
    // simulator the way Safari's Develop menu hover does. Body shape:
    // { targetId: string, on: boolean }.
    if (url === base + "/devtools/highlight" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", async () => {
        try {
          const { targetId, on } = JSON.parse(body || "{}") as HighlightRequestBody;
          if (!targetId) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing targetId" }));
            return;
          }
          const bridge = await getInspectWebKitBridge();
          if (!bridge.highlightTarget) {
            res.writeHead(501, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "highlightTarget not supported by inspect-webkit" }));
            return;
          }
          await bridge.highlightTarget(targetId, !!on);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Failed to highlight target",
            }),
          );
        }
      });
      return;
    }

    if (url === base + "/healthz") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (url === base + "/readyz") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        reportReadiness("unavailable", "session-unavailable", selectedDevice ?? undefined);
        res.writeHead(503, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ status: "starting" }));
        return;
      }
      try {
        await getDeviceSession(state.device, streamSettings).start();
        reportReadiness("ready", undefined, state.device, undefined, selectedDevice ?? null);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ status: "ready", device: state.device }));
      } catch (error) {
        reportReadiness(
          "unavailable",
          "capture-start-failed",
          state.device,
          error,
          selectedDevice ?? null,
        );
        res.writeHead(503, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ status: "starting" }));
      }
      return;
    }

    // JSON API: serve-sim state
    if (url === base + "/api") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      if (state && !awaitingAdoption) void initializeClipboard(state.device);
      // The web UI polls /api every ~2s, so logging every hit floods the
      // debug stream with identical lines. Only log when the selection
      // result changes.
      const apiLogKey = `${selectedDevice ?? "(any)"}|${states.length}|${
        state ? `${state.device}@${state.port}` : "none"
      }`;
      if (apiLogKey !== lastApiLogKey) {
        lastApiLogKey = apiLogKey;
        debugMw(
          "GET /api selectedDevice=%s states=%d chose=%s",
          selectedDevice ?? "(any)",
          states.length,
          state ? `${state.device}@${state.port}` : "none",
        );
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      const remoteState = state
        ? rewriteStateForRequestHost(
            state,
            hostForRequest(req),
            base,
            httpProtocolForRequest(req),
            proxyHelpers,
          )
        : null;
      res.end(
        JSON.stringify(
          remoteState
            ? previewConfigForState(
                remoteState,
                base,
                execToken,
                streamSettings,
                proxyHelpers,
                requirePreviewToken,
                shareUrl,
                disableShare,
                policy?.device,
              )
            : null,
        ),
      );
      return;
    }

    // Screenshot (PNG, or JPEG on request). captureScreenshotPngAsync reuses native sessions;
    // explicit displays and cold sessions with a verified sole display use simctl.
    // Consumed by the Expo Device Hub dashboard's save-screenshot action and by the serve-sim web
    // UI when it is served through a tunnel (on loopback it uses the
    // screenshot.capture host action instead). Uses the
    // ?device= selection with a booted-simulator fallback.
    if (url === base + "/api/screenshot") {
      if (req.method !== "POST") {
        res.writeHead(405, {
          "Cache-Control": "no-store",
          "Content-Type": "text/plain; charset=utf-8",
        });
        res.end("method not allowed");
        return;
      }
      let automated = false;
      try {
        const body = await readRequestBodyAsync(req, 1024);
        const parsed = ScreenshotParams.pick({ automation: true })
          .strict()
          .safeParse(body?.length ? JSON.parse(body.toString("utf-8")) : {});
        if (!parsed.success) throw new Error("Invalid screenshot request");
        automated = parsed.data.automation;
      } catch (error) {
        const tooLarge = error instanceof RequestBodyTooLargeError;
        res.writeHead(tooLarge ? 413 : 400, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: tooLarge ? "Screenshot request is too large" : "Invalid screenshot request",
          }),
        );
        return;
      }
      if (automated && !assertBearerAccess(req, res, execToken)) return;
      let udid = selectedDevice;
      if (udid && !isSimulatorUdid(udid)) {
        res.writeHead(400, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ ok: false, error: "Invalid simulator device ID" }));
        return;
      }
      if (!udid) {
        const booted = await getBootedUdids();
        udid = (booted && [...booted][0]) ?? null;
      }
      if (!udid) {
        res.writeHead(400, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ ok: false, error: "No booted simulator to screenshot" }));
        return;
      }
      const imageQuery = new URL(rawUrl, "http://localhost").searchParams;
      const imageOptions = ScreenshotImageOptions.safeParse({
        maxWidth: imageQuery.has("maxWidth") ? Number(imageQuery.get("maxWidth")) : undefined,
        format: imageQuery.get("format") ?? undefined,
        quality: imageQuery.has("quality") ? Number(imageQuery.get("quality")) : undefined,
      });
      if (!imageOptions.success) {
        res.writeHead(400, { "Cache-Control": "no-store", "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid screenshot image options" }));
        return;
      }
      const { maxWidth, format, quality } = imageOptions.data;
      const displayValue = new URL(rawUrl, "http://localhost").searchParams.get("display");
      const display =
        displayValue === null ? undefined : ScreenshotDisplay.safeParse(Number(displayValue));
      if (display && !display.success) {
        res.writeHead(400, { "Cache-Control": "no-store", "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid simulator display ID" }));
        return;
      }
      udid = udid.toUpperCase();
      try {
        const captureStarted = performance.now();
        const { png, nativeMs, metadata } = await captureScreenshotPngAsync({
          udid,
          display: display?.data,
          maxWidth,
          settings: streamSettings,
          isBooted: async () => (await getBootedUdids())?.has(udid) ?? false,
        });
        const captureDuration = performance.now() - captureStarted;
        const encodeStarted = performance.now();
        const image = format === "jpeg" ? await convertScreenshot(png, 0, quality ?? 80) : png;
        const encodeDuration = performance.now() - encodeStarted;
        const artifactStarted = performance.now();
        const artifact = automated
          ? { status: "disabled" as const }
          : await saveScreenshotArtifact(png);
        if (!automated) recordScreenshotEvent(udid, artifact);
        const artifactDuration = performance.now() - artifactStarted;
        // Capture includes native queueing/PNG encoding; simctl also uses temporary-file I/O.
        // Total stops before response delivery; durations overlap, so do not add them.
        const serverTiming = `total;dur=${(performance.now() - requestStarted).toFixed(3)}, capture;dur=${captureDuration.toFixed(3)}, native;dur=${nativeMs.toFixed(3)}, artifact;dur=${artifactDuration.toFixed(3)}, encode;dur=${encodeDuration.toFixed(3)}`;
        res.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": format === "jpeg" ? "image/jpeg" : "image/png",
          "Content-Length": String(image.byteLength),
          // The route allows configured cross-origin callers, and they can only read custom headers listed here.
          "Access-Control-Expose-Headers": `${SCREENSHOT_ARTIFACT_HEADER}, ${SCREENSHOT_ARTIFACT_ERROR_HEADER}, ${SCREENSHOT_METADATA_HEADER}, Server-Timing`,
          "Server-Timing": serverTiming,
          ...screenshotArtifactHeaders(artifact),
          ...screenshotMetadataHeaders(metadata),
        });
        res.end(image);
      } catch (err) {
        const stderr = (err as { stderr?: unknown }).stderr;
        const message =
          (typeof stderr === "string" && stderr.trim()) ||
          (err instanceof Error ? err.message : String(err));
        // The event log is browser-readable; simctl's stderr can name host paths, so it stays here.
        console.error(`Simulator screenshot failed for ${udid}:`, message);
        if (!automated) {
          recordScreenshotEvent(udid, {
            status: "capture-failed",
            error: "simctl screenshot failed",
          });
        }
        res.writeHead(500, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        });
        res.end(
          JSON.stringify({
            ok: false,
            error:
              message === SCREENSHOT_DISPLAY_CHANGED
                ? SCREENSHOT_DISPLAY_CHANGED
                : "Simulator screenshot failed",
          }),
        );
      }
      return;
    }

    // JSON: an installed app's icon, so a remote client needs no exec-ws round trips for it.
    if (url === base + "/api/apps/icon") {
      await handleAppIconRequest(
        req,
        res,
        rawUrl,
        async () =>
          selectServeSimState(await readServeSimStates(policy?.device), selectedDevice)?.device ??
          null,
      );
      return;
    }

    if (url === base + "/api/pasteboard") {
      const respond = (status: number, body: object) => {
        res.writeHead(status, { ...NO_STORE, "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" && req.method !== "PUT") {
        res.writeHead(405, { ...NO_STORE, "Content-Type": "text/plain; charset=utf-8" });
        res.end("method not allowed");
        return;
      }
      // Clipboard access requires both the preview token and a trusted browser origin.
      // @ref LLP 0010#who-may-use-the-pasteboard-api — why the preview's own Host counts as trusted
      if (!isAllowedOrigin(req.headers.origin, hostForRequest(req), corsOrigins)) {
        respond(403, { ok: false, error: "This origin cannot use the simulator clipboard" });
        return;
      }
      if (!matchesBearerToken(req.headers.authorization, execToken)) {
        respond(401, { ok: false, error: "Unauthorized" });
        return;
      }
      // connectToFetch replays the body once the handler yields, so read it before any await. JSON
      // escaping can double the text (a newline becomes `\n`), so the body may be twice the text limit.
      const bodyRead =
        req.method === "PUT" ? readRequestBodyAsync(req, 2 * MAX_PASTEBOARD_TEXT_BYTES) : null;
      bodyRead?.catch(() => {}); // the awaited copy below reports the failure
      let udid = selectedDevice;
      if (udid && !isSimulatorUdid(udid)) {
        respond(400, { ok: false, error: "Invalid simulator device ID" });
        return;
      }
      if (!udid) {
        const booted = await getBootedUdids();
        udid = (booted && [...booted][0]) ?? null;
      }
      if (!udid) {
        respond(400, { ok: false, error: "No booted simulator available" });
        return;
      }
      try {
        if (bodyRead) {
          let body: Buffer | undefined;
          try {
            body = await bodyRead;
          } catch (error) {
            if (!(error instanceof RequestBodyTooLargeError)) throw error;
            respond(413, { ok: false, error: "Clipboard text is too large" });
            return;
          }
          let json: unknown;
          try {
            json = JSON.parse(body!.toString("utf-8"));
          } catch {
            respond(400, { ok: false, error: "Invalid JSON" });
            return;
          }
          const parsed = PasteboardWriteBody.safeParse(json);
          if (!parsed.success) {
            respond(400, { ok: false, error: "Clipboard text must be a string" });
            return;
          }
          if (Buffer.byteLength(parsed.data.text) > MAX_PASTEBOARD_TEXT_BYTES) {
            respond(413, { ok: false, error: "Clipboard text is too large" });
            return;
          }
          await writeSimPasteboard(udid, parsed.data.text);
          respond(200, { ok: true });
          return;
        }

        // Copy needs the input session to hold its turn through the clipboard read.
        const copy =
          new URLSearchParams(qIndex === -1 ? "" : rawUrl.slice(qIndex + 1)).get("copy") === "1";
        const session = copy ? peekDeviceSession(udid) : undefined;
        if (copy && !session) {
          respond(409, { ok: false, error: "No simulator input session for this device" });
          return;
        }
        const result = session
          ? await session.copyPasteboard()
          : await readSimPasteboardResult(udid);
        respond(200, { ok: true, ...result });
      } catch (error) {
        // A failed Copy can still leave Command held; the viewer shows this beside the error.
        const cleanup = cleanupWarningOf(error);
        if (error instanceof PasteboardBusyError) {
          respond(409, { ok: false, error: error.message, ...cleanup });
          return;
        }
        if (error instanceof PasteboardTooLargeError) {
          respond(413, { ok: false, error: "Simulator clipboard text is too large", ...cleanup });
          return;
        }
        if (error instanceof PasteboardUnavailableError) {
          respond(503, { ok: false, error: error.message, ...cleanup });
          return;
        }
        if (error instanceof PasteboardCopyTimeoutError) {
          respond(504, { ok: false, error: error.message, ...cleanup });
          return;
        }
        console.error(`[serve-sim] Could not access the simulator pasteboard on ${udid}:`, error);
        respond(500, { ok: false, error: "Could not access the simulator pasteboard", ...cleanup });
      }
      return;
    }

    // JSON API: recent simulator action log. This is intentionally in-memory and
    // bounded; it is for live debugging/agent observability, not archival audit.
    if (url === base + "/api/event-log") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          events: readEventLog({
            device: requestedDevice,
            sinceId: eventLogSinceId(rawUrl),
            limit: eventLogLimit(rawUrl),
          }),
        }),
      );
      return;
    }

    // SSE: action log stream. Sends a snapshot first, then individual new
    // entries. The exec-ws control channel proxies this route for the browser UI.
    if (url === base + "/api/event-log/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");
      res.write(
        "data: " +
          JSON.stringify({
            events: readEventLog({
              device: requestedDevice,
              sinceId: eventLogSinceId(rawUrl),
              limit: eventLogLimit(rawUrl),
            }),
          }) +
          "\n\n",
      );

      const unsubscribe = subscribeEventLog((event) => {
        if (requestedDevice && event.device !== requestedDevice) return;
        if (res.writableEnded) return;
        res.write("data: " + JSON.stringify({ event }) + "\n\n");
      });
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(":\n\n");
      }, 15000);
      req.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return;
    }

    // SSE: serve-sim state stream. Push replacement for the web UI's old ~1.5s
    // /api poll — the PreviewConfig only changes when a helper boots/shuts down
    // or the device selection changes, so we watch the state dir and emit only
    // on change instead of re-sending identical JSON on a fixed interval.
    if (url === base + "/api/events") {
      const computeConfig = async (): Promise<string> => {
        const states = await readServeSimStates(policy?.device);
        const state = selectServeSimState(states, selectedDevice);
        if (state && !awaitingAdoption) void initializeClipboard(state.device);
        const remoteState = state
          ? rewriteStateForRequestHost(
              state,
              hostForRequest(req),
              base,
              httpProtocolForRequest(req),
              proxyHelpers,
            )
          : null;
        return JSON.stringify(
          remoteState
            ? previewConfigForState(
                remoteState,
                base,
                execToken,
                streamSettings,
                proxyHelpers,
                requirePreviewToken,
                shareUrl,
                disableShare,
                policy?.device,
              )
            : null,
        );
      };

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");

      // Listen for the client leaving before the first await: a close during that
      // computation must still stop the watcher and heartbeat set up below.
      let closed = false;
      let debounce: ReturnType<typeof setTimeout> | null = null;
      let watcher: FSWatcher | null = null;
      let watcherRetry: ReturnType<typeof setTimeout> | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      req.on("close", () => {
        closed = true;
        if (debounce) clearTimeout(debounce);
        if (watcherRetry) clearTimeout(watcherRetry);
        if (heartbeat) clearInterval(heartbeat);
        watcher?.close();
      });

      let lastSent = await computeConfig();
      if (closed || res.writableEnded) return;
      res.write("data: " + lastSent + "\n\n");

      const sendIfChanged = async () => {
        if (closed || res.writableEnded) return;
        const next = await computeConfig();
        if (next === lastSent || closed || res.writableEnded) return;
        lastSent = next;
        res.write("data: " + next + "\n\n");
      };

      // Debounce filesystem events: a helper boot rewrites the state file a few
      // times in quick succession, and selectServeSimState also shells out to
      // refresh booted devices, so coalesce bursts into one recompute.
      const onFsEvent = () => {
        if (debounce) return;
        debounce = setTimeout(() => {
          debounce = null;
          sendIfChanged();
        }, 150);
      };

      const ensureWatcher = () => {
        if (closed || res.writableEnded || watcher || watcherRetry) return;
        watcherRetry = setTimeout(() => {
          watcherRetry = null;
          if (closed || res.writableEnded || watcher) return;
          try {
            watcher = watch(stateDir(), onFsEvent);
            watcher.on("error", () => {
              watcher?.close();
              watcher = null;
              ensureWatcher();
            });
            sendIfChanged();
          } catch {
            ensureWatcher();
          }
        }, 250);
      };
      ensureWatcher();

      // Keep the connection alive through buffering proxies + catch any change
      // an fs event missed (e.g. dir created after we failed to watch it).
      heartbeat = setInterval(() => {
        if (closed || res.writableEnded) return;
        res.write(":\n\n");
        ensureWatcher();
      }, 15000);
      return;
    }

    if (url === base + "/crashes" || url === base + "/crashes/") {
      const state = await selectDeviceAndReap(selectedDevice, policy?.device);
      await handleCrashesRequestAfter(
        () => crashRuntime.start({ deferToRetry: true }).catch(() => {}),
        req,
        res,
        state,
        rawUrl,
      );
      return;
    }

    if (url.startsWith(base + "/crashes/")) {
      const rawId = url.slice((base + "/crashes/").length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error:
              `Malformed percent-escape in the crash id (${rawId}). Copy the id verbatim from ` +
              "GET {base}/crashes.",
          }),
        );
        return;
      }
      const state = await selectDeviceAndReap(selectedDevice, policy?.device);
      const params = new URL(rawUrl, "http://127.0.0.1").searchParams;
      await handleCrashReportRequest(
        req,
        res,
        state,
        id,
        params.get("occurrence"),
        undefined,
        undefined,
        params.get("key"),
      );
      return;
    }

    if (url === base + "/logs") {
      handleLogsRequest(
        req,
        res,
        await selectDeviceAndReap(selectedDevice, policy?.device),
        rawUrl,
      );
      return;
    }

    // SSE: normalized accessibility snapshot stream
    if (url === base + "/ax") {
      const states = await readServeSimStates(policy?.device);
      // The client may have left during that await; its close event has already fired.
      if (req.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404);
        res.end("No serve-sim device");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");
      if (!policy) axStreamerCache.prune(states.map((s) => s.device));
      const ax = axStreamerCache.get(state.device);
      const removeClient = ax.addClient(res);
      req.on("close", removeClient);
      return;
    }

    // SSE of the user app's live CPU/memory: an `event: meta` frame (schema,
    // udid, hostCores, cadence), then one `data:` line per sample.
    if (url === base + "/metrics") {
      const states = await readServeSimStates(policy?.device);
      // The client may have left during that await; its close event has already fired.
      if (req.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      handleMetricsRequest(req, res, state, metricsSamplerCache);
      return;
    }

    if (url === base + "/network-capture") {
      const states = await readServeSimStates(policy?.device);
      // The client may have left during that await; its close event has already fired.
      if (req.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      handleNetworkCaptureRequest(req, res, state, captureRuntime);
      return;
    }

    // Not under "/network-capture/", so these can never be read as a request id.
    if (url === base + "/network-capture.ndjson") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      await handleCaptureEntriesRequest(req, res, state, captureRuntime);
      return;
    }

    if (url === base + "/network-capture.har") {
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      await handleCaptureHarRequest(req, res, state, captureRuntime);
      return;
    }

    if (url.startsWith(base + "/network-capture/")) {
      const rawId = url.slice((base + "/network-capture/").length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json", ...NO_STORE });
        res.end(
          JSON.stringify({
            error:
              `Malformed percent-escape in the capture id (${rawId}). Copy the id verbatim from ` +
              "the {base}/network-capture stream.",
          }),
        );
        return;
      }
      const states = await readServeSimStates(policy?.device);
      const state = selectServeSimState(states, selectedDevice);
      handleCaptureBodyRequest(req, res, state, id, captureRuntime);
      return;
    }

    // SSE: foreground-app change stream. Emits `{bundleId, pid, isReactNative, label}` events
    // parsed from SpringBoard's "Setting process visibility to: Foreground"
    // log line. Filtering is done here (not in the browser) so the SSE stream
    // stays narrow and the client can listen without rate-limit concerns. `label` is read here,
    // from the bundle path simctl reports: a client-sent path (`app.infoPlist`) must pass
    // ConfinedPath, which refuses the runtime root on some hosts.
    if (url === base + "/appstate") {
      const states = await readServeSimStates(policy?.device);
      // The client may have left during that await; its close event has already fired.
      if (req.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404);
        res.end("No serve-sim device");
        return;
      }
      const udid = state.device;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");

      // @ref LLP 0003#routes — replay a foreground snapshot and invalidate older app metadata on clear
      let lastApp: ForegroundApp | null | undefined;
      let generation = 0;
      const emit = async (app: ForegroundApp | null) => {
        // Dedup on bundleId and pid: the tracker emits same-bundle relaunches with a fresh pid, and
        // clients need the live pid.
        if (
          res.writableEnded ||
          app === lastApp ||
          (app && lastApp && app.bundleId === lastApp.bundleId && app.pid === lastApp.pid)
        )
          return;
        lastApp = app;
        // The bundle lookup is awaited, so a later switch can resolve first; only write while no
        // newer emit has started, otherwise a slow lookup could overwrite the client with a stale app.
        const generationAtStart = ++generation;
        if (!app) {
          res.write("event: foreground-clear\ndata: null\n\n");
          return;
        }
        for await (const event of foregroundAppEvents(udid, app)) {
          if (res.writableEnded || generationAtStart !== generation) return;
          res.write("data: " + JSON.stringify(event) + "\n\n");
        }
      };
      const subscription = foregroundTracker.subscribe(udid, (app) => void emit(app));
      void emit(foregroundTracker.peek(udid));
      req.on("close", () => subscription.unsubscribe());
      return;
    }

    // Not ours — pass through
    if (next) return next();
  }) as ConnectMiddleware;
  connectMiddleware.handleUpgrade = (req: SimReq, socket: Socket, head: Buffer) => {
    // Upgrades skip the HTTP request path, and the HID and devtools sockets carry no token of
    // their own, so gate them here too.
    if (
      unavailableReason() ||
      !upgradeHostAllowed(req.headers.host) ||
      !assertUpgradeAccess(upgradeAuthHeaders(req.headers), execToken, {
        required: requirePreviewToken,
      })
    ) {
      socket.destroy();
      return;
    }
    const rawUrl = req.url ?? "";
    if (!requestDeviceAllowed(rawUrl)) {
      socket.destroy();
      return;
    }
    const selectedDevice = policy?.device ?? queryDevice(rawUrl) ?? selectedSessionDevice ?? null;
    const helperTarget = helperProxyTarget(rawUrl, helperPrefix);
    const devtoolsTarget = devtoolsProxyTarget(rawUrl, devtoolsPrefix);
    if (devtoolsTarget) {
      (async () => {
        try {
          const bridge = await getInspectWebKitBridge();
          bridgeWebSocketFrames(
            req,
            socket,
            head,
            `ws://127.0.0.1:${bridge.port}${devtoolsTarget.upstreamPath}`,
            execToken,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : "Failed to start inspect-webkit";
          socket.end(
            `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}`,
          );
        }
      })();
      return;
    }
    if (!helperTarget) {
      socket.destroy();
      return;
    }
    const device = helperTarget.device ?? selectedDevice;
    if (isHidWebSocketPath(helperTarget.upstreamPath)) {
      // HID input is delivered to the in-process DeviceSession.
      if (attachHidInProcess(req, socket, execToken, head, device, streamSettings)) return;
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  };
  // Off the browser's per-origin connection pool, so preview tabs holding MJPEG and SSE streams
  // can't starve actions. Hosts mounting this middleware forward `upgrade` events here.
  const fetchMiddleware = (async (request: Request) => {
    return connectToFetch(connectMiddleware, request);
  }) as SimMiddleware;

  const execWebSocketHandler = createExecWebSocketHandler({
    path: `${base}/exec-ws`,
    execToken,
    streamSettings,
    corsOrigins,
    ssePrefixes: sseStreamPaths(base),
    onUiRequest: handleUiRequest,
    async onScreenshotRequest(payload, request) {
      const parsed = ScreenshotParams.omit({ fileName: true })
        .partial({ udid: true })
        .strict()
        .safeParse(payload);
      if (!parsed.success)
        return Response.json({ error: "Invalid screenshot request" }, { status: 400 });
      const url = new URL(`${base}/api/screenshot`, request.url);
      if (parsed.data.udid !== undefined) {
        const { resolveBootedDeviceAsync } = await import("./device");
        // Enforce the same target policy as ordinary actions before resolving aliases.
        policy?.resolveTarget(parsed.data.udid);
        url.searchParams.set("device", await resolveBootedDeviceAsync(parsed.data.udid));
      }
      if (parsed.data.display !== undefined)
        url.searchParams.set("display", String(parsed.data.display));
      for (const key of ["maxWidth", "format", "quality"] as const) {
        const value = parsed.data[key];
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
      return (await connectToFetch(
        connectMiddleware,
        new Request(url, {
          method: "POST",
          headers: { authorization: `Bearer ${execToken}`, "content-type": "application/json" },
          body: JSON.stringify({ automation: parsed.data.automation }),
        }),
      ))!;
    },
    get unavailableReason() {
      return unavailableReason();
    },
    pendingActions,
    onCameraFrame: (udid, frame, owner) => {
      if (!isSimulatorUdid(udid) || !ownsCameraFrameStream(udid, owner)) return false;
      writeCameraFrame(udid, frame, owner);
      // false ends the claim, so a CLI disable or switch stops a feed whose panel is closed.
      return !cameraFrameStreamLost(udid);
    },
    onCameraClose: closeCameraFrameStreams,
    onCameraStop: closeCameraFrameStream,
    onMicAudio: (udid, sampleRate, pcm, owner) => {
      if (!isSimulatorUdid(udid) || (policy && udid.toUpperCase() !== policy.device)) return false;
      if (!ownsMicAudioStream(udid, owner)) return false;
      writeMicAudio(udid, sampleRate, pcm, owner);
      // false tells the viewer to stop; the claim ends on stop, close, or a non-stream source.
      return !micAudioStreamLost(udid);
    },
    onMicClose: closeMicAudioStreams,
    onMicStop: (udid, owner) => {
      if (policy && udid.toUpperCase() !== policy.device) return;
      closeMicAudioStream(udid, owner);
    },
    serveSimBinPath: serveSimCliPath(),
    get singleDevicePolicy() {
      return policy ?? undefined;
    },
    deviceName: bootedDeviceName,
    onActionResult: (action, params, result, owner) => {
      applyCameraActionResult(action, params, result, owner);
      applyMicActionResult(action, params, result, owner);
      recordActionEvent(action, params, result);
    },
    onSseRequest(path, websocketRequest) {
      const url = new URL(path, websocketRequest.url);
      const origin = websocketRequest.headers.get("origin");
      const site = websocketRequest.headers.get("sec-fetch-site");
      // The exec channel already authenticated, so its fan-out carries the token past the gate. It
      // keeps the socket's origin, so a same-origin-only route still sees who is asking.
      return fetchMiddleware(
        new Request(url, {
          headers: {
            accept: "text/event-stream",
            authorization: `Bearer ${execToken}`,
            ...(origin ? { origin } : {}),
            ...(site ? { "sec-fetch-site": site } : {}),
          },
        }),
      );
    },
  });

  fetchMiddleware.handleWebSocket = (
    request: Request,
    websocket: UpgradeHandlerWebSocket,
  ): boolean => {
    // Before any refusal below can close it: an unhandled error from a peer that keeps sending
    // would exit the process.
    websocket.on("error", () => websocket.close());
    // Embedded hosts forward accepted sockets and bypass the request gate. The exec channel
    // re-checks the token itself; the helper HID socket does not.
    if (
      unavailableReason() ||
      !upgradeHostAllowed(request.headers.get("host")) ||
      !assertUpgradeAccess(upgradeAuthHeaders(request), execToken, {
        required: requirePreviewToken,
      })
    ) {
      websocket.close();
      return true;
    }
    if (!requestDeviceAllowed(request.url)) {
      websocket.close();
      return true;
    }
    if (execWebSocketHandler(request, websocket)) {
      execSockets.add(websocket);
      websocket.on("close", () => execSockets.delete(websocket));
      return true;
    }
    if (
      claimHelperHidSocket(request, websocket, {
        helperProxyTarget: (rawUrl) => helperProxyTarget(rawUrl, helperPrefix),
        fallbackDevice: policy?.device ?? selectedSessionDevice ?? null,
        resolveSession: (device) => getDeviceSession(device, streamSettings),
      })
    )
      return true;
    return false;
  };

  // WebSocket upgrades owned by the preview: the authenticated exec/control
  // channel plus same-origin helper/devtools proxy sockets.
  fetchMiddleware.handleUpgrade = (req: SimReq, socket: Socket, head: Buffer) => {
    connectMiddleware.handleUpgrade?.(req, socket, head);
  };
  // @ref LLP 0003#prepared-process-handoff — called only by the private local owner socket.
  fetchMiddleware.configureSession = async (configuration, signal, verifyBoot) => {
    if (sessionConfigured || !options?.configureResources || streamSettings?.transport !== "webrtc")
      throw new Error("Session cannot be configured");
    sessionConfigured = true;
    configuringSession = true;
    const selectedDevice = configuration.device
      ? new SingleDevicePolicy(configuration.device).device
      : selectedSessionDevice;
    if (
      configuration.device &&
      selectedDevice !== selectedSessionDevice &&
      !options.prepareForAdoption
    )
      throw new Error("Selecting another Simulator requires an orphan server");
    if (selectedDevice) {
      // Explicit startup restrictions remain immutable. The orphan's temporary
      // warm-device restriction is replaced only by the authenticated job owner.
      initialPolicy?.resolveTarget(selectedDevice);
    }
    const adoptedPolicy =
      configuration.singleDevice === undefined
        ? initialPolicy
        : new SingleDevicePolicy(configuration.singleDevice);
    if (selectedDevice) adoptedPolicy?.resolveTarget(selectedDevice);
    policy = adoptedPolicy;
    for (const socket of execSockets) socket.close();
    await Promise.allSettled(pendingActions);
    if (verifyBoot) await verifyBoot();
    signal?.throwIfAborted();
    if (selectedSessionDevice) {
      if (selectedDevice !== selectedSessionDevice)
        await retireDeviceSession(selectedSessionDevice);
      else await peekDeviceSession(selectedSessionDevice)?.retireInputConsumers();
    }
    signal?.throwIfAborted();
    await options.configureResources(configuration, signal, verifyBoot);
    if (verifyBoot) await verifyBoot();
    signal?.throwIfAborted();
    // Reject both cached and still-running probes from before the selected device booted.
    bootedGeneration++;
    bootedSnapshot = { at: 0, booted: null, names: new Map(), deviceTypes: new Map() };
    selectedSessionDevice = selectedDevice;
    // The owner has prepared boot/dylibs before capture can start on a new target.
    if (selectedDevice && configuration.device) {
      const session = await startDeviceSession(selectedDevice, configuration.stream, signal);
      await session.updateStreamSettings(configuration.stream);
    } else if (selectedDevice) {
      await peekDeviceSession(selectedDevice)?.updateStreamSettings(configuration.stream);
    }
    Object.assign(streamSettings, configuration.stream);
    streamSettings.iceServers = configuration.stream.iceServers;
    corsOrigins.splice(0, corsOrigins.length, ...configuration.corsOrigins);
    framePolicyHeaders["Content-Security-Policy"] = frameAncestorsPolicy(
      configuration.frameAncestors,
    );
    shareUrl = configuration.shareUrl;
    disableShare = configuration.disableShare;
    networkCapture = configuration.networkCapture;
    signal?.throwIfAborted();
    if (configuration.videoRecording) {
      if (!selectedDevice) throw new Error("Video recording requires one device");
      const { output, recordingId } = configuration.videoRecording;
      if (verifyBoot) await verifyBoot();
      signal?.throwIfAborted();
      await getDeviceSession(selectedDevice, streamSettings).startAdoptedRecording(
        output,
        recordingId,
        signal,
      );
    }
    const finish = () => {
      signal?.throwIfAborted();
      awaitingAdoption = false;
      configuringSession = false;
    };
    // The private owner verifies the resident boot once more before it opens the preview.
    if (verifyBoot) return finish;
    finish();
  };
  fetchMiddleware.stopAdmitting = stopAdmitting;
  fetchMiddleware.dispose = async ({ releaseClipboard = true } = {}) => {
    stopAdmitting();
    await clipboard?.dispose({ release: releaseClipboard });
  };
  return fetchMiddleware;
}
