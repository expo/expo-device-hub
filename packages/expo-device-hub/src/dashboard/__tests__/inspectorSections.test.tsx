import { describe, expect, test } from "bun:test";
import { type DeviceClient, type DevicePlatform } from "@expo/hub-client";
import {
  type Device,
  NO_DEVICE_SHAPE_DESCRIPTION,
  NO_HARDWARE_KEYBOARD_DESCRIPTION,
  ONSCREEN_KEYBOARD_DESCRIPTION,
} from "@expo/hub-components";
import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ClipboardSection } from "../../../../@expo/hub-components/src/dashboard/ClipboardSection";
import { LocationSection } from "../../../../@expo/hub-components/src/dashboard/LocationSection";
import { InspectorSections } from "../../../../@expo/hub-components/src/dashboard/InspectorSections";
import { DeviceOptionsSection } from "../../../../@expo/hub-components/src/dashboard/DeviceOptionsSection";
import { PermissionsSection } from "../../../../@expo/hub-components/src/dashboard/PermissionsSection";
import { StreamOptionsSection } from "../../../../@expo/hub-components/src/dashboard/StreamOptionsSection";
import { StreamStatistics } from "../../../../@expo/hub-components/src/dashboard/StreamStatistics";

function inspectorClient(platform: DevicePlatform): DeviceClient {
  const ios = platform === "ios";
  return {
    platform,
    status: "streaming",
    error: null,
    framePresented: true,
    inputError: null,
    screenRecording: null,
    recordingLock: null,
    recordingControlsLocked: false,
    screen: { width: 390, height: 844 },
    fold: null,
    displays: null,
    deviceModelUrl: null,
    displayCorners: null,
    fps: 60,
    devices: [],
    logs: [],
    logsEnabled: false,
    attachLogs: () => {},
    detachLogs: () => {},
    clearLogs: () => {},
    events: [],
    eventsEnabled: false,
    attachEvents: () => {},
    detachEvents: () => {},
    clearEvents: () => {},
    activity: { hostCores: ios ? 8 : 4, samples: [], errored: false, stale: false },
    activityStatus: "ready",
    deviceSettings: ios
      ? {
          appearance: "light",
          "liquid-glass": "clear",
          "color-filter": "none",
          "text-size": "large",
          "reduce-motion": "off",
          "increase-contrast": "off",
          "show-borders": "off",
          "reduce-transparency": "off",
          voiceover: "off",
        }
      : { appearance: "light", network: "on", "text-size": "medium" },
    deviceSettingsStatus: "ready",
    deviceSettingsPending: new Set(),
    setDeviceSetting: () => {},
    displayWidthDp: null,
    camera: null,
    cameraPending: new Set(),
    cameraError: null,
    setCameraImage: () => {},
    clearCameraImage: () => {},
    microphone: null,
    microphonePending: false,
    microphoneError: null,
    browserMicrophoneState: "idle",
    setMicrophoneAudio: () => {},
    setMicrophoneLoop: () => {},
    replayMicrophoneAudio: () => {},
    clearMicrophoneAudio: () => {},
    startBrowserMicrophone: () => {},
    stopBrowserMicrophone: () => {},
    accessibility: null,
    accessibilityPending: false,
    accessibilityError: null,
    refreshAccessibility: () => {},
    location: null,
    locationPending: false,
    locationError: null,
    setLocation: () => {},
    clearLocation: () => {},
    permissions: null,
    permissionsPending: new Set(),
    permissionsError: null,
    setPermission: () => {},
    resetPermissions: () => {},
    refreshPermissions: () => {},
    pasteText: async () => {},
    copyText: async () => "",
    clipboardActionId: 0,
    clipboardAction: null,
    clipboardPending: null,
    clipboardError: null,
    clipboardWarning: null,
    streamCapabilities: ios
      ? {
          modeAvailability: { mjpeg: true, h264: true, webrtc: true },
          httpCodecs: ["auto", "h264", "mjpeg"],
          webRtcCodecs: ["h264", "vp9", "vp8"],
        }
      : {
          modeAvailability: { mjpeg: false, h264: true, webrtc: true },
          httpCodecs: ["h264"],
          webRtcCodecs: ["h264"],
        },
    streamSettings: {
      mjpegFps: 60,
      mjpegQuality: 0.7,
      maxDimension: 0,
      h264Bitrate: 6_000_000,
      h264Fps: 60,
    },
    streamSettingsPending: false,
    updateStreamSettings: () => {},
    streamSource: ios
      ? null
      : {
          mode: "scrcpy",
          grpcImageMode: "png",
          encoder: "software",
          encoderName: "libx264",
          availableEncoders: ["software", "hardware"],
          inputSource: "scrcpy",
          availableInputSources: ["scrcpy"],
          availableModes: ["scrcpy", "grpc-screenshot"],
          sessionGeneration: 0,
        },
    streamSourcePending: false,
    streamSourceError: null,
    setStreamSource: () => {},
    setGrpcImageMode: () => {},
    setGrpcEncoder: () => {},
    setGrpcInputSource: () => {},
    streamStats: null,
    setStreamStatsEnabled: () => {},
    webRtcCodec: "h264",
    setWebRtcCodec: () => {},
    capabilities: {
      deviceSettings: true,
      activity: true,
      events: true,
      camera: false,
      microphone: false,
      accessibility: true,
      permissions: false,
      clipboard: false,
      orientation: false,
      streamSettings: ios
        ? {
            mjpegFps: true,
            mjpegQuality: true,
            maxDimension: true,
            h264Bitrate: true,
            h264Fps: true,
          }
        : { maxDimension: true, h264Fps: true, h264Bitrate: true },
      location: false,
      fold: false,
    },
    foregroundApp: null,
    videoKind: "img",
    attachVideo: () => {},
    sendTouch: () => {},
    sendKey: () => false,
    pressButton: () => {},
    reload: () => {},
    rotate: () => {},
    orientation: null,
    orientationPending: false,
    orientationError: null,
    orientationUnavailable: null,
    setOrientation: () => {},
    screenshot: async () => null,
    appearance: "light",
    setAppearance: () => {},
    hardwareKeyboardConnected: ios,
    setHardwareKeyboardConnected: () => {},
    toggleSoftwareKeyboard: () => {},
  };
}

test.each([
  { h264: true, httpCodec: undefined, expected: "H.264" },
  { h264: false, httpCodec: undefined, expected: "MJPEG" },
  { h264: true, httpCodec: "mjpeg" as const, expected: "MJPEG" },
  { h264: true, httpCodec: "auto" as const, expected: "Auto" },
])(
  "HTTP-only controls fall back from WebRTC with codec $expected (h264=$h264, httpCodec=$httpCodec)",
  ({ h264, httpCodec, expected }) => {
    const client = {
      ...inspectorClient("ios"),
      streamCapabilities: {
        modeAvailability: { mjpeg: true, h264: true, webrtc: false },
        httpCodecs: ["auto", "h264", "mjpeg"] as const,
        webRtcCodecs: [],
      },
    };
    const html = renderToStaticMarkup(
      <StreamOptionsSection
        client={client}
        defaultOpen
        streamMode="webrtc"
        httpCodec={httpCodec}
        streamModeAvailability={{ mjpeg: true, h264, webrtc: true }}
      />,
    );
    expect(selectValue(html, "Stream transport")).toBe("HTTP");
    expect(selectValue(html, "HTTP codec")).toBe(expected);
  },
);

function device(platform: DevicePlatform, supported = true): Device {
  return {
    id: `${platform}-device`,
    name: !supported ? "Other" : platform === "ios" ? "iPhone 17 Pro" : "Pixel 10 Pro",
    version: platform === "ios" ? "iOS 27.0" : "Android 17.0",
    platform,
    booted: true,
    physical: false,
    supported,
  };
}

type WebRtcStreamStats = NonNullable<DeviceClient["streamStats"]>;
type WebRtcStreamStatsSample = WebRtcStreamStats["samples"][number];

function streamSample(overrides: Partial<WebRtcStreamStatsSample> = {}): WebRtcStreamStatsSample {
  return {
    atMs: 1_000,
    serverFps: null,
    clientFps: null,
    clientBitrateBps: null,
    clientPacketLossRatio: null,
    clientJitterMs: null,
    clientJitterBufferMs: null,
    clientDroppedFrames: null,
    clientFreezeCount: null,
    clientFreezeDurationMs: null,
    clientRoundTripMs: null,
    clientIcePath: "unknown",
    ...overrides,
  };
}

function streamStats(
  samples: readonly WebRtcStreamStatsSample[],
  overrides: Partial<Omit<WebRtcStreamStats, "samples">> = {},
): WebRtcStreamStats {
  return {
    samples,
    stale: false,
    serverStale: false,
    encoder: null,
    capture: null,
    ...overrides,
  };
}

const encoderStats = {
  codec: "video/H264",
  encodeFps: 29.8,
  targetBitrateBps: 5_750_000,
  encodeMsPerFrame: 2.4,
  framesEncoded: 1_200,
  framesSent: 1_190,
  framesDropped: 10,
  packetLossRatio: 0.012,
  qualityLimitationReason: "bandwidth",
  publisherFps: null,
  publisherSubmittedFrames: null,
  publisherDroppedFrames: null,
  payloadBitrateBps: null,
} satisfies NonNullable<WebRtcStreamStats["encoder"]>;

const captureStats = {
  screenFrames: 1_621_585,
  idleFrames: 0,
  offeredFrames: 105_469,
  forwardedFrames: 4_414,
  pumpRestarts: 2,
  grpc: null,
} satisfies NonNullable<WebRtcStreamStats["capture"]>;

function rowOpeningTag(html: string, label: string) {
  const labelIndex = html.indexOf(`>${label}</span>`);
  expect(labelIndex).toBeGreaterThanOrEqual(0);

  const rowStart = html.lastIndexOf('<div style="', labelIndex);
  const rowEnd = html.indexOf(">", rowStart);
  return html.slice(rowStart, rowEnd + 1);
}

function sectionMarkup(html: string, title: string) {
  const start = html.indexOf(`<section aria-label="${title}"`);
  expect(start).toBeGreaterThanOrEqual(0);

  const next = html.indexOf("<section ", start + 1);
  return html.slice(start, next === -1 ? html.length : next);
}

