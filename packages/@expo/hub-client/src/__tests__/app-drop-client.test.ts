import { afterEach, expect, mock, test } from "bun:test";
import { createAppInstallBackend } from "../app-drop/client";
import { APP_FOLDER_GUIDANCE, type AppFolderEntry } from "../app-drop/folder";
import { UNSUPPORTED_INSTALL_FORMAT } from "../app-drop/format";
import type { DeviceClient } from "../types";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
afterEach(restoreGlobals);

type Frame = { id?: number; token?: string; action?: string; params?: Record<string, unknown> };

/** A serve-sim exec-ws that answers every frame on its own. */
function fakeHost(
  installReply: object = { stdout: "", stderr: "", exitCode: 0, metadata: { opened: true } },
) {
  const sockets: Array<{
    url: string;
    protocols?: string | string[];
    frames: Frame[];
    closed: boolean;
  }> = [];
  stubGlobal(
    "WebSocket",
    class {
      readyState = 0;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      readonly record;
      constructor(url: string, protocols?: string | string[]) {
        this.record = { url, protocols, frames: [] as Frame[], closed: false };
        sockets.push(this.record);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: string) {
        const frame = JSON.parse(data) as Frame;
        this.record.frames.push(frame);
        const reply = (value: object) =>
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(value) }));
        if (frame.token) reply({ ready: true });
        else if (frame.action === "upload.append")
          reply({ id: frame.id, stdout: "/staged\n", stderr: "", exitCode: 0 });
        else if (frame.action === "app.install") reply({ id: frame.id, ...installReply });
        else if (frame.action) reply({ id: frame.id, stdout: "", stderr: "", exitCode: 0 });
      }
      close() {
        this.record.closed = true;
      }
    },
  );
  const actions = () => sockets.flatMap((socket) => socket.frames.flatMap((f) => f.action ?? []));
  return { sockets, actions };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.each([
  ["Device.ipa", UNSUPPORTED_INSTALL_FORMAT],
  ["Build.zip", UNSUPPORTED_INSTALL_FORMAT],
  ["notes.txt", APP_FOLDER_GUIDANCE],
])("refuses %s before it opens a connection", async (name, message) => {
  const { sockets } = fakeHost();
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U");
  await expect(backend.installFile(new File(["x"], name), () => {})).rejects.toThrow(message);
  expect(sockets).toEqual([]);
});

test("installs over its own authenticated connection and closes it after the last install", async () => {
  const { sockets, actions } = fakeHost();
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", {
    protocols: ["serve-sim.token.abc"],
    idleMs: 20,
  });
  const progress: Array<number | null> = [];
  // The dashboard queue starts the next item as soon as the previous one ends.
  await backend
    .installFile(new File(["one"], "One.tgz"), (value) => progress.push(value))
    .then(() => backend.installFile(new File(["two"], "Two.tgz"), () => {}));
  expect(sockets).toHaveLength(1);
  expect(sockets[0]).toMatchObject({
    url: "ws://hub.test/exec-ws",
    protocols: ["serve-sim.token.abc"],
    closed: false,
  });
  expect(sockets[0]!.frames[0]).toEqual({ token: "secret" });
  await settle();
  expect(actions()).toEqual([
    "upload.append",
    "app.install",
    "upload.remove",
    "upload.append",
    "app.install",
    "upload.remove",
  ]);
  const install = sockets[0]!.frames.find((frame) => frame.action === "app.install")!;
  expect(install.params).toMatchObject({ udid: "U" });
  expect(progress.at(-1)).toBeNull();

  await wait(40);
  expect(sockets[0]!.closed).toBe(true);
  // The next drop opens a new connection.
  await backend.installFile(new File(["three"], "Three.tgz"), () => {});
  expect(sockets).toHaveLength(2);
  expect(sockets[1]!.closed).toBe(false);
  await wait(40);
});

test("installs on an insecure origin, where crypto.randomUUID is undefined", async () => {
  // Browsers expose randomUUID only in secure contexts, e.g. not on http://192.168.x.x.
  const real = globalThis.crypto;
  stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real), subtle: real.subtle });
  expect(typeof (globalThis.crypto as Partial<Crypto>).randomUUID).toBe("undefined");
  const { sockets, actions } = fakeHost();
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 });
  await backend.installFile(new File(["x"], "App.tgz"), () => {});
  await settle();
  expect(actions()).toEqual(["upload.append", "app.install", "upload.remove"]);
  const install = sockets[0]!.frames.find((frame) => frame.action === "app.install")!;
  expect(install.params!.uploadId).toMatch(
    /^serve-sim-install-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tgz$/,
  );
  await wait(20);
});

test("asks the host to open an installed archive and reports that it opened", async () => {
  const { sockets } = fakeHost();
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 });
  expect(await backend.installFile(new File(["archive"], "App.tgz"), () => {})).toEqual({
    opened: true,
  });
  const install = sockets[0]!.frames.find((frame) => frame.action === "app.install")!;
  expect(install.params).toMatchObject({ udid: "U", launch: true });
  await wait(30);
});

