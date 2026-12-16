import { expect, test } from "bun:test";
import type { CapabilityDefinition } from "../capability";
import { createCapabilitySession, type CapabilitySessionBackend } from "../session";

const definition: CapabilityDefinition = {
  name: "test-reader",
  defaultEnabled: true,
  scope: "userApps",
  setEnabled: async () => null,
};

type FakeState = { capabilities: Record<string, { ownerPids: number[] }> };

function fakeBackend(states: Map<string, FakeState>) {
  const acquired: string[] = [];
  const released: string[] = [];
  const configured: Array<{ udid: string; definition: CapabilityDefinition; enabled: boolean }> =
    [];
  const backend: CapabilitySessionBackend = {
    ownerPid: 123,
    isEnabled: (udid, name) => !!states.get(udid)?.capabilities[name],
    isArmed: async (udid, name) => !!states.get(udid)?.capabilities[name],
    readState: (udid) => states.get(udid) ?? null,
    async configure(udid, supplied, enabled) {
      configured.push({ udid, definition: supplied, enabled });
      const state = states.get(udid) ?? { capabilities: {} };
      if (enabled) state.capabilities[supplied.name] = { ownerPids: [123] };
      else delete state.capabilities[supplied.name];
      states.set(udid, state);
    },
    // Mirrors releaseCapabilityOwnership: the last owner disables, others only leave the list.
    async releaseOwnership(udid, name) {
      const record = states.get(udid)?.capabilities[name];
      if (!record?.ownerPids.includes(123)) return;
      record.ownerPids = record.ownerPids.filter((pid) => pid !== 123);
      if (record.ownerPids.length === 0) await backend.configure(udid, definition, false);
    },
    rearm: async () => {},
    async release(udid) {
      released.push(udid);
      states.delete(udid);
    },
    acquired: (udid) => acquired.push(udid),
  };
  return { backend, acquired, released, configured };
}

test("a supplied definition shares foreign setup and releases only setup acquired here", async () => {
  const states = new Map<string, FakeState>([
    ["foreign", { capabilities: { "test-reader": { ownerPids: [456] } } }],
  ]);
  const { backend, acquired, released, configured } = fakeBackend(states);
  const session = createCapabilitySession(definition, true, backend);
  await Promise.all([
    session.initialize("local"),
    session.initialize("local"),
    session.initialize("foreign"),
  ]);
  expect(configured).toEqual([{ udid: "local", definition, enabled: true }]);
  expect(acquired).toEqual(["local"]);
  await session.dispose();
  expect(configured).toEqual([
    { udid: "local", definition, enabled: true },
    { udid: "local", definition, enabled: false },
  ]);
  expect(released).toEqual(["local"]);
  expect(states.get("foreign")?.capabilities[definition.name]?.ownerPids).toEqual([456]);
});

test("dispose leaves a capability enabled while another session still owns it", async () => {
  const states = new Map<string, FakeState>();
  const { backend, released, configured } = fakeBackend(states);
  const session = createCapabilitySession(definition, true, backend);
  await session.initialize("shared");
  states.get("shared")!.capabilities[definition.name]!.ownerPids.push(456);
  await session.dispose();
  expect(configured).toEqual([{ udid: "shared", definition, enabled: true }]);
  expect(released).toEqual(["shared"]);
});

test("dispose without release waits for a pending setup, then releases nothing", async () => {
  const states = new Map<string, FakeState>();
  const { backend, released, configured } = fakeBackend(states);
  let proceed!: () => void;
  const blocked = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  let started!: () => void;
  const configuring = new Promise<void>((resolve) => {
    started = resolve;
  });
  const configure = backend.configure;
  backend.configure = async (...args) => {
    started();
    await blocked;
    return configure(...args);
  };
  const session = createCapabilitySession(definition, true, backend);
  const initialized = session.initialize("local");
  await configuring;
  let disposed = false;
  const disposal = session.dispose({ release: false }).then(() => {
    disposed = true;
  });
  await Bun.sleep(10);
  expect(disposed).toBe(false);
  proceed();
  await Promise.all([initialized, disposal]);
  // The owner of the session releases the device. A withdrawal here would publish the launch state first.
  expect(released).toEqual([]);
  expect(configured).toEqual([{ udid: "local", definition, enabled: true }]);
  expect(states.get("local")?.capabilities[definition.name]?.ownerPids).toEqual([123]);
  await session.initialize("later");
  expect(configured).toHaveLength(1);
});

test("a setup still checking the device when dispose starts does not configure it", async () => {
  const states = new Map<string, FakeState>();
  const { backend, acquired, configured } = fakeBackend(states);
  let answer!: (armed: boolean) => void;
  backend.isArmed = () =>
    new Promise<boolean>((resolve) => {
      answer = resolve;
    });
  const session = createCapabilitySession(definition, true, backend);
  const initialized = session.initialize("local");
  await Bun.sleep(0);
  const disposal = session.dispose({ release: false });
  // The device lost its setup (for example after a reboot). Configuring it now would hold the
  // device lock during shutdown, so the setup must stop instead.
  answer(false);
  await Promise.all([initialized, disposal]);
  expect(configured).toEqual([]);
  expect(acquired).toEqual([]);
});
