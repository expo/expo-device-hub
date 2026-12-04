import { describe, expect, test } from "bun:test";
import {
  parseAccessibilitySnapshot,
  parseAccessibilityTapResponse,
  parseApiInfoResponse,
  parseApiResult,
  parseApiSuccess,
  parseAppActionResponse,
  parseAppIconResponse,
  parseAppPermissionsResponse,
  parseAvdStartResponse,
  parseAvdStopResponse,
  parseDeviceListResponse,
  parseDeviceSelectionResponse,
  parseEmptyResponse,
  parseFileImportResponse,
  parseFoldResponse,
  parseFontScaleResponse,
  parseForegroundResponse,
  parseHealthResponse,
  parseLocationResponse,
  parseLocationUpdateResponse,
  parseLogcatEvent,
  parseLogcatEventJson,
  parseMicrophoneStatusResponse,
  parseNetworkResponse,
  parseNightModeResponse,
  parseOrientationResponse,
  parseRouteMutationResponse,
  parseRoutePlaybackSnapshot,
  parseScreenshotBase64Response,
  parseSessionMutationResponse,
  parseSessionSnapshot,
  parseSoftwareKeyboardResponse,
  parseStreamEncoderSettingsResponse,
  type MicrophoneSourceStatus,
  type RoutePlaybackSnapshot,
  type SessionSnapshot,
} from "../src/shared/api-contracts.ts";

const timestamp = "2026-07-12T10:00:00.000Z";

const grpcCaptureDiagnostics = {
  encoderName: "h264_videotoolbox",
  imageMode: "mmap" as const,
  rawGrpcMessagesReceived: 120,
  rawGrpcMessagesEmitted: 100,
  rawGrpcMessagesCoalesced: 20,
  usableImages: 98,
  sourceTimestampFps: 59.9,
  rawMessageReceiveFps: 60,
  usableImageFps: 58.8,
  freshEncoderWriteFps: 58.2,
  sequenceGaps: 22,
  imagePayloadBytes: 2_211_840,
  transportBytes: 216_760_320,
  grpcMessageBytesReceived: 4_800,
  mmapFileBytesRead: 433_520_640,
  mmapReadRetries: 0,
  mmapTornFramesDropped: 0,
  sourceTimestampIntervalMs: {
    windowSamples: 97,
    latest: 16.7,
    p50: 16.6,
    p95: 20.1,
    max: 25,
  },
  rawMessageReceiveIntervalMs: null,
  productionToReceiveLatencyMs: null,
  productionToUsableLatencyMs: null,
  protobufDecodeTimeMs: null,
  sharedReadCopyTimeMs: {
    windowSamples: 98,
    latest: 1,
    p50: 0.9,
    p95: 1.4,
    max: 2.5,
  },
  freshEncoderWriteAttempts: 96,
  repeatEncoderWriteAttempts: 2,
  acceptedEncoderWrites: 95,
  encoderBackpressureRejections: 3,
};

const appliedLocation = {
  latitude: 51.5072,
  longitude: -0.1276,
  altitude: 35,
  satellites: 7,
  velocity: 2.5,
  appliedAt: timestamp,
};

const routeSnapshot: RoutePlaybackSnapshot = {
  status: "paused",
  waypointCount: 2,
  totalMeters: 125.5,
  progressMeters: 25.5,
  speedKph: 30,
  multiplier: 2,
  intervalMs: 500,
  loop: true,
  startedAt: timestamp,
  updatedAt: timestamp,
  pausedAt: timestamp,
  completedAt: null,
  lastError: null,
  currentLocation: appliedLocation,
};

const accessibilityNode = {
  id: "node-1",
  text: "Continue",
  contentDescription: "Continue to checkout",
  resourceId: "com.example:id/continue",
  className: "android.widget.Button",
  packageName: "com.example",
  clickable: true,
  enabled: true,
  bounds: { left: 10, top: 20, right: 210, bottom: 80 },
};

