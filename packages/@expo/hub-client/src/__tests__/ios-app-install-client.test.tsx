import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { type DeviceClient } from "../types";
import { useIosDeviceClient } from "../useIosDevice";
import { createGlobalStubs } from "./test-globals";

const { stubGlobal, restoreGlobals } = createGlobalStubs();

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
});

type FakeSocket = {
  url: string;
  sent: string[];
  closed: boolean;
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: () => void;
};

async function renderClient(appInstall?: boolean) {
  const sockets: FakeSocket[] = [];
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal("window", {
    location: {
      href: "http://localhost:3200/",
      origin: "http://localhost:3200",
      protocol: "http:",
      host: "localhost:3200",
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  });
  stubGlobal("document", { hidden: false, addEventListener() {}, removeEventListener() {} });
  stubGlobal(
    "WebSocket",
    class {
      readyState = 0;
      sent: string[] = [];
      closed = false;
      constructor(readonly url: string) {
        sockets.push(this as unknown as FakeSocket);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
      }
    },
  );
  stubGlobal(
    "EventSource",
    class {
      close() {}
    },
  );
  stubGlobal("fetch", async (url: string) => {
    const endpoint = new URL(String(url), "http://localhost:3200");
    if (endpoint.pathname === "/sim/api") {
      const device = endpoint.searchParams.get("device");
      return Response.json({
        inputAdmission: true,
        ...(appInstall === undefined ? {} : { appInstall }),
        device,
        execToken: "exec-token",
        url: `http://localhost:3200/sim/helper/${device}`,
        streamUrl: `http://localhost:3200/sim/helper/${device}/stream.mjpeg`,
        wsUrl: `ws://localhost:3200/sim/helper/${device}/ws`,
      });
    }
    return Response.json({ devices: [] });
  });

  let client!: DeviceClient;
  function Harness({ device = "DEVICE-A" }: { device?: string }) {
    client = useIosDeviceClient({ baseUrl: "/sim", device, streamMode: "mjpeg" });
    return null;
  }
  await act(async () => {
    renderer = create(<Harness />);
  });
  return {
    client: () => client,
    controlSockets: () => sockets.filter((socket) => socket.url.endsWith("/exec-ws")),
    changeDevice: (device: string) =>
      act(async () => renderer!.update(<Harness device={device} />)),
  };
}

const frames = (socket: FakeSocket) =>
  socket.sent.map((data) => JSON.parse(data) as { id?: number; action?: string; token?: string });
const reply = (socket: FakeSocket, value: object) =>
  act(async () => socket.onmessage?.({ data: JSON.stringify(value) }));
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("app drops follow the host's appInstall flag", async () => {
  expect((await renderClient(true)).client().appInstall).not.toBeNull();
  await act(async () => renderer?.unmount());
  renderer = undefined;
  restoreGlobals();
  // An older Simulator server does not advertise the flag and gets no drop UI.
  expect((await renderClient()).client().appInstall).toBeNull();
});

test("switching devices does not end an install that is already running", async () => {
  const { client, controlSockets, changeDevice } = await renderClient(true);
  const backend = client().appInstall!;
  expect(backend).not.toBeNull();
  const shared = controlSockets()[0]!;
  // Authenticate every control connection the client has opened so far.
  const authenticate = async () => {
    for (const socket of controlSockets()) {
      if (socket.sent.length === 0) await act(async () => socket.onopen?.());
      if (frames(socket).length === 1) await reply(socket, { ready: true });
    }
  };
  const carrying = (action: string) =>
    controlSockets().find((socket) => frames(socket).some((frame) => frame.action === action));

  let outcome: unknown = "pending";
  void backend
    .installFile(new File(["archive"], "App.tgz"), () => {})
    .then(
      () => (outcome = "installed"),
      (error) => (outcome = error),
    );
  await settle();
  await authenticate();
  const install = carrying("upload.append")!;
  expect(frames(install)[0]).toEqual({ token: "exec-token" });
  const append = frames(install).find((frame) => frame.action === "upload.append")!;
  await reply(install, { id: append.id, stdout: "/staged\n", stderr: "", exitCode: 0 });

  await changeDevice("DEVICE-B");
  // The switch closes the hook's shared channel, but not the connection of the install.
  expect(shared.closed).toBe(true);
  expect(install.closed).toBe(false);
  expect(client().appInstall).not.toBe(backend);

  await settle();
  const installAction = frames(install).find((frame) => frame.action === "app.install");
  expect(installAction).toMatchObject({ params: { udid: "DEVICE-A" } });
  await reply(install, { id: installAction!.id, stdout: "", stderr: "", exitCode: 0 });
  await settle();
  expect(outcome).toBe("installed");
  expect(frames(install).at(-1)).toMatchObject({ action: "upload.remove" });
});
