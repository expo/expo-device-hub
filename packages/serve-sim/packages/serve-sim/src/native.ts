/**
 * Typed loader + wrapper for serve-sim-native.node — the in-process N-API addon
 * that replaces the spawned serve-sim-bin helper. HID is the first surface;
 * frame capture + encoders land here next.
 *
 * The .node is resolved from disk (dist/native/) relative to either this module
 * or the bun-compiled executable, so it loads under `npx serve-sim`, the
 * compiled binary, and the mounted middleware alike.
 */
import { createRequire } from "module";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import { screenshotMetadata, type ScreenshotMetadata } from "./screenshot-metadata";
import { DEFAULT_STREAM_ENCODER_SETTINGS, type StreamEncoderSettings } from "./stream-settings";
import { readSenderStats, type SenderStats } from "./webrtc-sender-stats";
import type { HingePhysicalOrientation } from "./hinge-control";

const require = createRequire(import.meta.url);

// The addon exposes two NodeClasses (SimHID, SimCapture) plus two async
// functions. NodeClass instances clean up their native resources when the JS
// handle is garbage-collected (Swift `deinit`), so there are no explicit
// destroy/free calls here.
interface SimHIDHandle {
  setScreen(screenId: number): Promise<boolean | void>;
  supportsHingeAngle(): Promise<boolean>;
  hingeState(): Promise<NativeHingeState>;
  hingeControlEligibility(): Promise<NativeHingeReadback>;
  setHingeAngle(angle: number): Promise<boolean>;
  setHingePose(pose: string): Promise<boolean>;
  supportsPhysicalOrientation(): Promise<boolean>;
  setPhysicalOrientation(value: HingePhysicalOrientation): Promise<boolean>;
  setTableMode(enabled: boolean): Promise<boolean>;
  // Newer addons return keyboard availability after touch and key calls.
  touch(
    type: TouchType,
    x: number,
    y: number,
    w: number,
    hh: number,
    edge: number,
  ): Promise<boolean | void>;
  multiTouch(
    type: TouchType,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    w: number,
    hh: number,
  ): Promise<boolean | void>;
  button(button: string): Promise<void>;
  buttonHid(page: number, usage: number, phase: ButtonPhase): Promise<void>;
  key(type: KeyType, usage: number): Promise<boolean | void>;
  scroll(
    dx: number,
    dy: number,
    anchorX: number,
    anchorY: number,
    w: number,
    hh: number,
  ): Promise<void>;
  cancelScroll(): Promise<void>;
  digitalCrown(delta: number): Promise<void>;
  orientation(orientation: number): Promise<boolean>;
  memoryWarning(): Promise<void>;
  softwareKeyboard(): Promise<void>;
  // Newer addons stop background CoreDevice lookups.
  dispose?(): Promise<void>;
  caDebug(name: string, enabled: boolean): Promise<boolean>;
}

interface SimCaptureHandle {
  screenshot(screenID: number, maxWidth: number): Promise<Uint8Array>;
  screenshotWithMetadata?(
    screenID: number,
    maxWidth: number,
  ): Promise<{ data: Uint8Array; metadata: string }>;
  start(): Promise<void>;
  suspendForReboot(): Promise<void>;
  resumeAfterReboot(): Promise<void>;
  startRecording(outputDirectory: string): Promise<void>;
  stopRecording(): Promise<string>;
  updateStreamSettings(
    mjpegFps: number,
    mjpegQuality: number,
    maxDimension: number,
    h264Fps: number,
    h264Bitrate: number,
  ): Promise<void>;
  handleWebRTCOffer(offerJson: string): Promise<string>;
  closeWebRTCSession(sessionId: string): Promise<void>;
  webRTCSenderStats(sessionId: string): Promise<string>;
  screenSize(): Promise<NativeScreenInfo>;
  activeScreenId(): Promise<number>;
  subscribeScreenChanges(onChange: () => Promise<void>): Promise<NativeUnsubscribe>;
  subscribeDeviceState(onSnapshot: (json: string) => Promise<void>): Promise<NativeUnsubscribe>;
  stop(): Promise<void>;
  subscribe(codec: number, onFrame: RawFrameCallback): Promise<NativeUnsubscribe>;
}