function sectionExpanded(html: string, title: string) {
  const section = sectionMarkup(html, title);
  return section.slice(0, section.indexOf("</button>")).includes('aria-expanded="true"');
}

function switchMarkup(html: string, label: string) {
  const labelIndex = html.indexOf(`aria-label="${label}"`);
  expect(labelIndex).toBeGreaterThanOrEqual(0);

  const switchStart = html.lastIndexOf("<button", labelIndex);
  const switchEnd = html.indexOf("</button>", labelIndex);
  return html.slice(switchStart, switchEnd + "</button>".length);
}

function selectMarkup(html: string, label: string) {
  const labelIndex = html.indexOf(`aria-label="${label}"`);
  expect(labelIndex).toBeGreaterThanOrEqual(0);

  const selectStart = html.lastIndexOf("<button", labelIndex);
  const selectEnd = html.indexOf("</button>", labelIndex);
  const markup = html.slice(selectStart, selectEnd + "</button>".length);
  expect(markup).toContain('role="combobox"');
  return markup;
}

/** The label the select pill currently shows: the trigger's only text, as the chevron is an svg. */
function selectValue(html: string, label: string) {
  return selectMarkup(html, label).replace(/<[^>]+>/g, "");
}

/** Every option label the select pill offers, in menu order. */
function selectOptionLabels(html: string, label: string) {
  const match = selectMarkup(html, label).match(/data-test-options="([^"]*)"/);
  expect(match).not.toBeNull();
  return match![1]
    .split("\n")
    .map((option) => option.replace(/&amp;/g, "&").replace(/&quot;/g, '"'));
}

function streamStatisticGroupMarkup(html: string, label: string) {
  const marker = `<div role="rowgroup" aria-label="${label}"`;
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);

  const next = html.indexOf('<div role="rowgroup"', start + marker.length);
  return html.slice(start, next === -1 ? html.length : next);
}

function streamStatisticValue(group: string, label: string) {
  const rowIndex = group.indexOf(`data-stream-statistic="${label}"`);
  expect(rowIndex).toBeGreaterThanOrEqual(0);

  const cellStart = group.indexOf('<span role="cell"', rowIndex);
  const valueStart = group.indexOf(">", cellStart) + 1;
  const valueEnd = group.indexOf("</span>", valueStart);
  return group
    .slice(valueStart, valueEnd)
    .replace(/<[^>]+>/g, "")
    .trim();
}

function openingTag(html: string, marker: string) {
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);

  return html.slice(start, html.indexOf(">", start) + 1);
}

test("renders every supported iOS inspector section and option", () => {
  const html = renderToStaticMarkup(
    <InspectorSections
      client={inspectorClient("ios")}
      streamMode="h264"
      httpCodec="h264"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
      onHttpCodecChange={() => {}}
    />,
  );

  const order = [
    "Current app",
    "Device options",
    "Stream options",
    "Accessibility",
    "Events",
    "Logs",
  ];
  const positions = order.map((label) => html.indexOf(`<section aria-label="${label}"`));
  expect(positions.every((index) => index >= 0)).toBe(true);
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  expect(html).not.toContain('aria-label="Activity"');
  for (const label of [
    "Appearance",
    "Liquid glass",
    "Color filter",
    "Text size",
    "Reduce motion",
    "Increase contrast",
    "Show borders",
    "Reduce transparency",
    "VoiceOver",
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain(">Network<");
  expect(sectionExpanded(html, "Current app")).toBe(true);
  expect(sectionExpanded(html, "Device options")).toBe(true);
  // Every section has a separator above it: the device lists above the first one end without one.
  expect(openingTag(html, '<section aria-label="Current app"')).toContain("border-top:");
  expect(openingTag(html, '<section aria-label="Device options"')).toContain("border-top:");
  const currentApp = sectionMarkup(html, "Current app");
  for (const label of ["App ID", "Version", "Build number"]) {
    expect(currentApp).toContain(`>${label}<`);
  }
  for (const label of ["Minimum iOS", "Minimum SDK", "PID"]) {
    expect(currentApp).not.toContain(`>${label}<`);
  }
  // The app icon of the website's current app card.
  expect(currentApp).toContain("width:60px");
  expect(currentApp).toContain('data-testid="activity-charts"');
  expect(currentApp).toContain("Waiting for activity data…");
  for (const label of ["Stream options", "Events", "Logs"]) {
    expect(sectionExpanded(html, label)).toBe(false);
    expect(openingTag(html, `<section aria-label="${label}"`)).toContain("border-top:");
    // The title row spans the sidebar and keeps the shared inset inside.
    expect(sectionMarkup(html, label)).toContain("padding:0 16px;");
    expect(sectionMarkup(html, label)).toContain("grid-template-rows:0fr");
  }
  expect(sectionMarkup(html, "Device options")).toContain("padding:0 16px;");
  expect(sectionMarkup(html, "Device options")).toContain("grid-template-rows:1fr");
  expect(sectionMarkup(html, "Device options")).toContain("padding:0 16px 8px");
  // The title row has one height, so collapsed sections line up evenly.
  expect(openingTag(html, '<button type="button" aria-expanded="true"')).toContain("height:52px");
});

test("renders Android stream options while omitting unsupported and iOS-only sections", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />);

  for (const label of [
    "Current app",
    "Device options",
    "Stream options",
    "Events",
    "Logs",
    "Appearance",
    "Network",
    "Text size",
  ]) {
    expect(html).toContain(label);
  }
  for (const label of ["Activity", "Liquid glass", "VoiceOver"]) {
    expect(html).not.toContain(`>${label}<`);
  }
  expect(html).toContain('<section aria-label="Accessibility"');
  const currentApp = sectionMarkup(html, "Current app");
  expect(currentApp).toContain('data-testid="activity-charts"');
  expect(currentApp).toContain("Waiting for activity data…");
  expect(currentApp).toContain("width:60px");
  for (const label of ["App ID", "Version", "Build number"]) {
    expect(currentApp).toContain(`>${label}<`);
  }
  expect(currentApp).not.toContain(">PID<");
  expect(sectionExpanded(html, "Current app")).toBe(true);
  expect(sectionExpanded(html, "Device options")).toBe(true);
  for (const label of ["Stream options", "Events", "Logs"]) {
    expect(sectionExpanded(html, label)).toBe(false);
  }
});

test("shows the Camera section only when the client reports camera feeds", () => {
  const android = inspectorClient("android");
  const html = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...android,
        camera: { wiredAtLaunch: true, feeds: [] },
        capabilities: { ...android.capabilities, camera: true },
      }}
    />,
  );

  expect(html).toContain('<section aria-label="Camera"');
  const camera = sectionMarkup(html, "Camera");
  expect(camera).toContain(">Camera</span>");
  expect(camera).toContain('aria-expanded="false"');
  const cameraIndex = html.indexOf('<section aria-label="Camera"');
  expect(cameraIndex).toBeGreaterThan(html.indexOf('<section aria-label="Stream options"'));
  expect(cameraIndex).toBeLessThan(html.indexOf('<section aria-label="Events"'));

  const iosHtml = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  expect(iosHtml).not.toContain('<section aria-label="Camera"');
});

test("shows the Microphone section on Android, right after Camera and before Accessibility", () => {
  const android = inspectorClient("android");
  const emulator = {
    ...android,
    camera: { wiredAtLaunch: true, feeds: [] },
    microphone: {
      supported: true,
      stream: "waiting",
      source: { kind: "silence" },
      lastError: null,
    },
    capabilities: { ...android.capabilities, camera: true, microphone: true },
  } satisfies DeviceClient;
  const titles = (html: string) =>
    [...html.matchAll(/<section aria-label="([^"]+)"/g)].map((match) => match[1]);
  const around = (html: string) => {
    const all = titles(html);
    return all.slice(all.indexOf("Microphone") - 1, all.indexOf("Microphone") + 2);
  };

  const html = renderToStaticMarkup(
    <InspectorSections client={emulator} device={device("android")} />,
  );
  expect(html.match(/<section aria-label="Microphone"/g)).toHaveLength(1);
  expect(around(html)).toEqual(["Camera", "Microphone", "Accessibility"]);
  const microphone = sectionMarkup(html, "Microphone");
  expect(microphone).toContain(">Microphone</span>");
  expect(microphone).toContain('aria-expanded="false"');

  // A physical device reports no microphone injection. The section keeps its place.
  const physical = renderToStaticMarkup(
    <InspectorSections client={android} device={{ ...device("android"), physical: true }} />,
  );
  expect(around(physical)).toEqual(["Camera", "Microphone", "Accessibility"]);
  expect(titles(physical)).toEqual(titles(html));

  // Without a selected device, only a reported capability shows the section.
  expect(titles(renderToStaticMarkup(<InspectorSections client={emulator} />))).toContain(
    "Microphone",
  );
  expect(titles(renderToStaticMarkup(<InspectorSections client={android} />))).not.toContain(
    "Microphone",
  );

  for (const iosHtml of [
    renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />),
    renderToStaticMarkup(
      <InspectorSections client={inspectorClient("ios")} device={device("ios")} />,
    ),
  ]) {
    expect(iosHtml).not.toContain('<section aria-label="Microphone"');
  }
});

test("shows the Location section between Camera and Events, with Clear only where supported", () => {
  const android = inspectorClient("android");
  const client = {
    ...android,
    camera: { wiredAtLaunch: true, feeds: [] },
    capabilities: { ...android.capabilities, camera: true, location: {} as const },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<InspectorSections client={client} />);
  expect(html.match(/<section aria-label="Location"/g)).toHaveLength(1);

  const locationIndex = html.indexOf('<section aria-label="Location"');
  expect(locationIndex).toBeGreaterThan(html.indexOf('<section aria-label="Camera"'));
  expect(locationIndex).toBeLessThan(html.indexOf('<section aria-label="Events"'));
  expect(
    renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />),
  ).not.toContain('<section aria-label="Location"');

  const settable = renderToStaticMarkup(<LocationSection client={client} defaultOpen />);
  const clearable = renderToStaticMarkup(
    <LocationSection
      client={{ ...client, capabilities: { ...client.capabilities, location: { clear: true } } }}
      defaultOpen
    />,
  );
  expect(settable).toContain(">Set location</span>");
  expect(settable).not.toContain(">Clear</span>");
  expect(clearable).toContain(">Clear</span>");
});

