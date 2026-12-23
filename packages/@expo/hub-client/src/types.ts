/**
 * The common device-client interface.
 *
 * Expo Hub mirrors live simulators (serve-sim) and emulators (serve-emu) inside
 * the {@link PhoneFrame}, in place of the static `<img>` placeholder. Both
 * backends speak very different wire protocols — serve-sim streams MJPEG/H.264
 * and takes binary touch packets over its own WebSocket; serve-emu streams
 * H.264 (WebCodecs) and takes JSON gestures over a single WebSocket — so this
 * file defines one shared shape both can implement:
 *
 *   - {@link DeviceClientProvider} to own the connection, with {@link useDeviceClient}
 *     and {@link useDeviceClientSelector} to read its state and controls, and
 *   - a **component** ({@link DeviceScreen}, see `./DeviceScreen.tsx`) that paints
 *     the stream and forwards pointer/gesture input.
 *
 * Pass the result of {@link useDeviceScreenClient} to `DeviceScreen` to follow
 * screen and input changes without subscribing to metrics, FPS or logs.
 */

import { type CSSProperties } from "react";

import { type FoldControlCommand, type FoldPose } from "./fold";
import type { HingePhysicalOrientation } from "./hinge-control";

export type DevicePlatform = "ios" | "android";

/** Viewer-selected transport for the active device stream. */
export type DeviceStreamMode = "mjpeg" | "h264" | "webrtc";

/**
 * Lifecycle of one screen session. A session is one connection (server,
 * device, token) with one surface (the flat screen, or the separate displays)
 * and one media element kind; changing any of them starts a new session.
 *   idle         — nothing to connect to (no base URL / disabled)
 *   connecting   — the session has not presented a frame yet. Consumers show
 *                  loading UI. Becomes `error` after 30 s without a frame,
 *                  while the client keeps retrying.
 *   reconnecting — the session presented a frame and its stream is being
 *                  re-established, for example after a WebRTC reconnect, a
 *                  helper restart, or an Android capture-source switch. The
 *                  last frame stays on screen meanwhile; consumers show no
 *                  loading UI. Android reports `error` when the outage
 *                  outlives its reconnect grace period; iOS after 30 s. The
 *                  client keeps retrying in both cases.
 *   streaming    — frames are flowing
 *   error        — the connection failed, or its first frame did not come in time
 */
export type ConnectionStatus = "idle" | "connecting" | "reconnecting" | "streaming" | "error";

/** How the device faces: serve-sim's stream config, or serve-emu's display rotation. */
export type DeviceOrientation =
  | "portrait"
  | "portrait_upside_down"
  | "landscape_left"
  | "landscape_right";

/**
 * A display of a foldable device, named by its role so that every platform
 * uses the same identity: `cover` is the outside display that works while the
 * device is closed, `inner` the main display that folds.
 */
export type DeviceDisplayId = "cover" | "inner";

/**
 * Native pixel size of the streamed screen — drives the PhoneFrame aspect ratio.
 * The same object names the display that it describes, so a size, an
 * orientation, and a display always change together.
 */
export interface ScreenSize {
  width: number;
  height: number;
  /** Last known orientation, when the backend reports it (serve-sim, serve-emu). */
  orientation?: DeviceOrientation;
  /** Independently observed interface orientation; null means unknown. */
  screenOrientation?: DeviceOrientation | null;
  /** Independently observed physical pose; absent on older helpers, null when unknown. */
  deviceOrientation?: HingePhysicalOrientation | null;
  /**
   * True when frames already show the display as it faces (serve-emu), so the client never
   * turns the video. serve-sim can send raw portrait frames for a turned device instead.
   */
  framesUpright?: boolean;
  /** Native input setup failed; video can continue without touch or keyboard. */
  inputUnavailable?: boolean;
  /**
   * The display that this size and orientation describe, as native readback
   * confirmed it. Set only for a foldable that reports it (the iPhone Duo).
   */
  display?: DeviceDisplayId;
}

/**
 * Corner radii of the shown display's glass as the viewer sees it, clockwise
 * from top left, each a fraction of the displayed width. serve-sim reads them
 * from Xcode's DeviceKit profile; the iPhone Duo's cover, for example, is
 * nearly square at the hinge and round at the outer edge.
 */
