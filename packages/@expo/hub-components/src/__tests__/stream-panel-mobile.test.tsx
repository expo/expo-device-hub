import { describe, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceClient } from "@expo/hub-client";
import { StreamPanel } from "../dashboard/StreamPanel";
import { createGlobalStubs } from "./test-globals";

function makeClient(overrides: Partial<DeviceClient> = {}): DeviceClient {
  return {
    status: "streaming",
    framePresented: true,
    screen: { width: 375, height: 667 },
    deviceSettings: { appearance: "light" },
    deviceSettingsStatus: "ready",
    deviceSettingsPending: new Set(),
    capabilities: { clipboard: false, microphone: true },
    browserMicrophoneState: "idle",
    stopBrowserMicrophone: () => {},
    sendKeyEvents: () => {},
    ...overrides,
  } as unknown as DeviceClient;
}

const TEST_DEVICE = {
  id: "phone",
  name: "Test phone",
  platform: "ios" as const,
  version: "iOS 26.5",
  booted: true,
  physical: false,
  supported: true,
};

function render(width: number, visualHeight = 667, clientOverrides: Partial<DeviceClient> = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      innerWidth: width,
      innerHeight: 667,
      visualViewport: { width, height: visualHeight, offsetLeft: 0, offsetTop: 0 },
      matchMedia: () => ({ matches: true }),
    },
  });
  try {
    return renderToStaticMarkup(
      <StreamPanel
        device={TEST_DEVICE}
        client={makeClient(clientOverrides)}
        DeviceScreen={() => <div>Stream</div>}
        displayScreen={(screen) => screen ?? null}
      />,
    );
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("mobile hides the title and offers viewer keyboard and full screen controls", () => {
  const html = render(375);
  expect(html).not.toContain("Test phone");
  expect(html).toContain('aria-label="Full screen"');
  expect(html).toContain('aria-label="Keyboard"');
  expect(html).not.toContain('aria-label="Toggle inspector"');
  expect(html).toContain("font-size:16px");
});

test("mobile pins Full screen to the top-right corner as a plain icon button", () => {
  const html = render(375);
  const corner = html.match(/<div style="([^"]*)"><button[^>]*aria-label="Full screen"/)?.[1];
  const button = html.match(/<button[^>]*aria-label="Full screen"[^>]*>/)?.[0];

  expect(corner).toContain("position:absolute");
  expect(corner).toContain("top:calc(12px + env(safe-area-inset-top, 0px))");
  expect(corner).toContain("right:24px");
  expect(button).toContain("width:40px");
  expect(button).toContain("border:none");
  expect(button).toContain('aria-pressed="false"');
});

test("mobile keeps Full screen under the sidebar overlay", () => {
  const html = render(375);
  const corner = html.match(/<div style="([^"]*)"><button[^>]*aria-label="Full screen"/)?.[1];
  const zIndex = Number(corner?.match(/z-index:(\d+)/)?.[1]);

  // The overlay's backdrop is z-index 12 and its panel 13. A phone-width overlay covers the
  // whole screen, so a higher button would draw over the overlay's own close button.
  expect(zIndex).toBeLessThan(12);
});

test("mobile puts Keyboard in the toolbar, not in the corner controls", () => {
  const html = render(375);
  const toolbar = html.slice(html.indexOf('role="toolbar"'));

  expect(toolbar).toContain('aria-label="Keyboard"');
  expect(html.slice(0, html.indexOf('role="toolbar"'))).not.toContain('aria-label="Keyboard"');
});

test("desktop keeps its title and original controls", () => {
  const html = render(1280);
  expect(html).toContain("Test phone");
  expect(html).not.toContain('aria-label="Full screen"');
  expect(html).not.toContain('aria-label="Keyboard"');
  expect(html).toContain('aria-label="Go to home screen"');
  expect(html).not.toContain('aria-label="Toggle inspector"');
});

const toolbarWrapper = (html: string) =>
  html.match(/<div style="([^"]*)"><div role="toolbar"/)?.[1];

test("mobile shows the action bar while the keyboard is down", () => {
  expect(toolbarWrapper(render(375))).toContain("display:flex");
});

test("mobile hides every action bar button while the phone keyboard is up", () => {
  // The visual viewport shrinks by more than 120px when the soft keyboard is raised.
  const html = render(375, 300);

  expect(toolbarWrapper(html)).toContain("display:none");
});

test("mobile hides the corner Full screen button while the keyboard is up", () => {
  expect(render(375)).toContain('aria-label="Full screen"');
  expect(render(375, 300)).not.toContain('aria-label="Full screen"');
});

test("mobile gives the device the top room back while the keyboard is up", () => {
  const top = (html: string) =>
    html.match(/padding:calc\((\d+)px \+ env\(safe-area-inset-top, 0px\)\) 8px/)?.[1];

  expect(top(render(375))).toBe("56");
  expect(top(render(375, 300))).toBe("8");
});