for (const streamMode of ["h264", "webrtc"] as const) {
  test(`shows Android encoder controls over ${streamMode}`, () => {
    const html = renderToStaticMarkup(
      <StreamOptionsSection
        client={inspectorClient("android")}
        defaultOpen
        streamMode={streamMode}
        httpCodec="h264"
        streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
        onStreamModeChange={() => {}}
        onHttpCodecChange={() => {}}
      />,
    );

    expect(selectOptionLabels(html, "Stream transport")).toEqual(["WebSocket", "WebRTC"]);
    expect(selectValue(html, "Stream transport")).toBe(
      streamMode === "webrtc" ? "WebRTC" : "WebSocket",
    );
    expect(selectOptionLabels(html, "WebSocket codec")).toEqual(["H.264"]);
    expect(selectOptionLabels(html, "WebRTC codec")).toEqual(["H.264"]);
    expect(html).not.toContain(">HTTP<");
    expect(html).not.toContain(">MJPEG<");
    expect(html).not.toContain(">VP8<");
    expect(html).not.toContain(">VP9<");
    expect(html).toContain(">Max size</span>");
    expect(selectMarkup(html, "Max size")).not.toContain('disabled=""');
    expect(html).not.toContain(">MJPEG FPS</span>");
    expect(html).not.toContain(">MJPEG quality</span>");
    expect(selectValue(html, "Video FPS")).toBe("60 FPS");
    expect(selectValue(html, "Video bitrate")).toBe("6 Mbps");
    expect(selectMarkup(html, "Video FPS")).not.toContain('disabled=""');
    expect(selectMarkup(html, "Video bitrate")).not.toContain('disabled=""');
  });
}

test("shows the Android emulator capture source select", () => {
  const html = renderToStaticMarkup(
    <StreamOptionsSection client={inspectorClient("android")} defaultOpen />,
  );

  expect(html).toContain(">Source</span>");
  expect(selectValue(html, "Stream source")).toBe("scrcpy");
  expect(selectOptionLabels(html, "Stream source")).toEqual(["scrcpy", "gRPC"]);
  expect(selectMarkup(html, "Stream source")).not.toContain('disabled=""');
});

test("shows emulator capture as a source, disabled with its reason when unavailable", () => {
  const status = {
    mode: "scrcpy",
    grpcImageMode: "rgb888",
    encoder: "software",
    encoderName: null,
    availableEncoders: ["software"],
    inputSource: "scrcpy",
    availableInputSources: ["scrcpy"],
    availableModes: ["scrcpy", "grpc-screenshot"],
    unavailableModes: {
      "emulator-capture": "Restart the Hub with --experimental-emulator-capture.",
    },
    sessionGeneration: 1,
  } as const;
  const offHtml = renderToStaticMarkup(
    <StreamOptionsSection
      client={{ ...inspectorClient("android"), streamSource: status } satisfies DeviceClient}
      defaultOpen
    />,
  );
  expect(selectOptionLabels(offHtml, "Stream source")).toEqual([
    "scrcpy",
    "gRPC",
    "Emulator capture",
  ]);
  expect(offHtml).toContain(
    "Emulator capture: Restart the Hub with --experimental-emulator-capture.",
  );

  const onHtml = renderToStaticMarkup(
    <StreamOptionsSection
      client={
        {
          ...inspectorClient("android"),
          streamSource: {
            ...status,
            mode: "emulator-capture",
            availableModes: ["scrcpy", "grpc-screenshot", "emulator-capture"],
            unavailableModes: undefined,
          },
        } satisfies DeviceClient
      }
      defaultOpen
    />,
  );
  expect(selectValue(onHtml, "Stream source")).toBe("Emulator capture");
  expect(onHtml).not.toContain("Emulator capture: ");
  // The capture has no gRPC-only rows.
  expect(onHtml).not.toContain('aria-label="gRPC image mode"');
});

test("shows PNG, MMAP and RGB888 only while the gRPC source is active", () => {
  const scrcpyHtml = renderToStaticMarkup(
    <StreamOptionsSection client={inspectorClient("android")} defaultOpen />,
  );
  expect(scrcpyHtml).not.toContain('aria-label="gRPC image mode"');
  expect(scrcpyHtml).not.toContain('aria-label="gRPC encoder"');

  const grpcClient = {
    ...inspectorClient("android"),
    streamSource: {
      mode: "grpc-screenshot",
      grpcImageMode: "mmap",
      encoder: "software",
      encoderName: "libx264",
      availableEncoders: ["software", "hardware"],
      inputSource: "scrcpy",
      availableInputSources: ["scrcpy", "grpc"],
      availableModes: ["scrcpy", "grpc-screenshot"],
      sessionGeneration: 1,
    },
  } satisfies DeviceClient;
  const grpcHtml = renderToStaticMarkup(<StreamOptionsSection client={grpcClient} defaultOpen />);

  expect(grpcHtml).toContain(">Input</span>");
  expect(selectOptionLabels(grpcHtml, "Input source")).toEqual(["scrcpy", "gRPC"]);
  expect(selectValue(grpcHtml, "Input source")).toBe("scrcpy");
  expect(grpcHtml).toContain(">gRPC frames</span>");
  expect(selectOptionLabels(grpcHtml, "gRPC image mode")).toEqual(["PNG", "MMAP", "RGB888"]);
  expect(selectValue(grpcHtml, "gRPC image mode")).toBe("MMAP");
  expect(selectOptionLabels(grpcHtml, "gRPC encoder")).toEqual(["Software", "Hardware"]);
  expect(selectValue(grpcHtml, "gRPC encoder")).toBe("Software");
  expect(grpcHtml).toContain("Active encoder: libx264");
});

test("disables the Android capture source select while replacement is pending", () => {
  const client = {
    ...inspectorClient("android"),
    streamSourcePending: true,
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);
  const source = selectMarkup(html, "Stream source");

  expect(source).toContain('disabled=""');
  // The previous source stays selected until the replacement stream renders.
  expect(selectValue(html, "Stream source")).toBe("scrcpy");
  expect(html).not.toContain("Switching stream source…");
});

test("disables every gRPC capture control while replacement is pending", () => {
  const client = {
    ...inspectorClient("android"),
    streamSource: {
      mode: "grpc-screenshot",
      grpcImageMode: "mmap",
      encoder: "software",
      encoderName: "libx264",
      availableEncoders: ["software", "hardware"],
      inputSource: "scrcpy",
      availableInputSources: ["scrcpy", "grpc"],
      availableModes: ["scrcpy", "grpc-screenshot"],
      sessionGeneration: 1,
    },
    streamSourcePending: true,
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);

  // Input source and image mode restart the same capture session as Source.
  expect(selectMarkup(html, "Input source")).toContain('disabled=""');
  expect(selectMarkup(html, "gRPC image mode")).toContain('disabled=""');
  expect(selectMarkup(html, "gRPC encoder")).toContain('disabled=""');
  expect(html).not.toContain("Switching stream source…");
});

test("shows no switching hint once the capture source is settled", () => {
  const html = renderToStaticMarkup(
    <StreamOptionsSection client={inspectorClient("android")} defaultOpen />,
  );

  expect(html).not.toContain("Switching stream source…");
});

test("shows an Android capture source failure below the switch", () => {
  const client = {
    ...inspectorClient("android"),
    streamSourceError: "Unable to change stream source: Emulator gRPC endpoint is unavailable",
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);

  expect(html).toContain('role="alert"');
  expect(html).toContain("Unable to change stream source: Emulator gRPC endpoint is unavailable");
});

