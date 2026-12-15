import { expect, spyOn, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import type { BrowserMicrophoneFrameGrant, DeviceClient } from "@expo/hub-client";

import { CLIPBOARD_TOASTER_ID } from "../dashboard/ClipboardToast";
import {
  MICROPHONE_FRAME_GRANT_TEXT,
  MicrophoneFrameGrantToast,
  useMicrophoneFrameGrantToast,
  type MicrophoneFrameGrantToastDeps,
} from "../dashboard/MicrophoneFrameGrantToast";
import { StreamPanel } from "../dashboard/StreamPanel";
import { createGlobalStubs } from "./test-globals";

function Harness({ enabled, deps }: { enabled: boolean; deps?: MicrophoneFrameGrantToastDeps }) {
  useMicrophoneFrameGrantToast(enabled, deps);
  return null;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function renderToastElement(shown: ReturnType<typeof spyOn>, index = 0): string {
  const renderFn = shown.mock.calls[index]?.[0] as
    | ((id: string | number) => React.ReactElement)
    | undefined;
  expect(typeof renderFn).toBe("function");
  return renderToStaticMarkup(renderFn!("test-id"));
}

test("shows the allowed-grant toast after mount on the device toaster", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{ takeGrant: () => "allowed", mayAllow: async () => true }}
        />,
      );
    });
    // Waits until after the initial commit so the toaster is mounted first.
    expect(shown).not.toHaveBeenCalled();

    await act(async () => flush());
    expect(shown).toHaveBeenCalledTimes(1);
    const options = shown.mock.calls[0]![1]!;
    expect(options).toMatchObject({ toasterId: CLIPBOARD_TOASTER_ID, duration: 5000 });
    const markup = renderToastElement(shown);
    expect(markup).toContain(MICROPHONE_FRAME_GRANT_TEXT.allowed);
    expect(markup).toContain('data-grant="allowed"');

    // Disabling (e.g. switching to a non-microphone device) dismisses the shown toast.
    await act(async () => {
      renderer!.update(
        <Harness
          enabled={false}
          deps={{ takeGrant: () => "allowed", mayAllow: async () => true }}
        />,
      );
    });
    expect(dismissed).toHaveBeenCalledWith(options.id);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    shown.mockRestore();
    dismissed.mockRestore();
    restoreGlobals();
  }
});

