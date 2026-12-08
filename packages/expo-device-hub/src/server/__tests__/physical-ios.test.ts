import { expect, test } from "bun:test";
import { createPhysicalIosHandler, type PhysicalCapture } from "../physical-ios";

const local = { remoteAddress: "127.0.0.1" };

test("identifies an iPad by its hardware model when preview fails", async () => {
  const handler = createPhysicalIosHandler(
    async () => {
      throw new Error("Connect by USB or enable Wi-Fi access in Finder.");
    },
    async () => ({
      value: [
        {
          udid: "tablet",
          name: "My tablet",
          model: "iPad Pro 13-inch (M5)",
          kind: "iPad",
          osVersion: "27.2",
          connected: true,
          transport: "wifi",
        },
      ],
      error: null,
    }),
  );
  try {
    const response = await handler.handle(
      new Request("http://localhost/api/ios-device/open", {
        method: "POST",
        body: JSON.stringify({ device: "tablet" }),
      }),
      local,
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe(
      "iPad Pro 13-inch (M5): Connect by USB or enable Wi-Fi access in Finder.",
    );
  } finally {
    await handler.dispose();
  }
});

function fixture({
  staleInput = false,
  beforeOpen,
  beforeClose,
  beforeReset,
}: {
  staleInput?: boolean;
  beforeOpen?: () => Promise<void>;
  beforeClose?: () => Promise<void>;
  beforeReset?: () => Promise<void>;
} = {}) {
  let opened = 0;
  let closed = 0;
  let touches = 0;
  let generation = 1;
  const capture: PhysicalCapture = {
    read: async () => ({
      generation,
      frames: [{ key: true, timestamp: 0, data: Buffer.from([1, 2]) }],
      dropped: 0,
    }),
    touch: async (samples) => {
      if (staleInput) {
        staleInput = false;
        generation++;
        throw new Error("Wait for a fresh physical iOS screen before sending input.");
      }
      expect(samples[0]).toMatchObject({ x: 50, y: 100, width: 100, height: 200 });
      touches++;
    },
    requestKeyframe: () => {},
    resetDecoder: async () => {
      await beforeReset?.();
      generation++;
    },
    close: async () => {
      await beforeClose?.();
      closed++;
    },
  };
  const handler = createPhysicalIosHandler(
    async () => {
      opened++;
      await beforeOpen?.();
      return capture;
    },
    async () => ({
      value: [
        {
          udid: "phone",
          name: "iPhone",
          model: "iPhone",
          kind: "iPhone",
          osVersion: "27",
          connected: true,
          transport: "usb",
        },
      ],
      error: null,
    }),
  );
  const call = (operation: string, body: object, headers = {}) =>
    handler.handle(
      new Request(`http://localhost/api/ios-device/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      local,
    );
  return { handler, call, counts: () => ({ opened, closed, touches }) };
}

test.each([
  "http://attacker.example:3344",
  "http://localhost.attacker.example",
  "http://127.example.com",
  "http://192.168.1.20:3344",
])("rejects a tokenless request whose Host and Origin both name %s", async (origin) => {
  const { handler, counts } = fixture();
  try {
    const headerCases: Record<string, string>[] = [
      { origin },
      { origin, "sec-fetch-site": "same-origin" },
      {},
    ];
    for (const headers of headerCases) {
      const response = await handler.handle(
        new Request(`${origin}/api/ios-device/open`, {
          method: "POST",
          headers: { host: new URL(origin).host, "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ device: "phone" }),
        }),
        local,
      );
      expect(response.status).toBe(403);
    }
    expect(counts().opened).toBe(0);
  } finally {
    await handler.dispose();
  }
});

test.each(["http://localhost:3344", "http://127.0.0.1:3344", "http://[::1]:3344"])(
  "allows the local physical preview at %s",
  async (origin) => {
    const { handler, counts } = fixture();
    try {
      const response = await handler.handle(
        new Request(`${origin}/api/ios-device/open`, {
          method: "POST",
          headers: { origin, "sec-fetch-site": "same-origin", "Content-Type": "application/json" },
          body: JSON.stringify({ device: "phone" }),
        }),
        local,
      );
      expect(response.status).toBe(200);
      expect(counts().opened).toBe(1);
    } finally {
      await handler.dispose();
    }
  },
);

test.each([
  { connection: { remoteAddress: "::1" }, status: 400 },
  { connection: { remoteAddress: "::ffff:127.0.0.1" }, status: 400 },
  { connection: { remoteAddress: "192.0.2.1" }, status: 403 },
  { connection: {}, status: 403 },
  { connection: { remoteAddress: "192.0.2.1", authenticated: true }, status: 400 },
])(
  "physical preview admission uses the connection supplied by the host (%o)",
  async ({ connection, status }) => {
    const { handler, counts } = fixture();
    try {
      // An empty open can reach device-ID validation but can never acquire a device.
      const request = new Request("http://localhost/api/ios-device/open", {
        method: "POST",
        body: "{}",
      });
      expect((await handler.handle(request, connection)).status).toBe(status);
      expect(counts().opened).toBe(0);
    } finally {
      await handler.dispose();
    }
  },
);

test("a native generation change during input keeps the preview alive for a fresh frame", async () => {
  const { handler, call, counts } = fixture({ staleInput: true });
  try {
    const { session } = await (await call("open", { device: "phone" })).json();
    const batch = await (await call("read", { session })).json();
    const samples = [{ phase: 0, x: 0.5, y: 0.5, width: 100, height: 200 }];
    expect((await call("input", { session, generation: batch.generation, samples })).status).toBe(
      409,
    );
    expect(counts().closed).toBe(0);
    const fresh = await (await call("read", { session })).json();
    expect(fresh.generation).toBeGreaterThan(batch.generation);
    expect((await call("input", { session, generation: fresh.generation, samples })).status).toBe(
      200,
    );
  } finally {
    await handler.dispose();
  }
});

test("decoder reset waits for the native release before accepting the next generation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { handler, call } = fixture({
    beforeReset: () => {
      entered.resolve();
      return release.promise;
    },
  });
  try {
    const { session } = await (await call("open", { device: "phone" })).json();
    const { generation } = await (await call("read", { session })).json();
    const finger = [{ phase: 0, x: 0.5, y: 0.5, width: 100, height: 200 }];
    expect((await call("input", { session, generation, samples: finger })).status).toBe(200);
    let completed = false;
    const reset = call("reset", { session }).then((response) => {
      completed = true;
      return response;
    });
    await entered.promise;
    expect((await call("input", { session, generation, samples: finger })).status).toBe(409);
    expect(completed).toBe(false);
    release.resolve();
    expect((await reset).status).toBe(200);
    const fresh = await (await call("read", { session })).json();
    expect(fresh.generation).toBeGreaterThan(generation);
    expect((await call("input", { session, generation, samples: finger })).status).toBe(409);
    expect(
      (await call("input", { session, generation: fresh.generation, samples: finger })).status,
    ).toBe(200);
  } finally {
    release.resolve();
    await handler.dispose();
  }
});

test.each(["opening", "closing"] as const)(
  "shutdown drains a capture already %s",
  async (phase) => {
    const openStarted = Promise.withResolvers<void>();
    const finishOpening = Promise.withResolvers<void>();
    const closeStarted = Promise.withResolvers<void>();
    const finishClosing = Promise.withResolvers<void>();
    const { handler, call, counts } = fixture({
      beforeOpen: () => {
        openStarted.resolve();
        return finishOpening.promise;
      },
      beforeClose: () => {
        closeStarted.resolve();
        return finishClosing.promise;
      },
    });
    try {
      const open = call("open", { device: "phone" });
      await openStarted.promise;
      let close: Promise<Response> | undefined;
      if (phase === "closing") {
        finishOpening.resolve();
        const { session } = await (await open).json();
        close = call("close", { session });
        await closeStarted.promise;
      }
      let disposals = 0;
      const first = handler.dispose().then(() => disposals++);
      const second = handler.dispose().then(() => disposals++);
      expect((await call("open", { device: "phone" })).status).toBe(503);
      expect(disposals).toBe(0);
      finishOpening.resolve();
      await closeStarted.promise;
      expect(disposals).toBe(0);
      finishClosing.resolve();
      await Promise.all([first, second]);
      expect(disposals).toBe(2);
      if (close) expect((await close).status).toBe(200);
      else expect((await open).status).toBe(409);
      expect(counts()).toMatchObject({ opened: 1, closed: 1 });
    } finally {
      finishOpening.resolve();
      finishClosing.resolve();
      await handler.dispose();
    }
  },
);

test("requires a displayed generation, validates coordinates, and closes only its session", async () => {
  const { handler, call, counts } = fixture();
  try {
    const { session } = await (await call("open", { device: "phone" })).json();
    const input = {
      session,
      generation: 1,
      samples: [{ phase: 0, x: 0.5, y: 0.5, width: 100, height: 200 }],
    };
    expect((await call("input", input)).status).toBe(409);
    const batch = await (await call("read", { session })).json();
    expect(batch.frames[0].data).toBe("AQI=");
    expect(
      (await call("input", { ...input, samples: [{ ...input.samples[0], x: 2 }] })).status,
    ).toBe(400);
    expect((await call("input", input)).status).toBe(200);
    expect(counts().touches).toBe(1);
    await call("reset", { session });
    expect((await call("input", input)).status).toBe(409);
    await call("close", { session });
    expect(counts().closed).toBe(1);
    expect((await call("read", { session })).status).toBe(410);
  } finally {
    await handler.dispose();
  }
});

test("rejects unconnected devices, foreign origins, oversized bodies, and excess captures", async () => {
  const { handler, call, counts } = fixture();
  try {
    expect((await call("open", { device: "missing" })).status).toBe(409);
    expect(
      (await call("open", { device: "phone" }, { origin: "https://example.com" })).status,
    ).toBe(403);
    expect((await call("open", { device: "x".repeat(40_000) })).status).toBe(413);
    for (let i = 0; i < 4; i++) expect((await call("open", { device: "phone" })).status).toBe(200);
    expect((await call("open", { device: "phone" })).status).toBe(429);
  } finally {
    await handler.dispose();
  }
  expect(counts().closed).toBe(4);
});
