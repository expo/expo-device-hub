import { expect, test, mock } from "bun:test";
import { createElement, type DragEvent } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { UNSUPPORTED_INSTALL_FORMAT } from "@expo/hub-client";
import { Window } from "happy-dom";
import { useAppDrop } from "../dashboard/AppDrop";
import { Button } from "../primitives";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const DROP_AN_APP = "Drop a Simulator .app folder or a .tar.gz archive.";

/** The title, body and details of each notice, in order. */
function notices(renderer: ReactTestRenderer) {
  const part = (notice: ReactTestInstance, testId: string) =>
    notice.findAll(
      (node) => node.props["data-testid"] === testId && typeof node.type === "string",
    )[0]?.props.children;
  return renderer.root
    .findAll((node) => node.props["data-testid"] === "app-drop-notice" && node.type === "div")
    .map((notice) => ({
      title: part(notice, "app-drop-notice-title"),
      body: part(notice, "app-drop-notice-body"),
      details: part(notice, "app-drop-notice-details"),
    }));
}

// An install only, or an older Simulator server that installs without opening the app.
const NOT_OPENED = { opened: false };

test("queues valid apps and rejects invalid folders before the active install finishes", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const backend = {
    installFolder: mock(async () => {
      await pending;
      return NOT_OPENED;
    }),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "One.app"), new File([], "Two.tgz"), new File([], "Photos")],
          items: [
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, name: "One.app" }) },
            { kind: "file", webkitGetAsEntry: () => null },
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, name: "Photos" }) },
          ],
        },
      } as unknown as DragEvent);
    });
    expect(backend.installFolder).toHaveBeenCalledTimes(1);
    expect(backend.installFile).toHaveBeenCalledTimes(0);
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Waiting to upload Two.tgz");
    expect(content).toContain("Photos is not a Simulator app");
    expect(content).toContain("Drop a Simulator .app folder or a .tar.gz archive.");
    await act(async () => {
      finish();
      await pending;
    });
    expect(backend.installFile).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await act(async () => renderer?.unmount());
  }
});

test("keeps queued installs and their notices with the device that received the drop", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const firstBackend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (file: File) => {
      if (file.name === "First.tgz") await pending;
      return NOT_OPENED;
    }),
  };
  const secondBackend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (_file: File) => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness({ deviceId, backend }: { deviceId: string; backend: typeof firstBackend }) {
    const drop = useAppDrop(backend, deviceId);
    return createElement("section", drop.props, drop.notice);
  }
  const dropFiles = (names: string[]) =>
    renderer.root.findByType("section").props.onDrop({
      preventDefault() {},
      stopPropagation() {},
      dataTransfer: {
        files: names.map((name) => new File([], name)),
        items: names.map(() => ({ kind: "file", webkitGetAsEntry: () => null })),
      },
    } as unknown as DragEvent);
  try {
    await act(async () => {
      renderer = create(createElement(Harness, { deviceId: "device-a", backend: firstBackend }));
    });
    await act(async () => dropFiles(["First.tgz", "Second.tgz"]));
    expect(firstBackend.installFile).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(renderer.toJSON())).toContain("Waiting to upload Second.tgz");

    await act(async () => {
      renderer.update(createElement(Harness, { deviceId: "device-b", backend: secondBackend }));
    });
    expect(JSON.stringify(renderer.toJSON())).not.toContain("First.tgz");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Second.tgz");
    await act(async () => dropFiles(["Third.tgz"]));
    expect(secondBackend.installFile).toHaveBeenCalledTimes(0);
    await act(async () => {
      finish();
      await pending;
    });
    expect(firstBackend.installFile.mock.calls.map(([file]) => file.name)).toEqual([
      "First.tgz",
      "Second.tgz",
    ]);
    expect(secondBackend.installFile.mock.calls.map(([file]) => file.name)).toEqual(["Third.tgz"]);
    expect(JSON.stringify(renderer.toJSON())).toContain("Installed Third.tgz");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("First.tgz");
    await act(async () => {
      renderer.update(createElement(Harness, { deviceId: "device-a", backend: firstBackend }));
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("Installed First.tgz");
    expect(JSON.stringify(renderer.toJSON())).toContain("Installed Second.tgz");
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Third.tgz");
  } finally {
    finish();
    await act(async () => renderer?.unmount());
  }
});