export interface DisplayCornerRadii {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

/**
 * The fold controls a device offers; `false` for a device without them. A
 * device without a hinge, a device whose hinge the backend cannot move, and
 * a device whose fold state is not reported yet all report `false`.
 */
export type DeviceFoldCapabilities =
  | false
  | Readonly<{
      /**
       * The hinge angles that the device accepts, in degrees, as for
       * {@link DeviceFold.angle}. `false` when the device applies poses only.
       */
      angle: Readonly<{ min: number; max: number }> | false;
      /**
       * The named poses that the device can apply, each with the hinge angle
       * that it sets. A pose that is not listed is not offered.
       */
      poses: Readonly<Partial<Record<FoldPose, Readonly<{ angle: number }>>>>;
      /** A persistent table state (Xcode's Table Mode); `DeviceFold.tableMode` is then present. */
      tableMode: boolean;
    }>;

/**
 * One step of a fold command, or a rotation, as the client handles it. Each
 * event carries the command object that `setControl` queued, so a listener can
 * match a step to its request. A command can end without an event of its own:
 * while it waits in the queue, a newer command of the same control replaces it,
 * and a pose command clears the whole queue. Such a command gets `requested`
 * and nothing after it.
 */
export type FoldCommandEvent =
  /** `setControl` queued the command; `angle`, `pose`, and `tableMode.enabled` already preview it. */
  | { type: "requested"; command: FoldControlCommand }
  /**
   * The command went to the device. `display` is the display that the command
   * makes active, when the command alone decides it.
   */
  | { type: "sent"; command: FoldControlCommand; display?: DeviceDisplayId }
  /** The device answered the command. A rejection is followed by `failed`. */
  | { type: "acknowledged"; command: FoldControlCommand; ok: boolean }
  /**
   * The preview of the acknowledged commands ends, and the fold shows what the
   * device reports again. `observed` is true when the device reported the
   * requested state. It is false when the iOS simulator's native readback did
   * not reach that state within 500 ms of the command's config: the fold then
   * shows the readback, not the request.
   */
  | { type: "confirmed"; observed: boolean }
  /** A command failed, `error` says why, and the client dropped every unconfirmed command. */
  | { type: "failed"; error: string }
  /**
   * `setControl` refused a command that `capabilities.fold` does not offer,
   * before any `requested`. Commands already queued or sent go on.
   */
  | { type: "rejected"; command: FoldControlCommand; error: string }
  /**
   * The client left the helper session that owned the commands, for example
   * for another device or a replaced helper at the same URL. It dropped every
   * unconfirmed command without an error, and forgot `physical.pose`.
   */
  | { type: "reset" }
  /**
   * A local control or native observation rotated the device, which clears its named pose, by
   * `quarterTurns` (clockwise positive): one for Rotate, or the turns to the
   * orientation that the viewer chose.
   */
  | { type: "rotated"; quarterTurns: number };

/** The persistent table state of {@link DeviceFold}, present when `capabilities.fold.tableMode`. */
export interface DeviceFoldTableMode {
  /**
   * The pending request while a command awaits confirmation, then the setting
   * that the device reports; undefined until reported.
   */
  enabled?: boolean;
  /** Whether the current pose allows it to be turned on; undefined until reported. */
  available?: boolean;
}

/**
 * How the device is held, apart from its hinge angle. Present when the backend
 * reports it: the iOS adapter reports it together with `capabilities.fold`.
 * Android emulators have no physical stance to report.
 */
export interface DeviceFoldPhysical {
  /**
   * The pose whose stance the device holds, which a later angle change keeps
   * (Laptop stays on the table). Undefined follows `pose`; null is unknown,
   * for example after a rotation.
   */
  pose?: FoldPose | null;
  /**
   * Lying face down with Table Mode, which makes the cover display active.
   * Undefined while the backend has not reported enough to tell: a consumer
   * then keeps what it last knew instead of treating the device as face up.
   */
  faceDown?: boolean;
}

/**
 * Fold state and controls of a foldable device. Angles and poses show the
 * pending request until its `confirmed` event, then the values that the
 * device reports, which need not match the request. `DeviceClient.capabilities.fold` says which commands the
 * device accepts.
 */
export interface DeviceFold {
  /**
   * Hinge angle in degrees, between the display sides of the two halves: 180
   * is flat, a smaller angle folds the displays inward (0 is shut), and a
   * fold-out hinge goes past 180. Undefined until reported.
   */
  angle?: number;
  /** Named pose in effect, null for a custom angle, undefined until reported. */
  pose?: FoldPose | null;
  /** A fold command awaits the device's acknowledgement. */
  pending: boolean;
  /** The last failed fold command, cleared when the next one starts. */
  error: string | null;
  /**
   * Why fold commands are unavailable now; absent while they are available. An Android
   * recording sets it until it reports that it follows folds, and `setControl` then only sets
   * `error`.
   */
  unavailable?: DeviceRecordingLockReason;
  /** Present exactly when `capabilities.fold.tableMode` is true. */
  tableMode?: DeviceFoldTableMode;
  /** Present when the backend reports how the device is held. */
  physical?: DeviceFoldPhysical;
  /**
   * Send a fold command that `capabilities.fold` offers. A command that it does
   * not offer never reaches the device: `error` says why, and `observe` gets
   * `rejected`. Commands already queued or sent go on.
   */
  setControl: (command: FoldControlCommand) => void;
  /**
   * Follow this client's fold commands and local or observed physical rotations
   * as {@link FoldCommandEvent}s. Returns a function that stops
   * the listener. Absent when the backend reports no command lifecycle.
   */
  observe?: (listener: (event: FoldCommandEvent) => void) => () => void;
}

/**
 * One display of a device that streams each display on its own, such as the
 * iPhone Duo's cover and inner display.
 */
export interface DeviceDisplay {
  id: DeviceDisplayId;
  /**
   * The display that the device presents. The fold state elects it, so it
   * follows a requested fold at once. `screen.display` is the display that
   * native readback confirmed, and input addressed to a display waits for it.
   */
  active: boolean;
  /**
   * Ref callback for this display's paint target, an element of the client's
   * {@link DeviceClient.videoKind}, as for {@link DeviceClient.attachVideo}.
   * While any display has an element, the client streams each attached display
   * and parks the flat stream; `status`, `error`, `fps`, and `streamStats` then
   * follow the active display. Detaching every display resumes the flat stream.
   */
  attachVideo: (el: HTMLCanvasElement | HTMLImageElement | HTMLVideoElement | null) => void;
}

/** A simulator/emulator the server reports as running. */
export interface RunningDevice {
  /** udid (iOS) / adb serial (Android). */
  id: string;
  name: string;
  /** e.g. "iOS 27.0" / "Android 16". */
  system?: string;
  platform: DevicePlatform;
  /** True for the device this connection is currently streaming. */
  current?: boolean;
}

/** A single line of device output (syslog / logcat). */
export interface DeviceLog {
  id: string;
  /** Short monospace source tag, e.g. `logcat` / `syslog`. */
  source: string;
  message: string;
}

/** A normalized device interaction or command reported by a device backend. */
export interface DeviceEvent {
  /** Stable within a device session and namespaced by the backend/device. */
  id: string;
  /** ISO timestamp reported by the backend. */
  timestamp: string;
  /** Backend event source, e.g. `hid`, `ui`, `ws`, or `rest:tap`. */
  source: string;
  /** Broad event category used for display and filtering. */
  kind: string;
  /** More specific operation within {@link kind}, when available. */
  action?: string;
  /** Whether the backend reported the operation as successful or failed. */
  status?: "ok" | "error";
  /** Human-readable, privacy-safe event summary. */
  message: string;
  /** Structured event data retained for future richer presentation. */
  details?: Record<string, unknown>;
}

/** Simulator/device-wide settings exposed by serve-sim and serve-emu. */
export type DeviceSettingKey =
  | "appearance"
  | "network"
  | "liquid-glass"
  | "color-filter"
  | "text-size"
  | "display-size"
  | "reduce-motion"
  | "bold-text"
  | "increase-contrast"
  | "onscreen-keyboard"
  | "show-borders"
  | "reduce-transparency"
  | "voiceover";

/** Current backend-reported values. Missing keys are unavailable; `unsupported` keys are hidden. */
export type DeviceSettings = Partial<Record<DeviceSettingKey, string>>;

/** Settings availability for the selected device, independent of video and app activity. */
export type DeviceSettingsStatus = "idle" | "loading" | "ready" | "error";

/** Which emulator camera a feed drives. */
export type DeviceCameraFacing = "back" | "front";

/** One emulator camera fed from a PNG on the host. */
export interface DeviceCameraFeed {
  facing: DeviceCameraFacing;
  /** True while the feed still holds the backend's "no image set" test card. */
  placeholder: boolean;
  width: number | null;
  height: number | null;
  bytes: number | null;
  /** Same-origin URL of the current PNG, or null when no file exists yet. Embeds the digest so a changed image refetches. */
  imageUrl: string | null;
}

/** Host-side still-image camera feeds for an Android emulator. */
export interface DeviceCameraStatus {
  /** True when the emulator was launched with the feed files attached. False means images are stored but never shown. */
  wiredAtLaunch: boolean;
  feeds: readonly DeviceCameraFeed[];
}

/**
 * The state of the backend's audio call into the emulator. `waiting` means no app records yet,
 * `starting` means the call opens, `streaming` means the app receives the source, and `paused`
 * means the call stays open but the app stopped recording, so no audio flows.
 */
export type DeviceMicrophoneStreamState = "idle" | "waiting" | "starting" | "streaming" | "paused";

/** What an Android emulator's microphone plays. */
export type DeviceMicrophoneSource =
  | { kind: "silence" }
  | {
      /** An uploaded audio file. A file that does not loop stays loaded at its end. */
      kind: "audio";
      label: string;
      loop: boolean;
      positionMs: number;
      durationMs: number;
      /** True when a file that does not loop reached its end. `replayMicrophoneAudio` plays it again. */
      finished: boolean;
    }
  | {
      /** Live audio, for example from this browser's microphone. */
      kind: "stream";
      label: string;
      /** The sample rate of the audio that the source sends, in Hz. */
      sampleRate: number;
      bufferedMs: number;
      /** Audio that the backend dropped because it came faster than the emulator read it. */
      droppedMs: number;
    };

/** Audio that the backend injects into an Android emulator's microphone. */
export interface DeviceMicrophoneStatus {
  /** False for a physical device. Only an emulator takes injected audio. */
  supported: boolean;
  stream: DeviceMicrophoneStreamState;
  source: DeviceMicrophoneSource;
  /** The last error of the audio call, or null. */
  lastError: string | null;
}

/**
 * Capture from this browser's microphone: `requesting` from the permission prompt until the
 * first audio can be sent, then `streaming`.
 */
export type DeviceBrowserMicrophoneState = "idle" | "requesting" | "streaming";

/** One live CPU, memory, and network sample for the foreground iOS app. */
export interface DeviceActivitySample {
  /** Milliseconds since the backend sampler started. */
  t: number;
  bundleId: string | null;
  /** Per-core CPU utilization. It can exceed 100 on multicore workloads. */
  cpuPct: number;
  memBytes: number;
  netInBytesPerSec: number;
  netOutBytesPerSec: number;
}

/** Metrics discovery and stream readiness, independent of video and sample freshness. */
export type DeviceActivityStatus = "idle" | "loading" | "ready" | "error";

/** Rolling activity history and health for the selected device. */
export interface DeviceActivity {
  hostCores: number | null;
  samples: DeviceActivitySample[];
  errored: boolean;
  stale: boolean;
}

/** Viewer-local HTTP stream codec selection. */
export type DeviceHttpCodec = "auto" | "mjpeg" | "h264";

/** Viewer-local WebRTC codec selection. */
export type DeviceWebRtcCodec = "h264" | "vp9" | "vp8";

/** Stream transports and codecs supported by the active backend. */
export interface DeviceStreamCapabilities {
  modeAvailability: Record<DeviceStreamMode, boolean>;
  httpCodecs: readonly DeviceHttpCodec[];
  webRtcCodecs: readonly DeviceWebRtcCodec[];
}

/** Runtime encoder settings exposed by a backend's stream-settings endpoint. */
export interface DeviceStreamEncoderSettings {
  mjpegFps: number;
  mjpegQuality: number;
  maxDimension: number;
  h264Bitrate: number;
  h264Fps: number;
}

/** Capture sources offered for the selected Android device. */
export type DeviceStreamSource = "scrcpy" | "grpc-screenshot" | "emulator-capture" | "aim";

/** Pixel delivery selected for the emulator gRPC screenshot source. */
export type DeviceGrpcImageMode = "png" | "mmap" | "rgb888";

/** Host H.264 encoder used for emulator gRPC screenshots. */
export type DeviceGrpcEncoder = "software" | "hardware";

/** Input transport used while gRPC provides emulator video. */
export type DeviceInputSource = "scrcpy" | "grpc";

/** Authoritative source state for the selected Android device session. */
export interface DeviceStreamSourceStatus {
  /** Effective idle frame repeat interval; omitted by older Android servers. Zero disables repeats. */
  repeatFrameMs?: number;
  /** An unrecognized future source stays switchable to known available sources. */
  mode: DeviceStreamSource | "unknown";
  grpcImageMode: DeviceGrpcImageMode;
  encoder: DeviceGrpcEncoder;
  /** Active ffmpeg encoder; null before capture starts or when using scrcpy. */
  encoderName: string | null;
  availableEncoders: readonly DeviceGrpcEncoder[];
  hardwareEncoderError?: string;
  inputSource: DeviceInputSource;
  availableInputSources: readonly DeviceInputSource[];
  availableModes: readonly DeviceStreamSource[];
  /** Why a source is not available for this device, for display; omitted by older servers. */
  unavailableModes?: Readonly<Partial<Record<DeviceStreamSource, string>>>;
  sessionGeneration: number;
}

/** Runtime encoder values the active backend can change without restarting the Hub. */
export type DeviceStreamSettingCapabilities =
  | false
  | Readonly<Partial<Record<keyof DeviceStreamEncoderSettings, true>>>;

/** A WGS84 coordinate the Hub asks a device to report. */
export interface DeviceGeoFix {
  latitude: number;
  longitude: number;
}

/**
 * Location control the backend offers. `false` hides the section. Every backend that
 * offers it can set a fix; `clear` marks one that can also remove it (serve-sim only —
 * `adb emu geo fix` has no inverse).
 */
export type DeviceLocationCapabilities = false | Readonly<{ clear?: true }>;

/**
 * Orientations that `setOrientation` can turn the device to. `false` when the backend cannot
 * turn the device to one pose or cannot report the pose it shows (an older serve-emu server);
 * `rotate` still works where the backend supports it.
 */
export type DeviceOrientationCapabilities =
  | false
  | Readonly<{ orientations: readonly DeviceOrientation[] }>;

/**
 * Why an orientation change cannot go out now. New reasons can be added, so handle unknown
 * values.
 *
 * - `"recording-status-unknown"` and `"recording"` come from {@link DeviceClient.recordingLock}
 *   (`"status-unknown"` and `"recording"`). A call is dropped silently: no request, no
 *   `orientationPending` and no `orientationError`.
 * - `"input-unavailable"`: serve-sim sends the pose over the helper's input socket, which is not
 *   admitted or reports that the simulator cannot take input. The video stream does not matter.
 *   A call still tries: the input queue keeps it for a short time and then reports an
 *   `orientationError`.
 */
export type DeviceOrientationUnavailableReason =
  | "recording-status-unknown"
  | "recording"
  | "input-unavailable";

/** Text Paste into and Copy from the device app. `false` hides clipboard controls. */
export type DeviceClipboardCapabilities = false | Readonly<{ paste: boolean; copy: boolean }>;

/** The clipboard action whose result the client shows. */
export type DeviceClipboardAction = "paste" | "copy";

/** One WebRTC telemetry sample, normally collected once per second. */
export interface DeviceStreamStatsSample {
  atMs: number;
  /** Frames produced by the active backend WebRTC source/encoder. */
  serverFps: number | null;
  /** Video frames actually presented by the browser. */
  clientFps: number | null;
  /** Actual inbound video media bitrate, derived from `bytesReceived`. */
  clientBitrateBps: number | null;
  /** Packet loss over this sample window, expressed as a ratio from 0 to 1. */
  clientPacketLossRatio: number | null;
  /** Current inbound RTP jitter reported by the browser. */
  clientJitterMs: number | null;
  /** Mean jitter-buffer delay per emitted frame over this sample window. */
  clientJitterBufferMs: number | null;
  /** Browser-decoded frames dropped during this sample window. */
  clientDroppedFrames: number | null;
  /** Playback freezes reported during this sample window. */
  clientFreezeCount: number | null;
  /** Total time spent frozen during this sample window. */
  clientFreezeDurationMs: number | null;
  /** Current round-trip time for the browser's selected ICE candidate pair. */
  clientRoundTripMs: number | null;
  /** Whether the browser's selected ICE path is direct, relayed, or unknown. */
  clientIcePath: "direct" | "relay" | "unknown";
}

/** Latest server-side WebRTC encoder statistics for this viewer. */
export interface DeviceStreamEncoderStats {
  codec: string | null;
  encodeFps: number | null;
  targetBitrateBps: number | null;
  encodeMsPerFrame: number | null;
  framesEncoded: number | null;
  framesSent: number | null;
  framesDropped: number | null;
  packetLossRatio: number | null;
  qualityLimitationReason: string | null;
  /** Android publisher submissions per second, derived from consecutive server snapshots. */
  publisherFps: number | null;
  /** H.264 frames accepted by serve-emu's native media track. */
  publisherSubmittedFrames: number | null;
  /** Frames rejected by serve-emu's keyframe gate or native backpressure. */
  publisherDroppedFrames: number | null;
  /** Submitted H.264 payload bitrate, excluding RTP/SRTP/transport overhead and retransmits. */
  payloadBitrateBps: number | null;
}

/** Median and 95th-percentile timings in milliseconds. */
export interface DeviceStreamTimingQuantiles {
  p50: number | null;
  p95: number | null;
}

/** Latest gRPC screenshot producer, transport, and host-copy diagnostics. */
export interface DeviceGrpcCaptureStats {
  /** Selected emulator screenshot delivery strategy. */
  imageMode: DeviceGrpcImageMode | null;
  /** Emulator frame-production cadence inferred from source timestamps. */
  producerFps: number | null;
  /** Raw screenshot messages reaching serve-emu. */
  receiveFps: number | null;
  /** Valid images available to the host encoder. */
  usableImageFps: number | null;
  /** Fresh images submitted to FFmpeg, excluding deliberate idle repeats. */
  encoderInputFps: number | null;
  /** Raw screenshot notifications received from the emulator. */
  messagesReceived: number | null;
  /** Notifications selected for decoding/copying after capture pacing. */
  messagesEmitted: number | null;
  /** Pending notifications replaced by a newer frame before capture. */
  messagesCoalesced: number | null;
  sequenceGaps: number | null;
  imagePayloadBytes: number | null;
  transportBytes: number | null;
  messageBytesReceived: number | null;
  mmapFileBytesRead: number | null;
  mmapReadRetries: number | null;
  mmapTornFramesDropped: number | null;
  productionToReceiveLatencyMs: DeviceStreamTimingQuantiles;
  productionToUsableLatencyMs: DeviceStreamTimingQuantiles;
  protobufDecodeTimeMs: DeviceStreamTimingQuantiles;
  mmapReadCopyTimeMs: DeviceStreamTimingQuantiles;
}

/** Latest cumulative server-side capture and pacing counters. */
export interface DeviceStreamCaptureStats {
  /** Capture is intentionally suspended for a device reboot; older servers omit this. */
  rebooting?: boolean;
  screenFrames: number | null;
  idleFrames: number | null;
  offeredFrames: number | null;
  forwardedFrames: number | null;
  pumpRestarts: number | null;
  /** Null when the active capture source does not expose gRPC diagnostics. */
  grpc: DeviceGrpcCaptureStats | null;
}

/** Bounded WebRTC telemetry history owned by the device connection. */
export interface DeviceStreamStats {
  samples: readonly DeviceStreamStatsSample[];
  encoder: DeviceStreamEncoderStats | null;
  capture: DeviceStreamCaptureStats | null;
  /** True when the peer has not produced a successful sample for four seconds. */
  stale: boolean;
  /** True when the server-side statistics poll has not succeeded for four seconds. */
  serverStale: boolean;
}

/** A rectangle in fractions of the current logical display, which may be rotated relative to video. */
export interface AccessibilityFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One accessible element of the current screen, normalized across backends. */
export interface AccessibilityNode {
  id: string;
  /** Never empty — the parsers drop elements that carry no name. */
  label: string;
  /** iOS role or element type; Android the class-name tail, e.g. `TextView`. */
  role: string;
  enabled: boolean;
  clickable: boolean;
  frame: AccessibilityFrame;
}

export interface AccessibilitySnapshot {
  /** Epoch milliseconds. */
  capturedAt: number;
  nodes: readonly AccessibilityNode[];
}

/** Explicit backend feature flags used to omit unsupported inspector sections and controls. */
export interface DeviceCapabilities {
  deviceSettings: boolean;
  activity: boolean;
  events: boolean;
  /** Host-fed emulator camera images that the backend can read and replace. */
  camera: boolean;
  /** Audio that the backend can inject into the device's microphone. */
  microphone: boolean;
  /** An accessibility tree of the current screen that the backend can read on demand. */
  accessibility: boolean;
  /** Runtime encoder settings that can be read and patched. */
  streamSettings: DeviceStreamSettingCapabilities;
  /** Simulated-location control, and whether the fix can also be removed. */
  location: DeviceLocationCapabilities;
  /** Foreground-app permissions that the backend can list and change. */
  permissions: boolean;
  /** Text clipboard actions, in order with keyboard input. */
  clipboard: DeviceClipboardCapabilities;
  /** Orientations that `setOrientation` accepts. */
  orientation: DeviceOrientationCapabilities;
  /** The fold commands that `DeviceClient.fold` accepts. */
  fold: DeviceFoldCapabilities;
}

/** How the device answers one permission of the foreground app. */
export type AppPermissionState = "granted" | "denied" | "limited" | "undetermined";

/** One permission row. `id` is the backend name (`android.permission.CAMERA`, `camera`). */
export interface AppPermission {
  id: string;
  label: string;
  state: AppPermissionState;
}

export type AppPermissionAction = "grant" | "revoke";

/** The app currently in the foreground on the device. */
export interface ForegroundApp {
  /** Bundle identifier (iOS) / package name (Android). */
  id: string;
  /** Human-readable app label (Android `aapt2 dump badging` of the APK, iOS `CFBundleDisplayName`). */
  label?: string;
  /** Foreground process id, when known. */
  pid?: number;
  /** True when the backend detected a React Native app (serve-sim). */
  isReactNative?: boolean;
  /** Marketing version — iOS `CFBundleShortVersionString` / Android `versionName`. */
  version?: string;
  /** Build identifier — iOS `CFBundleVersion` / Android `versionCode`. */
  build?: string;
  /** App icon as a `data:` URL, when the backend can extract one. */
  iconDataUrl?: string;
  /** Fully-qualified foreground activity (Android). */
  activity?: string;
  /** Whether the app is debuggable (Android). */
  debuggable?: boolean;
  /** Minimum supported Android API level, e.g. 24 (Android). */
  minSdk?: number;
  /** `MinimumOSVersion` from Info.plist (iOS). */
  minOS?: string;
  /** `CFBundleExecutable` from Info.plist (iOS). */
  executable?: string;
  /** Path of the installed `.app` bundle on the host (iOS). */
  appPath?: string;
}

/** Hardware buttons. Implementations ignore the ones their platform lacks. */
export type HardwareButton =
  | "home"
  | "back"
  | "recents"
  | "power"
  | "appSwitcher"
  /** Dismisses the on-screen keyboard. Not a physical button; grouped here because it presses one key. */
  | "hideKeyboard";

/**
 * Device system appearance. Binary on purpose — the Hub exposes a plain
 * light/dark toggle with no "auto", even where the backend supports one
 * (serve-emu's `uimode night auto`).
 */
export type DeviceAppearance = "light" | "dark";

/** One normalized (0..1) touch sample. The hook maps it to the wire protocol. */
export interface TouchSample {
  phase: "begin" | "move" | "end";
  /** Android accessibility bounds use the rotated display. Ordinary touches use the video frame. */
  coordinateSpace?: "display";
  /**
   * The {@link DeviceDisplay} whose coordinates `x` and `y` use. Without it, the
   * sample addresses the flat stream. A gesture that begins on a display other
   * than `screen.display` is dropped until its end.
   */
  display?: DeviceDisplayId;
  /** An end that abandons unsent touch intent, e.g. conversion to a two-finger gesture. */
  cancelled?: boolean;
  /** 0..1 across the screen width. */
  x: number;
  /** 0..1 down the screen height. */
  y: number;
  /** Whether a `begin` at a screen edge may start a system edge gesture (the iOS swipe-to-home band). Defaults to true. */
  edgeGestures?: boolean;
}

/** A two-finger gesture sample (pinch/pan). Both points are normalized 0..1. */
export interface MultiTouchSample {
  phase: "begin" | "move" | "end";
  /** The display both points address, as for {@link TouchSample.display}. */
  display?: DeviceDisplayId;
  a: { x: number; y: number };
  b: { x: number; y: number };
}

/** A physical browser-keyboard event forwarded by {@link DeviceScreen}. */
export interface KeyboardInput {
  phase: "down" | "up";
  /** Physical browser key, e.g. `KeyA`, `ShiftLeft`, or `Enter`. */
  code: string;
  /** Layout-resolved value, e.g. `a`, `A`, `é`, or `Enter`. */
  key: string;
  /** Whether this is an auto-repeated keydown. */
  repeat: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

/**
 * One HID key transition (USB HID Usage Page 0x07), e.g. produced by
 * {@link KeyboardCapture} from phone-keyboard text. Forwarded as-is over
 * serve-sim's `0x06` key channel.
 */
export type HidKeyEvent = { type: "down" | "up"; usage: number };

/**
 * A scroll-wheel / trackpad pan over the screen, in *display* space. Deltas are
 * a fraction of the rendered display (positive `dy` scrolls content down, as a
 * physical wheel would); `x`/`y` (0..1) anchor the pan under the pointer so the
 * device pans the view beneath it (e.g. a sheet rather than the map behind it).
 */
export interface ScrollSample {
  /** The display the pan addresses. A scroll on a display other than `screen.display` is dropped. */
  display?: DeviceDisplayId;
  dx: number;
  dy: number;
  x: number;
  y: number;
}

/** A normalized point rendered over the device's display-aligned stream. */
export interface AgentInteractionPoint {
  x: number;
  y: number;
}

/** A frame within one continuous Argent touch gesture. */
export interface AgentInteractionFrame {
  /** Milliseconds since this segment began. */
  atMs: number;
  /** One point for touch gestures, two for pinch/rotate gestures. */
  points: AgentInteractionPoint[];
}

/** A continuous gesture within a possibly batched Argent interaction. */
export interface AgentInteractionSegment {
  /** Milliseconds since the outer Argent tool call. */
  startMs: number;
  frames: AgentInteractionFrame[];
  easing?: "linear" | "ease-out";
}

/** Parsed, visualization-safe geometry from an Argent MCP tool call. */
export interface AgentInteraction {
  id: string;
  deviceId: string;
  timestamp: string;
  segments: AgentInteractionSegment[];
}

export interface DeviceConnectionOptions {
  /**
   * Origin (and optional base path) of a running serve-sim / serve-emu server,
   * e.g. `http://localhost:3100`. When empty/null the hook stays `idle`.
   */
  baseUrl?: string | null;
  /** Tear the connection down when false. Defaults to true. */
  enabled?: boolean;
  /**
   * Skip inspector reads for foreground apps, activity, device settings, encoder
   * (stream) settings, camera, location and device lists. iOS can still look up
   * the device name to identify a Duo. `capabilities.streamSettings` becomes
   * `false`, and camera, location and app permission controls are unavailable.
   * Video, input, fold state and recovery stay connected. Defaults to false.
   */
  screenOnly?: boolean;
  /**
   * Which running device (udid/serial) to stream. serve-sim selects the matching
   * helper via `/api?device=<udid>`; when omitted the first available is used.
   */
  device?: string | null;
  /**
   * Stream transport selected by the consumer. There is intentionally no
   * client-level default; products embedding Hub own their default choice.
   * Each backend adapter maps unavailable choices to one of its supported modes.
   */
  streamMode: DeviceStreamMode;
  /**
   * Session token of a Hub or serve-sim started with `--require-token`, such as an
   * EAS Simulator Preview session, for a page on another origin. The
   * client sends it as a bearer header, a WebSocket subprotocol, and `?token=`
   * where a browser cannot set a header. A page the server served itself can omit
   * it: its cookie covers every request.
   */
  token?: string | null;
}

/** Which element the implementation paints into. */
export type VideoSurfaceKind = "canvas" | "img" | "video";

/** Why {@link DeviceClient.recordingLock} locks the controls. */
export type DeviceRecordingLockReason = "status-unknown" | "recording";

export type DeviceScreenRecordingStatus =
  | "unknown"
  | "waiting"
  | "recording"
  | "finalizing"
  | "complete"
  | "failed";

/**
 * Whether a screenshot also reached the session artifacts, read from the
 * backend's `X-Expo-Screenshot-Artifact` response headers. `disabled` means the
 * backend runs outside an EAS session.
 */
export type ScreenshotArtifact =
  | { status: "saved" | "disabled" }
  | {
      status: "failed";
      /** Why the save failed, when the backend says. */
      error?: string;
    };

/** Capture-source metadata. Zero numeric values and null rotation mean unknown. */
export type ScreenshotMetadata = {
  width: number;
  height: number;
  displayRotation:
    | "portrait"
    | "portrait-upside-down"
    | "landscape-left"
    | "landscape-right"
    | null;
  /** Two-panel device identity; omitted on single-display devices or when unknown. */
  screen?: "inner" | "outer";
};

/** Optional image controls. Requires backend support; omission keeps native-resolution PNG. */
export type ScreenshotOptions = {
  /** Maximum width after rotation, 1–8192 pixels. Never upscales. */
  maxWidth?: number;
  format?: "png" | "jpeg";
  /** JPEG quality from 1–100; defaults to 80. */
  quality?: number;
};

/**
 * A still image of the device and its session artifact outcome. `artifact` is
 * `null` when the backend sent no header, as older serve-sim and serve-emu
 * builds do, or a value this client does not know.
 */
export type ScreenshotCapture = {
  blob: Blob;
  artifact: ScreenshotArtifact | null;
  /** Absent on older servers or when metadata is not recognized. */
  metadata?: ScreenshotMetadata;
};

export interface DevicePlayback {
  state: "idle" | "starting" | "playing" | "blocked" | "error";
  error: string | null;
  /** Calls video.play() immediately. Browser failures update state and error. */
  resume(): Promise<void>;
}

/**
 * The live state + controls for one device connection. Returned by the hook and
 * consumed by {@link DeviceScreen} (for video + input) and by the surrounding
 * Hub UI (logs panel, Home control, device lists).
 */
export interface DeviceClient {
  /** Browser playback for the presented WebRTC surface; consumers render recovery. */
  playback?: DevicePlayback;
  platform: DevicePlatform;
  status: ConnectionStatus;
  error: string | null;
  /**
   * Whether the current screen session (see {@link ConnectionStatus}) has
   * presented a frame. It stays true while the session reconnects, and it can
   * be true with `error` after the stream failed. Until it is true, the media
   * element shows nothing of this session; it can still hold a previous
   * session's frame. Outside `idle` and `error`, it is false exactly while
   * `status` is `connecting`.
   */
  framePresented: boolean;
  /**
   * An input-channel or hardware-keyboard setup error while video is available,
   * or null. Cleared when the input channel or setup recovers. iOS: serve-sim
   * refused the input socket (too many clients, or a full input queue) or its
   * native HID setup failed. Android: the WebRTC input socket is down.
   * Hardware-keyboard setup failures leave other input available, but Paste and
   * Copy fail until the viewer reconnects and setup succeeds.
   */
  inputError: string | null;
  /** Host recording status; unknown until metadata loads, null when no recording was requested. */
  screenRecording: DeviceScreenRecordingStatus | null;
  /**
   * Why a change could end the host recording now, or null when nothing can break it:
   * `"status-unknown"` until the first recording status arrives, `"recording"` while it is
   * waiting, recording or finalizing. Calls to `rotate`, `setOrientation`,
   * `updateStreamSettings`, `setStreamSource`, `setGrpcImageMode`, `setGrpcEncoder` and
   * `setGrpcInputSource` are silently ignored while it is set, so UIs can disable those controls
   * and explain why from this one value. An orientation choice that was still waiting when the
   * lock started is dropped the same way: it is cleared from `orientation`, without an
   * `orientationError`. Only Android reports recordings today.
   *
   * A recording whose status reports `independent: true` has its own encode, apart from the live
   * stream, so nothing can break it, and the lock stays null. Only an Android recording that
   * takes the stream's packets sets it: one without the emulator capture agent, or from an older
   * server.
   */
  recordingLock: DeviceRecordingLockReason | null;
  /**
   * True while {@link recordingLock} is set. Once every recording is independent, it is always
   * false and then deprecated.
   */
  recordingControlsLocked: boolean;
  /** Screen size once known; null while connecting. */
  screen: ScreenSize | null;
  /**
   * Fold state and controls of a foldable device, such as the iPhone Duo; null
   * for a device that does not fold. `capabilities.fold` lists the commands
   * that it accepts.
   */
  fold: DeviceFold | null;
  /**
   * The displays of a device that streams each display on its own, in the
   * device's order; null for a device with one stream.
   */
  displays: readonly DeviceDisplay[] | null;
  /**
   * URL of a 3D model of this device that the backend serves, with this
   * connection's session token. For the iPhone Duo it is Xcode's DeviceKit
   * USDZ from the host's Xcode. Null when the backend has no model for the
   * device.
   */
  deviceModelUrl: string | null;
  /**
   * The glass corners of the display that `screen` describes, for the flat
   * view, oriented with the device; null keeps the presentation's generic
   * shape for the platform. Set for the iPhone Duo, whose displays the
   * generic iPhone shape cannot express.
   */
  displayCorners: DisplayCornerRadii | null;
  /** Best-effort frames-per-second (0 when unavailable). */
  fps: number;
  /** Running devices the server exposes (may be a placeholder list). */
  devices: RunningDevice[];
  /** Rolling buffer of recent log lines (best-effort; may be empty). */
  logs: DeviceLog[];
  /**
   * Whether the log stream is currently attached. Logs are **off by default** —
   * nothing is collected until {@link attachLogs} is called.
   */
  logsEnabled: boolean;
  /** Start streaming device logs (syslog / logcat). */
  attachLogs: () => void;
  /** Stop streaming device logs; keeps the lines already collected. */
  detachLogs: () => void;
  /** Drop all collected log lines. */
  clearLogs: () => void;

