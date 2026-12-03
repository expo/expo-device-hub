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
  // Bun resolves a blob Worker URL after construction, so this URL stays alive.
  const url = URL.createObjectURL(new Blob([APP_DROP_WORKER_SOURCE], { type: "text/javascript" }));
  const worker = new Worker(url, { type: "module" });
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
    URL.revokeObjectURL(url);
  }
}, 10000);

test("the default starter runs the bundled source as a module Worker from a blob URL", async () => {
  const created: Array<{ url: string; options?: WorkerOptions; source: string }> = [];
  const revoked: string[] = [];
  const blobs = new Map<string, Blob>();
  stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => {
        blobs.set("blob:app-drop-worker", blob);
        return "blob:app-drop-worker";
      },
      revokeObjectURL: (url: string) => revoked.push(url),
    }),
  );
  const pending: Promise<void>[] = [];
  stubGlobal(
    "Worker",
    class {
      constructor(url: string, options?: WorkerOptions) {
        pending.push(
          blobs
            .get(url)!
            .text()
            .then((source) => void created.push({ url, options, source })),
        );
      }
    },
  );
  startBundledAppDropWorker();
  await Promise.all(pending);
  expect(created).toEqual([
    { url: "blob:app-drop-worker", options: { type: "module" }, source: APP_DROP_WORKER_SOURCE },
  ]);
  expect(revoked).toEqual(["blob:app-drop-worker"]);
});