test("accepts archives and gives folder guidance without the directory entry API", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (_file: File) => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "Archive.tgz"), new File([], "Folder.app")],
          items: [{ kind: "file" }, { kind: "file" }],
        },
      } as unknown as DragEvent);
    });
    expect(backend.installFile).toHaveBeenCalledTimes(1);
    expect(backend.installFile.mock.calls[0][0].name).toBe("Archive.tgz");
    expect(backend.installFolder).toHaveBeenCalledTimes(0);
    // Like the serve-sim preview: without a folder entry the browser cannot read the .app.
    expect(JSON.stringify(renderer.toJSON())).toContain("Cannot read Folder.app");
    expect(notices(renderer)[1]).toEqual({
      title: "Cannot read Folder.app",
      body: "Drop a .tar.gz archive instead. Folder drops can lose symlinks and file permissions.",
      details: undefined,
    });
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("queues an install on an insecure origin, where crypto.randomUUID is undefined", async () => {
  // Browsers expose randomUUID only in secure contexts, e.g. not on http://192.168.x.x.
  const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: real.getRandomValues.bind(real), subtle: real.subtle },
  });
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    expect(typeof (globalThis.crypto as Partial<Crypto>).randomUUID).toBe("undefined");
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "App.tgz")],
          items: [{ kind: "file", webkitGetAsEntry: () => null }],
        },
      } as unknown as DragEvent);
    });
    expect(backend.installFile).toHaveBeenCalledTimes(1);
    expect(notices(renderer).map(({ title }) => title)).toEqual(["Installed App.tgz"]);
  } finally {
    Object.defineProperty(globalThis, "crypto", saved);
    await act(async () => renderer?.unmount());
  }
});