  /** Rolling buffer of normalized touch, command, and UI-setting events. */
  events: DeviceEvent[];
  /** Whether the client is currently subscribed to/polling backend events. */
  eventsEnabled: boolean;
  /** Start observing backend events. */
  attachEvents: () => void;
  /** Stop observing events while retaining the current rows. */
  detachEvents: () => void;
  /** Clear the event rows visible in this client. */
  clearEvents: () => void;

  /** Live app activity, or null before the metrics endpoint is resolved. */
  activity: DeviceActivity | null;
  /**
   * `idle` while disabled or unsupported, `loading` during discovery/attachment,
   * `ready` after stream metadata or a valid sample, then `error` on failure.
   * Independent of video. Errors retain cached activity; quiet streams use `activity.stale`.
   */
  activityStatus: DeviceActivityStatus;

  /** Backend-supported simulator/device options and their current values. */
  deviceSettings: DeviceSettings | null;
  /** `idle` while disabled, `loading` during discovery/initial read, then `ready` or `error`.
   * Independent of video and app activity. Failed refreshes retain cached deviceSettings.
   */
  deviceSettingsStatus: DeviceSettingsStatus;
  /** Options currently being changed. Writes to other options remain available. */
  deviceSettingsPending: ReadonlySet<DeviceSettingKey>;
  /** Change one simulator/device option. Unsupported keys are ignored by each backend. */
  setDeviceSetting: (key: DeviceSettingKey, value: string) => void;
  /**
   * The device's smallest-width dp that the Display size control surfaces, or
   * null when it is unknown.
   */
  displayWidthDp: number | null;

