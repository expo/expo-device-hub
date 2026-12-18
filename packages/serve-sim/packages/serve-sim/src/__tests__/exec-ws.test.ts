import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { clearEventLogForTests, recordEventLogEvent } from "../event-log";
import * as hostActionUtils from "../host-actions-utils";
import { simMiddleware } from "../middleware";
import { servePreview, type PreviewServer } from "../runtime";
import { createExecWebSocketHandler } from "../socket/server-control";
import { connectJsonWebSocket } from "./helpers";

// The control channel is the ONLY transport the preview page uses for execs,
// simulator settings, and SSE side-channels — there is deliberately no HTTP
// fallback, so a broken upgrade path bricks the UI. This suite runs under
// `bun test` (the CI flow), which is exactly the runtime where hand-rolled
// RFC6455 framing silently failed before: node:http under Bun emits
// `upgrade` but never flushes raw handshake bytes, which is why the channel
// is built on `ws` (Bun substitutes its native implementation).

const TOKEN = "exec-ws-test-token";

let server: PreviewServer;

beforeAll(async () => {
  const middleware = simMiddleware({ basePath: "/", execToken: TOKEN, device: "DEVICE-A" });
  server = await servePreview({ port: 0, middleware, host: "127.0.0.1" });
});

afterAll(() => {
  server?.stop(true);
});

interface Reply {
  ready?: boolean;
  id?: number;
  stdout?: string;
  exitCode?: number;
  error?: string;
  sub?: number;
  end?: boolean;
  data?: string;
}

function connect(token: string, port = server.port) {
  return connectJsonWebSocket<Reply>(`ws://127.0.0.1:${port}/exec-ws`, [
    `serve-sim.token.${token}`,
  ]);
}

