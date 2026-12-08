import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceClient } from "../types";
import { RECONNECT_BASE_DELAY_MS } from "../stream-reconnect";
import { usePhysicalIosDeviceClient } from "../usePhysicalIosDevice";
import { createGlobalStubs } from "./test-globals";

const frame = { key: true, timestamp: 0, data: "AQ==" };
let restore: () => void;
let renderer: ReactTestRenderer;
let client: DeviceClient;
let deliver: (value: Response) => void;
let inputs: { generation: number; samples: { phase: number }[] }[];
let opened: string[];
let closed: string[];
let output: (frame: Pick<VideoFrame, "close">) => void;
let drawn: number;
let framesClosed: number;
let queueSize: number;
let reset: () => Promise<void>;
let supported: () => Promise<{ supported: boolean }>;

function Harness({ device = "test" }: { device?: string }) {
  client = usePhysicalIosDeviceClient({
    enabled: true,
    baseUrl: "http://localhost/api/ios-device",
    device,
    streamMode: "mjpeg",
  });
  return null;
}

beforeEach(async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  restore = restoreGlobals;
  inputs = [];
  opened = [];
  closed = [];
  drawn = framesClosed = queueSize = 0;
  reset = async () => {};
  supported = async () => ({ supported: true });
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal(
    "VideoDecoder",
    class {
      constructor(options: { output: typeof output }) {
        output = options.output;
      }
      static isConfigSupported() {
        return supported();
      }
      state = "unconfigured";
      get decodeQueueSize() {
        return queueSize;
      }
      configure() {
        this.state = "configured";
      }
      reset() {
        this.state = "unconfigured";
        queueSize = 0;
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  stubGlobal("EncodedVideoChunk", class {});
  stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith("/open")) {
      const session = String(opened.length + 1);
      opened.push(session);
      return Response.json({ session });
    }
    if (url.endsWith("/read"))
      return new Promise<Response>((resolve, reject) => {
        deliver = resolve;
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    if (url.endsWith("/input")) inputs.push(body);
    if (url.endsWith("/close")) closed.push(body.session);
    if (url.endsWith("/reset")) await reset();
    return Response.json({ ok: true });
  });
  await act(async () => {
    renderer = create(<Harness />);
  });
  client.attachVideo({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => drawn++, clearRect: () => {} }),
  } as unknown as HTMLCanvasElement);
});

afterEach(async () => {
  try {
    await act(async () => renderer.unmount());
    expect(closed).toEqual(opened);
  } finally {
    restore();
  }
});

async function batch(generation: number, frames: (typeof frame)[]) {
  await act(async () =>
    deliver(
      Response.json({
        generation,
        frames,
        configuration: { width: 100, height: 200, codec: "hvc1", description: "AQ==" },
      }),
    ),
  );
}
async function touch(phase: "begin" | "end") {
  await act(async () => client.sendTouch({ phase, x: 0.5, y: 0.5 }));
}
async function paint() {
  await act(async () => output({ close: () => framesClosed++ }));
}
async function waitForRetry() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_BASE_DELAY_MS + 20));
  });
}

test("physical iOS never sends an orphan release after an ignored down or generation change", async () => {
  expect(client.framePresented).toBe(false);
  await batch(0, []);
  await touch("begin");
  await batch(0, [frame]);
  await touch("end");
  expect(inputs).toHaveLength(0);
  expect(client.framePresented).toBe(false);
  await paint();
  expect(drawn).toBe(1);
  expect(framesClosed).toBe(1);
  expect(client.status).toBe("streaming");
  expect(client.framePresented).toBe(true);
  await touch("begin");
  await touch("end");
  expect(inputs.flatMap((input) => input.samples.map((sample) => sample.phase))).toEqual([0, 2]);
  await touch("begin");
  await batch(1, [frame]);
  await touch("end");
  expect(inputs).toHaveLength(3);
  await touch("begin");
  await touch("end");
  expect(inputs.slice(3).map((input) => input.generation)).toEqual([1, 1]);
});

test.each(["expired", "interrupted body"])(
  "reconnects after %s and keeps the last frame",
  async (cause) => {
    await batch(0, [frame]);
    await paint();
    if (cause === "expired") {
      await act(async () => deliver(Response.json({ error: "Preview expired" }, { status: 410 })));
    } else {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const partial = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
          },
        }),
      );
      await act(async () => {
        deliver(partial);
        source.enqueue(new TextEncoder().encode('{"generation":'));
      });
      await act(async () => source.error(new TypeError("Stream interrupted")));
    }
    expect(client.status).toBe("reconnecting");
    expect(client.framePresented).toBe(true);
    expect(closed).toEqual(["1"]);
    await waitForRetry();
    expect(opened).toEqual(["1", "2"]);
    await batch(0, [frame]);
    await paint();
    expect(client.status).toBe("streaming");

    await act(async () => renderer.update(<Harness device="another-test-device" />));
    expect(client.status).toBe("connecting");
    expect(client.framePresented).toBe(false);
  },
);

test("a completed invalid video batch keeps its error", async () => {
  await act(async () => deliver(new Response("incomplete JSON")));
  expect(client.status).toBe("error");
  expect(closed).toEqual(["1"]);
});

test("a release during decoder reset cannot cross into the next gesture", async () => {
  await batch(4, [frame]);
  await touch("begin");
  const release = Promise.withResolvers<void>();
  let resets = 0;
  reset = () => {
    resets++;
    return release.promise;
  };
  queueSize = 9;
  await batch(4, [frame]);
  expect(resets).toBe(1);
  await touch("end");
  await touch("begin");
  await act(async () => release.resolve());
  await batch(5, [frame]);
  await touch("end");
  await touch("begin");
  await touch("end");
  expect(inputs.map(({ generation, samples }) => [generation, samples[0].phase])).toEqual([
    [4, 0],
    [5, 0],
    [5, 2],
  ]);
  expect(opened).toEqual(["1"]);
});

test("a device change cancels a pending retry", async () => {
  await act(async () => deliver(new Response(null, { status: 503 })));
  await act(async () => renderer.update(<Harness device="another-test-device" />));
  await waitForRetry();
  expect(opened).toEqual(["1", "2"]);
  expect(closed).toEqual(["1"]);
});

test("an old codec check cannot set the new device's screen size", async () => {
  const pending = Promise.withResolvers<{ supported: boolean }>();
  supported = () => pending.promise;
  await batch(1, [frame]);
  await act(async () => renderer.update(<Harness device="another-test-device" />));
  await act(async () => pending.resolve({ supported: true }));
  expect(client.screen).toBeNull();
});
