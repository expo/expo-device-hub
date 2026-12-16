import { beforeEach, describe, expect, mock, test } from "bun:test";

import { createElement, type DragEvent } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  APP_FOLDER_GUIDANCE,
  APP_FOLDER_UNREADABLE,
} from "../../../../../@expo/hub-client/src/app-drop/folder";
import { UNSUPPORTED_INSTALL_FORMAT } from "../../../../../@expo/hub-client/src/app-drop/format";
import type { AppFolderEntry } from "../../../../../@expo/hub-client/src/app-drop/folder";
import { packAppFolder } from "../../../../../@expo/hub-client/src/app-drop/archive";

const actions: string[] = [];
const sentParams = new Map<string, Record<string, unknown>>();
let failure: string | undefined;
let failureMessage = "host operation failed";
// An older host strips `launch`, installs only, and replies without metadata.
let olderHost = false;
beforeEach(() => {
  actions.length = 0;
  sentParams.clear();
  failure = undefined;
  failureMessage = "host operation failed";
  olderHost = false;
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// This suite owns drop routing; the real worker is exercised by preview-drop.e2e.
void mock.module("../client/utils/pack-app-in-worker", () => ({ packAppInWorker: packAppFolder }));

void mock.module("../socket/client-control", () => ({
  runHostAction: async (action: string, params: Record<string, unknown> = {}) => {
    actions.push(action);
    sentParams.set(action, params);
    if (failure === "disconnect" && action === "upload.append")
      throw new Error("channel disconnected");
    if (action === failure) return { stdout: "", stderr: failureMessage, exitCode: 1 };
    if (action === "app.install" && params.launch === true && !olderHost)
      return { stdout: "", stderr: "", exitCode: 0, metadata: { opened: true } };
    return { stdout: "/tmp/staged-media", stderr: "", exitCode: 0 };
  },
}));

import { startHostPathDrop, useMediaDrop } from "../client/hooks/use-media-drop";

describe("startHostPathDrop", () => {
  test("dismisses the screenshot toast when a host screenshot path is dropped", async () => {
    const events: string[] = [];
    const done = startHostPathDrop({
      hostPath: "/Users/me/Desktop/serve-sim-screenshot.png",
      udid: "UDID",
      onUploadStart: (name, kind) => {
        events.push(`start:${name}:${kind}`);
        return "upload-1";
      },
      onUploadProgress: (id, progress) => {
        events.push(`progress:${id}:${String(progress)}`);
      },
      onUploadEnd: (id, ok) => {
        events.push(`end:${id}:${String(ok)}`);
      },
      onHostPathDrop: (path) => {
        events.push(`dismiss:${path}`);
      },
    });

    expect(events[0]).toBe("dismiss:/Users/me/Desktop/serve-sim-screenshot.png");
    expect(events[1]).toBe("start:serve-sim-screenshot.png:media");
    await done;
    expect(events).toContain("end:upload-1:true");
  });
});

type DropEvent = {
  type: string;
  name?: string;
  id?: string;
  ok?: boolean;
  message?: string;
  opened?: boolean;
};

test("rejects a non-app folder without staging or cleanup requests", async () => {
  const events = await dropFiles([new File([], "Photos")], {
    entries: [{ name: "Photos", isDirectory: true, isFile: false }],
  });
  expect(events.at(-1)).toMatchObject({ type: "end", ok: false, message: APP_FOLDER_GUIDANCE });
  expect(actions).toEqual([]);
});

// Mount the real hook and wait for each file's completion callback, not a timer.
async function dropFiles(
  files: File[],
  options: {
    enabled?: boolean;
    udid?: string | null;
    hostPath?: string;
    entries?: Array<AppFolderEntry | null>;
  } = {},
): Promise<DropEvent[]> {
  const events: DropEvent[] = [];
  const enabled = options.enabled ?? true;
  const udid = options.udid === null ? undefined : (options.udid ?? "UDID");
  const expected = enabled && udid ? (options.hostPath ? 1 : files.length) : 0;
  let finish!: () => void,
    completed = 0;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const complete = () => {
    if (++completed === expected) finish();
  };
  if (!expected) finish();
  let drop!: ReturnType<typeof useMediaDrop>;
  function Harness() {
    drop = useMediaDrop({
      enabled,
      udid,
      onUploadStart: (name) => {
        const id = String(events.length);
        events.push({ type: "start", name, id });
        return id;
      },
      onUploadProgress: (id) => {
        events.push({ type: "progress", id });
      },
      onUploadEnd: (id, ok, message, opened) => {
        events.push({ type: "end", id, ok, message, ...(opened === undefined ? {} : { opened }) });
        complete();
      },
      onUnsupported: (file) => {
        events.push({ type: "unsupported", name: file.name });
        complete();
      },
      onHostPathDrop: (name) => {
        events.push({ type: "host", name });
      },
    });
    return null;
  }
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    await act(async () => {
      await drop.dropZoneProps.onDrop({
        preventDefault() {},
        stopPropagation() {},
        dataTransfer: {
          getData: () => options.hostPath ?? "",
          files,
          items: options.entries?.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry })),
        },
      } as unknown as DragEvent);
      await done;
    });
    return events;
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
  }
}