describe("exec-ws control channel", () => {
  test("authenticates and runs a typed action", async () => {
    const channel = await connect(TOKEN);
    expect((await channel.next()).ready).toBe(true);
    channel.send({ id: 1, action: "appearance.get", params: { udid: "DEVICE-A" } });
    const reply = await channel.next();
    expect(reply.id).toBe(1);
    expect(reply.error).toBeUndefined();
    channel.close();
  });

  test("CLI-backed actions use serve-sim when middleware runs inside another entry point", async () => {
    const channel = await connect(TOKEN);
    await channel.next();
    const udid = "00000000-0000-0000-0000-000000000001";
    channel.send({ id: 10, action: "permissions.list", params: { udid } });
    const reply = await channel.next();
    channel.close();
    expect(reply.error).toBeUndefined();
    expect(reply.exitCode).toBe(0);
    expect(JSON.parse(reply.stdout!)).toMatchObject({ udid, bundleId: null, tcc: {} });
  });

  test("a reconnect reads permissions after the disconnected socket's write finishes", async () => {
    const pendingActions = new Set<Promise<unknown>>();
    const handleWebSocket = createExecWebSocketHandler({
      path: "/exec-ws",
      execToken: TOKEN,
      serveSimBinPath: "serve-sim-test",
      pendingActions,
    });
    const queueServer = await servePreview({
      port: 0,
      middleware: Object.assign(() => new Response(null, { status: 404 }), { handleWebSocket }),
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const invoke = spyOn(hostActionUtils, "runInvocation").mockImplementation(async ({ args }) => {
      if (args[1] === "reset") {
        started.resolve();
        await finish.promise;
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    let writer: Awaited<ReturnType<typeof connect>> | undefined;
    let reader: Awaited<ReturnType<typeof connect>> | undefined;
    const params = { udid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", bundleId: "dev.expo.queue" };
    try {
      writer = await connect(TOKEN, queueServer.port);
      await writer.next();
      writer.send({ id: 1, action: "permissions.resetAll", params });
      await Promise.race([
        started.promise,
        Bun.sleep(3000).then(() => {
          throw new Error("permission write did not start");
        }),
      ]);
      writer.close();
      await writer.closed;

      reader = await connect(TOKEN, queueServer.port);
      await reader.next();
      reader.send({ id: 2, action: "permissions.list", params });
      reader.send({
        id: 3,
        action: "permissions.list",
        params: { ...params, bundleId: "dev.expo.other" },
      });
      expect(await reader.next()).toMatchObject({ id: 3, exitCode: 0 });
      expect(invoke).toHaveBeenCalledTimes(2);

      finish.resolve();
      expect(await reader.next()).toMatchObject({ id: 2, exitCode: 0 });
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      finish.resolve();
      writer?.close();
      reader?.close();
      await Promise.allSettled(pendingActions);
      invoke.mockRestore();
      queueServer.stop(true);
    }
  });

  test("refuses a free-form shell command, which the protocol no longer carries", async () => {
    const channel = await connect(TOKEN);
    await channel.next(); // ready
    channel.send({ id: 9, command: "echo owned" });
    const reply = await channel.next();
    expect(reply.id).toBe(9);
    expect(reply.error).toBe("unsupported request");
    expect(reply.stdout).toBeUndefined();
    channel.close();
  });

  test("rejects a bad token by closing the socket", async () => {
    const channel = await connect("wrong-token");
    await channel.closed;
  });

  test("ui requests validate their payload", async () => {
    const channel = await connect(TOKEN);
    await channel.next(); // ready
    channel.send({ id: 2, ui: { device: "not a udid!!", option: "appearance" } });
    const reply = await channel.next();
    expect(reply.id).toBe(2);
    expect(reply.error).toMatch(/invalid device/i);
    channel.close();
  });

  test("sse subscriptions reject paths outside the allowlist", async () => {
    const channel = await connect(TOKEN);
    await channel.next(); // ready
    channel.send({ sub: 7, path: "/exec" });
    const reply = await channel.next();
    expect(reply.sub).toBe(7);
    expect(reply.end).toBe(true);
    expect(reply.error).toMatch(/not allowed/i);
    channel.close();
  });

  test("sse subscription streams a real middleware route", async () => {
    const channel = await connect(TOKEN);
    await channel.next(); // ready
    channel.send({ sub: 8, path: "/api/events" });
    // /api/events sends an initial SSE payload immediately on connect.
    const reply = await channel.next();
    expect(reply.sub).toBe(8);
    expect(typeof (reply as { data?: string }).data).toBe("string");
    channel.send({ unsub: 8 });
    channel.close();
  });

  test("event log endpoint filters by device", async () => {
    clearEventLogForTests();
    recordEventLogEvent({
      device: "DEVICE-A",
      source: "hid",
      kind: "button",
      summary: "Button home",
    });
    recordEventLogEvent({
      device: "DEVICE-B",
      source: "hid",
      kind: "button",
      summary: "Button volume-up",
    });

    const res = await fetch(`http://127.0.0.1:${server.port}/api/event-log?device=DEVICE-B`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { events: Array<{ msg: string; summary: string }> };
    expect(payload.events.map((event) => event.msg)).toEqual(["Button volume-up"]);
    expect(payload.events.map((event) => event.summary)).toEqual(["Button volume-up"]);
  });

  test("event log endpoint only filters when a device query is present", async () => {
    clearEventLogForTests();
    recordEventLogEvent({
      device: "DEVICE-A",
      source: "hid",
      kind: "button",
      summary: "Button home",
    });
    recordEventLogEvent({
      device: "DEVICE-B",
      source: "hid",
      kind: "button",
      summary: "Button volume-up",
    });

    const res = await fetch(`http://127.0.0.1:${server.port}/api/event-log`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { events: Array<{ summary: string }> };
    expect(payload.events.map((event) => event.summary)).toEqual([
      "Button home",
      "Button volume-up",
    ]);
  });

  test("event log sse route is available over the control socket", async () => {
    clearEventLogForTests();
    recordEventLogEvent({
      device: "DEVICE-A",
      source: "hid",
      kind: "button",
      summary: "Button home",
    });

    const channel = await connect(TOKEN);
    await channel.next(); // ready
    channel.send({ sub: 9, path: "/api/event-log/events?device=DEVICE-A" });
    let reply = await channel.next();
    let data = /^data: (.*)$/m.exec(reply.data ?? "")?.[1];
    for (let attempts = 0; !data && attempts < 5; attempts++) {
      reply = await channel.next();
      data = /^data: (.*)$/m.exec(reply.data ?? "")?.[1];
    }
    expect(reply.sub).toBe(9);
    expect(data).toBeTruthy();
    const payload = JSON.parse(data!) as { events?: Array<{ summary: string }> };
    expect(payload.events?.map((event) => event.summary)).toEqual(["Button home"]);
    channel.send({ unsub: 9 });
    channel.close();
  });

  test.each(["camera.inject", "camera.enable", "mic.enable"])(
    "refuses a queued %s when the session starts shutting down",
    async (action) => {
      const params = (udid: string) =>
        action === "camera.inject"
          ? { udid, source: "stream", mirror: "off" }
          : { udid, source: "stream" };
      let unavailableReason: string | undefined;
      const pendingActions = new Set<Promise<unknown>>();
      const handleWebSocket = createExecWebSocketHandler({
        path: "/exec-ws",
        execToken: TOKEN,
        serveSimBinPath: "serve-sim-test",
        pendingActions,
        get unavailableReason() {
          return unavailableReason;
        },
      });
      const queueServer = await servePreview({
        port: 0,
        middleware: Object.assign(() => new Response(null, { status: 404 }), { handleWebSocket }),
      });
      const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
      const otherUdid = "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF";
      const firstStarted = Promise.withResolvers<void>();
      const otherDeviceRan = Promise.withResolvers<void>();
      const finishFirst = Promise.withResolvers<void>();
      const stdout =
        action === "mic.enable"
          ? JSON.stringify({ ok: true, streamSelection: "0123456789abcdef-1" })
          : "";
      const invoke = spyOn(hostActionUtils, "runInvocation").mockImplementation(
        async (invocation) => {
          if (invocation.args.includes(otherUdid)) {
            otherDeviceRan.resolve();
            return { stdout, stderr: "", exitCode: 0 };
          }
          firstStarted.resolve();
          await finishFirst.promise;
          return { stdout, stderr: "", exitCode: 0 };
        },
      );
      let channel: Awaited<ReturnType<typeof connect>> | undefined;
      try {
        channel = await connect(TOKEN, queueServer.port);
        await channel.next();
        channel.send({ id: 1, action, params: params(udid) });
        await Promise.race([
          firstStarted.promise,
          Bun.sleep(3000).then(() => {
            throw new Error("first action did not start");
          }),
        ]);
        channel.send({ id: 2, action, params: params(udid) });
        // Each queue resolves targets serially in arrival order, so once a later action for
        // another device starts running, action 2 has passed admission and is waiting on `udid`'s queue.
        channel.send({ id: 3, action, params: params(otherUdid) });
        await Promise.race([
          otherDeviceRan.promise,
          Bun.sleep(3000).then(() => {
            throw new Error("barrier action did not start");
          }),
        ]);
        expect(await channel.next()).toMatchObject({ id: 3, exitCode: 0 });
        unavailableReason = "The Simulator session is stopping";
        finishFirst.resolve();

        const replies = [await channel.next(), await channel.next()];
        expect(replies.find((r) => r.id === 1)).toMatchObject({ id: 1, exitCode: 0 });
        expect(replies.find((r) => r.id === 2)).toEqual({
          id: 2,
          error: "The Simulator session is stopping",
        });
        expect(invoke).toHaveBeenCalledTimes(2);
      } finally {
        finishFirst.resolve();
        channel?.close();
        await Promise.allSettled(pendingActions);
        invoke.mockRestore();
        queueServer.stop(true);
      }
    },
  );
});
