import { describe, expect, test } from "bun:test";
import { type DeviceCameraStatus, type DeviceClient } from "@expo/hub-client";
import { renderToStaticMarkup } from "react-dom/server";

import { CameraSection } from "../dashboard/CameraSection";

const BASE_CLIENT: DeviceClient = {
  platform: "android",
  status: "streaming",
  error: null,
  framePresented: true,
  inputError: null,
  screenRecording: null,
  recordingLock: null,
  recordingControlsLocked: false,
  screen: { width: 1080, height: 2400 },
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
  activity: null,
  activityStatus: "idle",
  deviceSettings: null,
  deviceSettingsStatus: "idle",
  deviceSettingsPending: new Set(),
  setDeviceSetting: () => {},
  displayWidthDp: null,
  camera: null,
  cameraPending: new Set(),
  cameraError: null,
  setCameraImage: () => {},
  clearCameraImage: () => {},
  browserCameraState: "idle",
  startBrowserCamera: () => {},
  stopBrowserCamera: () => {},
  setCameraSource: () => {},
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
  streamCapabilities: null,
  streamSettings: null,
  streamSettingsPending: false,
  updateStreamSettings: () => {},
  streamSource: null,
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
    deviceSettings: false,
    activity: false,
    events: false,
    camera: true,
    accessibility: false,
    permissions: false,
    clipboard: false,
    orientation: false,
    fold: false,
    streamSettings: {},
    location: false,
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
  hardwareKeyboardConnected: null,
  setHardwareKeyboardConnected: () => {},
  toggleSoftwareKeyboard: () => {},
};

function cameraClient(overrides: Partial<DeviceClient> = {}): DeviceClient {
  return { ...BASE_CLIENT, ...overrides };
}

function cameraStatus(wiredAtLaunch: boolean): DeviceCameraStatus {
  return {
    wiredAtLaunch,
    feeds: [
      {
        facing: "back",
        placeholder: false,
        width: 1280,
        height: 960,
        bytes: 204_800,
        imageUrl: "/camera/back.png",
      },
      {
        facing: "front",
        placeholder: true,
        width: 640,
        height: 480,
        bytes: 1_024,
        imageUrl: "/camera/front.png",
      },
    ],
    mode: wiredAtLaunch ? "imagefile" : null,
    liveSupported: false,
    emulatorRestartRequired: false,
    source: "image",
    webcamId: null,
    streaming: false,
    inUse: null,
    activeCameras: [],
    physicalRotation: null,
  };
}

const FEED_LABELS = ["Back camera", "Front camera"];

function feedMarkup(html: string, label: string) {
  const start = html.indexOf(`>${label}<`);
  expect(start).toBeGreaterThanOrEqual(0);

  const following = FEED_LABELS.filter((other) => other !== label)
    .map((other) => html.indexOf(`>${other}<`, start + 1))
    .filter((index) => index > start);
  return html.slice(start, following.length > 0 ? Math.min(...following) : html.length);
}

function buttonTag(markup: string, label: string) {
  const labelIndex = markup.indexOf(`>${label}</span>`);
  expect(labelIndex).toBeGreaterThanOrEqual(0);

  const start = markup.lastIndexOf("<button", labelIndex);
  return markup.slice(start, markup.indexOf(">", start) + 1);
}

function render(client: DeviceClient) {
  return renderToStaticMarkup(<CameraSection client={client} defaultOpen />);
}

describe("CameraSection", () => {
  test("shows both feeds and keeps Reset available only for a replaced image", () => {
    const html = render(cameraClient({ camera: cameraStatus(true) }));

    const back = feedMarkup(html, "Back camera");
    const front = feedMarkup(html, "Front camera");
    expect(back).toContain('src="/camera/back.png"');
    expect(back).toContain("1280×960 · 200.0 KB");
    expect(front).toContain("640×480 · Test card");
    expect(buttonTag(back, "Reset")).not.toContain("disabled");
    expect(buttonTag(front, "Reset")).toContain('disabled=""');
  });

  test("explains an emulator booted without camera feeds and disables every control", () => {
    const html = render(cameraClient({ camera: cameraStatus(false) }));

    expect(html).toContain(
      "This emulator started without camera feeds. Shut it down and boot it from Hub to attach them.",
    );
    for (const label of FEED_LABELS) {
      const feed = feedMarkup(html, label);
      expect(buttonTag(feed, "Choose PNG…")).toContain('disabled=""');
      expect(buttonTag(feed, "Reset")).toContain('disabled=""');
      expect(feed).toContain('aria-disabled="true"');
    }
  });

  test("reports a failed write as an alert", () => {
    const html = render(
      cameraClient({ camera: cameraStatus(true), cameraError: "The emulator rejected the image." }),
    );

    const alert = html.match(/<span role="alert"[^>]*>([^<]*)<\/span>/);
    expect(alert?.[1]).toBe("The emulator rejected the image.");
  });
});