const photo = (name = "photo.png") => new File(["image"], name, { type: "image/png" });

test("folder packing is serial while a mixed media drop can proceed", async () => {
  let active = 0,
    peak = 0;
  const folder = (name: string): AppFolderEntry => ({
    name,
    isDirectory: true,
    isFile: false,
    createReader() {
      let done = false;
      return {
        readEntries(ok) {
          if (done) {
            ok([]);
            return;
          }
          done = true;
          ok([
            {
              name: "Info.plist",
              isDirectory: false,
              isFile: true,
              file(callback) {
                peak = Math.max(peak, ++active);
                setTimeout(() => {
                  active--;
                  callback(new File(["plist"], "Info.plist"));
                }, 10);
              },
            },
          ]);
        },
      };
    },
  });
  const result = await dropFiles([new File([], "One.app"), photo(), new File([], "Two.app")], {
    entries: [folder("One.app"), null, folder("Two.app")],
  });
  expect(result.filter((e) => e.type === "end").every((e) => e.ok)).toBe(true);
  expect(actions.filter((action) => action === "app.install")).toHaveLength(2);
  expect(actions.indexOf("media.add")).toBeLessThan(actions.indexOf("app.install"));
  expect(peak).toBe(1);
});

test.each(["upload.append", "app.install"])(
  "folder drops preserve the host %s error",
  async (action) => {
    failure = action;
    failureMessage = "App installation timed out.";
    const result = await dropFiles([new File([], "Build.app")], {
      entries: [
        {
          name: "Build.app",
          isDirectory: true,
          isFile: false,
          createReader: () => ({
            readEntries(ok) {
              ok([]);
            },
          }),
        },
      ],
    });
    expect(result.at(-1)).toMatchObject({ type: "end", ok: false, message: failureMessage });
    expect(actions.at(-1)).toBe("upload.remove");
  },
);

test("an unreadable Build.app folder gives archive advice", async () => {
  const result = await dropFiles([new File([], "Build.app")], {
    entries: [{ name: "Build.app", isDirectory: true, isFile: false }],
  });
  expect(result.at(-1)).toMatchObject({ type: "end", ok: false, message: APP_FOLDER_UNREADABLE });
  expect(actions.some((action) => action === "upload.append" || action === "app.install")).toBe(
    false,
  );
});

test("a browser without folder entries gives an archive alternative", async () => {
  const result = await dropFiles([new File([], "Build.app")]);
  expect(result.at(-1)).toMatchObject({ type: "end", ok: false, message: APP_FOLDER_UNREADABLE });
  expect(actions).toEqual([]);
});

test.each([
  { name: "Build.zip", type: "application/zip" },
  { name: "BUILD.ZIP", type: "" },
  { name: "Device.ipa", type: "application/octet-stream" },
  { name: "Build.zip", type: "image/png" },
  { name: "BUILD.ZIP", type: "video/mp4" },
  { name: "Device.ipa", type: "image/jpeg" },
])(
  "archive drop reports Simulator-build guidance before classification: %j",
  async ({ name, type }) => {
    const events = await dropFiles([new File(["archive"], name, { type })]);
    expect(events.filter((e) => e.type === "end")).toEqual([
      { type: "end", id: "0", ok: false, message: UNSUPPORTED_INSTALL_FORMAT },
    ]);
    expect(events.some((e) => e.type === "unsupported" || e.type === "progress")).toBe(false);
    expect(actions).toEqual([]);
  },
);

test.each([{ enabled: false }, { udid: null }])(
  "disabled or missing-device drops do nothing: %j",
  async (options) => {
    expect(
      await dropFiles([photo(), photo("Build.zip")], { ...options, hostPath: "/host/image.png" }),
    ).toEqual([]);
    expect(actions).toEqual([]);
  },
);