  /** Emulator camera feeds, or null before the first read or when the backend has none. */
  camera: DeviceCameraStatus | null;
  /** Facings with an image write or reset in flight. */
  cameraPending: ReadonlySet<DeviceCameraFacing>;
  /** Last failed camera write, cleared when the next write starts. */
  cameraError: string | null;
  /** Replace one facing's picture with a PNG. The backend refuses other formats. */
  setCameraImage: (facing: DeviceCameraFacing, png: Blob) => void;
  /** Restore the backend's "no image set" card for one facing. */
  clearCameraImage: (facing: DeviceCameraFacing) => void;

  /** Injected microphone audio, or null before the first read or when the backend has none. */
  microphone: DeviceMicrophoneStatus | null;
  /** True while an upload, loop change, replay, or clear is in flight. */
  microphonePending: boolean;
  /** The last failed microphone change or browser capture, cleared when the next one starts. */
  microphoneError: string | null;
  /** Capture from this browser's microphone. It never reads a microphone of the host. */
  browserMicrophoneState: DeviceBrowserMicrophoneState;
  /**
   * Play an audio file into the microphone. It replaces the current source and stops browser
   * capture. `loop` is false by default: the file plays once and stays loaded.
   */
  setMicrophoneAudio: (audio: Blob, options?: { loop?: boolean; label?: string }) => void;
  /** Change the loop flag of the loaded audio file, without a new upload. */
  setMicrophoneLoop: (loop: boolean) => void;
  /** Play the loaded audio file again from its start. Without `loop`, the loop flag stays. */
  replayMicrophoneAudio: (options?: { loop?: boolean }) => void;
  /** Send silence. It unloads the audio file and stops browser capture. */
  clearMicrophoneAudio: () => void;
  /** Ask for this browser's microphone and stream it into the device's microphone. */
  startBrowserMicrophone: () => void;
  /** Stop browser capture and release the browser's microphone. */
  stopBrowserMicrophone: () => void;

