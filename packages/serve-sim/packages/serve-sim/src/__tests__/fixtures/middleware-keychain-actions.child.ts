import { expect, mock, spyOn, test } from "bun:test";
import * as capabilitySessions from "../../capabilities/runtime/host-session";
import * as keychain from "../../keychain";
import * as launchManager from "../../capabilities/runtime/manager";
import { simMiddleware } from "../../middleware";
import * as simKeychain from "../../sim-keychain";
import type { UpgradeHandlerWebSocket } from "../../socket/types";
import { installShims, recordState, UDID, useTempStateDir } from "../helpers";

const OPTIONS = {
  basePath: "/",
  execToken: "test-token",
  loopbackOnly: true,
  clipboard: "unmanaged" as const,
};

function connection(
  middleware: ReturnType<typeof simMiddleware>,
  { host = "127.0.0.1:3200", origin }: { host?: string; origin?: string } = {},
) {
  let receive!: (data: string) => void;
  type Reply = { exitCode: number; stdout: string; stderr: string; error?: string };
  const waiting = new Map<number, (reply: Reply) => void>();
  const socket: UpgradeHandlerWebSocket = {
    OPEN: 1,
    readyState: 1,
    send(data) {
      const reply = JSON.parse(String(data));
      waiting.get(reply.id)?.(reply);
    },
    on(event, handler) {
      if (event === "message") receive = handler as typeof receive;
    },
    close() {},
  };
  middleware.handleWebSocket?.(
    new Request(`http://${host}/exec-ws`, {
      headers: {
        Host: host,
        "Sec-WebSocket-Protocol": "serve-sim.token.test-token",
        ...(origin ? { Origin: origin } : {}),
      },
    }),
    socket,
  );
  let id = 0;
  return (action: string, params: Record<string, unknown> = {}) => {
    const requestId = ++id;
    return new Promise<Reply>((resolve) => {
      waiting.set(requestId, resolve);
      receive(
        JSON.stringify({
          id: requestId,
          action,
          params: { udid: UDID.toLowerCase(), bundleId: "dev.test.app", ...params },
        }),
      );
    });
  };
}

const allowedOrigins = ["https://example.test"];

test.each([
  {
    scenario: "a cross-origin preview bearer",
    options: { requirePreviewToken: true, corsOrigins: allowedOrigins },
    origin: "https://example.test",
  },
  { scenario: "an ungated non-loopback listener", options: { loopbackOnly: false } },
  { scenario: "an insecure tunnel", options: { allowAnyHostWhenInsecure: true } },
  { scenario: "a shared preview", options: { shareUrl: "https://example.test/preview" } },
  { scenario: "a non-loopback request", options: {}, host: "192.0.2.15:3200" },
  {
    scenario: "a cross-origin request",
    options: { corsOrigins: allowedOrigins },
    origin: "https://example.test",
  },
])("Keychain Controls refuse $scenario before setup", async ({ options, host, origin }) => {
  const state = useTempStateDir();
  const set = spyOn(keychain, "setKeychainValues").mockResolvedValue({ applied: true, keys: [] });
  const list = spyOn(keychain, "listKeychainKeys").mockResolvedValue([]);
  const prepare = mock(async () => {});
  const toggle = mock(async () => {});
  const originalCreate = capabilitySessions.createHostCapabilitySession;
  const create = spyOn(capabilitySessions, "createHostCapabilitySession").mockImplementation(
    (...args) => ({ ...originalCreate(...args), prepare, setEnabled: toggle }),
  );
  const dylib = spyOn(simKeychain, "locateKeychainDylib").mockReturnValue("/test/keychain.dylib");
  const middleware = simMiddleware({ ...OPTIONS, ...options, keychain: true });
  try {
    const request = connection(middleware, { host, origin });
    const message =
      "Keychain Controls require a same-origin request to a local or token-gated preview.";
    expect((await request("keychain.set", { values: { token: "fixture" } })).error).toBe(message);
    expect((await request("keychain.list")).error).toBe(message);
    const refused = await request("capabilities.set", { name: "keychain", enabled: false });
    expect(refused).toMatchObject({ exitCode: 1, stderr: message });
    const capabilities = await request("capabilities.list");
    expect(capabilities.exitCode).toBe(0);
    expect(JSON.parse(capabilities.stdout)).toEqual({ capabilities: [] });
    expect(toggle).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  } finally {
    await middleware.dispose();
    create.mockRestore();
    dylib.mockRestore();
    set.mockRestore();
    list.mockRestore();
    state.restore();
  }
});

test("an embedder without a local-only mount leaves Keychain setup alone", async () => {
  const create = spyOn(capabilitySessions, "createHostCapabilitySession");
  try {
    const middleware = simMiddleware({ ...OPTIONS, loopbackOnly: undefined });
    await middleware.dispose();
    expect(create).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
  }
});

