import { afterEach, expect, test } from "bun:test";
import { DeviceScreen, type DeviceClient } from "@expo/hub-client";
import { type DeviceModelScreenProps } from "@expo/hub-client/models";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { PhoneFrame } from "../dashboard/PhoneFrame";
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

test("PhoneFrame places one AudioControls outside the clipped screen and preserves unmute across 2D/3D", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });

  const device = {
    id: "phone-1",
    name: "iPhone 18 Pro",
    platform: "ios",
    deviceModel: "ios:iphone-18-pro",
  } as Device;
  const client = {
    platform: "ios",
    status: "streaming",
    framePresented: true,
    screen: { width: 1206, height: 2622 },
    videoKind: "video",
    audioTrack: { kind: "audio", readyState: "live" } as MediaStreamTrack,
    capabilities: { clipboard: false, fold: false },
    attachVideo() {},
    sendTouch() {},
    sendScroll() {},
    cancelInput() {},
    sendKey() {},
  } as unknown as DeviceClient;
  const byId = (id: string) => renderer!.root.findAllByProps({ "data-testid": id });
  const render = (nextClient: DeviceClient, mode: "2d" | "3d") => {
    const el = (
      <PhoneFrame
        device={device}
        client={nextClient}
        DeviceScreen={DeviceScreen}
        DeviceModelScreen={FakeModelScreen}
        deviceModelAssets={{ "ios:iphone-18-pro": "https://hub.test/phone.glb" }}
        foldPreview={{ mode }}
        displayScreen={(s) => s ?? null}
      />
    );
    return act(async () => (renderer ? renderer.update(el) : void (renderer = create(el))));
  };

  await render(client, "2d");
  expect(byId("device-audio-controls")).toHaveLength(1);
  expect(byId("device-audio-controls")[0]!.props["data-audio-placement"]).toBe("below-frame");
  expect(
    byId("device-screen-clip")[0]!.findAllByProps({ "data-testid": "device-audio-controls" }),
  ).toHaveLength(0);

  await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
  expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");

  await render({ ...client, framePresented: false }, "3d");
  expect(byId("fake-model-screen")[0]!.props["data-show-audio"]).toBe("false");
  expect(byId("device-audio-controls")).toHaveLength(1);
  expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");
  expect(
    byId("device-screen-clip")[0]!.findAllByProps({ "data-testid": "device-audio-controls" }),
  ).toHaveLength(0);
});