const sessionSnapshot: SessionSnapshot = {
  events: [
    {
      id: 1,
      at: timestamp,
      delayMs: 0,
      source: "rest",
      kind: "gesture",
      gesture: { type: "tap", x: 0.25, y: 0.75 },
    },
    {
      id: 2,
      at: timestamp,
      delayMs: 500,
      source: "route",
      kind: "location",
      location: {
        latitude: 51.5,
        longitude: -0.12,
        altitude: 10,
        satellites: 5,
        velocity: 1,
      },
    },
  ],
  recording: true,
  replaying: false,
  replayStartedAt: timestamp,
  replayCompletedAt: null,
  lastError: null,
};

describe("complete API success contracts", () => {
  test("parses discovery and device mutation payloads", () => {
    expect(
      parseApiInfoResponse({
        generation: 3,
        serial: "emulator-5554",
        device: "Pixel 8",
        encoderName: "h264_videotoolbox",
        codec: "h264",
        size: { width: 1080, height: 1920 },
        status: "streaming",
        clients: 2,
        stream: { transport: "websocket" },
        viewerTransports: {
          default: "websocket",
          available: ["websocket", "webrtc"],
          webrtc: {
            transport: "webrtc",
            codec: "h264",
            iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
            iceTransportPolicy: "all",
          },
        },
      }),
    ).toEqual({
      generation: 3,
      serial: "emulator-5554",
      device: "Pixel 8",
      encoderName: "h264_videotoolbox",
      codec: "h264",
      size: { width: 1080, height: 1920 },
      status: "streaming",
      clients: 2,
      stream: { transport: "websocket" },
      viewerTransports: {
        default: "websocket",
        available: ["websocket", "webrtc"],
        webrtc: {
          transport: "webrtc",
          codec: "h264",
          iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
          iceTransportPolicy: "all",
        },
      },
    });
    expect(
      parseDeviceListResponse({
        ok: true,
        currentSerial: "emulator-5554",
        devices: [
          { serial: "emulator-5554", state: "device", current: true },
          { serial: "offline-device", state: "offline", current: false },
        ],
      }).devices,
    ).toHaveLength(2);
    expect(
      parseDeviceSelectionResponse({
        ok: true,
        serial: "emulator-5554",
        device: "Pixel 8",
      }),
    ).toEqual({ ok: true, serial: "emulator-5554", device: "Pixel 8" });
    expect(
      parseAvdStartResponse({
        ok: true,
        serial: "emulator-5556",
        avd: "Pixel_9",
        device: "Pixel 9",
      }),
    ).toEqual({
      ok: true,
      serial: "emulator-5556",
      avd: "Pixel_9",
      device: "Pixel 9",
    });
    expect(parseAvdStartResponse({ ok: true, serial: "emulator-5556", avd: "Pixel_9" })).toEqual({
      ok: true,
      serial: "emulator-5556",
      avd: "Pixel_9",
    });
    expect(parseAvdStopResponse({ ok: true, serial: "emulator-5556" })).toEqual({
      ok: true,
      serial: "emulator-5556",
    });
  });

  test("parses stream encoder settings payloads", () => {
    expect(
      parseStreamEncoderSettingsResponse({
        ok: true,
        maxDimension: 1280,
        h264Bitrate: 8_000_000,
        h264Fps: 60,
      }),
    ).toEqual({
      ok: true,
      maxDimension: 1280,
      h264Bitrate: 8_000_000,
      h264Fps: 60,
    });
    expect(() =>
      parseStreamEncoderSettingsResponse({
        maxDimension: 1280,
        h264Bitrate: 8_000_000,
        h264Fps: 60,
      }),
    ).toThrow("response.ok must be true");
  });

  test("parses orientation, appearance, and network status payloads", () => {
    expect(
      parseFoldResponse({
        ok: true,
        fold: {
          supported: true,
          posture: "half_opened",
          hingeAngle: 90,
          hingeRange: { min: 0, max: 180 },
        },
      }).fold,
    ).toEqual({
      supported: true,
      posture: "half_opened",
      hingeAngle: 90,
      hingeRange: { min: 0, max: 180 },
    });
    expect(
      parseFoldResponse({
        ok: true,
        fold: { supported: false, posture: null, hingeAngle: null, hingeRange: null },
      }).fold.hingeRange,
    ).toBeNull();
    expect(() =>
      parseFoldResponse({
        ok: true,
        fold: { supported: true, posture: "sideways", hingeAngle: 90, hingeRange: null },
      }),
    ).toThrow();
    expect(() =>
      parseFoldResponse({
        ok: true,
        fold: {
          supported: true,
          posture: "opened",
          hingeAngle: 180,
          hingeRange: { min: "0", max: 180 },
        },
      }),
    ).toThrow("fold.hingeRange.min");
    expect(
      parseOrientationResponse({
        ok: true,
        orientation: {
          mode: "lock",
          rotation: 1,
          orientation: "landscape",
          raw: "1",
        },
      }).orientation,
    ).toMatchObject({ mode: "lock", rotation: 1, orientation: "landscape" });
    expect(
      parseOrientationResponse({
        ok: true,
        orientation: {
          mode: "lock",
          rotation: 3,
          orientation: "landscape",
          pose: "landscape_left",
          raw: "lock 3",
        },
      }).orientation.pose,
    ).toBe("landscape_left");
    expect(
      parseOrientationResponse({
        ok: true,
        orientation: { mode: "free", rotation: null, orientation: "auto", pose: null, raw: "free" },
      }).orientation.pose,
    ).toBeNull();
    expect(() =>
      parseOrientationResponse({
        ok: true,
        orientation: {
          mode: "lock",
          rotation: 1,
          orientation: "landscape",
          pose: "sideways",
          raw: "",
        },
      }),
    ).toThrow("orientation.pose is invalid");
    expect(
      parseOrientationResponse({
        ok: true,
        orientation: {
          mode: "unknown",
          rotation: null,
          orientation: "unknown",
          raw: "",
        },
      }).orientation.rotation,
    ).toBeNull();
    expect(
      parseNightModeResponse({
        ok: true,
        nightMode: { mode: "dark", raw: "yes" },
      }).nightMode,
    ).toEqual({ mode: "dark", raw: "yes" });
    expect(
      parseFontScaleResponse({
        ok: true,
        fontScale: { scale: 1.15, raw: "1.15" },
      }).fontScale.scale,
    ).toBe(1.15);
    expect(
      parseSoftwareKeyboardResponse({
        ok: true,
        softwareKeyboard: { enabled: true, raw: "1", hardwareKeyboard: false },
      }).softwareKeyboard,
    ).toEqual({ enabled: true, raw: "1", hardwareKeyboard: false });
    expect(() =>
      parseSoftwareKeyboardResponse({
        ok: true,
        softwareKeyboard: { enabled: "1", raw: "1", hardwareKeyboard: false },
      }),
    ).toThrow("softwareKeyboard.enabled");
    expect(() =>
      parseSoftwareKeyboardResponse({
        ok: true,
        softwareKeyboard: { enabled: true, raw: "1" },
      }),
    ).toThrow("softwareKeyboard.hardwareKeyboard");
    expect(
      parseNetworkResponse({
        ok: true,
        network: {
          enabled: null,
          wifi: "enabled",
          mobileData: "unknown",
          raw: { wifi: "1", mobileData: "null" },
        },
      }).network,
    ).toEqual({
      enabled: null,
      wifi: "enabled",
      mobileData: "unknown",
      raw: { wifi: "1", mobileData: "null" },
    });
  });

  test("parses foreground and accessibility inspection payloads", () => {
    expect(
      parseForegroundResponse({
        ok: true,
        app: {
          packageName: "com.example",
          activity: "com.example.MainActivity",
          pid: 1234,
          label: "Example",
          versionName: "1.2.3",
          versionCode: "42",
          minSdk: 23,
          debuggable: false,
        },
      }).app,
    ).toMatchObject({ packageName: "com.example", pid: 1234, debuggable: false });
    expect(
      parseForegroundResponse({
        ok: true,
        app: {
          packageName: null,
          activity: null,
          pid: null,
          label: null,
          versionName: null,
          versionCode: null,
          minSdk: null,
          debuggable: null,
        },
      }).app.packageName,
    ).toBeNull();

    const snapshot = parseAccessibilitySnapshot({
      ok: true,
      capturedAt: timestamp,
      screen: { width: 1080, height: 2400 },
      nodes: [accessibilityNode],
    });
    expect(snapshot.nodes[0]).toEqual(accessibilityNode);
    expect(snapshot.screen).toEqual({ width: 1080, height: 2400 });
    expect(() =>
      parseAccessibilitySnapshot({ ok: true, capturedAt: timestamp, nodes: [] }),
    ).toThrow("accessibility snapshot.screen must be an object");
    expect(
      parseAccessibilityTapResponse({
        ok: true,
        capturedAt: timestamp,
        node: accessibilityNode,
      }).node.resourceId,
    ).toBe(accessibilityNode.resourceId);
  });

  test("parses complete location and route payloads", () => {
    expect(
      parseLocationResponse({
        serial: "emulator-5554",
        emulator: true,
        location: null,
      }).location,
    ).toBeNull();
    expect(
      parseLocationResponse({
        serial: "emulator-5554",
        emulator: true,
        location: appliedLocation,
      }).location,
    ).toEqual(appliedLocation);
    expect(parseLocationUpdateResponse({ ok: true, location: appliedLocation }).location).toEqual(
      appliedLocation,
    );
    expect(parseRoutePlaybackSnapshot(routeSnapshot)).toEqual(routeSnapshot);
    expect(parseRouteMutationResponse({ ok: true, route: routeSnapshot }).route).toEqual(
      routeSnapshot,
    );
  });

  test("parses every microphone source variant", () => {
    const base = { serial: "emulator-5554", supported: true, stream: "streaming", lastError: null };
    const sources: MicrophoneSourceStatus[] = [
      { kind: "silence" },
      {
        kind: "audio",
        label: "tone",
        loop: false,
        positionMs: 100,
        durationMs: 100,
        finished: true,
      },
      { kind: "stream", label: "live", sampleRate: 48_000, bufferedMs: 40, droppedMs: 0 },
    ];
    for (const source of sources) {
      expect(
        parseMicrophoneStatusResponse({ ok: true, microphone: { ...base, source } }).microphone
          .source,
      ).toEqual(source);
    }
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      expect(
        parseApiSuccess("/api/microphone/audio", method, {
          ok: true,
          microphone: { ...base, source: sources[1] },
        }).microphone.source,
      ).toEqual(sources[1]!);
    }
    expect(
      parseApiSuccess("/api/microphone/replay", "POST", {
        ok: true,
        microphone: { ...base, source: sources[2] },
      }).microphone.source,
    ).toEqual(sources[2]!);

    expect(() =>
      parseMicrophoneStatusResponse({
        ok: true,
        microphone: { ...base, source: { ...sources[1], finished: "yes" } },
      }),
    ).toThrow("microphone.source.finished must be a boolean");
    expect(() =>
      parseMicrophoneStatusResponse({
        ok: true,
        microphone: { ...base, source: { ...sources[2], sampleRate: "48000" } },
      }),
    ).toThrow("microphone.source.sampleRate must be a finite number");
    expect(() =>
      parseMicrophoneStatusResponse({
        ok: true,
        microphone: { ...base, source: { kind: "radio" } },
      }),
    ).toThrow("microphone.source.kind is invalid");
  });

  test("parses both recorded event variants and session mutations", () => {
    const parsed = parseSessionSnapshot(sessionSnapshot);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({ kind: "gesture", gesture: { type: "tap" } });
    expect(parsed.events[1]).toEqual(sessionSnapshot.events[1]);
    expect(parseSessionMutationResponse({ ok: true, session: sessionSnapshot }).session).toEqual(
      parsed,
    );
  });

  test("parses simple action, import, screenshot, and logcat payloads", () => {
    expect(parseEmptyResponse({ ok: true })).toEqual({ ok: true });
    expect(parseAppActionResponse({ ok: true, output: "started" })).toEqual({
      ok: true,
      output: "started",
    });
    expect(
      parseAppPermissionsResponse({
        ok: true,
        packageName: "com.example",
        permissions: [
          { name: "android.permission.CAMERA", granted: false, flags: ["USER_SET"] },
          { name: "android.permission.POST_NOTIFICATIONS", granted: true, flags: [] },
        ],
      }),
    ).toEqual({
      ok: true,
      packageName: "com.example",
      permissions: [
        { name: "android.permission.CAMERA", granted: false, flags: ["USER_SET"] },
        { name: "android.permission.POST_NOTIFICATIONS", granted: true, flags: [] },
      ],
    });
    expect(
      parseFileImportResponse({
        ok: true,
        output: "pushed",
        path: "/sdcard/Download/photo.png",
        kind: "image",
      }),
    ).toMatchObject({ kind: "image", output: "pushed" });
    expect(
      parseScreenshotBase64Response({
        ok: true,
        mimeType: "image/png",
        data: "iVBORw==",
        artifact: { status: "saved" },
      }),
    ).toEqual({ ok: true, mimeType: "image/png", data: "iVBORw==", artifact: { status: "saved" } });
    expect(
      parseScreenshotBase64Response({ ok: true, mimeType: "image/png", data: "iVBORw==" }),
    ).toEqual({
      ok: true,
      mimeType: "image/png",
      data: "iVBORw==",
    });
    expect(
      parseScreenshotBase64Response({
        ok: true,
        mimeType: "image/png",
        data: "iVBORw==",
        artifact: { status: "failed", error: "EACCES" },
      }).artifact,
    ).toEqual({ status: "failed", error: "EACCES" });
    for (const mimeType of ["image/png", "image/webp", "image/jpeg", "image/gif"] as const) {
      expect(
        parseAppIconResponse({
          ok: true,
          packageName: "com.android.settings",
          icon: { mimeType, data: "aWNvbg==" },
          label: "Settings",
        }),
      ).toEqual({
        ok: true,
        packageName: "com.android.settings",
        icon: { mimeType, data: "aWNvbg==" },
        label: "Settings",
      });
    }
    expect(
      parseAppIconResponse({ ok: true, packageName: "com.example.app", icon: null, label: null }),
    ).toEqual({
      ok: true,
      packageName: "com.example.app",
      icon: null,
      label: null,
    });

    expect(
      parseLogcatEvent("ready", {
        serial: "emulator-5554",
        package: null,
        pids: ["10", "11"],
        search: null,
      }),
    ).toMatchObject({ serial: "emulator-5554", pids: ["10", "11"] });
    expect(parseLogcatEvent("error", { line: "denied", at: timestamp })).toEqual({
      line: "denied",
      at: timestamp,
    });
    expect(parseLogcatEvent("close", { code: null, signal: "SIGTERM" })).toEqual({
      code: null,
      signal: "SIGTERM",
    });
    expect(parseLogcatEvent("close", { code: 0, signal: null })).toEqual({
      code: 0,
      signal: null,
    });
    expect(() => parseLogcatEventJson("log", "not-json")).toThrow("valid JSON");
  });
});