for (const [action, params] of [
  ["keychain.set", { values: { token: "test-value" } }],
  ["keychain.delete", { keys: ["token"] }],
  ["keychain.list", {}],
] as const) {
  test(`middleware refuses ${action} when keychain is disabled on this server`, async () => {
    const state = useTempStateDir();
    const enabled = spyOn(launchManager, "isCapabilityEnabled").mockReturnValue(true);
    const set = spyOn(keychain, "setKeychainValues").mockResolvedValue({ applied: true, keys: [] });
    const remove = spyOn(keychain, "deleteKeychainValues").mockResolvedValue({
      applied: true,
      keys: [],
    });
    const list = spyOn(keychain, "listKeychainKeys").mockResolvedValue(["token"]);
    const middleware = simMiddleware({ ...OPTIONS, keychain: false });
    try {
      const result = await connection(middleware)(action, params);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("off");
      expect(set).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    } finally {
      await middleware.dispose();
      enabled.mockRestore();
      set.mockRestore();
      remove.mockRestore();
      list.mockRestore();
      state.restore();
    }
  });
}

test.each([false, true])(
  "the first Controls action can disable Keychain on an opened device (hosted=%s)",
  async (hosted) => {
    const state = useTempStateDir();
    const dylib = spyOn(simKeychain, "locateKeychainDylib").mockReturnValue("/test/keychain.dylib");
    const configure = spyOn(launchManager, "configureCapability").mockResolvedValue(undefined);
    const middleware = simMiddleware({
      ...OPTIONS,
      singleDevice: UDID,
      openedDevices: [UDID.toLowerCase()],
      ...(hosted ? { loopbackOnly: false, requirePreviewToken: true } : {}),
    });
    try {
      const reply = await connection(
        middleware,
        hosted ? { host: "preview.test", origin: "https://preview.test" } : {},
      )("capabilities.set", {
        udid: undefined,
        name: "keychain",
        enabled: false,
      });
      expect(reply).toMatchObject({ exitCode: 0, stderr: "" });
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure).toHaveBeenCalledWith(
        UDID,
        simKeychain.keychainCapability,
        expect.objectContaining({ enabled: false }),
      );
    } finally {
      await middleware.dispose();
      configure.mockRestore();
      dylib.mockRestore();
      state.restore();
    }
  },
);

test.each([
  { name: "a token-gated preview accepts a same-origin action", failSetup: false, hosted: true },
  { name: "the first keychain action waits for middleware setup", failSetup: false },
  { name: "failed middleware setup refuses the keychain action", failSetup: true },
])("$name", async ({ failSetup, hosted }) => {
  const state = useTempStateDir();
  let ready!: () => void;
  const setup = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const initialized = mock(async () => {
    await setup;
    if (failSetup) throw new Error("keychain setup failed");
  });
  const originalCreate = capabilitySessions.createHostCapabilitySession;
  const create = spyOn(capabilitySessions, "createHostCapabilitySession").mockImplementation(
    (definition, enabled) => ({
      ...originalCreate(definition, enabled),
      initialize: initialized,
      prepare: initialized,
    }),
  );
  const dylib = spyOn(simKeychain, "locateKeychainDylib").mockReturnValue("/test/keychain.dylib");
  const set = spyOn(keychain, "setKeychainValues").mockResolvedValue({ applied: true, keys: [] });
  const middleware = simMiddleware(
    hosted ? { ...OPTIONS, loopbackOnly: false, requirePreviewToken: true } : OPTIONS,
  );
  const pending = connection(
    middleware,
    hosted ? { host: "preview.test", origin: "https://preview.test" } : {},
  )("keychain.set", { values: { token: "test-value" } });
  try {
    await Bun.sleep(0);
    expect(initialized).toHaveBeenCalledWith(UDID);
    expect(set).not.toHaveBeenCalled();
    ready();
    const result = await pending;
    expect(result.exitCode).toBe(failSetup ? 1 : 0);
    if (failSetup) {
      expect(result.stderr).toContain("keychain setup failed");
      expect(set).not.toHaveBeenCalled();
    } else {
      expect(set).toHaveBeenCalledTimes(1);
    }
  } finally {
    ready();
    await pending;
    await middleware.dispose();
    create.mockRestore();
    dylib.mockRestore();
    set.mockRestore();
    state.restore();
  }
});

test("unmanaged keychain actions leave setup to the owning process", async () => {
  const state = useTempStateDir();
  const create = spyOn(capabilitySessions, "createHostCapabilitySession");
  const set = spyOn(keychain, "setKeychainValues").mockResolvedValue({ applied: true, keys: [] });
  const middleware = simMiddleware({ ...OPTIONS, keychain: "unmanaged" });
  try {
    const result = await connection(middleware)("keychain.set", {
      values: { token: "test-value" },
    });
    expect(result.exitCode).toBe(0);
    await middleware.dispose();
    expect((await connection(middleware)("keychain.list")).error).toContain(
      "local or token-gated preview",
    );
    expect(create).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
  } finally {
    await middleware.dispose();
    create.mockRestore();
    set.mockRestore();
    state.restore();
  }
});