test("mobile keeps the corner button box clear of the device's top edge", () => {
  const html = render(375);
  const corner = html.match(/<div style="([^"]*)"><button[^>]*aria-label="Full screen"/)?.[1];
  const buttonTop = Number(corner?.match(/top:calc\((\d+)px/)?.[1]);
  const deviceTop = Number(
    html.match(/padding:calc\((\d+)px \+ env\(safe-area-inset-top, 0px\)\) 8px/)?.[1],
  );

  // The button is 40px tall.
  expect(buttonTop + 40).toBeLessThanOrEqual(deviceTop);
});

describe("mobile browser microphone controls", () => {
  test("renders the microphone pill only inside the toolbar when the mobile toolbar is visible", () => {
    const html = render(375, 667, { browserMicrophoneState: "streaming" });
    expect(html).not.toContain('data-testid="mobile-microphone-controls"');
    expect(html.match(/aria-label="Stop browser microphone"/g)).toHaveLength(1);
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(html.slice(html.indexOf('role="toolbar"'))).toContain(
      'aria-label="Stop browser microphone"',
    );
  });

  test.each([
    ["streaming", "Mic live", "Stop browser microphone"],
    ["requesting", "Mic…", "Cancel browser microphone request"],
  ] as const)(
    "keeps a compact %s pill visible outside the hidden toolbar while the phone keyboard is up",
    (state, statusText, buttonLabel) => {
      const html = render(375, 300, { browserMicrophoneState: state });

      expect(toolbarWrapper(html)).toContain("display:none");
      expect(html).not.toContain('aria-label="Full screen"');
      expect(html).toContain('data-testid="mobile-microphone-controls"');
      // Reserves the 56px top row above the device frame so the floating pill (12px + 40px)
      // never overlaps or intercepts taps on the emulator screen.
      expect(html).toContain("padding:calc(56px + env(safe-area-inset-top, 0px)) 8px");
      expect(html).toContain(statusText);
      // Rendered once in the floating container and omitted from the hidden toolbar.
      expect(html.match(new RegExp(`aria-label="${buttonLabel}"`, "g"))).toHaveLength(1);
      expect(html.match(/role="status"/g)).toHaveLength(1);
      expect(html.slice(html.indexOf('role="toolbar"'))).not.toContain(buttonLabel);
      // Uses design tokens only — no literal colors.
      const pillStart = html.indexOf('data-testid="mobile-microphone-controls"');
      const pillSlice = html.slice(pillStart, html.indexOf('data-testid="device-frame-viewport"'));
      expect(pillSlice).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    },
  );

  test("omits the floating microphone pill when idle even with the toolbar hidden", () => {
    const html = render(375, 300, { browserMicrophoneState: "idle" });
    expect(html).not.toContain('data-testid="mobile-microphone-controls"');
    expect(html).not.toContain("Mic live");
    expect(html).not.toContain("Mic…");
  });

  function stubMobileDom(visualHeight = 667) {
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
    stubGlobal("requestAnimationFrame", () => 0);
    stubGlobal("document", {
      documentElement: { getAttribute: () => "ltr" },
      addEventListener() {},
      removeEventListener() {},
    });
    stubGlobal("window", {
      innerWidth: 375,
      innerHeight: 667,
      visualViewport: {
        width: 375,
        height: visualHeight,
        offsetLeft: 0,
        offsetTop: 0,
        addEventListener() {},
        removeEventListener() {},
      },
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    });
    return restoreGlobals;
  }

  test("keeps a compact pill pinned clear of Exit full screen in mobile full screen and stops capture", async () => {
    const restoreGlobals = stubMobileDom(667);

    const stopBrowserMicrophone = mock(() => {});
    let renderer: ReactTestRenderer | undefined;
    const renderPanel = (browserMicrophoneState: "idle" | "requesting" | "streaming") => (
      <StreamPanel
        device={TEST_DEVICE}
        client={makeClient({ browserMicrophoneState, stopBrowserMicrophone })}
        DeviceScreen={() => <div>Stream</div>}
        displayScreen={(screen) => screen ?? null}
      />
    );

    try {
      await act(async () => {
        renderer = create(renderPanel("streaming"));
      });

      // Normal mobile state: pill is in the toolbar, no floating pill.
      expect(
        renderer!.root.findAll(
          (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
        ),
      ).toHaveLength(0);
      expect(
        renderer!.root.findAll(
          (node) =>
            node.type === "button" && node.props?.["aria-label"] === "Stop browser microphone",
        ),
      ).toHaveLength(1);

      // Enter mobile full screen.
      const fullScreenBtn = renderer!.root.find(
        (node) => node.type === "button" && node.props?.["aria-label"] === "Full screen",
      );
      await act(async () => fullScreenBtn.props.onClick());

      const hostParent = (node: ReturnType<ReactTestRenderer["root"]["find"]>) => {
        let current = node.parent;
        while (current && typeof current.type !== "string") current = current.parent;
        return current!;
      };

      // Toolbar is hidden, Exit full screen is at top-right, and floating mic pill is at top-left.
      const toolbarNode = renderer!.root.find((node) => node.props?.role === "toolbar");
      expect(hostParent(toolbarNode).props.style.display).toBe("none");

      const exitButton = renderer!.root.find(
        (node) => node.type === "button" && node.props?.["aria-label"] === "Exit full screen",
      );
      const exitContainer = hostParent(exitButton);
      expect(exitContainer.props.style.right).toBe(24);
      expect(exitContainer.props.style.top).toBe("calc(12px + env(safe-area-inset-top, 0px))");

      const floatingNodes = renderer!.root.findAll(
        (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
      );
      expect(floatingNodes).toHaveLength(1);
      const floatingStyle = floatingNodes[0]!.props.style;
      expect(floatingStyle.position).toBe("absolute");
      expect(floatingStyle.left).toBe(24);
      expect(floatingStyle.right).toBeUndefined();
      expect(floatingStyle.top).toBe("calc(12px + env(safe-area-inset-top, 0px))");
      expect(floatingStyle.maxWidth).toBe("calc(100% - 100px)");
      expect(floatingStyle.zIndex).toBe(3);

      // Reserves the 56px top row while the floating pill is visible so it stays clear of the
      // device frame (12px top + 40px height = 52px <= 56px).
      const section = renderer!.root.findByType("section");
      expect(section.props.style.padding).toBe(
        "calc(56px + env(safe-area-inset-top, 0px)) 8px calc(8px + env(safe-area-inset-bottom, 0px))",
      );

      // Only one Stop button and one status region exist (no duplicate in the hidden toolbar).
      const stopButtons = renderer!.root.findAll(
        (node) =>
          node.type === "button" && node.props?.["aria-label"] === "Stop browser microphone",
      );
      expect(stopButtons).toHaveLength(1);
      expect(renderer!.root.findAll((node) => node.props?.role === "status")).toHaveLength(1);
      await act(async () => stopButtons[0]!.props.onClick());
      expect(stopBrowserMicrophone).toHaveBeenCalledTimes(1);

      // Requesting state shows Cancel in the floating pill and invokes stopBrowserMicrophone.
      await act(async () => renderer!.update(renderPanel("requesting")));
      const cancelButtons = renderer!.root.findAll(
        (node) =>
          node.type === "button" &&
          node.props?.["aria-label"] === "Cancel browser microphone request",
      );
      expect(cancelButtons).toHaveLength(1);
      await act(async () => cancelButtons[0]!.props.onClick());
      expect(stopBrowserMicrophone).toHaveBeenCalledTimes(2);

      // Idle hides the floating pill even while still in full screen and returns top padding to 8px.
      await act(async () => renderer!.update(renderPanel("idle")));
      expect(
        renderer!.root.findAll(
          (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
        ),
      ).toHaveLength(0);
      expect(section.props.style.padding).toBe(
        "calc(8px + env(safe-area-inset-top, 0px)) 8px calc(8px + env(safe-area-inset-bottom, 0px))",
      );

      // Returning to streaming and exiting full screen moves the pill back into the toolbar only.
      await act(async () => renderer!.update(renderPanel("streaming")));
      expect(
        renderer!.root.findAll(
          (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
        ),
      ).toHaveLength(1);
      const exitBtnAgain = renderer!.root.find(
        (node) => node.type === "button" && node.props?.["aria-label"] === "Exit full screen",
      );
      await act(async () => exitBtnAgain.props.onClick());
      expect(
        renderer!.root.findAll(
          (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
        ),
      ).toHaveLength(0);
      expect(
        renderer!.root.findAll(
          (node) =>
            node.type === "button" && node.props?.["aria-label"] === "Stop browser microphone",
        ),
      ).toHaveLength(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      restoreGlobals();
    }
  });

  test("floating pill stops capture and preserves keyboard focus while typing on mobile", async () => {
    const restoreGlobals = stubMobileDom(300);

    const stopBrowserMicrophone = mock(() => {});
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(
          <StreamPanel
            device={TEST_DEVICE}
            client={makeClient({ browserMicrophoneState: "streaming", stopBrowserMicrophone })}
            DeviceScreen={() => <div>Stream</div>}
            displayScreen={(screen) => screen ?? null}
          />,
        );
      });

      const floating = renderer!.root.find(
        (node) => node.props?.["data-testid"] === "mobile-microphone-controls",
      );
      const preventDefault = mock(() => {});
      floating.props.onMouseDownCapture({ preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);

      const stopBtn = renderer!.root.find(
        (node) =>
          node.type === "button" && node.props?.["aria-label"] === "Stop browser microphone",
      );
      await act(async () => stopBtn.props.onClick());
      expect(stopBrowserMicrophone).toHaveBeenCalledTimes(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      restoreGlobals();
    }
  });
});