test("shows the unknown-grant toast when no Permissions Policy API is present", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{ takeGrant: () => "unknown", mayAllow: async () => true }}
        />,
      );
    });
    await act(async () => flush());
    expect(shown).toHaveBeenCalledTimes(1);
    const markup = renderToastElement(shown);
    expect(markup).toContain(MICROPHONE_FRAME_GRANT_TEXT.unknown);
    expect(markup).toContain('data-grant="unknown"');
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("shows no toast when there is no grant, browser denies microphone, or hook is disabled", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  try {
    let mayAllowCalls = 0;
    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{
            takeGrant: () => null,
            mayAllow: async () => {
              mayAllowCalls++;
              return true;
            },
          }}
        />,
      );
    });
    await act(async () => flush());
    expect(shown).not.toHaveBeenCalled();
    expect(mayAllowCalls).toBe(0);
    await act(async () => renderer!.unmount());
    renderer = undefined;

    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{ takeGrant: () => "allowed", mayAllow: async () => false }}
        />,
      );
    });
    await act(async () => flush());
    expect(shown).not.toHaveBeenCalled();
    await act(async () => renderer!.unmount());
    renderer = undefined;

    let takeCalls = 0;
    await act(async () => {
      renderer = create(
        <Harness
          enabled={false}
          deps={{
            takeGrant: () => {
              takeCalls++;
              return "allowed";
            },
            mayAllow: async () => true,
          }}
        />,
      );
    });
    await act(async () => flush());
    expect(takeCalls).toBe(0);
    expect(shown).not.toHaveBeenCalled();
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("unmounting before the timer or before mayAllow resolves cancels without showing", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  try {
    // Unmount before timer fires: does not even consume the sessionStorage marker.
    let takeCalls = 0;
    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{
            takeGrant: () => {
              takeCalls++;
              return "allowed";
            },
            mayAllow: async () => true,
          }}
        />,
      );
    });
    await act(async () => renderer!.unmount());
    renderer = undefined;
    await act(async () => flush());
    expect(takeCalls).toBe(0);
    expect(shown).not.toHaveBeenCalled();

    // Unmount while mayAllow is still pending: does not show once it resolves.
    let resolveMayAllow!: (allowed: boolean) => void;
    const mayAllowPromise = new Promise<boolean>((resolve) => {
      resolveMayAllow = resolve;
    });
    await act(async () => {
      renderer = create(
        <Harness
          enabled={true}
          deps={{ takeGrant: () => "allowed", mayAllow: () => mayAllowPromise }}
        />,
      );
    });
    await act(async () => flush());
    await act(async () => renderer!.unmount());
    renderer = undefined;
    resolveMayAllow(true);
    await act(async () => flush());
    expect(shown).not.toHaveBeenCalled();
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("StreamPanel shows the grant toast after reload when framed with microphone capability", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  class Element {}
  stubGlobal("HTMLElement", Element);
  stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const storage = new Map<string, string>([
    ["serve-sim:frame-permission-requested:microphone", "1"],
  ]);
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  stubGlobal("document", {
    documentElement: { getAttribute: () => "ltr" },
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "microphone" },
    addEventListener() {},
    removeEventListener() {},
  });
  stubGlobal("requestAnimationFrame", () => 0);
  stubGlobal("navigator", {
    permissions: { query: async () => ({ state: "prompt" }) },
  });
  const win = {
    parent: { postMessage() {} },
    sessionStorage,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  stubGlobal("window", win);

  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  const androidClient = {
    platform: "android",
    status: "streaming",
    screen: { width: 412, height: 915 },
    capabilities: { clipboard: false, microphone: true },
    clipboardPending: null,
    deviceSettings: {},
    deviceSettingsPending: new Set(),
  } as unknown as DeviceClient;
  const androidDevice = {
    id: "emulator-5554",
    name: "Pixel 9",
    platform: "android" as const,
    version: "15",
    booted: true,
    physical: false,
    supported: true,
  };
  try {
    await act(async () => {
      renderer = create(
        <StreamPanel
          device={androidDevice}
          client={androidClient}
          DeviceScreen={() => null}
          displayScreen={(screen) => screen ?? null}
        />,
      );
    });
    await act(async () => flush());
    expect(shown).toHaveBeenCalledTimes(1);
    expect(storage.has("serve-sim:frame-permission-requested:microphone")).toBe(false);
    const markup = renderToastElement(shown);
    expect(markup).toContain(MICROPHONE_FRAME_GRANT_TEXT.allowed);
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("does not re-consume a marker on enabled true -> false -> true toggle and dismisses when capture starts", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let renderer: ReactTestRenderer | undefined;
  try {
    let takeCalls = 0;
    const deps: MicrophoneFrameGrantToastDeps = {
      takeGrant: () => {
        takeCalls++;
        return takeCalls === 1 ? null : "unknown";
      },
      mayAllow: async () => true,
    };
    await act(async () => {
      renderer = create(<Harness enabled={true} deps={deps} />);
    });
    await act(async () => flush());
    expect(takeCalls).toBe(1);
    expect(shown).not.toHaveBeenCalled();

    // Switching devices toggles enabled false -> true within the same load: must not re-check.
    await act(async () => renderer!.update(<Harness enabled={false} deps={deps} />));
    await act(async () => renderer!.update(<Harness enabled={true} deps={deps} />));
    await act(async () => flush());
    expect(takeCalls).toBe(1);
    expect(shown).not.toHaveBeenCalled();
    await act(async () => renderer!.unmount());
    renderer = undefined;

    // Starting browser mic capture (dismiss: true) dismisses an active grant toast immediately.
    const activeDeps: MicrophoneFrameGrantToastDeps = {
      takeGrant: () => "allowed",
      mayAllow: async () => true,
    };
    await act(async () => {
      renderer = create(<Harness enabled={true} deps={activeDeps} />);
    });
    await act(async () => flush());
    expect(shown).toHaveBeenCalledTimes(1);
    const toastId = shown.mock.calls[0]![1]!.id;
    await act(async () => {
      renderer!.update(<Harness enabled={true} deps={{ ...activeDeps, dismiss: true }} />);
    });
    expect(dismissed).toHaveBeenCalledWith(toastId);
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("StreamPanel wires browserMicrophone controls only for requesting/streaming and dismisses grant toast", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  class Element {}
  stubGlobal("HTMLElement", Element);
  stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const storage = new Map<string, string>([
    ["serve-sim:frame-permission-requested:microphone", "1"],
  ]);
  stubGlobal("document", {
    documentElement: { getAttribute: () => "ltr" },
    permissionsPolicy: { allowsFeature: (feature: string) => feature === "microphone" },
    addEventListener() {},
    removeEventListener() {},
  });
  stubGlobal("requestAnimationFrame", () => 0);
  stubGlobal("navigator", {
    permissions: { query: async () => ({ state: "prompt" }) },
  });
  stubGlobal("window", {
    parent: { postMessage() {} },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });

  const shown = spyOn(toast, "custom").mockImplementation(() => "test");
  const dismissed = spyOn(toast, "dismiss").mockImplementation(() => "test");
  let stopCalls = 0;
  let renderer: ReactTestRenderer | undefined;
  const androidDevice = {
    id: "emulator-5554",
    name: "Pixel 9",
    platform: "android" as const,
    version: "15",
    booted: true,
    physical: false,
    supported: true,
  };
  const makeClient = (browserMicrophoneState: "idle" | "requesting" | "streaming") =>
    ({
      platform: "android",
      status: "streaming",
      screen: { width: 412, height: 915 },
      capabilities: { clipboard: false, microphone: true },
      clipboardPending: null,
      deviceSettings: {},
      deviceSettingsPending: new Set(),
      browserMicrophoneState,
      stopBrowserMicrophone: () => {
        stopCalls++;
      },
    }) as unknown as DeviceClient;
  try {
    await act(async () => {
      renderer = create(
        <StreamPanel
          device={androidDevice}
          client={makeClient("idle")}
          DeviceScreen={() => null}
          displayScreen={(screen) => screen ?? null}
        />,
      );
    });
    await act(async () => flush());
    expect(shown).toHaveBeenCalledTimes(1);
    const toastId = shown.mock.calls[0]![1]!.id;
    expect(
      renderer!.root.findAll((n) => n.props?.["aria-label"] === "Stop browser microphone"),
    ).toHaveLength(0);

    // Transition to streaming -> pill appears, Stop invokes client.stopBrowserMicrophone(), toast dismissed.
    await act(async () => {
      renderer!.update(
        <StreamPanel
          device={androidDevice}
          client={makeClient("streaming")}
          DeviceScreen={() => null}
          displayScreen={(screen) => screen ?? null}
        />,
      );
    });
    expect(dismissed).toHaveBeenCalledWith(toastId);
    const stopButtons = renderer!.root.findAll(
      (n) => n.type === "button" && n.props?.["aria-label"] === "Stop browser microphone",
    );
    expect(stopButtons).toHaveLength(1);
    await act(async () => stopButtons[0]!.props.onClick());
    expect(stopCalls).toBe(1);
  } finally {
    try {
      if (renderer) await act(async () => renderer!.unmount());
    } finally {
      shown.mockRestore();
      dismissed.mockRestore();
      restoreGlobals();
    }
  }
});

test("MicrophoneFrameGrantToast renders accessible status markup with design tokens only", () => {
  for (const grant of ["allowed", "unknown"] as BrowserMicrophoneFrameGrant[]) {
    const markup = renderToStaticMarkup(<MicrophoneFrameGrantToast grant={grant} />);
    expect(markup).toContain('role="status"');
    expect(markup).toContain(MICROPHONE_FRAME_GRANT_TEXT[grant]);
    expect(markup).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  }
});