test("reports an app as not opened when the host does not say it opened", async () => {
  // A host without the `launch` option strips it, installs only, and replies exit 0.
  fakeHost({ stdout: "", stderr: "", exitCode: 0 });
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 });
  expect(await backend.installFile(new File(["archive"], "App.tgz"), () => {})).toEqual({
    opened: false,
  });
  await wait(30);
});

test("installs without opening the app when launch is false", async () => {
  const { sockets } = fakeHost({ stdout: "", stderr: "", exitCode: 0 });
  const client: Pick<DeviceClient, "appInstall"> = {
    appInstall: createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 }),
  };
  const file = new File(["archive"], "App.tgz");
  const onProgress = () => {};
  // The README example: the result type gives `opened` without a narrowing step.
  const { opened } = await client.appInstall!.installFile(file, onProgress, { launch: false });
  const openedFlag: boolean = opened;
  expect(openedFlag).toBe(false);
  const install = sockets[0]!.frames.find((frame) => frame.action === "app.install")!;
  expect(install.params).toMatchObject({ udid: "U", launch: false });
  await wait(30);
});

test("a failed install removes the staged upload and still closes its connection", async () => {
  const { sockets, actions } = fakeHost({ stdout: "", stderr: "install failed", exitCode: 1 });
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 });
  await expect(backend.installFile(new File(["x"], "App.tgz"), () => {})).rejects.toThrow(
    "install failed",
  );
  await settle();
  expect(actions()).toEqual(["upload.append", "app.install", "upload.remove"]);
  await wait(30);
  expect(sockets[0]!.closed).toBe(true);
});

test("an app that installs but does not open rejects, and the exported text says Installed", async () => {
  // Imported from the package entry, as an outside consumer would.
  const { APP_NOT_OPENED, describeUploadError } = await import("../index");
  fakeHost({ stdout: "", stderr: `${APP_NOT_OPENED}\nsimctl launch failed`, exitCode: 1 });
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", { idleMs: 10 });
  const error = await backend
    .installFile(new File(["x"], "App.tgz"), () => {})
    .then(
      () => null,
      (reason: Error) => reason,
    );
  expect(error?.message).toStartWith(APP_NOT_OPENED);
  expect(describeUploadError("App.tgz", "app", error!.message)).toEqual({
    title: "Installed App.tgz",
    body: "The app did not open. Open it from the Home Screen.",
    details: "simctl launch failed",
  });
  await wait(30);
});

test("folder installs pack with the given Worker factory", async () => {
  const { sockets } = fakeHost();
  const started: string[] = [];
  class PackingWorker {
    onmessage?: (event: { data: unknown }) => void;
    onerror?: () => void;
    terminated = false;
    pulls = 0;
    postMessage(message: { type: string; items?: Array<{ path: string }> }) {
      const emit = (data: unknown) => queueMicrotask(() => this.onmessage?.({ data }));
      if (message.type === "start") {
        started.push(...message.items!.map((item) => item.path));
        emit({ type: "ready" });
      } else if (this.pulls++ === 0) emit({ type: "chunk", bytes: new Uint8Array([1, 2, 3]) });
      else emit({ type: "done" });
    }
    terminate() {
      this.terminated = true;
    }
  }
  const workers = [new PackingWorker(), new PackingWorker()];
  const worker = workers[0]!;
  const createWorker = mock(() => workers.shift() as unknown as Worker);
  const backend = createAppInstallBackend("ws://hub.test/exec-ws", "secret", "U", {
    createWorker,
    idleMs: 10,
  });
  const folder: AppFolderEntry = {
    name: "Test.app",
    isDirectory: true,
    isFile: false,
    createReader: () => {
      let read = false;
      return {
        readEntries: (ok) => {
          ok(read ? [] : [{ name: "Info.plist", isFile: true, isDirectory: false }]);
          read = true;
        },
      };
    },
  };
  // A folder entry without `file` is unreadable; the factory is not reached.
  await expect(
    backend.installFolder(folder as unknown as FileSystemEntry, () => {}),
  ).rejects.toThrow("Could not read the app folder");
  expect(createWorker).toHaveBeenCalledTimes(0);

  const empty = {
    ...folder,
    createReader: () => ({ readEntries: (ok: (e: []) => void) => ok([]) }),
  };
  // The folder path also takes `opened` from the host reply.
  expect(await backend.installFolder(empty as unknown as FileSystemEntry, () => {})).toEqual({
    opened: true,
  });
  expect(createWorker).toHaveBeenCalledTimes(1);
  expect(started).toEqual(["Test.app"]);
  expect(worker.terminated).toBe(true);
  const append = sockets
    .flatMap((socket) => socket.frames)
    .find((frame) => frame.action === "upload.append")!;
  expect(Buffer.from(String(append.params!.data), "base64")).toEqual(Buffer.from([1, 2, 3]));
  const installs = () =>
    sockets.flatMap((socket) => socket.frames).filter((frame) => frame.action === "app.install");
  expect(installs().at(-1)!.params).toMatchObject({ udid: "U", launch: true });

  // installFolder forwards an install-only request too.
  await backend.installFolder(empty as unknown as FileSystemEntry, () => {}, { launch: false });
  expect(createWorker).toHaveBeenCalledTimes(2);
  expect(installs().at(-1)!.params).toMatchObject({ udid: "U", launch: false });
});
