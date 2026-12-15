import { afterEach, expect, test } from "bun:test";
import { DeviceScreen, type AgentInteraction, type DeviceClient } from "@expo/hub-client";
import { type DeviceModelScreenProps } from "@expo/hub-client/models";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { AgentDeviceOverlay } from "../dashboard/AgentDeviceOverlay";
import { PhoneFrame } from "../dashboard/PhoneFrame";
import { layer } from "../theme/tokens";
import { type Device } from "../dashboard/data";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

const FakeModelScreen = ({ showAudioControls }: DeviceModelScreenProps) => (
  <div data-testid="fake-model-screen" data-show-audio={String(showAudioControls)} />
);

function stubPage(innerWidth: number) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    innerWidth,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  stubGlobal("document", {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    // No Web Audio here: the hook plays through this element.
    createElement: () => ({ muted: true, volume: 1, srcObject: null, play: async () => {} }),
  });
}

const device = {
  id: "phone-1",
  name: "iPhone 18 Pro",
  platform: "ios",
  deviceModel: "ios:iphone-18-pro",
} as Device;
const newAudioTrack = () =>
  ({
    kind: "audio",
    readyState: "live",
    addEventListener() {},
    removeEventListener() {},
  }) as unknown as MediaStreamTrack;
const client = {
  platform: "ios",
  status: "streaming",
  framePresented: true,
  screen: { width: 1206, height: 2622 },
  videoKind: "video",
  audioTrack: newAudioTrack(),
  capabilities: { clipboard: false, fold: false },
  attachVideo() {},
  sendTouch() {},
  sendScroll() {},
  cancelInput() {},
  sendKey() {},
} as unknown as DeviceClient;

const byId = (id: string) => renderer!.root.findAllByProps({ "data-testid": id });
const controlsInsideScreen = () =>
  byId("device-screen-clip")[0]!.findAllByProps({ "data-testid": "device-audio-controls" });

function render(
  nextClient: DeviceClient,
  mode: "2d" | "3d",
  extra: {
    agentInteraction?: AgentInteraction;
    preserveKeyboardFocus?: boolean;
    device?: Device;
  } = {},
) {
  const element = (
    <PhoneFrame
      device={device}
      {...extra}
      client={nextClient}
      DeviceScreen={DeviceScreen}
      DeviceModelScreen={FakeModelScreen}
      deviceModelAssets={{ "ios:iphone-18-pro": "https://hub.test/phone.glb" }}
      foldPreview={{ mode }}
      displayScreen={(screen) => screen ?? null}
    />
  );
  return act(async () => {
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });
}

test("PhoneFrame shows one control below the frame and keeps unmute across 2D and 3D", async () => {
  stubPage(1280);
  await render(client, "2d");
  expect(byId("device-audio-controls")).toHaveLength(1);
  expect(byId("device-audio-controls")[0]!.props["data-audio-placement"]).toBe("below-frame");
  expect(controlsInsideScreen()).toHaveLength(0);

  await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
  expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");

  // The 3D view does not add its own control, and the frame keeps playing.
  await render({ ...client, framePresented: false }, "3d");
  expect(byId("fake-model-screen")[0]!.props["data-show-audio"]).toBe("false");
  expect(byId("device-audio-controls")).toHaveLength(1);
  expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");
  expect(controlsInsideScreen()).toHaveLength(0);
});

test("PhoneFrame keeps unmute across a restart, and another device starts muted", async () => {
  stubPage(1280);
  await render(client, "2d");
  await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
  const muted = () => byId("device-audio-controls")[0]!.props["data-audio-muted"];

  // A restart gives the same device a new audio track.
  await render({ ...client, audioTrack: newAudioTrack() }, "2d");
  expect(muted()).toBe("false");

  await render({ ...client, audioTrack: newAudioTrack() }, "2d", {
    device: { ...device, id: "phone-2" },
  });
  expect(muted()).toBe("true");

  // Unmute phone 1 again, show phone 2 while it connects (no audio), then go back.
  await render({ ...client, audioTrack: newAudioTrack() }, "2d");
  await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
  expect(muted()).toBe("false");
  await render({ ...client, status: "connecting", audioTrack: null } as DeviceClient, "2d", {
    device: { ...device, id: "phone-2" },
  });
  await render({ ...client, audioTrack: newAudioTrack() }, "2d");
  expect(muted()).toBe("true");
});

test("PhoneFrame puts the control in the screen corner on a phone-sized page", async () => {
  stubPage(400);
  await render(client, "2d");
  const controls = byId("device-audio-controls")[0]!;
  expect(controls.props["data-audio-placement"]).toBe("overlay");
  expect(byId("device-audio-mute-button")[0]!.props.onMouseDown).toBeUndefined();
  // With the mobile keyboard open, a press on the mute button keeps the keyboard's focus.
  await render(client, "2d", { preserveKeyboardFocus: true });
  let prevented = false;
  byId("device-audio-mute-button")[0]!.props.onMouseDown({
    preventDefault: () => (prevented = true),
  });
  expect(prevented).toBe(true);
  // AudioControls cannot import `layer`, so it copies the value: keep it above the screen.
  expect(controls.props.style.zIndex).toBeGreaterThan(layer.screenOverlay);
});

test("hovering the audio pill below the frame shows no agent takeover overlay", async () => {
  stubPage(1280);
  // The agent finger animation runs while an interaction is active.
  stubGlobal("requestAnimationFrame", () => 0);
  stubGlobal("cancelAnimationFrame", () => {});
  const interaction: AgentInteraction = {
    id: "agent-1",
    deviceId: device.id,
    timestamp: new Date().toISOString(),
    segments: [{ startMs: 0, frames: [{ atMs: 0, points: [{ x: 0.5, y: 0.5 }] }] }],
  };
  await render(client, "2d", { agentInteraction: interaction });
  const frame = byId("device-screen-frame")[0]!;
  const overlayVisible = () => renderer!.root.findByType(AgentDeviceOverlay).props.visible;
  const over = (insidePill: boolean, pointerType = "mouse") =>
    act(async () =>
      frame.props.onPointerOver({
        pointerType,
        target: { closest: (selector: string) => (insidePill ? { selector } : null) },
      }),
    );
  await over(true);
  expect(overlayVisible()).toBe(false);
  await over(false);
  expect(overlayVisible()).toBe(true);
  // A touch on the frame leaves the mouse hover as it is.
  await over(false, "touch");
  expect(overlayVisible()).toBe(true);
  await over(true);
  expect(overlayVisible()).toBe(false);
});

test("PhoneFrame shows no control for MJPEG, H.264, or an idle client", async () => {
  stubPage(1280);
  for (const next of [
    { ...client, videoKind: "img" },
    { ...client, videoKind: "canvas" },
    { ...client, status: "idle" },
  ] as DeviceClient[]) {
    await render(next, "2d");
    expect(byId("device-audio-controls")).toHaveLength(0);
  }
});