  /** Last accessibility snapshot, or null before the first successful read. */
  accessibility: AccessibilitySnapshot | null;
  accessibilityPending: boolean;
  /** Last failed read, cleared when the next read starts. */
  accessibilityError: string | null;
  /** Read the accessibility tree of the current screen once. Backends do not stream it. */
  refreshAccessibility: () => void;

  /**
   * The last fix a backend confirmed applying, or null when none is known. serve-emu
   * remembers it for the life of its session (`GET /api/location`); serve-sim has no
   * read, so this client remembers what it applied and forgets on reload.
   */
  location: DeviceGeoFix | null;
  /** True while a set or clear is in flight. Another write is ignored until it settles. */
  locationPending: boolean;
  /** Last failed location write, cleared when the next write starts. */
  locationError: string | null;
  /** Point the device at one coordinate. */
  setLocation: (fix: DeviceGeoFix) => void;
  /** Remove the simulated fix. A no-op unless `capabilities.location` carries `clear`. */
  clearLocation: () => void;

  /** Permissions of the foreground app, or null while unknown or without a foreground app. */
  permissions: readonly AppPermission[] | null;
  /** Permission ids awaiting confirmed readback, including lost replies. A reset holds every id. */
  permissionsPending: ReadonlySet<string>;
  /** Permission error; failed writes remain visible until the next write starts. */
  permissionsError: string | null;
  /** True when reading permissions again can recover a permission error. */
  permissionsCanRetry?: boolean;
  /** Grant or revoke one permission of the foreground app. */
  setPermission: (id: string, action: AppPermissionAction) => void;
  /** Return every permission of the foreground app to its default. */
  resetPermissions: () => void;
  /**
   * Read on open and while controls are visible so unresolved writes can recover. Calls coalesce
   * with an existing read and skip active writes, whose backend supplies its own readback.
   */
  refreshPermissions: () => void;

