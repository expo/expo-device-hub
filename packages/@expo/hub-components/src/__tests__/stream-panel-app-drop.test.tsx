import { expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceClient } from "@expo/hub-client";
import { StreamPanel } from "../dashboard/StreamPanel";
import { createGlobalStubs } from "./test-globals";

// A drop that the panel does not cancel makes the browser open the file, which can
// unload the page and lose queued drops. An install does not use the video stream.
for (const status of ["connecting", "reconnecting", "error"] as const) {
  test(`a file drop while the stream is ${status} is cancelled and installs`, async () => {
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
    const appInstall = {
      installFile: mock(async (_file: File) => ({ opened: false })),
      installFolder: mock(async () => ({ opened: false })),
    };
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(
          <StreamPanel
            device={{
              id: "phone",
              name: "Phone",
              platform: "ios",
              version: "26",
              booted: true,
              physical: false,
              supported: true,
            }}
            client={
              {
                status,
                screen: { width: 375, height: 667 },
                capabilities: { clipboard: false },
                deviceSettings: {},
                deviceSettingsPending: new Set(),
                appInstall,
              } as unknown as DeviceClient
            }
            DeviceScreen={() => null}
            displayScreen={(screen) => screen ?? null}
          />,
        );
      });
      const section = () => renderer!.root.findByType("section");
      const dragOver = { preventDefault: mock(), dataTransfer: { types: ["Files"] } };
      await act(async () => section().props.onDragOver(dragOver));
      expect(dragOver.preventDefault).toHaveBeenCalledTimes(1);
      const drop = {
        preventDefault: mock(),
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "App.tgz")],
          items: [{ kind: "file", webkitGetAsEntry: () => null }],
        },
      };
      await act(async () => section().props.onDrop(drop));
      expect(drop.preventDefault).toHaveBeenCalledTimes(1);
      expect(appInstall.installFile.mock.calls.map(([file]) => file.name)).toEqual(["App.tgz"]);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      restoreGlobals();
    }
  });
}
