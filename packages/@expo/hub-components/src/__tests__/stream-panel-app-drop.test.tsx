import { expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer, type TestRendererOptions } from "react-test-renderer";
import type { DeviceClient } from "@expo/hub-client";
import { StreamPanel } from "../dashboard/StreamPanel";
import { createGlobalStubs } from "./test-globals";

/** The callbacks of the connected ResizeObserver stubs. A test calls them to report a resize. */
const resizeCallbacks = new Set<() => void>();

/**
 * Renders a StreamPanel for `client`, then gives `check` the panel's section.
 * `createNodeMock` gives the elements that the panel measures their sizes.
 */
async function withPanel(
  platform: "ios" | "android",
  client: Record<string, unknown>,
  check: (section: () => ReturnType<ReactTestRenderer["root"]["findByType"]>) => Promise<void>,
  createNodeMock: NonNullable<TestRendererOptions["createNodeMock"]> = () => null,
) {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  stubGlobal("document", {
    documentElement: { getAttribute: () => "ltr" },
    addEventListener() {},
    removeEventListener() {},
  });
  stubGlobal("requestAnimationFrame", () => 0);
  resizeCallbacks.clear();
  stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    },
  );
  stubGlobal("window", {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: {
      width: 1280,
      height: 800,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener() {},
      removeEventListener() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <StreamPanel
          device={{
            id: "phone",
            name: "Phone",
            platform,
            version: "26",
            booted: true,
            physical: false,
            supported: true,
          }}
          client={
            {
              screen: { width: 375, height: 667 },
              capabilities: { clipboard: false },
              deviceSettings: {},
              deviceSettingsPending: new Set(),
              ...client,
            } as unknown as DeviceClient
          }
          DeviceScreen={() => null}
          displayScreen={(screen) => screen ?? null}
        />,
        { createNodeMock },
      );
    });
    await check(() => renderer!.root.findByType("section"));
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    restoreGlobals();
  }
}

const dropOf = (name: string) => ({
  preventDefault: mock(),
  stopPropagation() {},
  dataTransfer: {
    files: [new File([], name)],
    items: [{ kind: "file", webkitGetAsEntry: () => null }],
  },
});

// A drop that the panel does not cancel makes the browser open the file, which can
// unload the page and lose queued drops. An install does not use the video stream.
for (const status of ["connecting", "reconnecting", "error"] as const) {
  test(`a file drop while the stream is ${status} is cancelled and installs`, async () => {
    const appInstall = {
      installFile: mock(async (_file: File) => ({ opened: false })),
      installFolder: mock(async () => ({ opened: false })),
    };
    await withPanel("ios", { status, appInstall }, async (section) => {
      const dragOver = { preventDefault: mock(), dataTransfer: { types: ["Files"] } };
      await act(async () => section().props.onDragOver(dragOver));
      expect(dragOver.preventDefault).toHaveBeenCalledTimes(1);
      const drop = dropOf("App.tgz");
      await act(async () => section().props.onDrop(drop));
      expect(drop.preventDefault).toHaveBeenCalledTimes(1);
      expect(appInstall.installFile.mock.calls.map(([file]) => file.name)).toEqual(["App.tgz"]);
    });
  });
}

// Drops for another device can still be queued after a device switch, so a drop on a
// device without an install backend must not reach the browser either.
for (const [platform, client] of [
  ["ios", { status: "connecting", appInstall: null }],
  ["android", { status: "streaming" }],
] as const) {
  test(`a file drop on ${platform} without appInstall is cancelled and explained`, async () => {
    await withPanel(platform, client, async (section) => {
      const dragOver = { preventDefault: mock(), dataTransfer: { types: ["Files"] } };
      await act(async () => section().props.onDragOver(dragOver));
      expect(dragOver.preventDefault).toHaveBeenCalledTimes(1);
      const drop = dropOf("App.tgz");
      await act(async () => section().props.onDrop(drop));
      expect(drop.preventDefault).toHaveBeenCalledTimes(1);
      const titles = section()
        .findAll((node) => node.props["data-testid"] === "app-drop-notice-title")
        .filter((node) => typeof node.type === "string")
        .map((node) => node.props.children);
      expect(titles).toEqual(["Cannot install App.tgz"]);
    });
  });
}

// A landscape device in a narrow window limits the frame by width, so the toolbar
// that follows the frame sits well above the panel padding. The notices go above it.
test("drop notices sit above the toolbar's measured top edge", async () => {
  const rect = (top: number, bottom: number) => () => ({ top, bottom, height: bottom - top });
  await withPanel(
    "android",
    { status: "streaming" },
    async (section) => {
      await act(async () => section().props.onDrop(dropOf("App.tgz")));
      const [stack] = section().findAll(
        (node) => node.type === "div" && node.props["aria-live"] === "polite",
      );
      // The panel ends at 800 and the toolbar starts at 520: 280 px plus a 16 px gap.
      expect(stack!.props.style.bottom).toBe(296);
    },
    (element) => {
      if (element.type === "section") return { getBoundingClientRect: rect(0, 800) };
      if ((element.props as Record<string, unknown>)["data-testid"] === "device-controls") {
        return { getBoundingClientRect: rect(520, 568), offsetParent: null };
      }
      return null;
    },
  );
});

// A toolbar that wraps to a second row grows the frame viewport's bottom padding. That
// moves a width-limited frame and its toolbar up, but no observed element resizes.
test("drop notices move up when a taller toolbar moves the frame", async () => {
  const PANEL_HEIGHT = 800;
  const FRAME_HEIGHT = 300;
  const TOP_PADDING = 100;
  const GAP = 32;
  let toolbarHeight = 48;
  let readBottomPadding = () => 48 + GAP;
  // The frame is centered in the viewport's content box, and the toolbar sits below it.
  const toolbarTop = () => {
    const content = PANEL_HEIGHT - TOP_PADDING - readBottomPadding();
    return TOP_PADDING + (content - FRAME_HEIGHT) / 2 + FRAME_HEIGHT + GAP;
  };
  await withPanel(
    "android",
    { status: "streaming" },
    async (section) => {
      readBottomPadding = () => {
        const [viewport] = section().findAll(
          (node) => node.type === "div" && node.props["data-testid"] === "device-frame-viewport",
        );
        return Number(/(\d+)px$/.exec(viewport!.props.style.padding)![1]);
      };
      const stackBottom = () =>
        section().findAll((node) => node.type === "div" && node.props["aria-live"] === "polite")[0]!
          .props.style.bottom;
      await act(async () => section().props.onDrop(dropOf("App.tgz")));
      await act(async () => resizeCallbacks.forEach((callback) => callback()));
      // Toolbar top 592: 208 px plus a 16 px gap.
      expect(stackBottom()).toBe(224);
      // A second row of 40 px. The toolbar resizes before the padding changes.
      toolbarHeight = 88;
      await act(async () => resizeCallbacks.forEach((callback) => callback()));
      // The padding grows by 40 px, so the toolbar top moves up 20 px to 572.
      expect(toolbarTop()).toBe(572);
      expect(stackBottom()).toBe(244);
    },
    (element) => {
      if (element.type === "section") {
        return {
          getBoundingClientRect: () => ({ top: 0, bottom: PANEL_HEIGHT, height: PANEL_HEIGHT }),
        };
      }
      if ((element.props as Record<string, unknown>)["data-testid"] === "device-controls") {
        return {
          getBoundingClientRect: () => {
            const top = toolbarTop();
            return { top, bottom: top + toolbarHeight, height: toolbarHeight };
          },
          offsetParent: null,
        };
      }
      return null;
    },
  );
});