  /**
   * Paste text into the focused field of the device app. Keys typed after the call wait until the
   * text lands. Without `text`, the device pastes its own clipboard, as Command+V does. Rejects
   * unless `capabilities.clipboard` has `paste`. The client never reads the browser clipboard; the
   * caller passes its text.
   */
  pasteText: (text?: string) => Promise<void>;
  /**
   * Press Command+C on the device after all earlier input, and resolve to the text that the app
   * copied. Rejects when the app copies no new text, and unless `capabilities.clipboard` has
   * `copy`. The client never writes the browser clipboard.
   */
  copyText: () => Promise<string>;
  /**
   * Counts the clipboard actions that started. It changes when a Paste or Copy starts, also when
   * `clipboardPending` keeps its value, so the host page can tell a new action from the previous one.
   */
  clipboardActionId: number;
  /** The latest clipboard action, retained after completion for its error and warning. */
  clipboardAction: DeviceClipboardAction | null;
  /** The latest clipboard action while it is in flight, or null. */
  clipboardPending: DeviceClipboardAction | null;
  /**
   * Why the latest clipboard action failed, cleared when the next one starts. The client and
   * `DeviceScreen` do not show it, and `DeviceScreen` ignores the rejection of its Command+V paste.
   * The host page must show it.
   */
  clipboardError: string | null;
  /**
   * A key that can still be held on the device after the latest Paste or Copy, cleared when the
   * next one starts. A failed action can also set it. After a good action the text was moved, so
   * this is not an error. The client and `DeviceScreen` do not show it; the host page must show it.
   */
  clipboardWarning: string | null;