test("locks the Android capture source row when gRPC is unavailable", () => {
  const client = {
    ...inspectorClient("android"),
    streamSource: {
      mode: "scrcpy",
      grpcImageMode: "png",
      encoder: "software",
      encoderName: "libx264",
      availableEncoders: ["software", "hardware"],
      inputSource: "scrcpy",
      availableInputSources: ["scrcpy"],
      availableModes: ["scrcpy"],
      sessionGeneration: 0,
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);

  // The row stays, so the section has the same rows for every Android device.
  expect(selectValue(html, "Stream source")).toBe("scrcpy");
  expect(selectMarkup(html, "Stream source")).toContain('disabled=""');
});

test("disables Android encoder controls while a stream restart is pending", () => {
  const client = {
    ...inspectorClient("android"),
    streamSettingsPending: true,
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);

  for (const label of ["Max size", "Video FPS", "Video bitrate"]) {
    expect(selectMarkup(html, label)).toContain('disabled=""');
  }
});

test("renders grouped WebRTC statistics with rich client, encoder, and capture values", () => {
  const client = {
    ...inspectorClient("ios"),
    streamStats: streamStats(
      [
        streamSample(),
        streamSample({
          atMs: 2_000,
          serverFps: 30,
          clientFps: 29,
          clientBitrateBps: 5_750_000,
          clientPacketLossRatio: 0.012,
          clientJitterMs: 8.44,
          clientJitterBufferMs: 39.6,
          clientDroppedFrames: 3,
          clientFreezeCount: 2,
          clientFreezeDurationMs: 1_500,
          clientRoundTripMs: 30.6,
          clientIcePath: "relay",
        }),
      ],
      { encoder: encoderStats, capture: captureStats },
    ),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );

  expect(html).toContain(
    '<div role="table" aria-label="WebRTC stream statistics" aria-colcount="2"',
  );
  expect(
    openingTag(html, '<div role="table" aria-label="WebRTC stream statistics" aria-colcount="2"'),
  ).toContain("overflow:visible");
  expect(
    html.match(/grid-template-columns:repeat\(auto-fit, minmax\(150px, 1fr\)\)/g),
  ).toHaveLength(5);
  const stream = streamStatisticGroupMarkup(html, "Stream statistics");
  const receiver = streamStatisticGroupMarkup(html, "Client statistics");
  const encoder = streamStatisticGroupMarkup(html, "Encoder statistics");
  const capture = streamStatisticGroupMarkup(html, "Capture statistics");

  expect(streamStatisticValue(stream, "Server FPS")).toBe("30 FPS");
  expect(streamStatisticValue(stream, "Client FPS")).toBe("29 FPS");
  expect(streamStatisticValue(stream, "Client bitrate")).toBe("5.75 Mbps");
  expect(streamStatisticValue(receiver, "Packet loss")).toBe("1.2%");
  expect(streamStatisticValue(receiver, "Jitter")).toBe("8.4 ms");
  expect(streamStatisticValue(receiver, "Jitter buffer")).toBe("40 ms");
  expect(streamStatisticValue(receiver, "Dropped frames")).toBe("3");
  expect(streamStatisticValue(receiver, "Freezes")).toBe("2 · 1.5 s");
  expect(streamStatisticValue(receiver, "RTT")).toBe("31 ms");
  expect(streamStatisticValue(receiver, "ICE path")).toBe("Via relay");
  expect(streamStatisticValue(encoder, "Codec")).toBe("H.264");
  expect(streamStatisticValue(encoder, "Encode FPS")).toBe("30 FPS");
  expect(streamStatisticValue(encoder, "Target bitrate")).toBe("5.75 Mbps");
  expect(streamStatisticValue(encoder, "Encode time / frame")).toBe("2.4 ms");
  expect(streamStatisticValue(encoder, "Frames encoded")).toBe("1.2k");
  expect(streamStatisticValue(encoder, "Frames dropped")).toBe("10");
  expect(streamStatisticValue(encoder, "Packet loss")).toBe("1.2%");
  expect(streamStatisticValue(encoder, "Limitation")).toBe("Network");
  expect(streamStatisticValue(capture, "Screen frames")).toBe("1.62M");
  expect(streamStatisticValue(capture, "Idle frames")).toBe("0");
  expect(streamStatisticValue(capture, "Capture deliveries")).toBe("105.5k");
  expect(streamStatisticValue(capture, "Pacer submissions")).toBe("4.4k");
  expect(streamStatisticValue(capture, "Pump restarts")).toBe("2");
  expect(html).toContain('role="img" aria-label="Client FPS: 29 FPS"');
  expect(html).toContain('role="img" aria-label="Client bitrate: 5.75 Mbps"');
  expect(openingTag(html, '<svg role="img" aria-label="Client FPS: 29 FPS"')).toContain(
    "overflow:visible",
  );
  expect(openingTag(html, '<svg role="img" aria-label="Client bitrate: 5.75 Mbps"')).toContain(
    "overflow:visible",
  );
  expect(html.match(/title="Last 60 samples"/g)).toHaveLength(2);
});

test("keeps measured zero distinct from unavailable WebRTC values", () => {
  const client = {
    ...inspectorClient("ios"),
    streamStats: streamStats(
      [
        streamSample({
          serverFps: 0,
          clientFps: 0,
          clientBitrateBps: 0,
          clientPacketLossRatio: 0,
          clientDroppedFrames: 0,
          clientFreezeCount: 0,
        }),
      ],
      {
        encoder: {
          codec: null,
          encodeFps: 0,
          targetBitrateBps: null,
          encodeMsPerFrame: null,
          framesEncoded: 0,
          framesSent: 0,
          framesDropped: 0,
          packetLossRatio: 0,
          qualityLimitationReason: "none",
          publisherFps: null,
          publisherSubmittedFrames: null,
          publisherDroppedFrames: null,
          payloadBitrateBps: null,
        },
      },
    ),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );
  const stream = streamStatisticGroupMarkup(html, "Stream statistics");
  const receiver = streamStatisticGroupMarkup(html, "Client statistics");
  const encoder = streamStatisticGroupMarkup(html, "Encoder statistics");

  expect(streamStatisticValue(stream, "Server FPS")).toBe("0.0 FPS");
  expect(streamStatisticValue(stream, "Client bitrate")).toBe("0 kbps");
  expect(streamStatisticValue(receiver, "Packet loss")).toBe("0.0%");
  expect(streamStatisticValue(receiver, "Jitter")).toBe("—");
  expect(streamStatisticValue(receiver, "Dropped frames")).toBe("0");
  expect(streamStatisticValue(receiver, "Freezes")).toBe("0");
  expect(streamStatisticValue(receiver, "RTT")).toBe("—");
  expect(streamStatisticValue(receiver, "ICE path")).toBe("—");
  expect(streamStatisticValue(encoder, "Codec")).toBe("—");
  expect(streamStatisticValue(encoder, "Frames sent")).toBe("0");
  expect(streamStatisticValue(encoder, "Packet loss")).toBe("0.0%");
  expect(streamStatisticValue(encoder, "Limitation")).toBe("None");
  expect(html).not.toContain("— ms");
  expect(html).not.toContain("— FPS");
});

test("shows only the server statistics that serve-emu can provide", () => {
  const client = {
    ...inspectorClient("android"),
    streamStats: streamStats(
      [streamSample({ serverFps: 30, clientFps: 29, clientBitrateBps: 3_000_000 })],
      {
        encoder: {
          codec: "video/H264",
          encodeFps: 30,
          targetBitrateBps: 8_000_000,
          encodeMsPerFrame: null,
          framesEncoded: 1_200,
          framesSent: null,
          framesDropped: null,
          packetLossRatio: null,
          qualityLimitationReason: null,
          publisherFps: 29.5,
          publisherSubmittedFrames: 1_190,
          publisherDroppedFrames: 10,
          payloadBitrateBps: 5_750_000,
        },
        capture: {
          screenFrames: null,
          idleFrames: null,
          offeredFrames: 1_200,
          forwardedFrames: 1_180,
          pumpRestarts: null,
          grpc: null,
        },
      },
    ),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );
  const stream = streamStatisticGroupMarkup(html, "Stream statistics");
  const receiver = streamStatisticGroupMarkup(html, "Client statistics");
  const encoder = streamStatisticGroupMarkup(html, "Encoder statistics");
  const capture = streamStatisticGroupMarkup(html, "Capture statistics");

  // No divider lines between metrics: groups are separated by spacing only.
  expect(stream + receiver + encoder + capture).not.toContain("border-top:");
  expect(openingTag(stream, '<span role="columnheader"')).toContain("padding:7px 8px 5px");
  expect(openingTag(receiver, '<span role="columnheader"')).toContain("padding:14px 8px 5px");
  expect(streamStatisticValue(stream, "Server FPS")).toBe("30 FPS");
  expect(streamStatisticValue(encoder, "Codec")).toBe("H.264");
  expect(encoder).not.toContain('data-stream-statistic="Output FPS"');
  expect(streamStatisticValue(encoder, "Configured bitrate")).toBe("8.00 Mbps");
  expect(streamStatisticValue(encoder, "Output frames")).toBe("1.2k");
  expect(streamStatisticValue(encoder, "Publisher FPS")).toBe("30 FPS");
  expect(streamStatisticValue(encoder, "Payload bitrate")).toBe("5.75 Mbps");
  expect(streamStatisticValue(encoder, "Publisher submissions")).toBe("1.2k");
  expect(streamStatisticValue(encoder, "Publisher drops")).toBe("10");
  expect(streamStatisticValue(capture, "Publisher offers")).toBe("1.2k");
  expect(streamStatisticValue(capture, "Publisher forwards")).toBe("1.2k");
  expect(encoder.match(/data-stream-statistic=/g)).toHaveLength(7);
  expect(capture.match(/data-stream-statistic=/g)).toHaveLength(2);
  for (const label of [
    "Encode FPS",
    "Target bitrate",
    "Encode time / frame",
    "Frames encoded",
    "Frames sent",
    "Frames dropped",
    "Packet loss",
    "Limitation",
    "Screen frames",
    "Idle frames",
    "Capture deliveries",
    "Pacer submissions",
    "Pump restarts",
  ]) {
    expect(`${encoder}${capture}`).not.toContain(`data-stream-statistic="${label}"`);
  }
  expect(`${encoder}${capture}`).not.toContain(">—</span>");
});

test.each(["mmap", "rgb888"] as const)(
  "shows the %s producer-to-client pipeline diagnostics",
  (imageMode) => {
    const client = {
      ...inspectorClient("android"),
      streamStats: streamStats([streamSample({ serverFps: 58, clientFps: 57.5 })], {
        capture: {
          screenFrames: null,
          idleFrames: null,
          offeredFrames: 580,
          forwardedFrames: 575,
          pumpRestarts: null,
          grpc: {
            imageMode,
            producerFps: 60,
            receiveFps: 59.5,
            usableImageFps: 59,
            encoderInputFps: 30,
            messagesReceived: 600,
            messagesEmitted: imageMode === "rgb888" ? 600 : 590,
            messagesCoalesced: imageMode === "rgb888" ? 0 : 10,
            sequenceGaps: 2,
            imagePayloadBytes: 552_960,
            transportBytes: 55_296_000,
            messageBytesReceived: 12_000,
            mmapFileBytesRead: 56_000_000,
            mmapReadRetries: 1,
            mmapTornFramesDropped: 0,
            productionToReceiveLatencyMs: { p50: 4.2, p95: 8.1 },
            productionToUsableLatencyMs: { p50: 4.7, p95: 9.2 },
            protobufDecodeTimeMs: { p50: 0.1, p95: 0.2 },
            mmapReadCopyTimeMs: { p50: 0.3, p95: 0.6 },
          },
        },
      }),
    } satisfies DeviceClient;
    const html = renderToStaticMarkup(
      <StreamOptionsSection
        client={client}
        defaultOpen
        streamMode="webrtc"
        streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
        onStreamModeChange={() => {}}
      />,
    );
    const capture = streamStatisticGroupMarkup(html, "Capture statistics");

    expect(streamStatisticValue(capture, "gRPC image mode")).toBe(imageMode.toUpperCase());
    expect(streamStatisticValue(capture, "Emulator producer FPS")).toBe("60 FPS");
    expect(streamStatisticValue(capture, "Host receive FPS")).toBe("60 FPS");
    expect(streamStatisticValue(capture, "Usable image FPS")).toBe("59 FPS");
    expect(streamStatisticValue(capture, "Encoder input FPS")).toBe("30 FPS");
    expect(streamStatisticValue(capture, "gRPC notifications")).toBe("600");
    if (imageMode === "rgb888") {
      expect(streamStatisticValue(capture, "Decoded responses")).toBe("600");
      expect(streamStatisticValue(capture, "Predecode coalescing")).toBe("0");
      expect(capture).not.toContain("Selected notifications");
      expect(capture).not.toContain("Coalesced notifications");
    } else {
      expect(streamStatisticValue(capture, "Selected notifications")).toBe("590");
      expect(streamStatisticValue(capture, "Coalesced notifications")).toBe("10");
    }
    expect(streamStatisticValue(capture, "Latest image payload")).toBe("540.0 KiB");
    expect(streamStatisticValue(capture, "Produce→usable p50 / p95")).toBe("4.7 / 9.2 ms");
    if (imageMode === "mmap") {
      expect(streamStatisticValue(capture, "MMAP read p50 / p95")).toBe("0.3 / 0.6 ms");
      expect(streamStatisticValue(capture, "Torn frames dropped")).toBe("0");
    } else {
      expect(capture).not.toContain("MMAP");
      expect(capture).not.toContain("Torn frames dropped");
    }
  },
);

test("shows the WebRTC measuring state without inventing zero readings", () => {
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={inspectorClient("android")}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );

  expect(html).toContain('role="status"');
  expect(html).toContain("Measuring WebRTC stream…");
  expect(html).toContain('aria-label="WebRTC stream statistics"');
  expect(html.match(/>—<\/span>/g)).toHaveLength(10);
  expect(html).not.toContain('role="img"');
});