test.each([
  [{ opened: true }, "Installed and opened Opened.tgz"],
  // An older Simulator server installs without opening the app.
  [NOT_OPENED, "Installed Opened.tgz"],
])("reports whether the dropped app opened: %p", async (result, text) => {
  const backend = {
    installFolder: mock(async () => result),
    installFile: mock(async (_file: File) => result),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: { files: [new File([], "Opened.tgz")], items: [{ kind: "file" }] },
      } as unknown as DragEvent);
    });
    const html = JSON.stringify(renderer.toJSON());
    expect(html).toContain(text);
    if (!result.opened) expect(html).not.toContain("opened");
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("dismisses a notice through the shared button with an accessible name", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "notes.txt")],
          items: [{ kind: "file", webkitGetAsEntry: () => null }],
        },
      } as unknown as DragEvent);
    });
    expect(renderer.root.findAllByType(Button)).toHaveLength(1);
    expect(JSON.stringify(renderer.toJSON())).toContain("Dismiss app upload");
    expect(JSON.stringify(renderer.toJSON())).toContain("Drop a Simulator .app folder");
    await act(async () => renderer.root.findByType("button").props.onClick());
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Drop a Simulator .app folder");
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("names device builds and .zip archives before any upload", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "MyApp.ipa"), new File([], "Build.ZIP")],
          items: [
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, name: "MyApp.ipa" }) },
            { kind: "file", webkitGetAsEntry: () => null },
          ],
        },
      } as unknown as DragEvent);
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Cannot install MyApp.ipa");
    expect(content).toContain("This is a device build.");
    expect(content).toContain("Cannot install Build.ZIP");
    expect(content).toContain("Zip archives are not supported.");
    expect(content).not.toContain("Use an archive for apps with symlinks");
    expect(backend.installFile).toHaveBeenCalledTimes(0);
    expect(backend.installFolder).toHaveBeenCalledTimes(0);
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("shows the shared install error text for host failures", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (file: File) => {
      // The host rejects an archive without a gzip header with the format text.
      if (file.name === "Damaged.tgz") throw new Error(`${UNSUPPORTED_INSTALL_FORMAT}\n`);
      throw new Error("simctl install failed\nAn error was encountered processing the command");
    }),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "Damaged.tgz"), new File([], "Broken.tgz")],
          items: [{ kind: "file" }, { kind: "file" }],
        },
      } as unknown as DragEvent);
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Cannot install Damaged.tgz");
    expect(content).toContain("This file is not a valid .tar.gz archive.");
    expect(content).not.toContain("Device .ipa builds");
    expect(content).toContain("Could not install Broken.tgz");
    // The body shows the first line; the full host output stays in the details.
    expect(notices(renderer)).toEqual([
      {
        title: "Cannot install Damaged.tgz",
        body: `This file is not a valid .tar.gz archive. ${DROP_AN_APP}`,
        details: undefined,
      },
      {
        title: "Could not install Broken.tgz",
        body: "simctl install failed",
        details: "simctl install failed\nAn error was encountered processing the command",
      },
    ]);
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("names an installed app that did not open without the raw host output", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (_file: File) => {
      throw new Error(
        "The app was installed but did not open.\nAn error was encountered processing the command (code=4)",
      );
    }),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: { files: [new File([], "Closed.tgz")], items: [{ kind: "file" }] },
      } as unknown as DragEvent);
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Installed Closed.tgz");
    expect(content).toContain("The app did not open. Open it from the Home Screen.");
    // The title names the app, the body says what to do, and the cause stays in the details.
    expect(notices(renderer)).toEqual([
      {
        title: "Installed Closed.tgz",
        body: "The app did not open. Open it from the Home Screen.",
        details: "An error was encountered processing the command (code=4)",
      },
    ]);
    expect(content).not.toContain("The app was installed but did not open.");
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("says an install may still finish when the connection closes after the install starts", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (file: File, progress: (value: number | null) => void) => {
      // The connection closes during the upload, before the install request.
      if (file.name === "Upload.tgz") throw new Error("exec-ws timeout");
      // The connection closes after the install request was sent.
      progress(null);
      throw new Error("exec-ws closed");
    }),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "Upload.tgz"), new File([], "App.tgz")],
          items: [{ kind: "file" }, { kind: "file" }],
        },
      } as unknown as DragEvent);
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Lost the connection to the Simulator. Drop the app again.");
    // The transport name stays in the details only.
    expect(notices(renderer)).toEqual([
      {
        title: "Could not install Upload.tgz",
        body: "Lost the connection to the Simulator. Drop the app again.",
        details: "exec-ws timeout",
      },
      {
        title: "Could not confirm that App.tgz installed",
        body: "Lost the connection to the Simulator. The install may still finish; check the device before you retry.",
        details: "exec-ws closed",
      },
    ]);
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("names each rejected input with the serve-sim preview's text", async () => {
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: [new File([], "Plain"), new File([], "Notes.txt")],
          items: [
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, name: "Plain" }) },
            { kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, name: "Notes.txt" }) },
          ],
        },
      } as unknown as DragEvent);
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Plain is not a Simulator app");
    expect(content).toContain("Cannot add Notes.txt");
    // The Hub takes apps only, so the guidance does not offer images or videos.
    expect(content).not.toContain("image");
    expect(notices(renderer)).toEqual([
      { title: "Plain is not a Simulator app", body: DROP_AN_APP, details: undefined },
      { title: "Cannot add Notes.txt", body: DROP_AN_APP, details: undefined },
    ]);
    expect(backend.installFile).toHaveBeenCalledTimes(0);
    expect(backend.installFolder).toHaveBeenCalledTimes(0);
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("maps every lost-connection message to one sentence for the install phase", async () => {
  const messages = ["exec-ws closed", "exec-ws timeout", "exec-ws error"];
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async (file: File, progress: (value: number | null) => void) => {
      const [phase, index] = file.name.split("-");
      if (phase === "install") progress(null);
      throw new Error(messages[Number.parseInt(index!, 10)]);
    }),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  const names = messages.flatMap((_, index) => [`upload-${index}.tgz`, `install-${index}.tgz`]);
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      renderer.root.findByType("section").props.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          files: names.map((name) => new File([], name)),
          items: names.map(() => ({ kind: "file" })),
        },
      } as unknown as DragEvent);
    });
    const bodies = notices(renderer).map(({ body }) => body);
    expect(bodies).toEqual(
      messages.flatMap(() => [
        "Lost the connection to the Simulator. Drop the app again.",
        "Lost the connection to the Simulator. The install may still finish; check the device before you retry.",
      ]),
    );
    for (const message of messages) expect(bodies.join("\n")).not.toContain(message);
  } finally {
    await act(async () => renderer?.unmount());
  }
});

test("cancels a file drop outside the panel, so the page does not open the file", async () => {
  const browser = new Window();
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: browser,
    configurable: true,
    writable: true,
  });
  // Released over the sidebar or the header: no drop target cancels it.
  const drag = (type: "dragover" | "drop", types: string[]) => {
    const event = new browser.Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types, dropEffect: "copy" };
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    browser.document.body.dispatchEvent(event);
    return { prevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect };
  };
  const backend = {
    installFolder: mock(async () => NOT_OPENED),
    installFile: mock(async () => NOT_OPENED),
  };
  let renderer!: ReactTestRenderer;
  function Harness() {
    const drop = useAppDrop(backend, "device-a");
    return createElement("section", drop.props, drop.notice);
  }
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    expect(drag("dragover", ["Files"])).toEqual({ prevented: true, dropEffect: "none" });
    expect(drag("drop", ["Files"]).prevented).toBe(true);
    // Text and links keep the browser default.
    expect(drag("drop", ["text/plain"]).prevented).toBe(false);
    await act(async () => renderer.unmount());
    expect(drag("drop", ["Files"]).prevented).toBe(false);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
    await browser.happyDOM.close();
  }
});