interface NativeAddon {
  convertScreenshot(bytes: Uint8Array, maxWidth: number, quality?: number): Promise<Uint8Array>;
  SimHID: new (udid: string) => SimHIDHandle;
  SimCapture: new (
    udid: string,
    mjpegFps: number,
    mjpegQuality: number,
    maxDimension: number,
    h264Fps: number,
    h264Bitrate: number,
    screenId?: number,
  ) => SimCaptureHandle;
  axDescribe(udid: string): Promise<string>;
  axFrontmost(udid: string): Promise<string>;
  axKeyboardVisible(udid: string): Promise<boolean>;
  axTypeKeyboardCharacter(udid: string, character: string): Promise<boolean>;
  setHardwareKeyboard(udid: string, enabled: boolean): Promise<boolean>;
}

// (codec, data, width, height, flags) — codec 0=MJPEG 1=AVCC; flags bit0=desc bit1=keyframe.
type RawFrameCallback = (
  data: Uint8Array,
  width: number,
  height: number,
  flags: number,
) => Promise<void>;

const CODEC_MJPEG = 0;
const CODEC_AVCC = 1;
const FLAG_DESCRIPTION = 1 << 0;
const FLAG_KEYFRAME = 1 << 1;

export type MjpegFrame = {
  data: Uint8Array;
  width: number;
  height: number;
};

export type AvccFrame = {
  data: Uint8Array;
  width: number;
  height: number;
  isDescription: boolean;
  isKeyframe: boolean;
};

export type NativeCaptureOptions = StreamEncoderSettings;

export type NativeHingeState = {
  hingeAngle?: number;
  tableMode?: boolean;
  physicalOrientation?: HingePhysicalOrientation;
};

/** Command reconciliation never synthesizes native tabletop activity. */
export type NativeHingeReadback = NativeHingeState & { tableModeActive?: boolean };

export type NativeDeviceStateSnapshot = {
  /** Native protocol supports independent device-pose observations; false is not a command fallback. */
  orientationObserved?: boolean;
  generation: number;
  revision: number;
  state: NativeHingeState;
};

export type NativeScreenshot = { data: Uint8Array; metadata: ScreenshotMetadata };

export type NativeScreenInfo = {
  width: number;
  height: number;
  /** Present when CoreSimulator exposes its active screen metadata. */
  orientation?: "portrait" | "portrait_upside_down" | "landscape_left" | "landscape_right";
  screenId?: number;
  chromeIdentifier?: string;
};

export type NativeUnsubscribe = () => Promise<void>;

export type TouchType = "begin" | "move" | "end";
export type KeyType = "down" | "up";
export type ButtonPhase = "down" | "up" | "press";

/** UIDeviceOrientation values the simulator's GraphicsServices accepts. */
export const Orientation = {
  portrait: 1,
  portraitUpsideDown: 2,
  landscapeRight: 3,
  landscapeLeft: 4,
} as const;

function addonCandidates(): string[] {
  return [
    // Beside the bun-compiled executable (dist/serve-sim → dist/native/…).
    // Arm64 macOS addon; loaded by path so it works under npx, the
    // compiled binary, and the dev server alike.
    join(dirname(process.execPath), "native", "serve-sim-native.node"),
    // Beside the bundled JS (dist/serve-sim.js or dist/middleware.js).
    join(dirname(fileURLToPath(import.meta.url)), "native", "serve-sim-native.node"),
    // Dev: running from source (src/native.ts → ../dist/native/…).
    join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "native", "serve-sim-native.node"),
  ];
}

/** The built native addon, or null when it is missing. */
export function locateNativeAddon(): string | null {
  return addonCandidates().find(existsSync) ?? null;
}

function resolveAddon(): string {
  const addonPath = locateNativeAddon();
  if (addonPath) return addonPath;
  throw new Error(
    `serve-sim-native.node not found. Looked in:\n  ${addonCandidates().join("\n  ")}\n` +
      "Run `bun run build.ts` to build the native addon.",
  );
}

let addon: NativeAddon | undefined;
function load(): NativeAddon {
  if (!addon) addon = require(resolveAddon()) as NativeAddon;
  return addon;
}

/**
 * In-process HID injector for one simulator. Mirrors the WebSocket HID protocol
 * the spawned helper used to handle, but as direct native calls.
 */
export class NativeHid {
  private readonly handle: SimHIDHandle;
  private setupFailed = false;
  keyboardUnavailable = false;
  /** Called when a touch or key reports a keyboard availability change. */
  onKeyboardAvailabilityChange?: () => void;

  constructor(udid: string) {
    this.handle = new (load().SimHID)(udid);
  }

  /** Stops native background work; the session no longer sends input through this HID. */
  dispose(): Promise<void> {
    this.onKeyboardAvailabilityChange = undefined;
    return Promise.resolve()
      .then(() => this.handle.dispose?.())
      .catch((err) => {
        console.error("[hid] dispose failed:", err instanceof Error ? err.message : err);
      });
  }

