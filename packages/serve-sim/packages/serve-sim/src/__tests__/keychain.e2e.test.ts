// The keychain dylib, loaded by the capability loader, writes items that the app's own
// SecItemCopyMatching then reads, both while the app runs and on its next launch.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { on, once } from "node:events";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import WebSocket from "ws";

import type { HostActionResult } from "../host-actions";
import { releaseSessionSync } from "../launch-manager";
import { runKeychainOperations, type KeychainOperation } from "../sim-keychain";
import { stateFileForDevice, type ServeSimDeviceState } from "../state";
import { e2eDevice, readInsert, requireE2E } from "./e2e-preconditions";
import { freePortAsync, useTempStateDir } from "./helpers";

const PKG_DIR = join(import.meta.dir, "../..");
const CLI = join(PKG_DIR, "dist/serve-sim.js");
const FIXTURE = join(PKG_DIR, "dist/capability-loader/ServeSimLaunchFixture.app");
const APP = "dev.expo.serve-sim.launch-fixture";
const KEY = "accessToken";

const udid = e2eDevice();
const ready = udid !== null && existsSync(FIXTURE) && existsSync(CLI);
requireE2E("keychain round trip", ready);

function simctl(args: string[]): string {
  return execFileSync("xcrun", ["simctl", ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function terminate(): void {
  try {
    simctl(["terminate", udid!, APP]);
  } catch {}
}

const b64 = (text: string) => Buffer.from(text).toString("base64");
// The attributes expo-secure-store uses, which the fixture reads.
const ITEM = {
  service: "app:no-auth",
  account: b64(KEY),
  generic: b64(KEY),
  attributesAsData: true,
};
const GROUP_ITEM = { ...ITEM, service: "group-scope-fixture" };
const GROUP_FIXTURES = [
  { accessGroup: "SERVESIMFIX.dev.expo.serve-sim.launch-fixture", value: "before-default-group" },
  { accessGroup: "SERVESIMFIX.dev.expo.serve-sim.shared-fixture", value: "before-shared-group" },
];
const OTHER_GROUP_ALIAS = { ...ITEM, service: "group-replacement-alias" };
const OTHER_GROUP_TARGET = { ...ITEM, service: "group-replacement-target" };
const OTHER_GROUP_DELETES = [OTHER_GROUP_ALIAS, OTHER_GROUP_TARGET].flatMap((item) =>
  GROUP_FIXTURES.map(({ accessGroup }) => ({ op: "delete" as const, ...item, accessGroup })),
);
const LIST_BUDGET_SERVICE = "keychain-fixture-list-" + "a".repeat(208);
const LIST_BUDGET_ITEMS = Array.from({ length: 48 }, (_, index) => ({
  service: LIST_BUDGET_SERVICE,
  account: b64(`budget-item-${index}`),
}));
const LIST_BUDGET_DELETES = LIST_BUDGET_ITEMS.map((item) => ({ op: "delete" as const, ...item }));
const MIXED_SERVICE = "serve-sim-mixed-accounts";
const MIXED_ACCOUNTS = ["data-account", "string-account"].map((name) => ({
  service: MIXED_SERVICE,
  account: b64(name),
  attributesAsData: name === "data-account",
}));
const MIXED_DELETES = MIXED_ACCOUNTS.map((item) => ({ op: "delete" as const, ...item }));
const GROUP_CLEAR_SERVICE = "group-clear-fixture";
const GROUP_CLEAR_TARGET = "group-clear-target-fixture";
const GROUP_CLEAR_ITEMS = GROUP_FIXTURES.map(({ accessGroup }) => ({
  ...ITEM,
  service: GROUP_CLEAR_SERVICE,
  accessGroup,
}));
const GROUP_CLEAR_DELETES: KeychainOperation[] = [
  ...GROUP_CLEAR_ITEMS.map((item) => ({ op: "delete" as const, ...item })),
  { op: "delete", ...ITEM, service: GROUP_CLEAR_TARGET },
];
const RN_SERVICE = " dev.expo.serve-sim.react-native-keychain-fixture ";
const RN_DELETE = { op: "delete-service", service: RN_SERVICE } as const;
const RN_SHARED_SERVICE = "dev.expo.serve-sim.react-native-keychain-shared-fixture";
const RN_SHARED_DELETES = GROUP_FIXTURES.map(({ accessGroup }) => ({
  op: "delete-service" as const,
  service: RN_SHARED_SERVICE,
  accessGroup,
}));
const ACCESS_KEY = "keychain-access-fixture-token";
const ACCESS_DATA_KEY = "keychain-access-fixture-data";
const ACCESS_SERVICES = [APP, " keychain-access-fixture "].map((service) => ({
  service,
  options: service === APP ? [] : ["--service", service],
  deletes: [
    { op: "delete" as const, service, account: b64(ACCESS_KEY) },
    { op: "delete" as const, service, account: b64(ACCESS_DATA_KEY), attributesAsData: true },
  ],
}));
const SWIFT_PREFIX = " qa_ ";
const SWIFT_KEY = "keychain-swift-fixture-token";
const SWIFT_ACCOUNT = `${SWIFT_PREFIX}${SWIFT_KEY}`;
const SWIFT_OTHER = { service: "keychain-swift-fixture-other", account: b64(SWIFT_ACCOUNT) };
const SWIFT_DATA = {
  service: "",
  account: b64(`${SWIFT_PREFIX}data-account`),
  attributesAsData: true,
};
const SWIFT_DELETES: KeychainOperation[] = [
  { op: "delete", account: b64(SWIFT_ACCOUNT) },
  { op: "delete", ...SWIFT_DATA },
];
const FIXTURE_DELETES: KeychainOperation[] = [
  ...SWIFT_DELETES,
  ...ACCESS_SERVICES.flatMap(({ deletes }) => deletes),
  ...MIXED_DELETES,
  ...LIST_BUDGET_DELETES,
  ...OTHER_GROUP_DELETES,
  ...GROUP_CLEAR_DELETES,
  RN_DELETE,
  ...RN_SHARED_DELETES,
  ...GROUP_FIXTURES.map(({ accessGroup }) => ({
    op: "delete" as const,
    ...GROUP_ITEM,
    accessGroup,
  })),
  { op: "delete", ...ITEM },
];
const set = (value: string): Extract<KeychainOperation, { op: "set" }> => ({
  op: "set",
  ...ITEM,
  data: b64(value),
  accessible: "whenUnlocked",
});

function dataContainer(): string {
  return simctl(["get_app_container", udid!, APP, "data"]).trim();
}

function seenValues(): string[] {
  try {
    return readFileSync(join(dataContainer(), "Documents/launches.tsv"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("keychain\t"))
      .map((line) => line.split("\t")[2]!);
  } catch {
    return [];
  }
}

/** The fixture records each change, so the last line is what the app reads now. */
async function waitForLastSeen(
  expected: string,
  { after = 0, timeoutMs = 20_000 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let values = seenValues();
  while ((values.length <= after || values.at(-1) !== expected) && Date.now() < deadline) {
    await Bun.sleep(200);
    values = seenValues();
  }
  expect(values.length).toBeGreaterThan(after);
  expect(values.at(-1)).toBe(expected);
}

/** Asserts that the app's very first read after launch already saw `expected`. */
async function waitForFirstSeen(
  expected: string,
  beforeLaunch: number,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let values = seenValues();
  while (values.length <= beforeLaunch && Date.now() < deadline) {
    await Bun.sleep(200);
    values = seenValues();
  }
  expect(values.length).toBeGreaterThan(beforeLaunch);
  expect(values[beforeLaunch]).toBe(expected);
}

function launch(...readbackArgs: string[]): void {
  simctl(["launch", udid!, APP, "-ServeSimFixtureKeychain", KEY, ...readbackArgs]);
}

function keychainCli(args: string[], input?: string) {
  const child = spawnSync("node", [CLI, "keychain", ...args, "-d", udid!, "--json"], {
    input,
    env: { ...process.env },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (child.error) throw child.error;
  if (!child.stdout.trim()) throw new Error(child.stderr.trim());
  console.log(`[keychain CLI] exit ${child.status}: ${child.stdout.trim()}`);
  return { status: child.status, output: JSON.parse(child.stdout) };
}

const describeOrSkip = ready ? describe : describe.skip;

describeOrSkip("keychain round trip", () => {
  let tempState: ReturnType<typeof useTempStateDir>;
  let server: ReturnType<typeof Bun.spawn>;
  let serverState: { port: number; token: string };

  beforeAll(async () => {
    tempState = useTempStateDir();
    expect(readInsert(udid!)).toBe("");
    try {
      simctl(["uninstall", udid!, APP]);
    } catch {}
    simctl(["install", udid!, FIXTURE]);
    const port = await freePortAsync();
    // The built npm entry point must arm the real helper without a capability flag.
    server = Bun.spawn(["node", CLI, "--single-device", udid!, "--port", String(port), "--quiet"], {
      env: { ...process.env },
      stdout: "inherit",
      stderr: "inherit",
    });
    const deadline = Date.now() + 60_000;
    const stateFile = stateFileForDevice(udid!);
    while (server.exitCode === null && server.signalCode === null && Date.now() < deadline) {
      if (existsSync(stateFile) && readInsert(udid!)) {
        const state: ServeSimDeviceState = JSON.parse(readFileSync(stateFile, "utf8"));
        expect(state.pid).toBe(server.pid);
        expect(state.port).toBe(port);
        expect(state.device).toBe(udid!);
        if (typeof state.token !== "string" || state.token.length === 0) {
          throw new Error("Built serve-sim did not publish a Controls token");
        }
        serverState = { port: state.port, token: state.token };
        return;
      }
      await Bun.sleep(250);
    }
    throw new Error("Built serve-sim did not publish preview state and arm its capability loader");
  }, 120_000);

  afterAll(async () => {
    const failures: unknown[] = [];
    try {
      // A failed readback relaunch can leave the app stopped during per-test cleanup.
      launch();
      const cleanup = await runKeychainOperations(udid!, APP, FIXTURE_DELETES, {
        timeoutMs: 10_000,
      });
      expect(
        cleanup.applied && cleanup.results.every(({ status }) => status === 0 || status === -25300),
        "Fixture Keychain deletions must complete",
      ).toBe(true);
    } catch (error) {
      failures.push(error);
    }

    try {
      terminate();
      if (server) {
        server.kill("SIGTERM");
        const deadline = Date.now() + 15_000;
        while (server.exitCode === null && server.signalCode === null && Date.now() < deadline) {
          await Bun.sleep(200);
        }
        if (server.exitCode === null && server.signalCode === null) {
          server.kill("SIGKILL");
          await server.exited;
          releaseSessionSync(udid!, server.pid, () => {});
        }
      }
    } catch (error) {
      failures.push(error);
    }

    try {
      simctl(["uninstall", udid!, APP]);
    } catch {}
    try {
      tempState.restore();
    } catch (error) {
      failures.push(error);
    }

    try {
      expect(readInsert(udid!), "Simulator injection must be cleared after teardown").toBe("");
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "Keychain Simulator teardown failed");
  }, 120_000);

  test("the built CLI loads the Keychain helper by default and a running app reads the write", async () => {
    terminate();
    launch();
    const value = `live-${Date.now()}`;
    // The app needs a moment to load the dylib after it starts.
    const outcome = await runKeychainOperations(udid!, APP, [set(value)], { timeoutMs: 15_000 });
    expect(outcome).toEqual({ applied: true, results: [{ status: 0 }] });
    await waitForLastSeen(`value=${value}`);
  }, 60_000);

  test("set replaces an item stored with another generic value", async () => {
    const other = { ...set("old"), generic: b64("other") };
    expect(await runKeychainOperations(udid!, APP, [other], { timeoutMs: 10_000 })).toEqual({
      applied: true,
      results: [{ status: 0 }],
    });
    const value = `regeneric-${Date.now()}`;
    expect(await runKeychainOperations(udid!, APP, [set(value)], { timeoutMs: 10_000 })).toEqual({
      applied: true,
      results: [{ status: 0 }],
    });
    await waitForLastSeen(`value=${value}`);
  }, 30_000);

  test("a running app still answers after its mailbox was deleted", async () => {
    rmSync(join(dataContainer(), "tmp/serve-sim-keychain"), { recursive: true, force: true });
    const value = `remade-${Date.now()}`;
    expect(await runKeychainOperations(udid!, APP, [set(value)], { timeoutMs: 10_000 })).toEqual({
      applied: true,
      results: [{ status: 0 }],
    });
    await waitForLastSeen(`value=${value}`);
  }, 30_000);

  test("a successful set removes the items it replaces", async () => {
    const legacy = { ...ITEM, service: "app" };
    expect(
      await runKeychainOperations(udid!, APP, [{ op: "set", ...legacy, data: b64("legacy") }], {
        timeoutMs: 10_000,
      }),
    ).toEqual({ applied: true, results: [{ status: 0 }] });
    const value = `replacing-${Date.now()}`;
    expect(
      await runKeychainOperations(udid!, APP, [{ ...set(value), replaces: [legacy] }], {
        timeoutMs: 10_000,
      }),
    ).toEqual({ applied: true, results: [{ status: 0 }] });
    const listed = await runKeychainOperations(udid!, APP, [{ op: "list", service: "app" }], {
      timeoutMs: 10_000,
    });
    expect(listed.applied && listed.results[0]?.items).toEqual([]);
  }, 30_000);

  test("a replacement that can match the target is refused before writing", async () => {
    const group = "SERVESIMFIX.dev.expo.serve-sim.launch-fixture";
    const identities = [
      { target: ITEM, replacement: { ...ITEM, generic: b64("other") } },
      { target: { ...ITEM, accessGroup: group }, replacement: { ...ITEM, accessGroup: group } },
      { target: ITEM, replacement: { ...ITEM, accessGroup: group } },
      { target: { ...ITEM, accessGroup: group }, replacement: ITEM },
      { target: ITEM, replacement: { ...ITEM, attributesAsData: false } },
      // A malformed wire request must not broaden a replacement to the whole service.
      { target: ITEM, replacement: { service: ITEM.service } as typeof ITEM },
      { target: ITEM, replacement: { ...ITEM, service: undefined } },
      { target: { ...ITEM, service: undefined }, replacement: ITEM },
      {
        target: { ...ITEM, service: undefined },
        replacement: { ...ITEM, service: undefined },
      },
    ];
    for (const { target, replacement } of identities) {
      const value = `preserved-${Date.now()}`;
      expect(await runKeychainOperations(udid!, APP, [set(value)], { timeoutMs: 10_000 })).toEqual({
        applied: true,
        results: [{ status: 0 }],
      });
      const outcome = await runKeychainOperations(
        udid!,
        APP,
        [{ ...set("must-not-write"), ...target, replaces: [replacement] }],
        { timeoutMs: 10_000 },
      );
      expect(outcome.applied && outcome.results[0]?.status).toBe(-50);
      // List verifies the item still exists. Relaunch for a fresh value read, because the
      // fixture only records changes while it runs and an earlier log entry could be stale.
      const listed = await runKeychainOperations(udid!, APP, [
        { op: "list", service: ITEM.service },
      ]);
      expect(listed.applied && listed.results[0]?.items?.map((item) => item.account)).toContain(
        b64(KEY),
      );
      terminate();
      const after = seenValues().length;
      launch();
      await waitForLastSeen(`value=${value}`, { after });
    }
  }, 120_000);

  test("a set fails when the app cannot use the selected access group", async () => {
    // The app has no entitlement for this access group.
    const unreachable = { ...ITEM, service: "app", accessGroup: "serve-sim.not-this-app" };
    const outcome = await runKeychainOperations(
      udid!,
      APP,
      [
        {
          ...set(`unreplaced-${Date.now()}`),
          accessGroup: unreachable.accessGroup,
          replaces: [unreachable],
        },
      ],
      { timeoutMs: 10_000 },
    );
    expect(outcome).toEqual({ applied: true, results: [{ status: -34018 }] });
  }, 30_000);

  test("failed or malformed clears leave the target unchanged", async () => {
    const cases = [
      { clears: [{ ...ITEM, accessGroup: "serve-sim.not-this-app" }], status: -34018 },
      { clears: [ITEM, { ...ITEM, account: "not-base64!" }], status: -50 },
    ];
    for (const { clears, status } of cases) {
      const value = `before-clear-${Date.now()}`;
      expect(await runKeychainOperations(udid!, APP, [set(value)])).toEqual({
        applied: true,
        results: [{ status: 0 }],
      });
      expect(
        await runKeychainOperations(udid!, APP, [
          { ...set("must-not-write"), op: "clear-set", clears },
        ]),
      ).toMatchObject({
        applied: true,
        results: [{ status }],
      });
      terminate();
      const after = seenValues().length;
      launch();
      await waitForLastSeen(`value=${value}`, { after });
    }
  }, 60_000);

  test.each([
    { label: "expired", lifetime: -1, expired: true },
    { label: "legacy queued", lifetime: 60 * 60 * 1000, expired: undefined },
  ])(
    "the app removes an $label request without applying it",
    async ({ label, lifetime, expired }) => {
      const mailbox = join(dataContainer(), "tmp/serve-sim-keychain");
      const nonce = randomUUID();
      const name = `000000000000001-${nonce}.json`;
      const request = join(mailbox, "requests", name);
      const pending = join(mailbox, "requests", `.${name}.pending`);
      const reply = join(mailbox, "responses", `${nonce}.json`);
      writeFileSync(
        pending,
        JSON.stringify({ nonce, expiresAt: Date.now() + lifetime, operations: [set(label)] }),
      );
      renameSync(pending, request);
      try {
        const deadline = Date.now() + 5_000;
        while (!existsSync(reply) && Date.now() < deadline) await Bun.sleep(100);
        expect(JSON.parse(readFileSync(reply, "utf-8"))).toEqual({
          nonce,
          results: [],
          ...(expired ? { expired } : {}),
        });
        expect(existsSync(request)).toBe(false);
        expect(seenValues().at(-1)).not.toBe(`value=${label}`);
      } finally {
        for (const path of [pending, request, reply]) rmSync(path, { force: true });
      }
    },
    30_000,
  );

  test("lists keys without values", async () => {
    const outcome = await runKeychainOperations(
      udid!,
      APP,
      [{ op: "list", service: ITEM.service }],
      {
        timeoutMs: 10_000,
      },
    );
    expect(outcome.applied).toBe(true);
    if (!outcome.applied) return;
    const [result] = outcome.results;
    expect(result?.status).toBe(0);
    expect(result?.items?.map((item) => item.account)).toContain(b64(KEY));
    // Values are base64 on the wire, so check the shape rather than search for the text.
    for (const item of result?.items ?? []) {
      expect(
        Object.keys(item).every((key) =>
          ["service", "account", "accountAsData", "accessGroup"].includes(key),
        ),
      ).toBe(true);
    }
  }, 30_000);

  test("delete removes the item the app reads", async () => {
    const outcome = await runKeychainOperations(udid!, APP, [{ op: "delete", ...ITEM }], {
      timeoutMs: 10_000,
    });
    expect(outcome).toEqual({ applied: true, results: [{ status: 0 }] });
    await waitForLastSeen("status=-25300");
  }, 30_000);

  test("an oversized list batch preserves the accompanying mutation status", async () => {
    const timeout = { timeoutMs: 20_000 };
    const seed: KeychainOperation[] = LIST_BUDGET_ITEMS.map((item) => ({
      op: "set",
      ...item,
      data: b64("fixture"),
    }));
    try {
      const seeded = await runKeychainOperations(udid!, APP, seed, timeout);
      expect(seeded.applied && seeded.results.every(({ status }) => status === 0)).toBe(true);
      const lists: KeychainOperation[] = Array.from({ length: 100 }, () => ({
        op: "list",
        service: LIST_BUDGET_SERVICE,
      }));
      const outcome = await runKeychainOperations(
        udid!,
        APP,
        [
          ...lists,
          { op: "list-service-less", keyPrefix: "budget-item-" },
          { ...set("bounded-reply-fixture"), ...LIST_BUDGET_ITEMS[0]! },
        ],
        timeout,
      );
      if (!outcome.applied) throw new Error("The helper did not confirm the mixed batch.");
      expect(outcome.results[0]?.items).toHaveLength(LIST_BUDGET_ITEMS.length);
      expect(outcome.results).toContainEqual({
        status: -50,
        error: "keychain list exceeds the answer size limit",
      });
      expect(outcome.results.at(-2)).toEqual({ status: 0, items: [] });
      expect(outcome.results.at(-1)).toEqual({ status: 0 });
    } finally {
      await runKeychainOperations(udid!, APP, LIST_BUDGET_DELETES, timeout);
    }
  }, 90_000);

  test("uses only existing aliases to scope Keychain replacements", async () => {
    const firstGroup = GROUP_FIXTURES[0]!.accessGroup;
    const sharedGroup = GROUP_FIXTURES[1]!.accessGroup;
    const target = { ...OTHER_GROUP_TARGET, accessGroup: firstGroup };
    const alias = { ...OTHER_GROUP_ALIAS, accessGroup: sharedGroup };
    terminate();
    launch(
      "-ServeSimFixtureKeychainService",
      target.service,
      "-ServeSimFixtureKeychainAccessGroup",
      firstGroup,
    );
    const before = seenValues().length;
    const operations = (items: KeychainOperation[]) =>
      runKeychainOperations(udid!, APP, items, { timeoutMs: 10_000 });
    try {
      const cleared = await operations(OTHER_GROUP_DELETES);
      expect(
        cleared.applied && cleared.results.every(({ status }) => status === 0 || status === -25300),
      ).toBe(true);
      const insert = { ...set("initial-default"), ...OTHER_GROUP_TARGET, replaces: [alias] };
      const inserted = await operations([insert, { op: "list", service: target.service }]);
      expect(inserted.applied && inserted.results[0]?.status).toBe(0);
      expect(
        inserted.applied && inserted.results[1]?.items?.map((item) => item.accessGroup),
      ).toEqual([firstGroup]);

      expect(
        await operations([
          { ...insert, data: b64("before-cross-group") },
          { ...set("alias-before-cross-group"), ...alias },
        ]),
      ).toEqual({ applied: true, results: [{ status: 0 }, { status: 0 }] });
      await waitForLastSeen("value=before-cross-group", { after: before });
      const change = {
        ...set("after-cross-group"),
        ...OTHER_GROUP_TARGET,
        replaces: [alias],
      };
      expect(await operations([change])).toEqual({
        applied: true,
        results: [{ status: -50, error: "select an accessGroup for this item" }],
      });
      const listed = await operations([{ op: "list", service: alias.service }]);
      expect(listed.applied && listed.results[0]?.items?.map((item) => item.accessGroup)).toEqual([
        sharedGroup,
      ]);
      expect(seenValues().at(-1)).toBe("value=before-cross-group");

      expect(await operations([{ op: "delete", ...target }, change])).toEqual({
        applied: true,
        results: [{ status: 0 }, { status: 0 }],
      });
      const migrated = await operations([
        { op: "list", service: alias.service },
        { op: "list", service: target.service },
      ]);
      expect(migrated.applied && migrated.results[0]?.items).toEqual([]);
      expect(
        migrated.applied && migrated.results[1]?.items?.map((item) => item.accessGroup),
      ).toEqual([sharedGroup]);
    } finally {
      try {
        await operations(OTHER_GROUP_DELETES);
      } finally {
        terminate();
        launch();
      }
    }
  }, 60_000);

  test("rejects ambiguous writes, deletes, and replacements before changing any item", async () => {
    launch();
    const targetValue = `before-replacement-${Date.now()}`;
    try {
      expect(await runKeychainOperations(udid!, APP, [set(targetValue)])).toEqual({
        applied: true,
        results: [{ status: 0 }],
      });
      for (const { accessGroup, value } of GROUP_FIXTURES) {
        expect(
          await runKeychainOperations(udid!, APP, [{ ...set(value), ...GROUP_ITEM, accessGroup }]),
        ).toEqual({ applied: true, results: [{ status: 0 }] });
      }
      const operations: KeychainOperation[] = [
        { ...set("ambiguous"), ...GROUP_ITEM },
        { op: "delete", ...GROUP_ITEM },
        { ...set("must-not-write"), replaces: [GROUP_ITEM] },
      ];
      for (const operation of operations) {
        const outcome = await runKeychainOperations(udid!, APP, [operation]);
        expect(outcome).toMatchObject({
          applied: true,
          results: [{ status: -50, error: "select an accessGroup for this item" }],
        });
      }
      for (const { accessGroup, value } of GROUP_FIXTURES) {
        terminate();
        const after = seenValues().length;
        launch(
          "-ServeSimFixtureKeychainService",
          GROUP_ITEM.service,
          "-ServeSimFixtureKeychainAccessGroup",
          accessGroup,
        );
        await waitForLastSeen(`value=${value}`, { after });
      }
      terminate();
      const after = seenValues().length;
      launch();
      await waitForLastSeen(`value=${targetValue}`, { after });
    } finally {
      await runKeychainOperations(udid!, APP, FIXTURE_DELETES);
    }
  }, 60_000);

  test("refuses service-wide replacement across access groups", async () => {
    launch();
    try {
      for (const item of GROUP_CLEAR_ITEMS) {
        expect(await runKeychainOperations(udid!, APP, [{ ...set("existing"), ...item }])).toEqual({
          applied: true,
          results: [{ status: 0 }],
        });
      }
      expect(
        await runKeychainOperations(udid!, APP, [
          {
            ...set("should-not-be-added"),
            op: "clear-set",
            service: GROUP_CLEAR_TARGET,
            clears: [{ service: GROUP_CLEAR_SERVICE }],
          },
        ]),
      ).toEqual({
        applied: true,
        results: [{ status: -50, error: "select an accessGroup for this item" }],
      });
      // Even two explicitly scoped queries cannot clear one group and set another.
      const [target, clear] = GROUP_CLEAR_ITEMS;
      expect(
        await runKeychainOperations(udid!, APP, [
          {
            ...set("should-not-replace"),
            ...target!,
            op: "clear-set",
            clears: [{ service: clear!.service, accessGroup: clear!.accessGroup }],
          },
        ]),
      ).toEqual({
        applied: true,
        results: [{ status: -50, error: "select an accessGroup for this item" }],
      });
      const listed = await runKeychainOperations(udid!, APP, [
        { op: "list", service: GROUP_CLEAR_SERVICE },
        { op: "list", service: GROUP_CLEAR_TARGET },
      ]);
      expect(listed.applied && listed.results.map(({ items }) => items?.length)).toEqual([2, 0]);
    } finally {
      await runKeychainOperations(udid!, APP, GROUP_CLEAR_DELETES, { timeoutMs: 10_000 });
    }
  }, 30_000);

  test("the built CLI reads stdin, relaunches a closed app, and reports the result", async () => {
    // Closed, so only the process the relaunch starts can apply the value.
    terminate();
    const value = `relaunched-${Date.now()}`;
    expect(
      keychainCli(["set", APP, "--from-file", "-", "--relaunch"], JSON.stringify({ [KEY]: value })),
    ).toEqual({
      status: 0,
      output: {
        udid,
        bundleId: APP,
        applied: true,
        keys: [{ key: KEY, status: 0, ok: true, message: "ok" }],
      },
    });
    // startApp starts the app without the fixture's argument, so start it with one.
    terminate();
    launch();
    await waitForLastSeen(`value=${value}`);
  }, 60_000);

  test("generic-password lists and deletes string accounts while preserving data accounts", async () => {
    launch();
    const args = ["--format", "generic-password", "--service", MIXED_SERVICE];
    try {
      expect(
        await runKeychainOperations(
          udid!,
          APP,
          MIXED_ACCOUNTS.map((item) => ({ op: "set", ...item, data: b64("fixture") })),
          { timeoutMs: 10_000 },
        ),
      ).toEqual({ applied: true, results: [{ status: 0 }, { status: 0 }] });

      expect(keychainCli(["list", APP, ...args])).toMatchObject({
        status: 0,
        output: { keys: ["string-account"] },
      });
      expect(keychainCli(["delete", APP, "string-account", ...args])).toMatchObject({
        status: 0,
        output: { applied: true, keys: [{ key: "string-account", status: 0, ok: true }] },
      });
      const remaining = await runKeychainOperations(udid!, APP, [
        { op: "list", service: MIXED_SERVICE },
      ]);
      expect(remaining).toMatchObject({
        applied: true,
        results: [
          {
            status: 0,
            items: [{ service: MIXED_SERVICE, account: b64("data-account"), accountAsData: true }],
          },
        ],
      });
      expect(keychainCli(["list", APP, ...args])).toMatchObject({
        status: 0,
        output: { keys: [] },
      });
    } finally {
      await runKeychainOperations(udid!, APP, MIXED_DELETES, { timeoutMs: 10_000 });
    }
  }, 60_000);

  function listMailboxRequests(): string[] {
    const requests = join(dataContainer(), "tmp/serve-sim-keychain/requests");
    try {
      return readdirSync(requests);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  test("the built CLI queues for its live session without writing to a closed app and delivers before the first read", async () => {
    terminate();
    const value = `queued-in-memory-${Date.now()}`;
    expect(
      keychainCli(["set", APP, "--from-file", "-", "--no-wait"], JSON.stringify({ [KEY]: value })),
    ).toMatchObject({ status: 0, output: { applied: false } });
    expect(listMailboxRequests()).toEqual([]);
    const beforeLaunch = seenValues().length;
    launch();
    await waitForFirstSeen(`value=${value}`, beforeLaunch);
  }, 60_000);

  test("the built CLI waits by default for a closed app and delivers before the first read", async () => {
    terminate();
    const value = `queued-wait-${Date.now()}`;
    const child = Bun.spawn(
      ["node", CLI, "keychain", "set", APP, "--from-file", "-", "-d", udid!, "--json"],
      {
        env: { ...process.env },
        stdin: new Blob([JSON.stringify({ [KEY]: value })]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const stderrReader = child.stderr.getReader();
      let stderrText = "";
      const waitDeadline = Date.now() + 15_000;
      const drainStderr = (async () => {
        try {
          for (;;) {
            const { done, value } = await stderrReader.read();
            if (done) break;
            stderrText += new TextDecoder().decode(value);
          }
        } finally {
          stderrReader.releaseLock();
        }
      })();
      while (!stderrText.includes(`Waiting for ${APP}`) && Date.now() < waitDeadline) {
        if (child.exitCode !== null) break;
        await Bun.sleep(25);
      }
      expect(stderrText).toContain(`Waiting for ${APP}`);
      expect(child.exitCode).toBeNull();
      expect(listMailboxRequests()).toEqual([]);
      const beforeLaunch = seenValues().length;
      launch();
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        drainStderr,
      ]);
      expect(exitCode, stderrText).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        udid,
        bundleId: APP,
        applied: true,
        keys: [{ key: KEY, status: 0, ok: true, message: "ok" }],
      });
      await waitForFirstSeen(`value=${value}`, beforeLaunch);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }, 60_000);

  test("the built CLI lists and deletes SecureStore keys", async () => {
    const listed = keychainCli(["list", APP]);
    expect(listed.status).toBe(0);
    expect(listed.output.keys).toContain(KEY);
    expect(keychainCli(["delete", APP, KEY, "missing"])).toEqual({
      status: 0,
      output: {
        udid,
        bundleId: APP,
        applied: true,
        keys: [
          { key: KEY, status: 0, ok: true, message: "ok" },
          { key: "missing", status: -25300, ok: true, message: "not found" },
        ],
      },
    });
    await waitForLastSeen("status=-25300");
  }, 30_000);

  test.each([
    { scenario: "an alias matches multiple groups", authGroups: GROUP_FIXTURES },
    { scenario: "aliases match different groups", authGroups: GROUP_FIXTURES.slice(1) },
  ])(
    "the built CLI leaves every alias present when $scenario",
    async ({ authGroups }) => {
      launch();
      const service = "secure-store-alias-fixture";
      const entries = [
        { ...ITEM, service: `${service}:no-auth`, accessGroup: GROUP_FIXTURES[0]!.accessGroup },
        ...authGroups.map(({ accessGroup }) => ({
          ...ITEM,
          service: `${service}:auth`,
          accessGroup,
        })),
      ];
      try {
        expect(
          await runKeychainOperations(
            udid!,
            APP,
            entries.map((item) => ({
              ...set("fixture-value"),
              ...item,
            })),
            { timeoutMs: 10_000 },
          ),
        ).toEqual({ applied: true, results: entries.map(() => ({ status: 0 })) });
        expect(keychainCli(["delete", APP, KEY, "--service", service])).toMatchObject({
          status: 1,
          output: {
            applied: true,
            keys: [
              {
                key: KEY,
                status: -50,
                ok: false,
                message: expect.stringContaining("--access-group"),
              },
            ],
          },
        });
        for (const { service, accessGroup } of entries) {
          const created = await runKeychainOperations(udid!, APP, [
            { op: "list", service, accessGroup },
          ]);
          expect(created).toMatchObject({
            applied: true,
            results: [{ status: 0, items: [{ service, accessGroup, account: ITEM.account }] }],
          });
        }
        const [selected, shared] = GROUP_FIXTURES;
        expect(
          keychainCli([
            "delete",
            APP,
            KEY,
            "--service",
            service,
            "--access-group",
            selected!.accessGroup,
          ]),
        ).toMatchObject({
          status: 0,
          output: { applied: true, keys: [{ key: KEY, status: 0, ok: true }] },
        });
        const auth = `${service}:auth`;
        const remaining = await runKeychainOperations(udid!, APP, [{ op: "list", service: auth }]);
        expect(remaining).toMatchObject({
          applied: true,
          results: [{ status: 0, items: [{ service: auth, accessGroup: shared!.accessGroup }] }],
        });
      } finally {
        await runKeychainOperations(
          udid!,
          APP,
          entries.map((item) => ({ op: "delete", ...item })),
        );
      }
    },
    60_000,
  );

  test("single-device Controls edit and toggle Keychain without a UDID", async () => {
    terminate();
    launch();
    const value = `host-action-${Date.now()}`;
    const connect = () =>
      new WebSocket(
        `ws://127.0.0.1:${serverState.port}/exec-ws`,
        `serve-sim.token.${serverState.token}`,
        { handshakeTimeout: 10_000 },
      );
    const ws = connect();
    const events = connect();
    const messages = on(events, "message", { signal: AbortSignal.timeout(50_000) });
    let eventBuffer = "";
    async function waitForKeychainConfig(enabled: boolean) {
      for (;;) {
        const { value, done } = await messages.next();
        if (done) throw new Error("The preview event stream ended");
        const event = JSON.parse(String(value[0])) as {
          sub?: number;
          data?: string;
          end?: boolean;
        };
        if (event.sub !== 1) continue;
        if (event.end) throw new Error("The preview event stream ended");
        eventBuffer += event.data ?? "";
        let frameEnd: number;
        while ((frameEnd = eventBuffer.indexOf("\n\n")) >= 0) {
          const frame = eventBuffer.slice(0, frameEnd);
          eventBuffer = eventBuffer.slice(frameEnd + 2);
          if (!frame.startsWith("data: ")) continue;
          const config = JSON.parse(frame.slice(6)) as { keychain?: boolean } | null;
          if (config && (config.keychain === true) === enabled) return;
        }
      }
    }
    async function nextReply<T>(): Promise<T> {
      const [message] = await once(ws, "message", { signal: AbortSignal.timeout(15_000) });
      return JSON.parse(String(message));
    }
    async function call(
      id: number,
      action: string,
      params: Record<string, unknown> = {},
      exitCode = 0,
    ) {
      const pending = nextReply<HostActionResult & { id: number }>();
      ws.send(JSON.stringify({ id, action, params }));
      const reply = await pending;
      expect(reply).toMatchObject({ id, exitCode });
      if (exitCode === 0) expect(reply.stderr).toBe("");
      return reply;
    }
    try {
      expect(await nextReply<{ ready: boolean }>()).toMatchObject({ ready: true });
      const toggle = async (id: number, enabled: boolean) => {
        const { stdout } = await call(id, "capabilities.set", { name: "keychain", enabled });
        expect(JSON.parse(stdout)).toMatchObject({
          capabilities: expect.arrayContaining([{ name: "keychain", enabled }]),
        });
      };
      // Exercise standalone Controls before any page, config, or Keychain request initializes it.
      try {
        await toggle(1, false);
      } finally {
        await toggle(2, true);
      }

      const beforeWrite = seenValues().length;
      const { stdout: written } = await call(3, "keychain.set", {
        bundleId: APP,
        values: { [KEY]: value },
      });
      expect(JSON.parse(written)).toMatchObject({
        applied: true,
        keys: [{ key: KEY, ok: true }],
      });
      expect(written).not.toContain(value);
      await waitForLastSeen(`value=${value}`, { after: beforeWrite });

      // Configure recorded launchArgs so --relaunch restarts the fixture with Keychain readback.
      const beforeArgsLaunch = seenValues().length;
      await call(11, "app.launch", {
        udid: udid!,
        bundleId: APP,
        launchArgs: ["-ServeSimFixtureKeychain", KEY],
        restart: true,
      });
      await waitForFirstSeen(`value=${value}`, beforeArgsLaunch);
      const relaunchValue = `relaunch-first-read-${Date.now()}`;
      const beforeRelaunch = seenValues().length;
      expect(
        keychainCli(
          ["set", APP, "--from-file", "-", "--relaunch"],
          JSON.stringify({ [KEY]: relaunchValue }),
        ),
      ).toEqual({
        status: 0,
        output: {
          udid,
          bundleId: APP,
          applied: true,
          keys: [{ key: KEY, status: 0, ok: true, message: "ok" }],
        },
      });
      await waitForFirstSeen(`value=${relaunchValue}`, beforeRelaunch);
      // Restore the pre-relaunch value for the remaining steps of this test.
      expect(
        (
          await call(12, "keychain.set", {
            bundleId: APP,
            values: { [KEY]: value },
          })
        ).exitCode,
      ).toBe(0);
      await waitForLastSeen(`value=${value}`, { after: beforeRelaunch });

      if (events.readyState !== WebSocket.OPEN)
        await once(events, "open", { signal: AbortSignal.timeout(10_000) });
      events.send(JSON.stringify({ sub: 1, path: "/api/events" }));
      await waitForKeychainConfig(true);

      terminate();
      expect(
        keychainCli(
          ["set", APP, "--from-file", "-", "--no-wait"],
          JSON.stringify({ [KEY]: "discard-on-disable" }),
        ),
      ).toMatchObject({ status: 0, output: { applied: false } });
      try {
        await toggle(4, false);
        await waitForKeychainConfig(false);
        const refused = await call(5, "keychain.list", { bundleId: APP }, 1);
        expect(refused.stderr).toContain("Keychain access is off");
      } finally {
        await toggle(6, true);
      }
      await waitForKeychainConfig(true);
      const afterDisable = seenValues().length;
      launch();
      await waitForLastSeen(`value=${value}`, { after: afterDisable });
      const listed = await call(7, "keychain.list", { bundleId: APP });
      expect(JSON.parse(listed.stdout)).toEqual({ keys: [KEY] });
      terminate();
      const beforeReadback = seenValues().length;
      launch();
      await waitForLastSeen(`value=${value}`, { after: beforeReadback });

      const beforeDelete = seenValues().length;
      const { stdout: removed } = await call(8, "keychain.delete", {
        bundleId: APP,
        keys: [KEY],
      });
      expect(JSON.parse(removed)).toMatchObject({
        applied: true,
        keys: [{ key: KEY, ok: true }],
      });
      await waitForLastSeen("status=-25300", { after: beforeDelete });

      const requests = join(dataContainer(), "tmp", "serve-sim-keychain", "requests");
      terminate();
      const result = await call(
        9,
        "keychain.set",
        { bundleId: APP, values: { [KEY]: "must-not-queue" } },
        1,
      );
      expect(result.stderr).toContain("did not answer");
      expect(readdirSync(requests)).toEqual([]);
      await call(
        10,
        "keychain.delete",
        { bundleId: APP, keys: [KEY], format: "generic-password", service: "fixture" },
        1,
      );
      expect(readdirSync(requests)).toEqual([]);
    } finally {
      await messages.return?.();
      events.terminate();
      ws.terminate();
    }
  }, 60_000);

  test("the built CLI replaces a react-native-keychain credential by service", async () => {
    terminate();
    launch("-ServeSimFixtureKeychainGenericService", RN_SERVICE);
    const format = ["--format", "react-native-keychain"];
    const accounts = async () => {
      const outcome = await runKeychainOperations(udid!, APP, [
        { op: "list", service: RN_SERVICE },
      ]);
      return outcome.applied ? outcome.results[0]?.items?.map((item) => item.account) : null;
    };
    const ok = {
      status: 0,
      output: { applied: true, keys: [{ key: RN_SERVICE, status: 0, ok: true }] },
    };

    try {
      const cases = [
        { username: [], account: "", password: "fixture-password-empty" },
        { username: ["--username", "alice"], account: "alice", password: "fixture-password-first" },
        { username: ["--username", " bob "], account: " bob ", password: "fixture-password-final" },
      ];
      for (const { username, account, password } of cases) {
        const after = seenValues().length;
        expect(
          keychainCli(
            ["set", APP, ...format, ...username, "--from-file", "-"],
            JSON.stringify({ [RN_SERVICE]: password }),
          ),
        ).toMatchObject(ok);
        await waitForLastSeen(`value=${password}`, { after });
        expect(await accounts()).toEqual([b64(account)]);
      }
      expect(keychainCli(["list", APP, ...format])).toMatchObject({
        status: 0,
        output: { keys: expect.arrayContaining([RN_SERVICE]) },
      });
      const after = seenValues().length;
      expect(keychainCli(["delete", APP, RN_SERVICE, ...format])).toMatchObject(ok);
      await waitForLastSeen("status=-25300", { after });
      expect(await accounts()).toEqual([]);
    } finally {
      await runKeychainOperations(udid!, APP, [RN_DELETE], { timeoutMs: 10_000 });
    }
  }, 90_000);
  test("react-native-keychain keeps a renamed account in its original shared group", async () => {
    const accessGroup = GROUP_FIXTURES[1]!.accessGroup;
    terminate();
    launch(
      "-ServeSimFixtureKeychainGenericService",
      RN_SHARED_SERVICE,
      "-ServeSimFixtureKeychainAccessGroup",
      accessGroup,
    );
    try {
      const seededAfter = seenValues().length;
      const seeded = await runKeychainOperations(udid!, APP, [
        {
          op: "set",
          service: RN_SHARED_SERVICE,
          accessGroup,
          account: b64("alice"),
          data: b64("fixture-password-before"),
        },
      ]);
      expect(seeded).toEqual({ applied: true, results: [{ status: 0 }] });
      await waitForLastSeen("value=fixture-password-before", { after: seededAfter });

      const replacedAfter = seenValues().length;
      expect(
        keychainCli(
          [
            "set",
            APP,
            "--format",
            "react-native-keychain",
            "--username",
            "bob",
            "--from-file",
            "-",
          ],
          JSON.stringify({ [RN_SHARED_SERVICE]: "fixture-password-after" }),
        ),
      ).toMatchObject({
        status: 0,
        output: { applied: true, keys: [{ key: RN_SHARED_SERVICE, ok: true }] },
      });
      await waitForLastSeen("value=fixture-password-after", { after: replacedAfter });
      const listed = await runKeychainOperations(udid!, APP, [
        { op: "list", service: RN_SHARED_SERVICE },
      ]);
      expect(listed.applied && listed.results[0]?.items).toEqual([
        { service: RN_SHARED_SERVICE, account: b64("bob"), accountAsData: false, accessGroup },
      ]);
    } finally {
      await runKeychainOperations(udid!, APP, RN_SHARED_DELETES, { timeoutMs: 10_000 });
    }
  }, 60_000);

  test.each(ACCESS_SERVICES)(
    "the built CLI round trips a KeychainAccess string account ($service)",
    async ({ service, options, deletes }) => {
      terminate();
      launch(
        "-ServeSimFixtureKeychainGenericService",
        service,
        "-ServeSimFixtureKeychainStringAccount",
        ACCESS_KEY,
      );
      const args = ["--format", "keychain-access", ...options];
      const value = "fixture-keychain-access-value";
      const ok = {
        status: 0,
        output: { applied: true, keys: [{ key: ACCESS_KEY, status: 0, ok: true }] },
      };
      try {
        expect(
          await runKeychainOperations(udid!, APP, [
            {
              op: "set",
              service,
              account: b64(ACCESS_DATA_KEY),
              attributesAsData: true,
              data: b64("fixture"),
            },
          ]),
        ).toEqual({ applied: true, results: [{ status: 0 }] });

        const beforeSet = seenValues().length;
        expect(
          keychainCli(
            ["set", APP, ...args, "--from-file", "-"],
            JSON.stringify({ [ACCESS_KEY]: value }),
          ),
        ).toMatchObject(ok);
        await waitForLastSeen(`value=${value}`, { after: beforeSet });

        const { status, output } = keychainCli(["list", APP, ...args]);
        expect(status).toBe(0);
        expect(output.keys).toContain(ACCESS_KEY);
        expect(output.keys).not.toContain(ACCESS_DATA_KEY);

        const beforeDelete = seenValues().length;
        expect(keychainCli(["delete", APP, ACCESS_KEY, ...args])).toMatchObject(ok);
        await waitForLastSeen("status=-25300", { after: beforeDelete });
        const listed = await runKeychainOperations(udid!, APP, [{ op: "list", service }]);
        const items = listed.applied ? (listed.results[0]?.items ?? []) : [];
        expect(items.map(({ account }) => account)).toContain(b64(ACCESS_DATA_KEY));
        expect(items.map(({ account }) => account)).not.toContain(b64(ACCESS_KEY));
      } finally {
        await runKeychainOperations(udid!, APP, deletes, { timeoutMs: 10_000 });
      }
    },
    90_000,
  );

  test("the built CLI clears KeychainSwift aliases and round trips a service-less account", async () => {
    terminate();
    launch("-ServeSimFixtureKeychainAccountOnly", SWIFT_ACCOUNT);
    const args = ["--format", "keychain-swift", "--key-prefix", SWIFT_PREFIX];
    const ok = {
      status: 0,
      output: { applied: true, keys: [{ key: SWIFT_KEY, status: 0, ok: true }] },
    };
    try {
      const seededAfter = seenValues().length;
      expect(
        await runKeychainOperations(udid!, APP, [
          { op: "set", ...SWIFT_OTHER, data: b64("fixture-other-service") },
          { op: "set", ...SWIFT_DATA, data: b64("fixture-data-account") },
        ]),
      ).toEqual({ applied: true, results: [{ status: 0 }, { status: 0 }] });
      await waitForLastSeen("value=fixture-other-service", { after: seededAfter });
      for (const value of ["fixture-swift-first", "fixture-swift-replacement"]) {
        const after = seenValues().length;
        expect(
          keychainCli(
            ["set", APP, ...args, "--from-file", "-"],
            JSON.stringify({ [SWIFT_KEY]: value }),
          ),
        ).toMatchObject(ok);
        await waitForLastSeen(`value=${value}`, { after });
      }
      const listed = await runKeychainOperations(udid!, APP, [{ op: "list" }]);
      const matches =
        listed.applied &&
        listed.results[0]?.items?.filter(({ account }) => account === b64(SWIFT_ACCOUNT));
      expect(matches).toEqual([expect.objectContaining({ service: "", accountAsData: false })]);
      expect(
        await runKeychainOperations(udid!, APP, [
          { op: "list-service-less", keyPrefix: `${SWIFT_PREFIX}-other` },
        ]),
      ).toEqual({ applied: true, results: [{ status: 0, items: [] }] });
      expect(keychainCli(["list", APP, ...args])).toMatchObject({
        status: 0,
        output: { keys: [SWIFT_KEY] },
      });

      const beforeDelete = seenValues().length;
      expect(keychainCli(["delete", APP, SWIFT_KEY, ...args])).toMatchObject(ok);
      await waitForLastSeen("status=-25300", { after: beforeDelete });
      expect(keychainCli(["list", APP, ...args])).toMatchObject({
        status: 0,
        output: { keys: [] },
      });
    } finally {
      await runKeychainOperations(udid!, APP, SWIFT_DELETES, { timeoutMs: 10_000 });
    }
  }, 90_000);

  test("the app refuses a delete that would cover every item without a service or account", async () => {
    const outcome = await runKeychainOperations(
      udid!,
      APP,
      [
        { op: "delete", account: "" },
        { op: "delete-service", service: "" },
        { op: "delete", account: "", service: "" },
      ],
      { timeoutMs: 10_000 },
    );
    expect(outcome.applied && outcome.results.map((result) => result.status)).toEqual([
      -50, -50, -50,
    ]);
  }, 30_000);
});