test("keeps measuring when the first WebRTC counter sample has no rate window yet", () => {
  const client = {
    ...inspectorClient("android"),
    streamStats: streamStats([streamSample()]),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );

  expect(html).toContain("Measuring WebRTC stream…");
  expect(html.match(/>—<\/span>/g)).toHaveLength(10);
  expect(html).not.toContain('role="img"');
});

test("omits unsupported server groups while retaining client statistics", () => {
  const client = {
    ...inspectorClient("android"),
    streamStats: streamStats([streamSample({ clientFps: 30, clientBitrateBps: 3_000_000 })]),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );

  expect(html).toContain('aria-label="Client statistics"');
  expect(html).not.toContain('aria-label="Encoder statistics"');
  expect(html).not.toContain('aria-label="Capture statistics"');
});

test("distinguishes paused server statistics from paused client statistics", () => {
  const sample = streamSample({ serverFps: 30, clientFps: 29, clientBitrateBps: 3_000_000 });
  const renderStats = (stats: WebRtcStreamStats) =>
    renderToStaticMarkup(<StreamStatistics stats={stats} platform="android" />);

  const serverHtml = renderStats(
    streamStats([sample], { encoder: encoderStats, serverStale: true }),
  );
  expect(serverHtml).toContain("Server stream statistics are paused");
  expect(streamStatisticGroupMarkup(serverHtml, "Stream statistics")).toContain(
    'data-server-stale="true"',
  );
  expect(streamStatisticGroupMarkup(serverHtml, "Encoder statistics")).toContain(
    'data-stale="true"',
  );
  expect(
    streamStatisticValue(streamStatisticGroupMarkup(serverHtml, "Stream statistics"), "Server FPS"),
  ).toBe("30 FPS");
  expect(serverHtml).toContain('role="img" aria-label="Client FPS: 29 FPS"');

  const clientHtml = renderStats(streamStats([sample], { stale: true }));
  expect(clientHtml).toContain("Client stream statistics are paused");
  expect(streamStatisticGroupMarkup(clientHtml, "Client statistics")).toContain(
    'data-stale="true"',
  );
  expect(clientHtml).not.toContain("Server stream statistics are paused");
});

test("hides WebRTC statistics when another transport is active", () => {
  const client = {
    ...inspectorClient("android"),
    streamStats: streamStats([
      streamSample({
        atMs: 2_000,
        serverFps: 30,
        clientFps: 29,
        clientBitrateBps: 5_750_000,
      }),
    ]),
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="h264"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
    />,
  );

  expect(html).not.toContain('aria-label="WebRTC stream statistics"');
  expect(html).not.toContain('role="img"');
});

test("WebRTC-only iOS servers do not promise an MJPEG fallback in insecure browsers", () => {
  const client = {
    ...inspectorClient("ios"),
    streamCapabilities: {
      modeAvailability: { mjpeg: false, h264: false, webrtc: true },
      httpCodecs: [],
      webRtcCodecs: ["h264", "vp9", "vp8"],
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="webrtc"
      streamModeAvailability={{ mjpeg: true, h264: false, webrtc: false }}
    />,
  );
  expect(html).toContain("WebRTC requires localhost or HTTPS.");
  expect(html).not.toContain("MJPEG remains available");
});

test("explains when the Android host was not launched with WebRTC", () => {
  const client = {
    ...inspectorClient("android"),
    streamCapabilities: {
      modeAvailability: { mjpeg: false, h264: true, webrtc: false },
      httpCodecs: ["h264"],
      webRtcCodecs: ["h264"],
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <StreamOptionsSection
      client={client}
      defaultOpen
      streamMode="h264"
      httpCodec="h264"
      streamModeAvailability={{ mjpeg: true, h264: true, webrtc: true }}
      onStreamModeChange={() => {}}
      onHttpCodecChange={() => {}}
    />,
  );

  expect(selectValue(html, "Stream transport")).toBe("WebSocket");
  expect(html).toContain("Start the standalone server with --transport webrtc");
});

test("renders every iOS device option as a select of the shared width", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);

  for (const [label, options, selected] of [
    ["Appearance", ["Light", "Dark"], "Light"],
    ["Liquid glass", ["Clear", "Tinted"], "Clear"],
    ["Color filter", ["None", "Grayscale", "Red-green", "Green-red", "Blue-yellow"], "None"],
    ["Text size", ["XS", "S", "M", "L", "XL", "2XL", "3XL"], "L"],
  ] as const) {
    expect(rowOpeningTag(html, label)).toContain("padding:10px 0");
    expect(rowOpeningTag(html, label)).not.toContain("border-bottom:");
    // Row labels sit between body text (400) and section titles (600).
    expect(html).toMatch(new RegExp(`<span style="[^"]*font-weight:500[^"]*">${label}</span>`));
    // The website's select box: 36px high and 128px wide, so the selects form one column.
    expect(selectMarkup(html, label)).toContain("height:36px");
    expect(selectMarkup(html, label)).toContain("width:128px");
    expect(selectValue(html, label)).toBe(selected);
    expect(selectOptionLabels(html, label)).toEqual([...options]);
  }
});

test("maps Android device options onto Network and S–XL selects", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />);

  expect(selectOptionLabels(html, "Network")).toEqual(["On", "Off"]);
  expect(selectValue(html, "Network")).toBe("On");
  expect(selectOptionLabels(html, "Text size")).toEqual(["S", "M", "L", "XL"]);
  expect(selectValue(html, "Text size")).toBe("M");
});

test("offers the client's orientations and shows the client's pose", () => {
  const all = {
    orientations: ["portrait", "landscape_left", "portrait_upside_down", "landscape_right"],
  } as const;
  const ios = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...inspectorClient("ios"),
        capabilities: { ...inspectorClient("ios").capabilities, orientation: all },
        screen: { width: 844, height: 390, orientation: "landscape_right" },
        orientation: "landscape_right",
      }}
    />,
  );
  expect(selectOptionLabels(ios, "Orientation")).toEqual([
    "Portrait",
    "Landscape left",
    "Landscape right",
    "Upside down",
  ]);
  expect(selectValue(ios, "Orientation")).toBe("Landscape right");

  // A pick shows at once, before the frame turns.
  const picked = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...inspectorClient("android"),
        capabilities: { ...inspectorClient("android").capabilities, orientation: all },
        screen: { width: 390, height: 844, orientation: "portrait", framesUpright: true },
        orientation: "portrait_upside_down",
        orientationPending: true,
      }}
    />,
  );
  expect(selectValue(picked, "Orientation")).toBe("Upside down");

  // The client offers poses before it knows the shown one, so the select waits instead of guessing.
  const unknownPose = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...inspectorClient("android"),
        capabilities: { ...inspectorClient("android").capabilities, orientation: all },
        screen: { width: 844, height: 390 },
      }}
    />,
  );
  expect(selectValue(unknownPose, "Orientation")).toBe("—");
  expect(selectMarkup(unknownPose, "Orientation")).toContain('disabled=""');

  // An older serve-emu reports no pose, so the client offers no poses, also after a Rotate.
  // The row stays, so the section keeps its rows, and the select is locked.
  const olderServer = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...inspectorClient("android"),
        screen: { width: 390, height: 844 },
        orientation: "landscape_right",
        orientationPending: true,
      }}
    />,
  );
  expect(selectMarkup(olderServer, "Orientation")).toContain('disabled=""');
  expect(selectOptionLabels(olderServer, "Orientation")).toEqual([""]);

  const unsupported = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  expect(selectValue(unsupported, "Orientation")).toBe("—");
  expect(selectMarkup(unsupported, "Orientation")).toContain('disabled=""');
});

test("disables the orientation select with the client's reason, as Rotate does", () => {
  const ios = inspectorClient("ios");
  const client = {
    ...ios,
    capabilities: { ...ios.capabilities, orientation: { orientations: ["portrait"] } },
    screen: { width: 390, height: 844, orientation: "portrait" },
    orientation: "portrait",
  } as const;
  for (const [overrides, reason] of [
    [{}, null],
    [{ orientationUnavailable: "recording" }, "Rotation is unavailable while recording."],
    [
      { orientationUnavailable: "recording-status-unknown" },
      "Rotation is unavailable until recording status is known.",
    ],
    [
      { orientationUnavailable: "input-unavailable" },
      "Rotation is unavailable until the simulator accepts input.",
    ],
    // The dashboard follows the client's reason, not the status or recording it sees.
    [{ status: "reconnecting", recordingControlsLocked: true, screenRecording: "recording" }, null],
  ] as const) {
    const html = renderToStaticMarkup(<InspectorSections client={{ ...client, ...overrides }} />);
    const select = selectMarkup(html, "Orientation");
    expect(select.includes('disabled=""')).toBe(reason !== null);
    if (reason) expect(html).toContain(`aria-description="${reason}"`);
  }
});

