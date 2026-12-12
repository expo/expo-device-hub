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
    ["FOREIGN", { capabilities: { "test-reader": { ownerPids: [456] } } }],
  ]);
  const { backend, acquired, released, configured } = fakeBackend(states);
  const session = createCapabilitySession(definition, true, backend);
  await Promise.all([
    session.initialize("LOCAL"),
    session.initialize("LOCAL"),
    session.initialize("FOREIGN"),
  ]);
  expect(configured).toEqual([{ udid: "LOCAL", definition, enabled: true }]);
  expect(acquired).toEqual(["LOCAL"]);
  await session.dispose();
  expect(configured).toEqual([
    { udid: "LOCAL", definition, enabled: true },
    { udid: "LOCAL", definition, enabled: false },
  ]);
  expect(released).toEqual(["LOCAL"]);
  expect(states.get("FOREIGN")?.capabilities[definition.name]?.ownerPids).toEqual([456]);
});

test("dispose leaves a capability enabled while another session still owns it", async () => {
  const states = new Map<string, FakeState>();
  const { backend, released, configured } = fakeBackend(states);
  const session = createCapabilitySession(definition, true, backend);
  await session.initialize("SHARED");
  states.get("SHARED")!.capabilities[definition.name]!.ownerPids.push(456);
  await session.dispose();
  expect(configured).toEqual([{ udid: "SHARED", definition, enabled: true }]);
  expect(released).toEqual(["SHARED"]);
});
