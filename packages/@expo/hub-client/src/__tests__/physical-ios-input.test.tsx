import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceClient } from "../types";
import { RECONNECT_BASE_DELAY_MS } from "../stream-reconnect";
import { usePhysicalIosDeviceClient } from "../usePhysicalIosDevice";
import { createGlobalStubs } from "./test-globals";

test("physical iOS never sends an orphan release after an ignored down or video recovery", async () => {
  const { stubGlobal, restoreGlobals } = createGlobalStubs();
  let renderer: ReactTestRenderer | undefined;
  let client!: DeviceClient;
  let deliver!: (value: Response) => void;
  const inputs: { generation: number; samples: { phase: number }[] }[] = [];
  let closes = 0;
  let opens = 0;
  let output!: (frame: Pick<VideoFrame, "close">) => void;
  let drawn = 0;
  let framesClosed = 0;
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal(
    "VideoDecoder",
    class {
      constructor(options: { output: typeof output }) {
        output = options.output;
      }
      static async isConfigSupported() {
        return { supported: true };
      }
      state = "unconfigured";
      decodeQueueSize = 0;
      configure() {
        this.state = "configured";
      }
      reset() {
        this.state = "unconfigured";
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  stubGlobal("EncodedVideoChunk", class {});
  stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/open")) return Response.json({ session: String(++opens) });
    if (url.endsWith("/read"))
      return new Promise<Response>((resolve, reject) => {
        deliver = resolve;
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    if (url.endsWith("/input")) inputs.push(JSON.parse(String(options.body)));
    if (url.endsWith("/close")) closes++;
    return Response.json({ ok: true });
  });
  function Harness({ device = "test" }: { device?: string }) {
    client = usePhysicalIosDeviceClient({
      enabled: true,
      baseUrl: "http://localhost/api/ios-device",
      device,
      streamMode: "mjpeg",
    });
    return null;
  }
  const frame = { key: true, timestamp: 0, data: "AQ==" };
  const batch = async (generation: number, frames: (typeof frame)[]) => {
    await act(async () =>
      deliver(
        Response.json({
          generation,
          frames,
          configuration: { width: 100, height: 200, codec: "hvc1", description: "AQ==" },
        }),
      ),
    );
  };
  const touch = async (phase: "begin" | "end") => {
    await act(async () => client.sendTouch({ phase, x: 0.5, y: 0.5 }));
  };
  try {
    await act(async () => {
      renderer = create(<Harness />);
    });
    expect(client.framePresented).toBe(false);
    client.attachVideo({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => drawn++, clearRect: () => {} }),
    } as unknown as HTMLCanvasElement);
    await batch(0, []);
    await touch("begin");
    await batch(0, [frame]);
    await touch("end");
    expect(inputs).toHaveLength(0);
    expect(client.framePresented).toBe(false);
    await act(async () => output({ close: () => framesClosed++ }));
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
    await act(async () => deliver(Response.json({ error: "Preview expired" }, { status: 410 })));
    expect(client.status).toBe("reconnecting");
    expect(client.framePresented).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_BASE_DELAY_MS + 20));
    });
    expect(opens).toBe(2);
    expect(closes).toBe(1);
    await batch(0, [frame]);
    await act(async () => output({ close: () => framesClosed++ }));
    expect(client.status).toBe("streaming");

    await act(async () => renderer!.update(<Harness device="another-test-device" />));
    expect(client.status).toBe("connecting");
    expect(client.framePresented).toBe(false);
  } finally {
    if (renderer) await act(async () => renderer?.unmount());
    restoreGlobals();
  }
  expect(closes).toBe(opens);
});
