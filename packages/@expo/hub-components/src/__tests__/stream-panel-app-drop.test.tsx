import { expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer, type TestRendererOptions } from "react-test-renderer";
import type { DeviceClient } from "@expo/hub-client";
import { StreamPanel } from "../dashboard/StreamPanel";
import { createGlobalStubs } from "./test-globals";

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
  stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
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
