import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { untar } from "multitars";
import { renderWorkerSourceModule, WORKER_SOURCE_FILE } from "../../scripts/build-app-drop-worker";
import { startBundledAppDropWorker } from "../app-drop/bundled-worker";
import { APP_DROP_WORKER_SOURCE } from "../app-drop/worker-source";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();
afterEach(restoreGlobals);

// Bun 1.3.11 and 1.3.14 build the same bytes; Bun 1.4 minifies differently. The
// check runs on the repository's Bun minor version, which CI pins.
const pinned = /bun@(\d+\.\d+)\./.exec(
  JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))
    .packageManager,
)?.[1];
test.skipIf(!Bun.version.startsWith(`${pinned}.`))(
  "the committed Worker source matches a fresh build of worker.ts",
  async () => {
    expect(readFileSync(WORKER_SOURCE_FILE, "utf8")).toBe(await renderWorkerSourceModule());
  },
);

test("the bundled source packs a folder in a real Worker", async () => {
  const worker = startBundledAppDropWorker();
  const inbox: Array<{ type: string; bytes?: Uint8Array<ArrayBuffer> }> = [];
  let wake: (() => void) | undefined;
  worker.onmessage = (event) => {
    inbox.push(event.data);
    wake?.();
  };
  const next = async () => {
    while (!inbox.length) await new Promise<void>((resolve) => (wake = resolve));
    return inbox.shift()!;
  };
  try {
    const binary = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]);
    worker.postMessage({
      type: "start",
      bytes: 4,
      items: [{ path: "Test.app" }, { path: "Test.app/Test", file: new File([binary], "Test") }],
    });
    expect((await next()).type).toBe("ready");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      worker.postMessage({ type: "pull" });
      let reply = await next();
      while (reply.type === "progress") reply = await next();
      if (reply.type === "done") break;
      expect(reply.type).toBe("chunk");
      chunks.push(reply.bytes!);
    }
    const archive = new Blob(chunks).stream().pipeThrough(new DecompressionStream("gzip"));
    const files = [];
    for await (const entry of untar(archive))
      files.push({ name: entry.name, mode: entry.mode, bytes: await entry.arrayBuffer() });
    expect(files.map((file) => file.name)).toEqual(["Test.app/", "Test.app/Test"]);
    expect(files[1]!.mode).toBe(0o700);
    expect(new Uint8Array(files[1]!.bytes)).toEqual(binary);
  } finally {
    worker.terminate();
  }
}, 10000);

function stubWorkerEnv(options?: { throwOnConstruct?: Error }) {
  const created: Array<{ url: string; options?: WorkerOptions; source: string }> = [];
  const revoked: string[] = [];
  const blobs = new Map<string, Blob>();
  let nextId = 0;
  stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => {
        const url = `blob:app-drop-worker-${++nextId}`;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL: (url: string) => revoked.push(url),
    }),
  );
  const pending: Promise<void>[] = [];
  class MockWorker {
    private listeners = new Map<string, Set<() => void>>();
    terminated = 0;
    constructor(url: string, workerOptions?: WorkerOptions) {
      if (options?.throwOnConstruct) throw options.throwOnConstruct;
      pending.push(
        blobs
          .get(url)!
          .text()
          .then((source) => void created.push({ url, options: workerOptions, source })),
      );
    }
    addEventListener(type: string, listener: () => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }
    removeEventListener(type: string, listener: () => void) {
      this.listeners.get(type)?.delete(listener);
    }
    emit(type: "message" | "error") {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
    }
    terminate() {
      this.terminated++;
    }
  }
  stubGlobal("Worker", MockWorker);
  return {
    created,
    revoked,
    pending,
    start: () => startBundledAppDropWorker() as unknown as MockWorker,
  };
}

test("the default starter revokes the blob URL once after a message, not on construction", async () => {
  const env = stubWorkerEnv();
  const worker = env.start();
  await Promise.all(env.pending);
  expect(env.created).toEqual([
    { url: "blob:app-drop-worker-1", options: { type: "module" }, source: APP_DROP_WORKER_SOURCE },
  ]);
  expect(env.revoked).toEqual([]);

  worker.emit("message");
  expect(env.revoked).toEqual(["blob:app-drop-worker-1"]);

  // Subsequent error or terminate does not double-revoke, and still terminates the worker.
  worker.emit("error");
  worker.terminate();
  expect(env.revoked).toEqual(["blob:app-drop-worker-1"]);
  expect(worker.terminated).toBe(1);
});

test("the default starter revokes the blob URL once on error, terminate, or synchronous throw", () => {
  const errorEnv = stubWorkerEnv();
  const errorWorker = errorEnv.start();
  expect(errorEnv.revoked).toEqual([]);
  errorWorker.emit("error");
  expect(errorEnv.revoked).toEqual(["blob:app-drop-worker-1"]);

  const termEnv = stubWorkerEnv();
  const termWorker = termEnv.start();
  expect(termEnv.revoked).toEqual([]);
  termWorker.terminate();
  expect(termEnv.revoked).toEqual(["blob:app-drop-worker-1"]);
  expect(termWorker.terminated).toBe(1);

  const throwEnv = stubWorkerEnv({ throwOnConstruct: new Error("CSP blocked") });
  expect(() => throwEnv.start()).toThrow("CSP blocked");
  expect(throwEnv.revoked).toEqual(["blob:app-drop-worker-1"]);
});
