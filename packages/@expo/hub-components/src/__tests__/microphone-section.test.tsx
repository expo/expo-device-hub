import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type DeviceClient,
  type DeviceMicrophoneSource,
  type DeviceMicrophoneStatus,
} from "@expo/hub-client";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";

import { Button } from "../components/Button";
import { StatusDot } from "../components/StatusDot";
import { MicrophoneSection } from "../dashboard/MicrophoneSection";
import { SidebarRow } from "../dashboard/SidebarRow";
import { SidebarSwitch } from "../dashboard/SidebarSwitch";
import { StreamControls } from "../dashboard/StreamControls";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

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
    camera: false,
    microphone: true,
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

const SILENCE: DeviceMicrophoneSource = { kind: "silence" };

function audioSource(
  overrides: Partial<Extract<DeviceMicrophoneSource, { kind: "audio" }>> = {},
): DeviceMicrophoneSource {
  return {
    kind: "audio",
    label: "greeting.wav",
    loop: false,
    positionMs: 0,
    durationMs: 5_400,
    finished: false,
    ...overrides,
  };
}

function streamSource(label = "Browser microphone"): DeviceMicrophoneSource {
  return { kind: "stream", label, sampleRate: 48_000, bufferedMs: 40, droppedMs: 0 };
}

function microphoneStatus(
  source: DeviceMicrophoneSource = SILENCE,
  overrides: Partial<DeviceMicrophoneStatus> = {},
): DeviceMicrophoneStatus {
  return { supported: true, stream: "waiting", source, lastError: null, ...overrides };
}

function microphoneClient(overrides: Partial<DeviceClient> = {}): DeviceClient {
  return { ...BASE_CLIENT, microphone: microphoneStatus(), ...overrides };
}

function html(client: DeviceClient) {
  return renderToStaticMarkup(<MicrophoneSection client={client} defaultOpen />);
}

async function mount(client: DeviceClient) {
  await act(async () => {
    renderer = create(<MicrophoneSection client={client} defaultOpen />);
  });
}

/** The props of the button with this visible label. */
function button(label: string) {
  return renderer!.root.find((node) => node.type === Button && node.props.children === label).props;
}

function hasButton(label: string) {
  return (
    renderer!.root.findAll((node) => node.type === Button && node.props.children === label).length >
    0
  );
}

/** The drop and pick surface. */
function dropSurface() {
  return renderer!.root.find((node) => node.type === "div" && node.props.role === "button").props;
}

function fileInput() {
  return renderer!.root.find((node) => node.type === "input" && node.props.type === "file").props;
}

function statusDot() {
  return renderer!.root.findByType(StatusDot).props;
}

/** Everything the section shows as text, in order. */
function shownText() {
  return renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"));
}

function buttonTag(markup: string, label: string) {
  const labelIndex = markup.indexOf(`>${label}</span>`);
  expect(labelIndex).toBeGreaterThanOrEqual(0);

  const start = markup.lastIndexOf("<button", labelIndex);
  return markup.slice(start, markup.indexOf(">", start) + 1);
}

const audioFile = () => new File(["riff"], "greeting.wav", { type: "audio/wav" });