test("an unmanaged preview advertises its device owner's enabled helper", async () => {
  const state = useTempStateDir();
  const forget = recordState(UDID, process.pid, 3200);
  const shims = installShims({
    xcrun: `#!/bin/sh
printf '%s\n' '${JSON.stringify({ devices: { runtime: [{ udid: UDID, state: "Booted" }] } })}'
`,
  });
  const enabled = spyOn(launchManager, "isCapabilityEnabled").mockReturnValue(false);
  const dylib = spyOn(simKeychain, "locateKeychainDylib").mockReturnValue("/test/keychain.dylib");
  const middleware = simMiddleware({ ...OPTIONS, device: UDID, keychain: "unmanaged" });
  const hosted = simMiddleware({
    ...OPTIONS,
    device: UDID,
    keychain: "unmanaged",
    loopbackOnly: false,
    requirePreviewToken: true,
    corsOrigins: allowedOrigins,
  });
  const api = async (host: string, origin?: string) => {
    const preview = origin ? hosted : middleware;
    const reply = await preview(
      new Request(`http://${host}/api`, {
        headers: {
          Host: host,
          ...(origin ? { Origin: origin, Authorization: "Bearer test-token" } : {}),
        },
      }),
    );
    expect(reply?.status).toBe(200);
    return (await reply!.json()).keychain;
  };
  try {
    expect(await api("127.0.0.1:3200")).toBeUndefined();
    enabled.mockReturnValue(true);
    expect(await api("127.0.0.1:3200")).toBe(true);
    expect(await api("192.0.2.15:3200")).toBeUndefined();
    expect(await api("preview.test", "http://preview.test")).toBe(true);
    expect(await api("preview.test", "https://example.test")).toBeUndefined();
  } finally {
    await hosted.dispose();
    await middleware.dispose();
    enabled.mockRestore();
    dylib.mockRestore();
    shims.restore();
    forget();
    state.restore();
  }
});

test("a failed preview setup refuses actions during backoff and recovers after a retry", async () => {
  const state = useTempStateDir();
  const forget = recordState(UDID, process.pid, 3200);
  const shims = installShims({
    xcrun: `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ devices: { runtime: [{ udid: UDID, state: "Booted" }] } })}'
`,
  });
  let time = 0;
  let started!: () => void;
  let proceed!: () => void;
  let failed!: () => void;
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const observedFailure = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const setupError = new Error("keychain setup failed");
  const configure = spyOn(launchManager, "configureCapability")
    .mockResolvedValue(undefined)
    .mockImplementationOnce(async () => {
      started();
      await gate;
      throw setupError;
    });
  const armed = spyOn(launchManager, "isCapabilityArmed").mockResolvedValue(false);
  const enabled = spyOn(launchManager, "isCapabilityEnabled").mockReturnValue(true);
  const launchState = spyOn(launchManager, "readLaunchState").mockReturnValue(null);
  const release = spyOn(launchManager, "releaseSession").mockResolvedValue(undefined);
  const originalCreate = capabilitySessions.createHostCapabilitySession;
  const create = spyOn(capabilitySessions, "createHostCapabilitySession").mockImplementation(
    (definition, enabled) => originalCreate(definition, enabled, { now: () => time }),
  );
  const dylib = spyOn(simKeychain, "locateKeychainDylib").mockReturnValue("/test/keychain.dylib");
  const set = spyOn(keychain, "setKeychainValues").mockResolvedValue({ applied: true, keys: [] });
  const log = spyOn(console, "error").mockImplementation((...args) => {
    if (args.includes(setupError)) failed();
  });
  const middleware = simMiddleware({ ...OPTIONS, device: UDID });
  const api = () =>
    middleware(
      new Request("http://127.0.0.1:3200/api", {
        headers: { Authorization: "Bearer test-token" },
      }),
    );
  try {
    expect((await api())?.status).toBe(200);
    await pending;
    proceed();
    await observedFailure;

    // Preview polling still skips retries quietly while the setup is in backoff.
    expect((await api())?.status).toBe(200);
    expect(configure).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);

    const request = connection(middleware);
    const refused = await request("keychain.set", { values: { token: "test-value" } });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(setupError.message);
    expect(set).not.toHaveBeenCalled();
    expect(configure).toHaveBeenCalledTimes(1);

    time = 5_000;
    expect((await request("keychain.set", { values: { token: "test-value" } })).exitCode).toBe(0);
    expect(configure).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledTimes(1);
  } finally {
    proceed();
    await middleware.dispose();
    for (const stub of [configure, armed, enabled, launchState, release, create, dylib, set, log])
      stub.mockRestore();
    shims.restore();
    forget();
    state.restore();
  }
});