test("a mixed drop reports rejected files while valid media completes and is cleaned up", async () => {
  const events = await dropFiles([
    new File(["archive"], "Build.zip", { type: "application/zip" }),
    new File(["text"], "notes.txt", { type: "text/plain" }),
    photo(),
  ]);
  expect(events.filter((e) => e.type === "unsupported")).toEqual([
    { type: "unsupported", name: "notes.txt" },
  ]);
  const ends = events.filter((e) => e.type === "end");
  expect(ends).toHaveLength(2);
  expect(ends[0]).toMatchObject({ ok: false, message: UNSUPPORTED_INSTALL_FORMAT });
  expect(ends[1]).toMatchObject({ ok: true });
  expect(actions).toEqual(["upload.append", "media.add", "upload.remove"]);
  // Only app installs ask the host to open what they added.
  expect(sentParams.get("media.add")).not.toHaveProperty("launch");
});

test("a host screenshot takes precedence over files and reports host failure without uploading", async () => {
  failure = "media.add";
  const events = await dropFiles([photo()], { hostPath: "/host/screenshot.png" });
  expect(events[0]).toEqual({ type: "host", name: "/host/screenshot.png" });
  expect(events.at(-1)).toMatchObject({ type: "end", ok: false, message: "host operation failed" });
  expect(actions).toEqual(["media.add"]);
});

test.each(["upload.append", "media.add", "disconnect"])(
  "media drop surfaces %s failure and removes the upload",
  async (action) => {
    failure = action;
    const events = await dropFiles([photo()]);
    expect(events.at(-1)).toMatchObject({
      type: "end",
      ok: false,
      message: action === "disconnect" ? "channel disconnected" : "host operation failed",
    });
    expect(actions.at(-1)).toBe("upload.remove");
    expect(actions.filter((a) => a === "media.add")).toHaveLength(action === "media.add" ? 1 : 0);
  },
);

test.each(["build.tar.gz", "build.tgz", "BUILD.TAR.GZ"])(
  "a supported app archive reaches installation: %s",
  async (name) => {
    const events = await dropFiles([new File(["app archive"], name, { type: "application/gzip" })]);
    expect(events.filter((event) => event.type === "end")).toEqual([
      expect.objectContaining({ ok: true }),
    ]);
    expect(actions).toEqual(["upload.append", "app.install", "upload.remove"]);
    expect(sentParams.get("app.install")).toMatchObject({ launch: true });
  },
);

test("cancels a file drop outside the drop zone, so the page does not open the file", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const page = new EventTarget();
  Object.defineProperty(globalThis, "window", { value: page, configurable: true, writable: true });
  // Released over an error toast or the page padding: no drop target cancels it.
  const drag = (type: "dragover" | "drop", types: string[]) => {
    const event = new Event(type, { cancelable: true });
    const dataTransfer = { types, dropEffect: "copy" };
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    page.dispatchEvent(event);
    return { prevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect };
  };
  function Harness() {
    useMediaDrop({
      enabled: true,
      udid: "UDID",
      onUploadStart: () => "id",
      onUploadProgress: () => {},
      onUploadEnd: () => {},
      onUnsupported: () => {},
    });
    return null;
  }
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(createElement(Harness));
    });
    expect(drag("dragover", ["Files"])).toEqual({ prevented: true, dropEffect: "none" });
    expect(drag("drop", ["Files"]).prevented).toBe(true);
    // Text and links keep the browser default.
    expect(drag("drop", ["text/plain"]).prevented).toBe(false);
    await act(async () => {
      renderer?.unmount();
    });
    expect(drag("drop", ["Files"]).prevented).toBe(false);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

const appFolder = (): AppFolderEntry => ({
  name: "Build.app",
  isDirectory: true,
  isFile: false,
  createReader: () => ({
    readEntries(ok) {
      ok([]);
    },
  }),
});

test.each([
  { olderHost: false, opened: true },
  { olderHost: true, opened: false },
])("an app drop reports opened only when the host says so: %j", async (host) => {
  olderHost = host.olderHost;
  const archive = await dropFiles([new File(["app"], "build.tgz", { type: "application/gzip" })]);
  expect(archive.filter((e) => e.type === "end")).toEqual([
    expect.objectContaining({ ok: true, opened: host.opened }),
  ]);
  const folder = await dropFiles([new File([], "Build.app")], { entries: [appFolder()] });
  expect(folder.filter((e) => e.type === "end")).toEqual([
    expect.objectContaining({ ok: true, opened: host.opened }),
  ]);
});

test("a media drop never reports an opened app", async () => {
  const events = await dropFiles([photo()]);
  expect(events.filter((e) => e.type === "end")).toEqual([
    expect.objectContaining({ ok: true, opened: false }),
  ]);
});