  /** A failed native setup stays unavailable until this session is recreated. */
  get inputUnavailable(): boolean {
    return this.setupFailed;
  }

  // The N-API bindings throw synchronously when a JS value can't be coerced to
  // the native parameter type (e.g. a touch with a non-string `type` →
  // "Could not convert parameter 0 to type String"). HID now runs in-process,
  // so an unhandled throw here crashes the whole server — and if it lands
  // mid-gesture, the guest is left with a stuck finger that wedges input until
  // the sim reboots. The spawned helper used to absorb this in its own process;
  // `guard` restores that isolation by swallowing malformed-input errors.
  private async guard<T>(op: string, fn: () => PromiseLike<T>, fallback: T): Promise<T> {
    if (this.inputUnavailable) return fallback;
    try {
      return await fn();
    } catch (err) {
      console.error(`[hid] ${op} ignored bad input:`, err instanceof Error ? err.message : err);
      return fallback;
    }
  }

  touch(type: TouchType, x: number, y: number, w: number, h: number, edge = 0): Promise<void> {
    return this.guard(
      "touch",
      async () => this.noteKeyboard(await this.handle.touch(type, x, y, w, h, edge)),
      undefined,
    );
  }

  // @ref LLP 0004#touch-transport — a CoreDevice transport adopted after a legacy fallback
  // can change keyboard availability without a screen change.
  private noteKeyboard(available: boolean | void): void {
    // Older addons return void.
    if (available === undefined) return;
    const unavailable = !available;
    if (unavailable === this.keyboardUnavailable) return;
    this.keyboardUnavailable = unavailable;
    this.onKeyboardAvailabilityChange?.();
  }