test("shows why an orientation change failed", () => {
  const ios = inspectorClient("ios");
  const html = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...ios,
        capabilities: { ...ios.capabilities, orientation: { orientations: ["portrait"] } },
        screen: { width: 390, height: 844, orientation: "portrait" },
        orientation: "portrait",
        orientationError: "The orientation was not sent.",
      }}
    />,
  );
  expect(html).toContain("The orientation was not sent.");
});

test("renders the Android display-size control the backend reports", () => {
  const client = {
    ...inspectorClient("android"),
    deviceSettings: {
      appearance: "light",
      network: "on",
      "text-size": "medium",
      "display-size": "large",
    },
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(selectOptionLabels(html, "Display size")).toEqual(["S", "M", "L", "XL"]);
  expect(selectValue(html, "Display size")).toBe("L");
});

test("describes the Android display-size control with the resulting dp width", () => {
  const client = {
    ...inspectorClient("android"),
    deviceSettings: {
      appearance: "light",
      network: "on",
      "text-size": "medium",
      "display-size": "large",
    },
    displayWidthDp: 411,
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);
  const describedBy = /aria-describedby="([^"]+)"/.exec(selectMarkup(html, "Display size"))?.[1];

  expect(html).toContain(">sw411dp<");
  expect(describedBy).toBeTruthy();
  expect(html).toContain(`id="${describedBy}"`);
});

test("omits the dp width when the Android device has not reported one", () => {
  const client = {
    ...inspectorClient("android"),
    deviceSettings: {
      appearance: "light",
      network: "on",
      "text-size": "medium",
      "display-size": "large",
    },
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(html).not.toMatch(/sw\d+dp/);
  expect(selectMarkup(html, "Display size")).not.toContain("aria-describedby");
});

test("locks the Android display-size control that the backend does not report", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />);

  // The row stays, so the rows of a device do not change with what it reports.
  expect(selectValue(html, "Display size")).toBe("—");
  expect(selectMarkup(html, "Display size")).toContain('disabled=""');
});

test("never renders the Android-only display-size control on iOS", () => {
  const client = {
    ...inspectorClient("ios"),
    deviceSettings: { ...inspectorClient("ios").deviceSettings, "display-size": "large" },
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(html).not.toContain(">Display size<");
});

test("renders the Android accessibility switches the backend reports", () => {
  const client = {
    ...inspectorClient("android"),
    deviceSettings: {
      appearance: "light",
      network: "on",
      "text-size": "medium",
      "reduce-motion": "on",
      "bold-text": "on",
      "increase-contrast": "off",
    },
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(switchMarkup(html, "Reduce motion")).toContain('aria-checked="true"');
  expect(switchMarkup(html, "Bold text")).toContain('aria-checked="true"');
  expect(switchMarkup(html, "Increase contrast")).toContain('aria-checked="false"');
});

test("locks the Android accessibility switches that the backend does not report", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />);

  for (const label of [
    "Reduce motion",
    "Bold text",
    "Increase contrast",
    "Force on-screen keyboard",
  ]) {
    expect(switchMarkup(html, label)).toContain('aria-checked="false"');
    expect(switchMarkup(html, label)).toContain('disabled=""');
  }
  // The switches of iOS only have no row on Android.
  for (const label of ["Show borders", "Reduce transparency", "VoiceOver"]) {
    expect(html).not.toContain(`>${label}<`);
  }
});

test("keeps keyboard controls at the end of the device options list", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  const section = sectionMarkup(html, "Device options");

  expect(section.indexOf(">Hardware keyboard</span>")).toBeGreaterThan(
    section.indexOf(">VoiceOver</span>"),
  );
  expect(section.indexOf(">Software keyboard</span>")).toBeGreaterThan(
    section.indexOf(">Hardware keyboard</span>"),
  );
  expect(section.match(/>Toggle</g)).toHaveLength(2);
});