  /** Backend-supported viewer transport and codec choices; null hides stream controls. */
  streamCapabilities: DeviceStreamCapabilities | null;
  /** Runtime encoder settings, available when `capabilities.streamSettings` lists any keys. */
  streamSettings: DeviceStreamEncoderSettings | null;
  streamSettingsPending: boolean;
  /** Patch one or more runtime encoder values. */
  updateStreamSettings: (patch: Partial<DeviceStreamEncoderSettings>) => void;
  /** Active Android capture source; null when the backend does not expose source switching. */
  streamSource: DeviceStreamSourceStatus | null;
  /**
   * True from a capture-source request until the replacement stream is on
   * screen (or the request fails), so controls and frame change together.
   */
  streamSourcePending: boolean;
  /** Last capture-source write failure; cleared when another write begins. */
  streamSourceError: string | null;
  /** Stage and atomically activate another Android capture source. */
  setStreamSource: (source: DeviceStreamSource) => void;
  /** Restart the gRPC source with compressed PNG or shared-memory RGB delivery. */
  setGrpcImageMode: (mode: DeviceGrpcImageMode) => void;
  /** Restart gRPC capture with software or strictly hardware H.264 encoding. */
  setGrpcEncoder: (encoder: DeviceGrpcEncoder) => void;
  /** Restart gRPC streaming with scrcpy or emulator-gRPC input delivery. */
  setGrpcInputSource: (source: DeviceInputSource) => void;
  /** Live WebRTC stream telemetry; null for HTTP/WebSocket transports. */
  streamStats: DeviceStreamStats | null;
  /** Enable telemetry polling while a consumer is displaying WebRTC statistics. */
  setStreamStatsEnabled: (enabled: boolean) => void;
  /** Requested WebRTC codec for this viewer. */
  webRtcCodec: DeviceWebRtcCodec;
  setWebRtcCodec: (codec: DeviceWebRtcCodec) => void;

  /** Backend feature availability. Presentation uses this to omit unsupported UI. */
  capabilities: DeviceCapabilities;
  /**
   * The app currently in the foreground, or `null` while unknown. serve-sim
   * pushes changes over its `{base}/appstate` SSE (SpringBoard log driven,
   * bootstrapped with the current frontmost app); serve-emu polls
   * `GET /api/foreground` (dumpsys). Best-effort — stays `null` on a backend
   * that can't report it (e.g. a bare serve-sim helper with no middleware).
   */
  foregroundApp: ForegroundApp | null;

  /** Element kind {@link DeviceScreen} should render for this client. */
  videoKind: VideoSurfaceKind;
  /**
   * Ref callback for the paint target. The hook owns the element: `canvas`
   * receives decoded H.264 frames, `img` points at MJPEG, and `video` receives
   * a WebRTC MediaStream.
   */
  attachVideo: (el: HTMLCanvasElement | HTMLImageElement | HTMLVideoElement | null) => void;