describe("generic and detailed API contracts", () => {
  test("routes success and failure envelopes through parseApiResult", () => {
    const parseValue = (value: unknown) => {
      const root = value as { ok: true; value: number };
      return { ok: true as const, value: root.value };
    };
    expect(parseApiResult({ ok: true, value: 4 }, parseValue)).toEqual({
      ok: true,
      value: 4,
    });
    expect(
      parseApiResult({ ok: false, error: { code: "conflict", message: "busy" } }, parseValue),
    ).toEqual({ ok: false, error: { code: "conflict", message: "busy" } });
  });

  test("parses health diagnostics including frame stats, clients, and error metadata", () => {
    const health = parseHealthResponse({
      ok: true,
      status: "streaming",
      serial: "emulator-5554",
      device: "Pixel 8",
      streamMode: "grpc-screenshot",
      grpcImageMode: "mmap",
      encoderName: "h264_videotoolbox",
      grpcCapture: grpcCaptureDiagnostics,
      codec: "h264",
      size: { width: 1080, height: 1920 },
      clients: 1,
      frames: 120,
      sourceFps: 60,
      frameStats: {
        windowFrames: 60,
        intervalMs: { p50: 16.6, p95: 20.1, max: 25.2 },
        avgKeyFrameBytes: 50_000,
        avgDeltaFrameBytes: 4_000,
        keyFramesInWindow: 2,
      },
      configPackets: 2,
      droppedFrames: 3,
      backpressureEvents: 1,
      videoResetRequests: 1,
      lastVideoResetAt: timestamp,
      lastVideoResetReason: "backpressure",
      location: appliedLocation,
      route: routeSnapshot,
      session: sessionSnapshot,
      clientsDetail: [
        {
          id: 7,
          frameMeta: true,
          sentFrames: 100,
          droppedFrames: 3,
          backpressureEvents: 1,
          bufferedBytes: 1024,
          awaitingKeyFrame: false,
        },
      ],
      startedAt: timestamp,
      stoppedAt: null,
      lastFrameAt: timestamp,
      lastError: "temporary",
      lastErrorCode: "socket",
      lastErrorMeta: { attempt: 2, phase: "connect" },
      sessionGeneration: 3,
      encoderSettings: {
        maxDimension: 1280,
        h264Bitrate: 8_000_000,
        h264Fps: 60,
      },
    });

    expect(health.frameStats?.intervalMs?.p95).toBe(20.1);
    expect(health.grpcImageMode).toBe("mmap");
    expect(health.encoderName).toBe("h264_videotoolbox");
    expect(health.grpcCapture).toEqual(grpcCaptureDiagnostics);
    expect(health.frameStats?.avgKeyFrameBytes).toBe(50_000);
    expect(health.clientsDetail[0]).toMatchObject({ id: 7, frameMeta: true });
    expect(health.lastErrorMeta).toEqual({ attempt: 2, phase: "connect" });
    expect(health.sessionGeneration).toBe(3);
    expect(health.encoderSettings).toEqual({
      maxDimension: 1280,
      h264Bitrate: 8_000_000,
      h264Fps: 60,
    });
  });

  test("supports binary screenshots and rejects streaming JSON through the registry", () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
    expect(parseApiSuccess("/api/screenshot", "POST", png)).toBe(png);
    expect(() => parseApiSuccess("/api/logcat", "GET", {})).toThrow(
      "streaming responses are not JSON API payloads",
    );
  });
});