test("stacks device option rows without dividers", () => {
  for (const platform of ["ios", "android"] as const) {
    const html = renderToStaticMarkup(<InspectorSections client={inspectorClient(platform)} />);
    const section = sectionMarkup(html, "Device options");

    expect(openingTag(section, "<section")).toContain("border-top:");
    expect(section).not.toContain("border-bottom:");
    expect(section.match(/padding:10px 0"/g)?.length).toBeGreaterThan(0);
  }
});

test("renders boolean device options as compact switches", () => {
  const html = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  const reduceMotion = switchMarkup(html, "Reduce motion");

  expect(reduceMotion).toContain('role="switch"');
  expect(reduceMotion).toContain('aria-checked="false"');
  expect(reduceMotion).toContain("width:36px");
  expect(reduceMotion).toContain("height:20px");
  expect(reduceMotion).toContain("transform:translateX(0px)");
});

test("moves device actions into Device options and hides Remove for physical devices", () => {
  const android = renderToStaticMarkup(
    <InspectorSections
      client={inspectorClient("android")}
      device={device("android")}
      onShutdown={() => {}}
      onRemove={() => {}}
    />,
  );
  const section = sectionMarkup(android, "Device options");

  for (const label of [
    "Back button",
    "Recents button",
    "Dismiss on-screen keyboard",
    "Shut down device",
    "Remove device",
  ]) {
    expect(section).toContain(`>${label}</span>`);
  }
  expect(section.match(/>Press</g)).toHaveLength(3);
  expect(section).toContain(">Shut down<");
  expect(section).toContain(">Remove<");
  expect(section.indexOf(">Back button</span>")).toBeGreaterThan(
    section.indexOf(">Text size</span>"),
  );

  const physical = renderToStaticMarkup(
    <InspectorSections
      client={inspectorClient("android")}
      device={{ ...device("android"), physical: true }}
      onShutdown={() => {}}
      onRemove={() => {}}
    />,
  );
  expect(physical).toContain(">Shut down device</span>");
  expect(physical).not.toContain(">Remove device</span>");

  const ios = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  for (const label of ["Back button", "Recents button", "Shut down device", "Remove device"]) {
    expect(ios).not.toContain(`>${label}</span>`);
  }
});

test("styles sidebar action buttons as the website's secondary buttons, beside its select boxes", () => {
  const html = renderToStaticMarkup(
    <InspectorSections client={inspectorClient("ios")} onShutdown={() => {}} />,
  );
  const toggle = html.slice(
    html.lastIndexOf("<button", html.indexOf(">Toggle<")),
    html.indexOf(">Toggle<") + 1,
  );
  const select = selectMarkup(html, "Appearance");

  // The action is a small secondary button: a pill, like every website button.
  for (const style of [
    "height:32px",
    "border-radius:var(--expo-radius-full)",
    // The pressable rules read the fill and its hover from these properties.
    "--hub-pressable-bg:var(--expo-theme-button-secondary-background)",
    "--hub-pressable-bg-hover:var(--expo-theme-button-secondary-hover)",
    "font-size:12px",
    "font-weight:500",
  ]) {
    expect(toggle).toContain(style);
  }
  // The select is the website's option box.
  for (const style of [
    "height:36px",
    "width:128px",
    "border:1px solid var(--expo-theme-border-default)",
    "border-radius:var(--expo-radius-lg)",
    "--hub-pressable-bg:var(--expo-theme-background-default)",
    "--hub-pressable-bg-hover:var(--expo-theme-background-element)",
    "font-size:14px",
  ]) {
    expect(select).toContain(style);
  }
  expect(toggle).toContain('class="hub-pressable"');
  expect(select).toContain('class="hub-pressable"');
});

test("keeps sidebar appearance availability aligned without locking the viewer-local shape control", () => {
  for (const platform of ["ios", "android"] as const) {
    for (const status of ["idle", "loading", "error", "ready"] as const) {
      const base = inspectorClient(platform);
      const client = {
        ...base,
        deviceSettings: { ...base.deviceSettings, appearance: "dark" },
        deviceSettingsStatus: status,
      };
      const html = renderToStaticMarkup(
        <InspectorSections
          client={client}
          device={device(platform)}
          showScreenShape
          screenShapeAvailable
          onShowScreenShapeChange={() => {}}
        />,
      );
      const appearance = selectMarkup(html, "Appearance");
      expect(appearance).toContain("Dark");
      expect(appearance.includes('disabled=""')).toBe(status !== "ready");
      const otherControl =
        platform === "ios" ? switchMarkup(html, "Reduce motion") : selectMarkup(html, "Network");
      expect(otherControl.includes('disabled=""')).toBe(status !== "ready");
      expect(switchMarkup(html, "Show device shape")).not.toContain('disabled=""');
    }
  }
});

test("disables only the pending Android device setting", () => {
  const client = {
    ...inspectorClient("android"),
    deviceSettingsPending: new Set(["network"] as const),
  };
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(selectMarkup(html, "Network")).toContain('disabled=""');
  expect(selectMarkup(html, "Appearance")).not.toContain('disabled=""');
  expect(selectMarkup(html, "Text size")).not.toContain('disabled=""');
});

test("disables only the device setting with an in-flight update", () => {
  for (const platform of ["ios", "android"] as const) {
    const client = {
      ...inspectorClient(platform),
      deviceSettingsPending: new Set(["appearance"] as const),
    };
    const html = renderToStaticMarkup(<InspectorSections client={client} />);

    expect(selectMarkup(html, "Appearance")).toContain('disabled=""');
    expect(selectMarkup(html, platform === "ios" ? "Liquid glass" : "Network")).not.toContain(
      'disabled=""',
    );
  }
});

test("shows an enabled viewer-local shape switch, on and off", () => {
  for (const platform of ["ios", "android"] as const) {
    const onMarkup = renderToStaticMarkup(
      <InspectorSections
        client={inspectorClient(platform)}
        device={device(platform)}
        showScreenShape
        screenShapeAvailable
        onShowScreenShapeChange={() => {}}
      />,
    );
    const offMarkup = renderToStaticMarkup(
      <InspectorSections
        client={inspectorClient(platform)}
        device={device(platform)}
        showScreenShape={false}
        screenShapeAvailable
        onShowScreenShapeChange={() => {}}
      />,
    );

    expect(switchMarkup(onMarkup, "Show device shape")).toContain('aria-checked="true"');
    expect(switchMarkup(onMarkup, "Show device shape")).not.toContain('disabled=""');
    expect(switchMarkup(offMarkup, "Show device shape")).toContain('aria-checked="false"');
    expect(switchMarkup(offMarkup, "Show device shape")).not.toContain('disabled=""');
  }
});

test("places the device shape option immediately above the hardware keyboard", () => {
  const html = renderToStaticMarkup(
    <InspectorSections
      client={inspectorClient("ios")}
      device={device("ios")}
      showScreenShape
      screenShapeAvailable
      onShowScreenShapeChange={() => {}}
    />,
  );

  const shapeIndex = html.indexOf(">Show device shape</span>");
  const hardwareKeyboardIndex = html.indexOf(">Hardware keyboard</span>");

  expect(shapeIndex).toBeGreaterThan(html.indexOf(">VoiceOver</span>"));
  expect(shapeIndex).toBeLessThan(hardwareKeyboardIndex);
});

test("shows the Permissions section only when the client can change permissions", () => {
  const android = inspectorClient("android");
  const client = {
    ...android,
    foregroundApp: { id: "com.android.chrome", label: "Chrome" },
    permissions: [
      { id: "android.permission.CAMERA", label: "Camera", state: "granted" as const },
      { id: "android.permission.RECORD_AUDIO", label: "Record audio", state: "denied" as const },
    ],
    permissionsPending: new Set(["android.permission.RECORD_AUDIO"]),
    capabilities: { ...android.capabilities, permissions: true },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(sectionMarkup(html, "Permissions")).toContain('aria-expanded="false"');
  const index = html.indexOf('<section aria-label="Permissions"');
  expect(index).toBeGreaterThan(html.indexOf('<section aria-label="Stream options"'));
  expect(index).toBeLessThan(html.indexOf('<section aria-label="Events"'));
  expect(renderToStaticMarkup(<InspectorSections client={android} />)).not.toContain(
    'aria-label="Permissions"',
  );

  const section = renderToStaticMarkup(<PermissionsSection client={client} defaultOpen />);
  expect(section).toContain(">Camera</span>");
  expect(section).toContain(">Granted</span>");
  expect(section).toContain(">Record audio</span>");
  expect(section).toContain(">Updating…</span>");
  expect(section.match(/>Grant</g)).toHaveLength(2);
  expect(section.match(/>Revoke</g)).toHaveLength(2);
  expect(section).toContain(">Reset all<");
  const buttons = [
    ...section.matchAll(/<button[^>]*><span[^>]*>(Grant|Revoke|Reset all)<\/span>/g),
  ].map((match) => `${match[1]}:${match[0].includes('disabled=""') ? "disabled" : "enabled"}`);
  expect(buttons).toEqual([
    "Grant:disabled",
    "Revoke:enabled",
    "Grant:disabled",
    "Revoke:disabled",
    "Reset all:disabled",
  ]);
});

test("shows the Clipboard section only when the client can paste or copy", () => {
  const ios = inspectorClient("ios");
  const client = {
    ...ios,
    capabilities: {
      ...ios.capabilities,
      permissions: true,
      clipboard: { paste: true, copy: true },
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(sectionExpanded(html, "Clipboard")).toBe(false);
  const index = html.indexOf('<section aria-label="Clipboard"');
  expect(index).toBeGreaterThan(html.indexOf('<section aria-label="Permissions"'));
  expect(index).toBeLessThan(html.indexOf('<section aria-label="Events"'));
  for (const unsupported of [
    ios,
    { ...ios, capabilities: { ...ios.capabilities, clipboard: { paste: false, copy: false } } },
    inspectorClient("android"),
  ] satisfies DeviceClient[]) {
    expect(renderToStaticMarkup(<InspectorSections client={unsupported} />)).not.toContain(
      'aria-label="Clipboard"',
    );
  }

  // `steady-inspector.test.tsx` in hub-components checks that the sibling sections keyed by the
  // device have distinct keys.

  const copyOnly = renderToStaticMarkup(
    <ClipboardSection
      client={{
        ...ios,
        capabilities: { ...ios.capabilities, clipboard: { paste: false, copy: true } },
      }}
      defaultOpen
    />,
  );
  expect(copyOnly).toContain(">Copy from Simulator</span>");
  expect(copyOnly).not.toContain(">Send</span>");
});

test("keeps the shape option off and disabled, with an explanation, for a device without a known shape", () => {
  for (const platform of ["ios", "android"] as const) {
    const client = {
      ...inspectorClient(platform),
      capabilities: {
        deviceSettings: false,
        activity: false,
        events: true,
        camera: false,
        microphone: false,
        accessibility: false,
        permissions: false,
        clipboard: false,
        streamSettings: false,
        location: false,
        fold: false,
      },
    } satisfies DeviceClient;
    const html = renderToStaticMarkup(
      <InspectorSections
        client={client}
        device={device(platform, false)}
        showScreenShape
        onShowScreenShapeChange={() => {}}
      />,
    );

    expect(html).toContain('aria-label="Device options"');
    expect(switchMarkup(html, "Show device shape")).toContain('aria-checked="false"');
    expect(switchMarkup(html, "Show device shape")).toContain('disabled=""');
    expect(html).toContain(NO_DEVICE_SHAPE_DESCRIPTION);
    // The device's settings keep their rows, locked, while the device does not offer them.
    expect(selectMarkup(html, "Appearance")).toContain('disabled=""');
  }
});

test("keeps the viewer-local shape option free while iOS device settings are unavailable", () => {
  const client = {
    ...inspectorClient("ios"),
    capabilities: {
      deviceSettings: false,
      activity: false,
      events: true,
      camera: false,
      microphone: false,
      accessibility: false,
      location: false,
      permissions: false,
      clipboard: false,
      streamSettings: false,
      fold: false,
    },
    deviceSettings: null,
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <InspectorSections
      client={client}
      device={device("ios")}
      showScreenShape
      screenShapeAvailable
      onShowScreenShapeChange={() => {}}
    />,
  );

  expect(switchMarkup(html, "Show device shape")).not.toContain('disabled=""');
  // The device's own settings stay in place, locked, with no value.
  for (const label of ["Appearance", "Liquid glass"]) {
    expect(selectValue(html, label)).toBe("—");
    expect(selectMarkup(html, label)).toContain('disabled=""');
  }
  expect(html).not.toContain(">Keyboard</span>");
});

test("shows RGB888 applied, pending, and failed without changing the selection", () => {
  for (const state of ["applied", "pending", "failed"]) {
    const client = {
      ...inspectorClient("android"),
      streamSource: {
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        encoder: "software",
        encoderName: "libx264",
        availableEncoders: ["software", "hardware"],
        inputSource: "scrcpy",
        availableInputSources: ["scrcpy", "grpc"],
        availableModes: ["scrcpy", "grpc-screenshot"],
        sessionGeneration: 2,
      },
      streamSourcePending: state === "pending",
      streamSourceError: state === "failed" ? "RGB888 capture failed" : null,
    } satisfies DeviceClient;
    const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);
    expect(selectValue(html, "gRPC image mode")).toBe("RGB888");
    expect(html).not.toContain("Raw pixels over gRPC");
    expect(selectMarkup(html, "gRPC image mode").includes('disabled=""')).toBe(state === "pending");
    expect(html).not.toContain("Switching stream source…");
    if (state === "failed") {
      expect(html).toContain('role="alert"');
      expect(html).toContain("RGB888 capture failed");
    }
  }
});

test("keeps the Android on-screen keyboard row off iOS while device settings load", () => {
  const client = {
    ...inspectorClient("ios"),
    capabilities: {
      deviceSettings: true,
      activity: false,
      events: true,
      camera: false,
      microphone: false,
      accessibility: false,
      location: false,
      permissions: false,
      clipboard: false,
      streamSettings: false,
      fold: false,
    },
    deviceSettings: null,
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(
    <InspectorSections
      client={client}
      device={device("ios")}
      showScreenShape
      onShowScreenShapeChange={() => {}}
    />,
  );

  expect(html).toContain('aria-label="Device options"');
  expect(html).not.toContain(">Force on-screen keyboard</span>");
});

test("disables the keyboard switch on a device with no hardware keyboard", () => {
  const base = inspectorClient("android");
  const settings = { ...base, deviceSettings: { "onscreen-keyboard": "off" } } as const;

  const without = renderToStaticMarkup(
    <InspectorSections
      client={{ ...settings, hardwareKeyboardConnected: false } satisfies DeviceClient}
    />,
  );
  expect(switchMarkup(without, "Force on-screen keyboard")).toContain('disabled=""');
  expect(without).toContain(NO_HARDWARE_KEYBOARD_DESCRIPTION);

  const with_ = renderToStaticMarkup(
    <InspectorSections
      client={{ ...settings, hardwareKeyboardConnected: true } satisfies DeviceClient}
    />,
  );
  expect(switchMarkup(with_, "Force on-screen keyboard")).not.toContain('disabled=""');
  expect(with_).not.toContain(NO_HARDWARE_KEYBOARD_DESCRIPTION);
});

test("offers a keyboard dismiss action on Android only", () => {
  const android = renderToStaticMarkup(<InspectorSections client={inspectorClient("android")} />);
  const options = sectionMarkup(android, "Device options");
  expect(options).toContain(">Dismiss on-screen keyboard</span>");

  const ios = renderToStaticMarkup(<InspectorSections client={inspectorClient("ios")} />);
  expect(sectionMarkup(ios, "Device options")).not.toContain(">Dismiss on-screen keyboard</span>");
});

test("renders the Android on-screen keyboard switch the backend reports", () => {
  const client = {
    ...inspectorClient("android"),
    hardwareKeyboardConnected: true,
    deviceSettings: {
      appearance: "light",
      network: "on",
      "text-size": "medium",
      "onscreen-keyboard": "on",
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<InspectorSections client={client} />);

  expect(switchMarkup(html, "Force on-screen keyboard")).toContain('aria-checked="true"');
  expect(html).toContain(ONSCREEN_KEYBOARD_DESCRIPTION);
});

test("shows hardware probe failures and the encoder still streaming with a single gRPC source", () => {
  const client = {
    ...inspectorClient("android"),
    streamSource: {
      mode: "grpc-screenshot",
      grpcImageMode: "rgb888",
      encoder: "software",
      encoderName: "libx264",
      availableEncoders: ["software", "hardware"],
      hardwareEncoderError: "No hardware H.264 encoder is available: VideoToolbox device failed.",
      inputSource: "grpc",
      availableInputSources: ["grpc"],
      availableModes: ["grpc-screenshot"],
      sessionGeneration: 1,
    },
    streamSourceError:
      "Unable to change stream source: No hardware H.264 encoder is available: VideoToolbox device failed.",
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);

  expect(selectValue(html, "gRPC encoder")).toBe("Software");
  expect(selectMarkup(html, "gRPC encoder")).not.toContain('disabled=""');
  expect(html).toContain("VideoToolbox device failed.");
  expect(html).toContain(client.streamSourceError);
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  expect(html.match(/VideoToolbox device failed\./g)).toHaveLength(1);
  expect(html).toContain("Active encoder: libx264");

  const advisory = renderToStaticMarkup(
    <StreamOptionsSection client={{ ...client, streamSourceError: null }} defaultOpen />,
  );
  expect(advisory).toContain(client.streamSource.hardwareEncoderError);
  expect(advisory.match(/role="alert"/g)).toHaveLength(1);

  const unrelated = renderToStaticMarkup(
    <StreamOptionsSection
      client={{ ...client, streamSourceError: "RGB888 capture failed" }}
      defaultOpen
    />,
  );
  expect(unrelated).toContain("RGB888 capture failed");
  expect(unrelated).not.toContain(client.streamSource.hardwareEncoderError);
  expect(unrelated.match(/role="alert"/g)).toHaveLength(1);
});

test("shows the active hardware encoder and hides unresolved encoder names", () => {
  const client = {
    ...inspectorClient("android"),
    streamSource: {
      mode: "grpc-screenshot",
      grpcImageMode: "mmap",
      encoder: "hardware",
      encoderName: "h264_videotoolbox",
      availableEncoders: ["software", "hardware"],
      inputSource: "scrcpy",
      availableInputSources: ["scrcpy", "grpc"],
      availableModes: ["scrcpy", "grpc-screenshot"],
      sessionGeneration: 1,
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<StreamOptionsSection client={client} defaultOpen />);
  expect(selectValue(html, "gRPC encoder")).toBe("Hardware");
  expect(html).toContain("Active encoder: h264_videotoolbox");

  const unresolved = { ...client, streamSource: { ...client.streamSource, encoderName: null } };
  expect(
    renderToStaticMarkup(<StreamOptionsSection client={unresolved} defaultOpen />),
  ).not.toContain("Active encoder:");
});

test.each([
  ["unknown", "status-unknown"],
  ["waiting", "recording"],
  ["recording", "recording"],
  ["finalizing", "recording"],
  ["complete", null],
  ["failed", null],
  [null, null],
  // The dashboard follows the client's lock, not its own reading of the status.
  ["recording", null],
  ["unknown", null],
  ["complete", "recording"],
  ["recording", "status-unknown"],
] as const)(
  "with recording %s and recordingLock %s, the lock disables only capture and destructive device controls",
  (screenRecording, recordingLock) => {
    const locked = recordingLock !== null;
    const base = inspectorClient("android");
    const client: DeviceClient = {
      ...base,
      screenRecording,
      recordingLock,
      recordingControlsLocked: locked,
      deviceSettings: { ...base.deviceSettings, "display-size": "medium" },
      streamSource: {
        mode: "grpc-screenshot",
        grpcImageMode: "rgb888",
        encoder: "software",
        encoderName: "libx264",
        availableEncoders: ["software", "hardware"],
        inputSource: "grpc",
        availableInputSources: ["grpc", "scrcpy"],
        availableModes: ["grpc-screenshot", "scrcpy"],
        sessionGeneration: 0,
      },
    };
    const unknownReason = recordingLock === "status-unknown";
    const stream = renderToStaticMarkup(
      <StreamOptionsSection
        client={client}
        defaultOpen
        streamMode="h264"
        onStreamModeChange={() => {}}
        onHttpCodecChange={() => {}}
      />,
    );
    for (const label of [
      "Stream source",
      "Input source",
      "gRPC image mode",
      "gRPC encoder",
      "Max size",
      "Video FPS",
      "Video bitrate",
    ]) {
      expect(selectMarkup(stream, label).includes('disabled=""')).toBe(locked);
    }
    expect(selectMarkup(stream, "Stream transport")).not.toContain('disabled=""');
    expect(stream).not.toContain("Capture settings are locked");
    expect(stream.includes("until recording status is known")).toBe(unknownReason);
    expect((stream.match(/role="group"/g) ?? []).length).toBe(locked ? 7 : 0);
    if (locked) expect(stream).toContain('aria-description="Unavailable until recording');

    const deviceOptions = renderToStaticMarkup(
      <InspectorSections client={client} onShutdown={() => {}} onRemove={() => {}} />,
    );
    for (const label of ["Shut down", "Remove"]) {
      const end = deviceOptions.indexOf(`>${label}<`);
      const button = deviceOptions.slice(deviceOptions.lastIndexOf("<button", end), end);
      expect(button.includes('disabled=""')).toBe(locked);
    }
    expect(deviceOptions.includes("until recording status is known")).toBe(unknownReason);
    expect((deviceOptions.match(/aria-description="Unavailable/g) ?? []).length).toBe(
      locked ? 2 : 0,
    );
    for (const label of ["Appearance", "Display size", "Text size", "Network"]) {
      expect(selectMarkup(deviceOptions, label)).not.toContain('disabled=""');
    }
  },
);

test("Android fold capabilities show the shared pose controls without Duo-only controls", () => {
  const base = inspectorClient("android");
  const client = {
    ...base,
    fold: { angle: 0, pose: "closed", pending: false, error: null, setControl: () => {} },
    capabilities: {
      ...base.capabilities,
      fold: {
        angle: { min: 0, max: 180 },
        poses: { closed: { angle: 0 }, book: { angle: 90 }, open: { angle: 180 } },
        tableMode: false,
      },
    },
  } satisfies DeviceClient;
  const html = renderToStaticMarkup(<InspectorSections client={client} />);
  expect(html).toContain('aria-label="Fold pose"');
  expect(html).toContain("Fully folded");
  expect(html).toContain('aria-label="Hinge angle"');
  expect(html).not.toContain(">Table Mode<");
  expect(html).not.toContain(">Preview mode<");
  expect(html).not.toContain(">Folded<");
  const locked = renderToStaticMarkup(
    <InspectorSections
      client={{
        ...client,
        recordingLock: "recording",
        fold: { ...client.fold, unavailable: "recording" },
      }}
    />,
  );
  expect(locked.match(/<button[^>]*aria-label="Fold pose"[^>]*>/)?.[0]).toContain("disabled");
  expect(locked).toContain("interrupt the recording");
  // A recording that follows folds locks rotation but leaves the fold controls on.
  const following = renderToStaticMarkup(
    <InspectorSections client={{ ...client, recordingLock: "recording" }} />,
  );
  expect(following.match(/<button[^>]*aria-label="Fold pose"[^>]*>/)?.[0]).not.toContain(
    "disabled",
  );
  const unsupported = renderToStaticMarkup(<InspectorSections client={base} />);
  expect(unsupported).not.toContain('aria-label="Fold pose"');
});

describe("the Rendering row", () => {
  const RENDERING_ROW = /Rendering<\/span><\/span><span[^>]*>(Unknown|CPU|GPU)<\/span>/;

  test.each([
    ["unknown", "Unknown"],
    ["cpu", "CPU"],
    ["gpu", "GPU"],
  ] as const)("shows %s rendering in Stream options", (rendering, value) => {
    const html = renderToStaticMarkup(
      <StreamOptionsSection
        client={inspectorClient("android")}
        rendering={rendering}
        defaultOpen
      />,
    );
    expect(html.match(RENDERING_ROW)?.[1]).toBe(value);
    // The first row, so a new value never moves the rows below it.
    expect(html.indexOf(">Rendering<")).toBeLessThan(html.indexOf(">Source<"));
    expect(html).not.toMatch(/swiftshader|lavapipe|llvmpipe/i);
  });

  /** The `rendering` that the inspector gives Stream options, which starts collapsed. */
  function streamOptionsRendering(props: Parameters<typeof InspectorSections>[0]): unknown {
    let found: unknown = "no Stream options";
    const visit = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(visit);
      else if (isValidElement<{ children?: unknown; rendering?: unknown }>(node)) {
        if (node.type === StreamOptionsSection) found = node.props.rendering;
        else visit(node.props.children);
      }
    };
    function Probe() {
      visit(InspectorSections(props));
      return null;
    }
    renderToStaticMarkup(<Probe />);
    return found;
  }

  test("starts as Unknown for every Android device before the Hub answers", () => {
    for (const physical of [false, true]) {
      const android = { ...device("android"), physical };
      expect(streamOptionsRendering({ client: inspectorClient("android"), device: android })).toBe(
        "unknown",
      );
    }
  });

  test("gives the Hub's answer to Stream options, not to Device options", () => {
    const props = { client: inspectorClient("android"), device: device("android") } as const;
    expect(streamOptionsRendering({ ...props, rendering: "cpu" })).toBe("cpu");
    expect(streamOptionsRendering({ ...props, rendering: "gpu" })).toBe("gpu");
    expect(renderToStaticMarkup(<DeviceOptionsSection client={props.client} />)).not.toContain(
      ">Rendering<",
    );
  });

  test("never shows the row for iOS", () => {
    const ios = {
      client: inspectorClient("ios"),
      device: device("ios"),
      rendering: "gpu",
    } as const;
    expect(streamOptionsRendering(ios)).toBeUndefined();
    expect(renderToStaticMarkup(<InspectorSections {...ios} />)).not.toContain(">Rendering<");
  });
});