describe("MicrophoneSection", () => {
  test("is collapsed by default and reads the microphone before it shows controls", async () => {
    const closed = renderToStaticMarkup(<MicrophoneSection client={microphoneClient()} />);
    expect(closed).toContain('<section aria-label="Microphone"');
    expect(closed).toContain('aria-expanded="false"');

    await mount(microphoneClient({ microphone: null }));
    expect(shownText()).toContain("Reading microphone…");
    expect(renderer!.root.findAllByType(Button)).toHaveLength(0);
    expect(renderer!.root.findAll((node) => node.props.type === "file")).toHaveLength(0);
  });

  test("silence offers an audio file and the browser microphone, and no host microphone", async () => {
    await mount(microphoneClient());

    expect(shownText()).toContain("Silence (off)");
    expect(statusDot().tone).toBe("neutral");
    expect(button("Choose audio…").disabled).toBe(false);
    expect(button("Use browser mic").disabled).toBe(false);
    for (const label of ["Play", "Replay", "Clear", "Cancel", "Stop browser mic"]) {
      expect(hasButton(label)).toBe(false);
    }
    expect(renderer!.root.findAllByType(SidebarSwitch)).toHaveLength(0);
    expect(fileInput().accept).toBe("audio/*");

    const markup = html(microphoneClient());
    expect(markup).toContain(
      "Audio files play when an app records. Browser microphone audio is transmitted continuously until stopped. Host microphones are never used.",
    );
    // The only mention of the host is the note that says it is never used.
    expect(markup.match(/host/gi)).toHaveLength(1);
    expect(markup).not.toMatch(/passthrough|pass-through|host mic\b/i);
  });

  test("a picked file plays once by default, and the input is cleared for the next pick", async () => {
    const setMicrophoneAudio = mock<DeviceClient["setMicrophoneAudio"]>(() => {});
    await mount(microphoneClient({ setMicrophoneAudio }));

    const file = audioFile();
    const target = { files: [file], value: "C:\\fakepath\\greeting.wav" };
    await act(async () => fileInput().onChange({ target }));

    expect(setMicrophoneAudio).toHaveBeenCalledTimes(1);
    expect(setMicrophoneAudio).toHaveBeenCalledWith(file, { loop: false, label: "greeting.wav" });
    expect(target.value).toBe("");

    // A cancelled picker reports no file.
    await act(async () => fileInput().onChange({ target: { files: [], value: "" } }));
    expect(setMicrophoneAudio).toHaveBeenCalledTimes(1);
  });

  test("a dropped file plays once by default", async () => {
    const setMicrophoneAudio = mock<DeviceClient["setMicrophoneAudio"]>(() => {});
    await mount(microphoneClient({ setMicrophoneAudio }));

    const file = audioFile();
    const dragOver = { preventDefault: mock(() => {}) };
    await act(async () => dropSurface().onDragOver(dragOver));
    expect(dragOver.preventDefault).toHaveBeenCalledTimes(1);

    const drop = { preventDefault: mock(() => {}), dataTransfer: { files: [file] } };
    await act(async () => dropSurface().onDrop(drop));
    expect(drop.preventDefault).toHaveBeenCalledTimes(1);
    expect(setMicrophoneAudio).toHaveBeenCalledTimes(1);
    expect(setMicrophoneAudio).toHaveBeenCalledWith(file, { loop: false, label: "greeting.wav" });
  });

  test("the drop surface is a keyboard control that opens the file picker", async () => {
    const click = mock(() => {});
    await act(async () => {
      renderer = create(<MicrophoneSection client={microphoneClient()} defaultOpen />, {
        createNodeMock: (element) => (element.type === "input" ? { click } : null),
      });
    });

    const surface = dropSurface();
    expect(surface.tabIndex).toBe(0);
    expect(surface["aria-label"]).toBeUndefined();
    expect(surface.children).toBe("Drop an audio file here, or click to choose one.");
    expect(surface.className).toBe("hub-pressable");

    for (const key of ["Enter", " "]) {
      const event = { key, preventDefault: mock(() => {}) };
      await act(async () => surface.onKeyDown(event));
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(click).toHaveBeenCalledTimes(2);

    const tab = { key: "Tab", preventDefault: mock(() => {}) };
    await act(async () => surface.onKeyDown(tab));
    expect(tab.preventDefault).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(2);

    await act(async () => surface.onClick());
    await act(async () => button("Choose audio…").onClick());
    expect(click).toHaveBeenCalledTimes(4);
  });

  test("a loaded clip shows its place, and offers Loop, Play and Clear", async () => {
    const setMicrophoneLoop = mock<DeviceClient["setMicrophoneLoop"]>(() => {});
    const replayMicrophoneAudio = mock<DeviceClient["replayMicrophoneAudio"]>(() => {});
    const clearMicrophoneAudio = mock<DeviceClient["clearMicrophoneAudio"]>(() => {});
    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource()),
        setMicrophoneLoop,
        replayMicrophoneAudio,
        clearMicrophoneAudio,
      }),
    );

    const shown = shownText();
    expect(shown).toContain("greeting.wav");
    expect(shown).toContain("0:00 / 0:05");
    expect(shown).toContain("Waiting for recording");
    expect(statusDot()).toMatchObject({ tone: "info", pulse: false });

    expect(renderer!.root.findByType(SidebarRow).props.label).toBe("Loop");
    const loop = renderer!.root.findByType(SidebarSwitch).props;
    expect(loop).toMatchObject({ checked: false, disabled: false });
    await act(async () => loop.onChange(true));
    expect(setMicrophoneLoop).toHaveBeenCalledWith(true);

    expect(hasButton("Replay")).toBe(false);
    expect(button("Play")["aria-label"]).toBe("Play audio from start");
    await act(async () => button("Play").onClick());
    expect(replayMicrophoneAudio).toHaveBeenCalledTimes(1);
    expect(replayMicrophoneAudio).toHaveBeenCalledWith();

    expect(button("Clear").theme).toBe("tertiary");
    await act(async () => button("Clear").onClick());
    expect(clearMicrophoneAudio).toHaveBeenCalledTimes(1);
  });

  test("a clip that an app records streams, with a live dot and Replay", async () => {
    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource({ positionMs: 2_300, loop: true }), {
          stream: "streaming",
        }),
      }),
    );

    const shown = shownText();
    expect(shown).toContain("0:02 / 0:05");
    expect(shown).toContain("Streaming");
    expect(statusDot()).toMatchObject({ tone: "success", pulse: true });
    expect(renderer!.root.findByType(SidebarSwitch).props.checked).toBe(true);
    expect(hasButton("Play")).toBe(false);
    expect(button("Replay")["aria-label"]).toBe("Replay audio from start");
  });

  test("a clip without a recording call is ready", async () => {
    await mount(
      microphoneClient({ microphone: microphoneStatus(audioSource(), { stream: "idle" }) }),
    );
    expect(shownText()).toContain("Ready");
  });

  test("a finished clip says so and offers Replay", async () => {
    const replayMicrophoneAudio = mock<DeviceClient["replayMicrophoneAudio"]>(() => {});
    await mount(
      microphoneClient({
        // The backend can still report the call as streaming at the end of the file.
        microphone: microphoneStatus(audioSource({ positionMs: 5_400, finished: true }), {
          stream: "streaming",
        }),
        replayMicrophoneAudio,
      }),
    );

    const shown = shownText();
    expect(shown).toContain("0:05 / 0:05");
    expect(shown).toContain("Finished");
    expect(shown).not.toContain("Streaming");
    expect(statusDot()).toMatchObject({ tone: "info", pulse: false });
    await act(async () => button("Replay").onClick());
    expect(replayMicrophoneAudio).toHaveBeenCalledTimes(1);
  });

  test("formats long clips in minutes and seconds", async () => {
    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource({ positionMs: 65_000, durationMs: 754_000 })),
      }),
    );
    expect(shownText()).toContain("1:05 / 12:34");

    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource({ positionMs: -500, durationMs: Number.NaN })),
      }),
    );
    expect(shownText()).toContain("0:00 / 0:00");

    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource({ positionMs: 3_725_000, durationMs: 3_725_000 })),
      }),
    );
    expect(shownText()).toContain("1:02:05 / 1:02:05");
  });

  test("renders unavailable note when microphone.supported is false", async () => {
    await mount(
      microphoneClient({
        microphone: microphoneStatus(SILENCE, { supported: false }),
      }),
    );
    expect(shownText()).toContain("Not available for this device at the moment.");
    expect(renderer!.root.findAllByType(Button)).toHaveLength(0);
  });

  test("hides clip controls while browser capture is requesting or streaming over a prior clip", async () => {
    for (const browserMicrophoneState of ["requesting", "streaming"] as const) {
      await mount(
        microphoneClient({
          browserMicrophoneState,
          microphone: microphoneStatus(audioSource({ positionMs: 2_000 })),
        }),
      );
      expect(hasButton("Play")).toBe(false);
      expect(hasButton("Replay")).toBe(false);
      expect(hasButton("Clear")).toBe(false);
      expect(renderer!.root.findAllByType(SidebarSwitch)).toHaveLength(0);
      expect(hasButton("Choose audio…")).toBe(true);
    }
  });

  test("ignores an empty drag-and-drop payload", async () => {
    const setMicrophoneAudio = mock<DeviceClient["setMicrophoneAudio"]>(() => {});
    await mount(microphoneClient({ setMicrophoneAudio }));
    const drop = { preventDefault: mock(() => {}), dataTransfer: { files: [] } };
    await act(async () => dropSurface().onDrop(drop));
    expect(drop.preventDefault).toHaveBeenCalledTimes(1);
    expect(setMicrophoneAudio).not.toHaveBeenCalled();
  });

  test("Use browser mic starts capture from this browser", async () => {
    const startBrowserMicrophone = mock<DeviceClient["startBrowserMicrophone"]>(() => {});
    await mount(microphoneClient({ startBrowserMicrophone }));

    expect(button("Use browser mic").theme).toBe("secondary");
    await act(async () => button("Use browser mic").onClick());
    expect(startBrowserMicrophone).toHaveBeenCalledTimes(1);
  });

  test("the permission prompt can be cancelled", async () => {
    const stopBrowserMicrophone = mock<DeviceClient["stopBrowserMicrophone"]>(() => {});
    await mount(microphoneClient({ browserMicrophoneState: "requesting", stopBrowserMicrophone }));

    expect(shownText()).toContain("Requesting browser microphone…");
    expect(statusDot()).toMatchObject({ tone: "info", pulse: true });
    expect(hasButton("Use browser mic")).toBe(false);
    expect(button("Cancel").theme).toBe("secondary-destructive");
    await act(async () => button("Cancel").onClick());
    expect(stopBrowserMicrophone).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["streaming", "Streaming"],
    ["waiting", "Waiting for an app to record"],
    ["starting", "Waiting for an app to record"],
    ["paused", "Waiting for an app to record"],
  ] as const)("a live browser microphone in a %s call shows %s", async (stream, detail) => {
    const stopBrowserMicrophone = mock<DeviceClient["stopBrowserMicrophone"]>(() => {});
    await mount(
      microphoneClient({
        browserMicrophoneState: "streaming",
        microphone: microphoneStatus(streamSource(), { stream }),
        stopBrowserMicrophone,
      }),
    );

    const shown = shownText();
    expect(shown).toContain("Browser microphone live");
    expect(shown).toContain(detail);
    expect(shown).not.toContain("Paused: no app is recording");
    expect(statusDot()).toMatchObject({ tone: "danger", pulse: true });
    expect(hasButton("Use browser mic")).toBe(false);
    expect(hasButton("Clear")).toBe(false);
    expect(button("Stop browser mic").theme).toBe("secondary-destructive");
    await act(async () => button("Stop browser mic").onClick());
    expect(stopBrowserMicrophone).toHaveBeenCalledTimes(1);
  });

  test("device toolbar keeps a live indicator and quick Stop action while this browser captures", async () => {
    const idleHtml = renderToStaticMarkup(<StreamControls orientationUnavailable={null} />);
    expect(idleHtml).not.toContain("Mic live");
    expect(idleHtml).not.toContain("Stop browser microphone");

    const onStop = mock(() => {});
    await act(async () => {
      renderer = create(
        <StreamControls
          orientationUnavailable={null}
          browserMicrophone={{ state: "streaming", onStop }}
        />,
      );
    });
    expect(shownText()).toContain("Mic live");
    const statusNodes = renderer!.root.findAll((node) => node.props?.role === "status");
    expect(statusNodes).toHaveLength(1);
    expect(statusNodes[0]!.type).toBe("span");
    const stopBtn = button("Stop");
    expect(stopBtn.size).toBe("2xs");
    expect(stopBtn["aria-label"]).toBe("Stop browser microphone");
    await act(async () => stopBtn.onClick());
    expect(onStop).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.update(
        <StreamControls
          orientationUnavailable={null}
          browserMicrophone={{ state: "requesting", onStop }}
        />,
      );
    });
    expect(shownText()).toContain("Mic…");
    expect(button("Cancel").size).toBe("2xs");
    expect(button("Cancel")["aria-label"]).toBe("Cancel browser microphone request");
  });

  test("shows Paused: no app is recording for a paused clip or another client's paused stream", async () => {
    await mount(
      microphoneClient({
        microphone: microphoneStatus(audioSource(), { stream: "paused" }),
      }),
    );
    expect(shownText()).toContain("Paused: no app is recording");

    await mount(
      microphoneClient({
        microphone: microphoneStatus(streamSource("Another tab"), { stream: "paused" }),
      }),
    );
    expect(shownText()).toContain("Paused: no app is recording");
  });

  test("a stream from another client shows its label and can be cleared or taken over", async () => {
    const clearMicrophoneAudio = mock<DeviceClient["clearMicrophoneAudio"]>(() => {});
    const startBrowserMicrophone = mock<DeviceClient["startBrowserMicrophone"]>(() => {});
    await mount(
      microphoneClient({
        microphone: microphoneStatus(streamSource("Another tab"), { stream: "streaming" }),
        clearMicrophoneAudio,
        startBrowserMicrophone,
      }),
    );

    const shown = shownText();
    expect(shown).toContain("Another tab");
    expect(shown).toContain("Streaming");
    expect(statusDot()).toMatchObject({ tone: "info", pulse: true });
    expect(button("Use browser mic").disabled).toBe(false);
    expect(renderer!.root.findAllByType(SidebarSwitch)).toHaveLength(0);
    await act(async () => button("Clear").onClick());
    expect(clearMicrophoneAudio).toHaveBeenCalledTimes(1);
    await act(async () => button("Use browser mic").onClick());
    expect(startBrowserMicrophone).toHaveBeenCalledTimes(1);
  });

  test("a pending change locks every control and says that it updates", async () => {
    const setMicrophoneAudio = mock<DeviceClient["setMicrophoneAudio"]>(() => {});
    const client = microphoneClient({
      microphone: microphoneStatus(audioSource({ positionMs: 1_000 })),
      microphonePending: true,
      setMicrophoneAudio,
    });
    await mount(client);

    for (const label of ["Choose audio…", "Replay", "Clear", "Use browser mic"]) {
      expect(button(label).disabled).toBe(true);
    }
    expect(renderer!.root.findByType(SidebarSwitch).props.disabled).toBe(true);
    expect(fileInput().disabled).toBe(true);
    const surface = dropSurface();
    expect(surface.tabIndex).toBe(-1);
    expect(surface["aria-disabled"]).toBe(true);
    expect(surface.onClick).toBeUndefined();
    expect(surface.onKeyDown).toBeUndefined();
    // A drop on the locked surface does nothing. Without the handler, the browser opens the file.
    const dragOver = { preventDefault: mock(() => {}) };
    const drop = { preventDefault: mock(() => {}), dataTransfer: { files: [audioFile()] } };
    await act(async () => surface.onDragOver(dragOver));
    await act(async () => surface.onDrop(drop));
    expect(dragOver.preventDefault).toHaveBeenCalledTimes(1);
    expect(drop.preventDefault).toHaveBeenCalledTimes(1);
    expect(setMicrophoneAudio).not.toHaveBeenCalled();

    const markup = html(client);
    expect(markup).toMatch(/<span role="status"[^>]*>Updating microphone…<\/span>/);
    expect(buttonTag(markup, "Choose audio…")).toContain('disabled=""');
    expect(html(microphoneClient())).not.toContain('role="status"');
  });

  test("capture from this browser can stop or cancel while a change is pending", async () => {
    await mount(microphoneClient({ browserMicrophoneState: "streaming", microphonePending: true }));
    expect(button("Stop browser mic").disabled).toBeFalsy();
    await mount(
      microphoneClient({ browserMicrophoneState: "requesting", microphonePending: true }),
    );
    expect(button("Cancel").disabled).toBeFalsy();
  });

  test("picking a clip during live capture keeps live controls active if the upload is rejected", async () => {
    const setMicrophoneAudio = mock<DeviceClient["setMicrophoneAudio"]>(() => {});
    const stopBrowserMicrophone = mock<DeviceClient["stopBrowserMicrophone"]>(() => {});
    const liveStatus = microphoneStatus(
      { kind: "stream", label: "browser", sampleRate: 48_000, bufferedMs: 20, droppedMs: 0 },
      { stream: "streaming" },
    );
    await mount(
      microphoneClient({
        microphone: liveStatus,
        browserMicrophoneState: "streaming",
        setMicrophoneAudio,
        stopBrowserMicrophone,
      }),
    );

    const file = audioFile();
    await act(async () =>
      fileInput().onChange({ target: { files: [file], value: "C:\\fakepath\\greeting.wav" } }),
    );
    expect(setMicrophoneAudio).toHaveBeenCalledWith(file, { loop: false, label: "greeting.wav" });
    expect(stopBrowserMicrophone).not.toHaveBeenCalled();

    // After the server rejects the clip, the error alert renders while live capture stays active.
    const rejectedClient = microphoneClient({
      microphone: liveStatus,
      browserMicrophoneState: "streaming",
      microphoneError: "audio clip is longer than 10 minutes",
      stopBrowserMicrophone,
    });
    await mount(rejectedClient);
    expect(button("Stop browser mic").disabled).toBeFalsy();
    expect(statusDot().tone).toBe("danger");
    const markup = html(rejectedClient);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("audio clip is longer than 10 minutes");
  });

  test("reports a failed change and a failed audio call as alerts", () => {
    const alert = (markup: string) => markup.match(/<span role="alert"[^>]*>([^<]*)<\/span>/)?.[1];

    expect(alert(html(microphoneClient()))).toBeUndefined();
    expect(alert(html(microphoneClient({ microphoneError: "Microphone update failed" })))).toBe(
      "Microphone update failed",
    );
    expect(
      alert(
        html(
          microphoneClient({
            microphone: microphoneStatus(SILENCE, { lastError: "The emulator closed the call." }),
          }),
        ),
      ),
    ).toBe("The emulator closed the call.");
    // The client's own error is the newer one.
    expect(
      alert(
        html(
          microphoneClient({
            microphoneError: "Microphone update failed",
            microphone: microphoneStatus(SILENCE, { lastError: "The emulator closed the call." }),
          }),
        ),
      ),
    ).toBe("Microphone update failed");
  });

  test("uses design tokens for every color, and no literal color", () => {
    const markup = html(
      microphoneClient({
        microphone: microphoneStatus(audioSource({ positionMs: 1_000 }), { stream: "streaming" }),
        microphonePending: true,
        microphoneError: "Microphone update failed",
      }),
    );
    expect(markup).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});
