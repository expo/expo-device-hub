import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { AudioControls } from "../AudioControls";
import { DeviceScreen } from "../DeviceScreen";
import { DEVICE_MODELS } from "../models/device-models";
import { DeviceModelScreen } from "../models/DeviceModelScreen";
import { type DeviceScreenClient } from "../types";
import { type DeviceAudioState } from "../useDeviceAudio";
import { NOOP_DEVICE_CLIENT } from "../useNoopDeviceClient";
import { createGlobalStubs } from "./test-globals";

const newTrack = () =>
  ({
    kind: "audio",
    readyState: "live",
    muted: false,
    addEventListener() {},
    removeEventListener() {},
  }) as unknown as MediaStreamTrack;

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

function stubPage() {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", {
    hidden: false,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
    // No Web Audio here: the hook plays through this element.
    createElement: () => ({ muted: true, volume: 1, srcObject: null, play: async () => {} }),
  });
}

describe("AudioControls", () => {
  const state: DeviceAudioState = {
    available: true,
    muted: true,
    volume: 0.8,
    playingSound: false,
    toggleMute() {},
    setVolume() {},
    volumeSupported: true,
  };
  const byId = (id: string) => renderer!.root.findAllByProps({ "data-testid": id });
  const render = (audio: DeviceAudioState) =>
    act(async () => {
      const element = <AudioControls audio={audio} />;
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });

  test("renders nothing without audio", async () => {
    stubPage();
    await render({ ...state, available: false });
    expect(byId("device-audio-controls")).toHaveLength(0);
  });

  test("labels the mute button and shows the playing sign only while muted", async () => {
    stubPage();
    await render(state);
    expect(byId("device-audio-mute-button")[0]!.props["aria-label"]).toBe("Unmute device audio");
    expect(byId("device-audio-playing-indicator")).toHaveLength(0);
    await render({ ...state, playingSound: true });
    expect(byId("device-audio-playing-indicator")).toHaveLength(1);
    const style = byId("device-audio-controls")[0]!.props.style;
    expect(style.border).toBeUndefined();
    expect(style.borderColor).toContain("border-info");
    expect(byId("device-audio-mute-button")[0]!.props["aria-label"]).toContain("playing sound");
    await render({ ...state, muted: false, playingSound: true });
    expect(byId("device-audio-playing-indicator")).toHaveLength(0);
    expect(byId("device-audio-mute-button")[0]!.props["aria-label"]).toBe("Mute device audio");
  });

  test("disables the slider when the browser cannot change the volume", async () => {
    stubPage();
    await render({ ...state, volumeSupported: false });
    const slider = byId("device-audio-volume-slider")[0]!;
    expect(slider.props.disabled).toBe(true);
    expect(slider.props.style).toMatchObject({ cursor: "not-allowed", opacity: 0.5 });
  });

  test("keeps its events from the device view", async () => {
    stubPage();
    await render(state);
    const controls = byId("device-audio-controls")[0]!;
    for (const handler of [
      "onPointerDown",
      "onClick",
      "onKeyDown",
      "onWheel",
      "onPaste",
    ] as const) {
      let stopped = false;
      controls.props[handler]({ stopPropagation: () => (stopped = true) });
      expect(stopped).toBe(true);
    }
  });
});

describe("device screens", () => {
  const track = newTrack();
  const client: DeviceScreenClient = {
    ...NOOP_DEVICE_CLIENT,
    status: "streaming",
    framePresented: true,
  };
  const byId = (id: string) => renderer!.root.findAllByProps({ "data-testid": id });

  test("DeviceScreen shows the controls only for WebRTC video with an audio track", async () => {
    stubPage();
    for (const [videoKind, audioTrack] of [
      ["img", track],
      ["canvas", track],
      ["video", null],
    ] as const) {
      await act(
        async () =>
          void (renderer = create(<DeviceScreen client={{ ...client, videoKind, audioTrack }} />)),
      );
      expect(byId("device-audio-controls")).toHaveLength(0);
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    await act(
      async () =>
        void (renderer = create(
          <DeviceScreen client={{ ...client, videoKind: "video", audioTrack: track }} />,
        )),
    );
    expect(byId("device-audio-controls")).toHaveLength(1);
    // The controls are not inside the input surface.
    expect(
      renderer!.root
        .findByProps({ role: "application" })
        .findAllByProps({ "data-testid": "device-audio-controls" }),
    ).toHaveLength(0);
    await act(async () => byId("device-audio-mute-button")[0]!.props.onClick());
    expect(byId("device-audio-controls")[0]!.props["data-audio-muted"]).toBe("false");
    expect(renderer!.root.findByType("video").props.muted).toBe(true);
  });

  test("with an open mobile keyboard, a press on the mute button takes no focus", async () => {
    stubPage();
    for (const preserveKeyboardFocus of [false, true]) {
      await act(
        async () =>
          void (renderer = create(
            <DeviceScreen
              client={{ ...client, videoKind: "video", audioTrack: track }}
              preserveKeyboardFocus={preserveKeyboardFocus}
            />,
          )),
      );
      let prevented = false;
      byId("device-audio-mute-button")[0]!.props.onMouseDown?.({
        preventDefault: () => (prevented = true),
      });
      expect(prevented).toBe(preserveKeyboardFocus);
      // The slider still takes focus, so that it can be dragged.
      expect(byId("device-audio-volume-slider")[0]!.props.onMouseDown).toBeUndefined();
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
  });

  test("DeviceScreen hides the controls when its frame plays the audio", async () => {
    stubPage();
    await act(
      async () =>
        void (renderer = create(
          <DeviceScreen
            client={{ ...client, videoKind: "video", audioTrack: track }}
            showAudioControls={false}
          />,
        )),
    );
    expect(byId("device-audio-controls")).toHaveLength(0);
  });

  test("DeviceModelScreen shows the controls and a click on them keeps their focus", async () => {
    stubPage();
    let focusCalls = 0;
    await act(async () => {
      renderer = create(
        <DeviceModelScreen
          client={{
            ...NOOP_DEVICE_CLIENT,
            status: "streaming",
            framePresented: true,
            videoKind: "video",
            audioTrack: track,
            screen: { width: 1206, height: 2622, orientation: "portrait" },
            orientation: "portrait",
          }}
          model={DEVICE_MODELS["ios:iphone-18-pro"]}
          modelUrl="https://hub.test/phone.glb"
        />,
        {
          createNodeMock: (element) =>
            element.type === "div" && (element.props as { role?: string }).role === "application"
              ? { focus: () => focusCalls++ }
              : {},
        },
      );
    });
    expect(byId("device-audio-controls")).toHaveLength(1);
    const host = renderer!.root.findByProps({ role: "application" });
    host.props.onPointerDownCapture({ target: { closest: () => ({}) } });
    expect(focusCalls).toBe(0);
    host.props.onPointerDownCapture({ target: { closest: () => null } });
    expect(focusCalls).toBe(1);
  });
});