describe("orientation in API info and health", () => {
  const info = {
    generation: 0,
    serial: "emulator-5554",
    device: "Pixel 8",
    codec: "h264",
    size: { width: 1080, height: 2400 },
    status: "streaming",
    clients: 0,
    stream: { transport: "websocket" },
  };

  test("keeps a reported pose and null, and leaves it out for older servers", () => {
    expect(parseApiInfoResponse({ ...info, pose: "landscape_left" }).pose).toBe("landscape_left");
    expect(parseApiInfoResponse({ ...info, pose: null }).pose).toBeNull();
    expect("pose" in parseApiInfoResponse(info)).toBe(false);
    expect(() => parseApiInfoResponse({ ...info, pose: "landscape" })).toThrow(
      "API info response.pose is invalid",
    );
  });
});

describe("API parser rejection boundaries", () => {
  test("rejects invalid primitives, dimensions, discriminants, and nested collections", () => {
    expect(() => parseApiInfoResponse([])).toThrow("must be an object");
    expect(() =>
      parseApiInfoResponse({
        generation: 0,
        serial: "a",
        device: "d",
        codec: "h264",
        size: { width: 0, height: 1 },
        status: "streaming",
        clients: 0,
        stream: { transport: "websocket" },
      }),
    ).toThrow("dimensions must be positive");
    expect(() =>
      parseApiInfoResponse({
        generation: 0,
        serial: "a",
        device: "d",
        codec: "av1",
        size: { width: 1, height: 1 },
        status: "streaming",
        clients: 0,
        stream: { transport: "webrtc", codec: "h264", iceServers: [], iceTransportPolicy: "all" },
        viewerTransports: {
          default: "webrtc",
          available: ["websocket"],
          webrtc: null,
        },
      }),
    ).toThrow("default must be available");
    expect(() => parseDeviceListResponse({ ok: true, devices: {} })).toThrow("must be an array");
    expect(() => parseAccessibilitySnapshot({ ok: true, nodes: {} })).toThrow("must be an array");
    expect(() =>
      parseAppPermissionsResponse({
        ok: true,
        packageName: "com.example",
        permissions: [{ name: "android.permission.CAMERA", granted: "false", flags: [] }],
      }),
    ).toThrow("permissions[0].granted must be a boolean");
    expect(() =>
      parseAppPermissionsResponse({ ok: true, packageName: "com.example", permissions: {} }),
    ).toThrow("permissions must be an array");
    expect(() =>
      parseSessionSnapshot({
        ...sessionSnapshot,
        events: [{ ...sessionSnapshot.events[0], kind: "unknown" }],
      }),
    ).toThrow("kind is invalid");
    expect(() =>
      parseFileImportResponse({ ok: true, output: "x", path: "/x", kind: "apk" }),
    ).toThrow("kind is invalid");
    expect(() =>
      parseScreenshotBase64Response({ ok: true, mimeType: "image/jpeg", data: "x" }),
    ).toThrow("must be image/png");
    expect(() =>
      parseScreenshotBase64Response({
        ok: true,
        mimeType: "image/png",
        data: "x",
        artifact: { status: "failed" },
      }),
    ).toThrow("artifact.error must be a string");
    expect(() => parseAppIconResponse({ ok: false, error: "no such package" })).toThrow(
      "app icon response.ok must be true",
    );
    expect(() =>
      parseAppIconResponse({ ok: true, packageName: "com.example.app", icon: {} }),
    ).toThrow("app icon.mimeType is invalid");
    expect(() =>
      parseAppIconResponse({
        ok: true,
        packageName: "com.example.app",
        icon: { mimeType: "image/svg+xml", data: "PHN2Zz4=" },
      }),
    ).toThrow("app icon.mimeType is invalid");
    expect(() =>
      parseAppIconResponse({
        ok: true,
        packageName: "com.example.app",
        icon: { mimeType: "image/png", data: 7 },
      }),
    ).toThrow("app icon.data must be a string");
    expect(() => parseAppIconResponse({ ok: true, icon: null })).toThrow(
      "app icon response.packageName must be a string",
    );
    expect(() =>
      parseAppIconResponse({ ok: true, packageName: "com.example.app", icon: null, label: 7 }),
    ).toThrow("app icon response.label must be a string");
    expect(
      parseAppIconResponse({ ok: true, packageName: "com.example.app", icon: null }).label,
    ).toBeNull();
  });
});