  async setScreen(screenId: number): Promise<void> {
    if (this.inputUnavailable) return;
    try {
      // Older addons return void; a false result explicitly disables only keys.
      this.keyboardUnavailable = (await this.handle.setScreen(screenId)) === false;
    } catch (err) {
      // Native setup is cached for this handle; a failed setup cannot recover
      // until a new session. Keep capture running without calling partial HID state.
      this.setupFailed = true;
      console.error(
        "[hid] Input setup failed; streaming will continue without input:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  setHingeAngle(angle: number): Promise<boolean> {
    return this.guard("setHingeAngle", () => this.handle.setHingeAngle(angle), false);
  }

  setHingePose(pose: string): Promise<boolean> {
    return this.guard("setHingePose", () => this.handle.setHingePose(pose), false);
  }

  setPhysicalOrientation(value: HingePhysicalOrientation): Promise<boolean> {
    return this.guard(
      "setPhysicalOrientation",
      () => this.handle.setPhysicalOrientation(value),
      false,
    );
  }

  setTableMode(enabled: boolean): Promise<boolean> {
    return this.guard("setTableMode", () => this.handle.setTableMode(enabled), false);
  }

  supportsHingeAngle(): Promise<boolean> {
    return this.guard("supportsHingeAngle", () => this.handle.supportsHingeAngle(), false);
  }

  supportsPhysicalOrientation(): Promise<boolean> {
    return this.guard(
      "supportsPhysicalOrientation",
      () => this.handle.supportsPhysicalOrientation(),
      false,
    );
  }

  hingeState(): Promise<NativeHingeState> {
    return this.guard("hingeState", () => this.handle.hingeState(), {});
  }

  async hingeControlEligibility(): Promise<NativeHingeReadback | null> {
    // An empty sample has unknown fields; null means the read failed.
    return (
      (await this.guard<NativeHingeReadback | null>(
        "hingeControlEligibility",
        () => this.handle.hingeControlEligibility(),
        null,
      )) ?? null
    );
  }

  multiTouch(
    type: TouchType,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    w: number,
    h: number,
  ): Promise<void> {
    return this.guard(
      "multiTouch",
      async () => this.noteKeyboard(await this.handle.multiTouch(type, x1, y1, x2, y2, w, h)),
      undefined,
    );
  }

  button(button: string): Promise<void> {
    return this.guard("button", () => this.handle.button(button), undefined);
  }

  buttonHid(page: number, usage: number, phase: ButtonPhase = "press"): Promise<void> {
    return this.guard("buttonHid", () => this.handle.buttonHid(page, usage, phase), undefined);
  }

  async key(type: KeyType, usage: number): Promise<void> {
    if (this.keyboardUnavailable) return this.rejectUnavailableKeyboard("key");
    const available = await this.guard(
      "key",
      async () => {
        const result = await this.handle.key(type, usage);
        this.noteKeyboard(result);
        return result;
      },
      undefined,
    );
    // A key down whose call reports keyboard input unavailable must not be
    // recorded as held. A key up still resolves, so a held key is always released.
    if (type === "down" && available === false) return this.rejectUnavailableKeyboard("key");
  }

  /** Clipboard shortcuts need a failed keypress to reach their acknowledgement path. */
  keyChecked(type: KeyType, usage: number): Promise<void> {
    if (this.keyboardUnavailable) return this.rejectUnavailableKeyboard("keyChecked");
    if (this.inputUnavailable) return Promise.reject(new Error("Simulator input is unavailable"));
    return Promise.resolve().then(async () => {
      const available = await this.handle.key(type, usage);
      this.noteKeyboard(available);
      // Keyboard input is unavailable; the acknowledgement must not report success.
      if (available === false) throw new Error("Simulator keyboard input is unavailable");
    });
  }

  private rejectUnavailableKeyboard(operation: string): Promise<never> {
    const error = new Error("Simulator keyboard input is unavailable");
    console.error(`[hid] ${operation} rejected:`, error.message);
    return Promise.reject(error);
  }

  /** anchorX/anchorY default to screen center when omitted. */
  scroll(
    dx: number,
    dy: number,
    w: number,
    h: number,
    anchorX?: number,
    anchorY?: number,
  ): Promise<void> {
    return this.guard(
      "scroll",
      () => this.handle.scroll(dx, dy, anchorX ?? NaN, anchorY ?? NaN, w, h),
      undefined,
    );
  }

  cancelScroll(): Promise<void> {
    return this.guard("cancelScroll", () => this.handle.cancelScroll(), undefined);
  }

  digitalCrown(delta: number): Promise<void> {
    return this.guard("digitalCrown", () => this.handle.digitalCrown(delta), undefined);
  }

  orientation(orientation: number): Promise<boolean> {
    return this.guard("orientation", () => this.handle.orientation(orientation), false);
  }

  memoryWarning(): Promise<void> {
    return this.guard("memoryWarning", () => this.handle.memoryWarning(), undefined);
  }

  softwareKeyboard(): Promise<void> {
    return this.guard("softwareKeyboard", () => this.handle.softwareKeyboard(), undefined);
  }

  caDebug(name: string, enabled: boolean): Promise<boolean> {
    return this.guard("caDebug", () => this.handle.caDebug(name, enabled), false);
  }
}

/**
 * In-process frame capture + encode for one simulator. Replaces the spawned
 * helper's capture pipeline. MJPEG and H.264/AVCC frames are produced while
 * callers hold codec-specific subscriptions; encoded frames arrive on the JS
 * thread after being marshalled from the native encode thread.
 */
export class NativeCapture {
  screenshot(screenID: number, maxWidth = 0): Promise<Uint8Array> {
    return this.handle.screenshot(screenID, maxWidth);
  }

  async screenshotWithMetadata(screenID: number, maxWidth = 0): Promise<NativeScreenshot> {
    if (!this.handle.screenshotWithMetadata) {
      return {
        data: await this.handle.screenshot(screenID, maxWidth),
        metadata: screenshotMetadata(),
      };
    }
    const result = await this.handle.screenshotWithMetadata(screenID, maxWidth);
    return { data: result.data, metadata: JSON.parse(result.metadata) as ScreenshotMetadata };
  }

  private readonly handle: SimCaptureHandle;

  /** A fixed screen ID captures that panel independently of active-display/input routing. */
  constructor(
    udid: string,
    options: NativeCaptureOptions = DEFAULT_STREAM_ENCODER_SETTINGS,
    screenId?: number,
  ) {
    if (
      screenId !== undefined &&
      (!Number.isInteger(screenId) || screenId < 0 || screenId > 0xffff_ffff)
    ) {
      throw new RangeError("Screen ID must be an unsigned 32-bit integer.");
    }
    this.handle = new (load().SimCapture)(
      udid,
      options.mjpegFps,
      options.mjpegQuality,
      options.maxDimension,
      options.h264Fps,
      options.h264Bitrate,
      screenId ?? 0,
    );
  }

  /** Begin capturing. Throws if the device isn't booted. */
  start(): Promise<void> {
    return this.handle.start();
  }

  suspendForReboot(): Promise<void> {
    return this.handle.suspendForReboot();
  }

  resumeAfterReboot(): Promise<void> {
    return this.handle.resumeAfterReboot();
  }

  startRecording(outputDirectory: string): Promise<void> {
    return this.handle.startRecording(outputDirectory);
  }

  stopRecording(): Promise<string> {
    return this.handle.stopRecording();
  }

  updateStreamSettings(options: NativeCaptureOptions): Promise<void> {
    return this.handle.updateStreamSettings(
      options.mjpegFps,
      options.mjpegQuality,
      options.maxDimension,
      options.h264Fps,
      options.h264Bitrate,
    );
  }

  subscribeMjpeg(onFrame: (frame: MjpegFrame) => Promise<void>): Promise<NativeUnsubscribe> {
    return this.handle.subscribe(CODEC_MJPEG, (data, width, height, _flags) => {
      return onFrame({ data, width, height });
    });
  }

  subscribeAvcc(onFrame: (frame: AvccFrame) => Promise<void>): Promise<NativeUnsubscribe> {
    return this.handle.subscribe(CODEC_AVCC, (data, width, height, flags) => {
      return onFrame({
        data,
        width,
        height,
        isDescription: (flags & FLAG_DESCRIPTION) !== 0,
        isKeyframe: (flags & FLAG_KEYFRAME) !== 0,
      });
    });
  }

  async handleWebRTCOffer(offer: unknown): Promise<unknown> {
    return JSON.parse(await this.handle.handleWebRTCOffer(JSON.stringify(offer)));
  }

  closeWebRTCSession(sessionId: string): Promise<void> {
    return this.handle.closeWebRTCSession(sessionId);
  }

  /**
   * Sender-side statistics for live WebRTC sessions. Pass a session id to gather that viewer only;
   * omit it for every session (`--debug-stream`). `qualityLimitationReason` lives here only: a
   * receive-only browser cannot tell a CPU-bound encoder from a starved network.
   */
  async webRTCSenderStats(sessionId?: string): Promise<SenderStats> {
    return readSenderStats(JSON.parse(await this.handle.webRTCSenderStats(sessionId ?? "")));
  }

  screenSize(): Promise<NativeScreenInfo> {
    return this.handle.screenSize();
  }

  activeScreenId(): Promise<number> {
    return this.handle.activeScreenId();
  }

  async subscribeDeviceState(
    onSnapshot: (snapshot: NativeDeviceStateSnapshot) => Promise<void>,
  ): Promise<NativeUnsubscribe> {
    let active = true;
    const unsubscribe = await this.handle.subscribeDeviceState(async (json) => {
      if (active) await onSnapshot(JSON.parse(json) as NativeDeviceStateSnapshot);
    });
    return async () => {
      if (!active) return;
      active = false;
      await unsubscribe();
    };
  }

  subscribeScreenChanges(onChange: () => Promise<void>): Promise<NativeUnsubscribe> {
    return this.handle.subscribeScreenChanges(onChange);
  }

  /** Halt frame production. Full teardown happens when this object is GC'd. */
  stop(): Promise<void> {
    return this.handle.stop();
  }
}

/**
 * Async accessibility-tree dump for `udid`, as an axe-shaped JSON string (the
 * src/ax.ts normalizer consumes it unchanged). Runs native AX work off the JS
 * event loop. Rejects if the sim's AX service isn't reachable yet.
 */
export function axDescribeAsync(udid: string): Promise<string> {
  return load().axDescribe(udid);
}

/** Async frontmost-app probe — JSON string `{ bundleId, pid }` for the visible app. */
export function axFrontmostAsync(udid: string): Promise<string> {
  return load().axFrontmost(udid);
}

/** Read-only keyboard probe with a 250 ms native traversal/XPC budget. */
export function axKeyboardVisibleAsync(udid: string): Promise<boolean> {
  return load().axKeyboardVisible(udid);
}

export function axTypeKeyboardCharacterAsync(udid: string, character: string): Promise<boolean> {
  return load().axTypeKeyboardCharacter(udid, character);
}

/**
 * Connect/disconnect the device's hardware keyboard (⌘⇧K). Disconnecting makes
 * the guest show its on-screen keyboard. Per-device; resolves true when the
 * CoreSimulator call succeeds (not a read-back of the resulting state).
 */
export function setHardwareKeyboard(udid: string, enabled: boolean): Promise<boolean> {
  return load().setHardwareKeyboard(udid, enabled);
}

/** Resize an encoded fallback PNG or encode a JPEG response using Core Image / ImageIO. */
export function convertScreenshot(
  bytes: Uint8Array,
  maxWidth = 0,
  quality?: number,
): Promise<Uint8Array> {
  return load().convertScreenshot(bytes, maxWidth, quality);
}