  /** Forward a normalized touch/drag to the device. */
  sendTouch: (sample: TouchSample) => void;
  /** Forward a two-finger pinch/pan. Absent only on the no-op client. */
  sendMultiTouch?: (sample: MultiTouchSample) => void;
  /** Discard queued input after its browser interaction loses ownership. */
  cancelInput?: () => void;
  /**
   * Forward a physical browser-keyboard event to the device. Returns true when
   * the event was accepted, allowing {@link DeviceScreen} to suppress the
   * corresponding browser action while the streamed device has focus.
   */
  sendKey: (input: KeyboardInput) => boolean;
  /**
   * Type pre-mapped HID key events — e.g. what {@link KeyboardCapture} derives
   * from phone-keyboard text — paced so iOS doesn't coalesce a burst into lost
   * keystrokes. Present only on backends with a HID key channel (serve-sim).
   */
  sendKeyEvents?: (events: ReadonlyArray<HidKeyEvent>) => void;
  /**
   * Forward a scroll-wheel / trackpad pan as a native scroll, so the device
   * pans content exactly as it would for a physical wheel (no synthesized
   * drag). Present only on backends that support it (serve-sim).
   */
  sendScroll?: (sample: ScrollSample) => void;
  /** Press a hardware button. */
  pressButton: (button: HardwareButton) => void;
  /**
   * Reload the running React Native/Expo bundle. serve-sim injects ⌘R over the
   * helper's key channel; serve-emu injects a hardware "R" keypress over scrcpy.
   * A no-op if nothing is connected; harmless if the foreground app isn't RN.
   */
  reload: () => void;
  /**
   * Rotate the device to the next pose in `DEVICE_ORIENTATIONS` order, or clockwise on an
   * iPhone Duo, as Xcode's Device Hub turns it. serve-sim sends it
   * over the helper's orientation channel; serve-emu locks it via `POST /api/orientation`,
   * like {@link setOrientation}. A serve-emu server that does not report its pose gets the
   * opposite of the frame's portrait or landscape aspect. A no-op if nothing is connected.
   */
  rotate: () => void;
  /**
   * The pose the device is turned to: the last choice from {@link setOrientation} while it is
   * pending and until the backend reports again, then the backend's report. Null when the
   * backend reports no pose, also after a {@link rotate}; `capabilities.orientation` is then
   * `false`. Unlike `screen.orientation`, it can lead the video frames.
   */
  orientation: DeviceOrientation | null;
  /**
   * True while the backend has not answered a {@link setOrientation} choice: serve-sim has not
   * sent it yet, or serve-emu has not answered its `POST /api/orientation`.
   */
  orientationPending: boolean;
  /** Last failed orientation change, cleared when the next one starts. */
  orientationError: string | null;
  /**
   * Why {@link rotate} and {@link setOrientation} cannot turn the device now, or null when they
   * can. Disable orientation controls while it is set. Android reports
   * `"recording-status-unknown"` or `"recording"` while {@link recordingLock} is set, and those
   * calls are dropped silently. iOS reports `"input-unavailable"` while the helper input socket
   * cannot take input, and those calls still try and can fail with an `orientationError`. See
   * {@link DeviceOrientationUnavailableReason} for each reason.
   */
  // @ref LLP 0013#orientation — iOS sends the pose over the input socket, Android over HTTP
  orientationUnavailable: DeviceOrientationUnavailableReason | null;
  /**
   * Turn the device to one orientation, and show it in {@link orientation} at once.
   * serve-sim sends it over the helper's orientation channel, and a later {@link rotate}
   * continues the cycle from it; serve-emu locks the matching user rotation via
   * `POST /api/orientation`, one request at a time, so the last choice wins and only its
   * answer or failure is shown. Ignores values missing from `capabilities.orientation`. A
   * foreground app that does not support the orientation can keep its layout.
   */
  setOrientation: (orientation: DeviceOrientation) => void;
  /**
   * Capture a still image through the backend screenshot endpoint. Omitted options
   * preserve native-resolution PNG. Resize/JPEG options require backend support;
   * older servers may ignore them. Inspect `blob.type` for the returned format.
   * Returns null if capture fails or nothing is connected.
   */
  screenshot: (options?: ScreenshotOptions) => Promise<ScreenshotCapture | null>;

  /**
   * Current device system appearance (dark/light), or `null` while unknown or on
   * a backend that can't report it (e.g. a bare serve-sim helper with no
   * middleware). Read once the connection resolves; updated by {@link setAppearance}.
   */
  appearance: DeviceAppearance | null;
  /**
   * Set the device's system appearance. serve-sim runs `simctl ui <udid>
   * appearance <mode>` (over the middleware exec-ws); serve-emu posts `uimode
   * night yes|no`. No-op on a backend that can't set it.
   */
  setAppearance: (mode: DeviceAppearance) => void;

  /**
   * Whether a hardware keyboard is connected to the guest, or null while
   * unknown. Android reports this alongside the on-screen keyboard setting.
   * iOS disconnects the hardware keyboard when it admits the input socket.
   */
  hardwareKeyboardConnected: boolean | null;
  /**
   * Connect or disconnect the Mac keyboard from the iOS guest (serve-sim's
   * `hardware-keyboard` simulator setting, over the middleware exec channel).
   */
  setHardwareKeyboardConnected: (connected: boolean) => void;
  /** Toggle the iOS on-screen software keyboard without changing the hardware connection. */
  toggleSoftwareKeyboard: () => void;
}

/** A platform implementation of the connection half of the interface. */
export type DeviceClientHook = (options: DeviceConnectionOptions) => DeviceClient;

/**
 * The client fields read by DeviceScreen, including the fold for its
 * Option+Shift pose shortcuts. Full DeviceClient values remain valid inputs.
 */
export type DeviceScreenClient = Pick<
  DeviceClient,
  | "playback"
  | "videoKind"
  | "attachVideo"
  | "sendTouch"
  | "sendMultiTouch"
  | "cancelInput"
  | "sendScroll"
  | "sendKey"
  | "fold"
  | "pasteText"
  | "capabilities"
  | "screen"
  | "status"
  | "error"
  | "framePresented"
  | "inputError"
>;

/** Props for the shared {@link DeviceScreen} component rendered inside PhoneFrame. */
export interface DeviceScreenProps {
  /** Keep a mobile viewer’s capture input focused while touching the stream. */
  preserveKeyboardFocus?: boolean;
  client: DeviceClient;
  /** Host-owned browser clipboard Copy. Without it, Command+C stays native keys. */
  onCopy?: () => Promise<void>;
  /** Last active Argent gesture for the streamed device; removed after its idle timeout. */
  agentInteraction?: AgentInteraction | null;
  /** Corner radius for the video surface (matches the PhoneFrame placeholder). */
  borderRadius?: CSSProperties["borderRadius"];
  /** Apply the iOS `corner-shape: squircle`. */
  squircle?: boolean;
}

/** The built-in screen also accepts the inputs returned by useDeviceScreenClient. */
export interface DeviceScreenInputProps extends Omit<DeviceScreenProps, "client"> {
  client: DeviceScreenClient;
}
