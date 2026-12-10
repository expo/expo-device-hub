import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { writeLaunchState } from "../launch-state";
import { startKeychainSessionQueue } from "../keychain-session-queue";
import { freePortAsync, useTempStateDir, withShimsAsync } from "./helpers";

function expectStartupDiagnostics(stderr: string) {
  const lines = stderr.trim().split("\n");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).toStartWith("[startup] ");
    expect(JSON.parse(line.slice("[startup] ".length))).toMatchObject({
      phase: expect.any(String),
    });
  }
}

const bundleDir = mkdtempSync(join(tmpdir(), "serve-sim-caller-cli-node-"));
const diagnostic = "SERVE_SIM_ADDITIONAL_DYLIBS needs absolute paths to existing dylibs";
const UDID = "11111111-2222-3333-4444-555555555555";
const keychainCapability = {
  name: "keychain",
  dylib: "/fixture.dylib",
  scope: "userApps",
  bundleId: null,
  ownerPid: null,
} as const;
let entrypoint: string;
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../index.ts")],
    outdir: join(bundleDir, "dist"),
    naming: "[name].mjs",
    target: "node",
  });
  if (!build.success) throw new AggregateError(build.logs, "CLI fixture build failed");
  entrypoint = build.outputs[0]!.path;
  symlinkSync(join(import.meta.dir, "../../dist/native"), join(bundleDir, "dist", "native"), "dir");
});
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));

test.each([
  { firstState: "Shutdown", device: "Fixture Phone", ambiguous: false },
  { firstState: "Shutdown", device: undefined, ambiguous: false },
  { firstState: "Booted", device: "Fixture Phone", ambiguous: true },
  { firstState: "Booted", device: undefined, ambiguous: true },
])(
  "Keychain CLI selects only a unique booted iOS device ($firstState, $device)",
  async ({ firstState, device, ambiguous }) => {
    const state = useTempStateDir();
    const selected = "11111111-2222-3333-4444-666666666666";
    const devices = {
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
          { udid: UDID, state: firstState, name: "Fixture Phone" },
          { udid: selected, state: "Booted", name: "Fixture Phone" },
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-26-5": [
          {
            udid: "11111111-2222-3333-4444-777777777777",
            state: "Booted",
            name: "Fixture Phone",
          },
        ],
      },
    };
    try {
      writeLaunchState(selected, {
        launchArgs: [],
        capabilities: { keychain: keychainCapability },
      });
      await withShimsAsync(
        {
          xcrun: `#!/bin/sh
if [ "$2" = list ]; then printf '%s\\n' '${JSON.stringify(devices)}'; exit 0; fi
if [ "$2" = get_app_container ] && [ "$3" = '${selected}' ]; then exit 0; fi
exit 1
`,
        },
        async () => {
          const result = Bun.spawnSync(
            [
              "node",
              entrypoint,
              "keychain",
              "list",
              "dev.example.fixture",
              ...(device === undefined ? [] : ["-d", device]),
            ],
            { env: { ...process.env }, timeout: 10_000 },
          );
          expect(result.exitCode).toBe(1);
          expect(result.stderr.toString()).toContain(
            ambiguous
              ? "Several booted simulators match; specify a simulator UDID."
              : `dev.example.fixture is not installed on ${selected}`,
          );
        },
      );
    } finally {
      state.restore();
    }
  },
  20_000,
);

test.each(
  [
    { format: "expo-secure-store", options: [] },
    { format: "generic-password", options: ["--service", "auth"] },
    { format: "keychain-access", options: [] },
    { format: "react-native-keychain", options: [] },
    { format: "keychain-swift", options: ["--key-prefix", "qa_"] },
  ].flatMap((target) =>
    (["set", "delete"] as const).map((verb) => ({
      ...target,
      verb,
      input: verb === "set" ? "token=synthetic" : "token",
    })),
  ),
)(
  "Keychain CLI refuses a closed-app $format $verb without writing a request",
  async ({ verb, format, input, options }) => {
    const state = useTempStateDir();
    const bundleId = "dev.example.fixture";
    const container = join(state.dir, "app");
    const requests = join(container, "tmp", "serve-sim-keychain", "requests");
    try {
      mkdirSync(container);
      writeLaunchState(UDID, {
        launchArgs: [],
        capabilities: { keychain: keychainCapability },
      });
      await withShimsAsync(
        {
          xcrun: `#!/bin/sh
case "$2" in
  get_app_container) printf '%s\\n' "$SERVE_SIM_TEST_APP_CONTAINER" ;;
  spawn) exit 0 ;;
  *) exit 1 ;;
esac
`,
        },
        async () => {
          const result = Bun.spawnSync(
            [
              "node",
              entrypoint,
              "keychain",
              verb,
              bundleId,
              input,
              "-d",
              UDID,
              "--json",
              "--format",
              format,
              ...options,
            ],
            { env: { ...process.env, SERVE_SIM_TEST_APP_CONTAINER: container }, timeout: 10_000 },
          );
          expect(result.exitCode).toBe(1);
          expect(result.stdout.toString()).toBe("");
          expect(result.stderr.toString()).toContain("--relaunch");
          expect(existsSync(requests)).toBe(false);
        },
      );
    } finally {
      state.restore();
    }
  },
  25_000,
);

test("the built CLI queues writes in order and a replacement session starts empty", async () => {
  const state = useTempStateDir();
  const container = join(state.dir, "app");
  const bundleId = "dev.example.fixture";
  const token = "synthetic-queued-token";
  let currentContainer: string | null = container;
  const applied: string[] = [];
  let appOpen = false;
  let lastSubmitted: string | undefined;
  const start = () =>
    startKeychainSessionQueue(
      UDID,
      () => true,
      async () => currentContainer,
      async (_bundleId, _container, operations) => {
        const last = operations.at(-1);
        if (last?.op === "set") lastSubmitted = Buffer.from(last.data, "base64").toString();
        if (!appOpen) return { applied: false };
        for (const operation of operations) {
          if (operation.op === "set")
            applied.push(Buffer.from(operation.data, "base64").toString());
        }
        return { applied: true, results: operations.map(() => ({ status: 0 })) };
      },
    );
  let owner = await start();
  owner.activate();
  try {
    writeLaunchState(UDID, {
      launchArgs: [],
      capabilities: { keychain: { ...keychainCapability, ownerPid: process.pid } },
    });
    function startSet(value: string, { wait = false }: { wait?: boolean } = {}) {
      const cli = Bun.spawn(
        [
          "node",
          entrypoint,
          "keychain",
          "set",
          bundleId,
          "-d",
          UDID,
          "--json",
          "--from-file",
          "-",
          ...(wait ? [] : ["--no-wait"]),
        ],
        {
          env: { ...process.env },
          stdin: new Blob([JSON.stringify({ token: value })]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const result = Promise.all([
        cli.exited,
        new Response(cli.stdout).text(),
        new Response(cli.stderr).text(),
      ]);
      return { cli, result };
    }
    async function readSet({ result }: ReturnType<typeof startSet>) {
      const [exit, out, err] = await result;
      if (exit !== 0) throw new Error(err);
      return JSON.parse(out);
    }
    const set = (value: string) => readSet(startSet(value));
    async function waitForSubmission(value: string) {
      const deadline = Date.now() + 3000;
      while (lastSubmitted !== value && Date.now() < deadline) await Bun.sleep(25);
      expect(lastSubmitted).toBe(value);
    }
    expect(await set(token)).toMatchObject({ applied: false });
    expect(existsSync(join(container, "tmp", "serve-sim-keychain"))).toBe(false);
    for (const file of readdirSync(state.dir)) {
      const content = readFileSync(join(state.dir, file), "utf8");
      expect(content).not.toContain(token);
      expect(content).not.toContain(Buffer.from(token).toString("base64"));
    }
    const waiting = startSet("synthetic-wait", { wait: true });
    await waitForSubmission("synthetic-wait");
    expect(waiting.cli.exitCode).toBeNull();
    appOpen = true;
    expect(await set("synthetic-live")).toMatchObject({
      applied: true,
      keys: [{ key: "token", ok: true }],
    });
    expect(await readSet(waiting)).toMatchObject({
      applied: true,
      keys: [{ key: "token", ok: true }],
    });
    const [, , waitingErr] = await waiting.result;
    expect(waitingErr).toContain(`Waiting for ${bundleId}`);
    expect(applied).toEqual([token, "synthetic-wait", "synthetic-live"]);

    appOpen = false;
    expect(await set("synthetic-reinstalled")).toMatchObject({ applied: false });
    currentContainer = join(state.dir, "reinstalled-app");
    appOpen = true;
    expect(await set("synthetic-new-container")).toMatchObject({ applied: true });
    expect(applied).toEqual([token, "synthetic-wait", "synthetic-live", "synthetic-new-container"]);

    appOpen = false;
    expect(await set("synthetic-to-discard")).toMatchObject({ applied: false });
    const stopped = startSet("synthetic-wait-then-stop", { wait: true });
    await waitForSubmission("synthetic-wait-then-stop");
    await owner.stop();
    const [stoppedExit, , stoppedError] = await stopped.result;
    expect(stoppedExit).toBe(1);
    expect(stoppedError).toContain("session ended before the write applied");
    owner = await start();
    owner.activate();
    appOpen = true;
    expect(await set("synthetic-next-session")).toMatchObject({ applied: true });
    expect(applied).toEqual([
      token,
      "synthetic-wait",
      "synthetic-live",
      "synthetic-new-container",
      "synthetic-next-session",
    ]);

    appOpen = false;
    expect(await set("synthetic-open-later")).toMatchObject({ applied: false });
    appOpen = true;
    const deadline = Date.now() + 3000;
    while (applied.at(-1) !== "synthetic-open-later" && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(applied.at(-1)).toBe("synthetic-open-later");
  } finally {
    await owner.stop();
    state.restore();
  }
}, 15_000);

test.each([
  {
    format: "react-native-keychain",
    verb: "set",
    args: ["auth=synthetic", "--username", "alice"],
    operation: { op: "clear-set", service: "auth" },
  },
  {
    format: "react-native-keychain",
    verb: "delete",
    args: ["auth"],
    operation: { op: "delete-service", service: "auth" },
  },
  {
    format: "keychain-swift",
    verb: "list",
    args: ["--key-prefix", "qa_"],
    operation: { op: "list-service-less", keyPrefix: "qa_" },
  },
])(
  "Keychain CLI reports a legacy helper's refusal to $verb ($format)",
  async ({ format, verb, args, operation }) => {
    const state = useTempStateDir();
    const bundleId = "dev.example.fixture";
    const container = join(state.dir, "app");
    const mailbox = join(container, "tmp", "serve-sim-keychain");
    const requests = join(mailbox, "requests");
    try {
      mkdirSync(container);
      writeLaunchState(UDID, {
        launchArgs: [],
        capabilities: { keychain: keychainCapability },
      });
      await withShimsAsync(
        {
          xcrun: `#!/bin/sh
case "$2" in
  get_app_container) printf '%s\\n' "$SERVE_SIM_TEST_APP_CONTAINER" ;;
  spawn) printf '123  0  UIKitApplication:${bundleId}\\n' ;;
  *) exit 1 ;;
esac
`,
        },
        async () => {
          const child = Bun.spawn(
            [
              "node",
              entrypoint,
              "keychain",
              verb,
              bundleId,
              ...args,
              "-d",
              UDID,
              "--format",
              format,
              "--json",
            ],
            {
              env: { ...process.env, SERVE_SIM_TEST_APP_CONTAINER: container },
              stdout: "pipe",
              stderr: "pipe",
              signal: AbortSignal.timeout(10_000),
            },
          );
          try {
            const deadline = Date.now() + 5_000;
            let name: string | undefined;
            while (!name && child.exitCode === null && Date.now() < deadline) {
              if (existsSync(requests))
                name = readdirSync(requests).find((entry) => entry.endsWith(".json"));
              if (!name) await Bun.sleep(20);
            }
            if (!name) {
              if (child.exitCode === null) child.kill();
              throw new Error(
                `Keychain request was not published. ${await new Response(child.stderr).text()}`,
              );
            }
            const request = join(requests, name);
            const claimed = `${request}.${process.pid}.claimed`;
            renameSync(request, claimed);
            const { nonce, operations } = JSON.parse(readFileSync(claimed, "utf8"));
            expect(operations).toMatchObject([operation]);
            const reply = join(mailbox, "responses", `${nonce}.json`);
            const pending = join(mailbox, "responses", `.${nonce}.${process.pid}.pending`);
            writeFileSync(
              pending,
              JSON.stringify({ nonce, results: [{ status: -50, error: "unknown op" }] }),
            );
            renameSync(pending, reply);
            rmSync(claimed);
            const [exit, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ]);
            expect(exit).toBe(1);
            if (verb === "list") {
              expect(stdout).toBe("");
              expect(stderr).toContain("Update and restart serve-sim, then reopen the app");
              return;
            }
            expect(JSON.parse(stdout)).toMatchObject({
              applied: true,
              keys: [
                {
                  key: "auth",
                  ok: false,
                  message: expect.stringContaining(
                    "Update and restart serve-sim, then reopen the app",
                  ),
                },
              ],
            });
          } finally {
            if (child.exitCode === null) child.kill();
            await child.exited;
          }
        },
      );
    } finally {
      state.restore();
    }
  },
  15_000,
);

test("Keychain CLI flushes the full JSON result when a write in the batch fails", async () => {
  const state = useTempStateDir();
  const bundleId = "dev.example.fixture";
  const container = join(state.dir, "app");
  const requests = join(container, "tmp", "serve-sim-keychain", "requests");
  const responses = join(container, "tmp", "serve-sim-keychain", "responses");
  const keys = Array.from({ length: 200 }, (_, index) => `fixture-${index}-${"x".repeat(190)}`);
  try {
    mkdirSync(container);
    writeLaunchState(UDID, {
      launchArgs: [],
      capabilities: { keychain: keychainCapability },
    });
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
case "$2" in
  get_app_container) printf '%s\n' "$SERVE_SIM_TEST_APP_CONTAINER" ;;
  spawn) printf '%s\n' '123 0 UIKitApplication:${bundleId}' ;;
  *) exit 1 ;;
esac
`,
      },
      async () => {
        const child = Bun.spawn(
          [
            "node",
            entrypoint,
            "keychain",
            "set",
            bundleId,
            "-d",
            UDID,
            "--format",
            "generic-password",
            "--service",
            "auth",
            "--from-file",
            "-",
            "--json",
          ],
          {
            env: { ...process.env, SERVE_SIM_TEST_APP_CONTAINER: container },
            stdin: new Blob([
              JSON.stringify(Object.fromEntries(keys.map((key) => [key, "fixture"]))),
            ]),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        try {
          let name: string | undefined;
          const deadline = performance.now() + 5000;
          while (name === undefined && child.exitCode === null && performance.now() < deadline) {
            if (existsSync(requests))
              name = readdirSync(requests).find((file) => file.endsWith(".json"));
            if (name === undefined) await Bun.sleep(10);
          }
          if (!name) throw new Error("The CLI did not publish a request");
          const path = join(requests, name);
          const { nonce } = JSON.parse(readFileSync(path, "utf8"));
          rmSync(path);
          const reply = join(responses, `${nonce}.json`);
          writeFileSync(
            `${reply}.pending`,
            JSON.stringify({
              nonce,
              results: keys.map((_, index) => ({ status: index === 0 ? -50 : 0 })),
            }),
          );
          renameSync(`${reply}.pending`, reply);
          // Hold off reading from the pipe while the CLI reports the result.
          await Bun.sleep(100);
          const [code, output] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
          ]);
          expect(code).toBe(1);
          const result = JSON.parse(output);
          expect(result.keys.map(({ key }: { key: string }) => key)).toEqual(keys);
          expect(result.keys[0].ok).toBe(false);
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      },
    );
  } finally {
    state.restore();
  }
}, 15_000);

test.each([
  { mode: "publish", detail: "Keychain mailbox must use real directories" },
  {
    mode: "claimed",
    detail: "could not be withdrawn. Check the result in the app before retrying.",
  },
])("Keychain CLI reports both relaunch failures ($mode)", async ({ mode, detail }) => {
  const state = useTempStateDir();
  const bundleId = "dev.example.fixture";
  const container = join(state.dir, "app");
  try {
    mkdirSync(container);
    writeLaunchState(UDID, { launchArgs: [], capabilities: { keychain: keychainCapability } });
    await withShimsAsync(
      {
        xcrun: `#!/bin/sh
root="$SERVE_SIM_TEST_APP_CONTAINER"
mailbox="$root/tmp/serve-sim-keychain"
case "$2" in
  get_app_container) printf '%s\n' "$root" ;;
  terminate)
    if [ '${mode}' = publish ]; then
      mkdir -p "$mailbox"
      : > "$mailbox/requests"
    fi
    ;;
  launch)
    if [ '${mode}' = claimed ]; then
      for request in "$mailbox/requests/"*.json; do
        mv "$request" "$request.$$.claimed"
      done
    fi
    printf '%s\n' 'fixture launch refused' >&2
    exit 1
    ;;
  *) exit 1 ;;
esac
`,
      },
      async () => {
        const result = Bun.spawnSync(
          [
            "node",
            entrypoint,
            "keychain",
            "set",
            bundleId,
            "token=fixture",
            "-d",
            UDID,
            "--relaunch",
          ],
          {
            env: { ...process.env, SERVE_SIM_TEST_APP_CONTAINER: container },
            timeout: 10_000,
          },
        );
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("fixture launch refused");
        expect(result.stderr.toString()).toContain(detail);
      },
    );
  } finally {
    state.restore();
  }
});

test.each([
  "none",
  "token-default",
  "token-opt-in",
  "publish",
  "stop",
  "missing-loader",
  "lock-timeout",
  "rollback",
] as const)(
  "initialization handles %s",
  async (failureMode) => {
    const failFirst =
      failureMode === "publish" || failureMode === "stop" || failureMode === "rollback";
    const state = useTempStateDir();
    const artifacts = join(bundleDir, "dist", "capability-loader");
    const loader = join(artifacts, "libServeSimCapabilityLoader.dylib");
    const clipboard = join(state.dir, "libSimPasteboardReader.dylib");
    const keychain = join(bundleDir, "dist", "simkc", "libSimKeychain.dylib");
    const keychainStartup = join(bundleDir, "dist", "simkc", "libSimKeychainStartup.dylib");
    const environment = join(state.dir, "env.json");
    const calls = join(state.dir, "calls.jsonl");
    const failure = join(state.dir, "fail-once");
    const preload = join(state.dir, "no-gui.cjs");
    writeFileSync(
      preload,
      `const cp = require('node:child_process');
const original = cp.execFileSync;
cp.execFileSync = function(file, ...args) {
  if (file === '/usr/bin/xcode-select') return ${JSON.stringify(join(state.dir, "fake-xcode"))};
  if (file === '/usr/bin/open') throw new Error('GUI opening forbidden in this test');
  return original.call(this, file, ...args);
};
require('node:module').syncBuiltinESMExports();
${
  failureMode === "lock-timeout"
    ? `
const now = Date.now;
let lockTime = 0;
Date.now = () => new Error().stack.includes('withStateLock') ? (lockTime += 90001) : now();
`
    : ""
}
`,
    );
    mkdirSync(artifacts, { recursive: true });
    if (failureMode !== "missing-loader") writeFileSync(loader, "");
    writeFileSync(clipboard, "");
    mkdirSync(dirname(keychain), { recursive: true });
    writeFileSync(keychain, "");
    writeFileSync(keychainStartup, "");
    writeFileSync(environment, JSON.stringify({ DYLD_INSERT_LIBRARIES: "/foreign.dylib" }));
    // The rollback mode fails the insert write and then its restore.
    if (failFirst) writeFileSync(failure, failureMode === "rollback" ? "2" : "1");
    try {
      await withShimsAsync(
        {
          xcrun: `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[1] === 'list') console.log(JSON.stringify({ devices: { iOS: [{ udid: '${UDID}', state: 'Booted' }] } }));
else if (args[1] === 'bootstatus') {}
else if (args[1] === 'spawn' && args[3] === 'launchctl') {
  const file = ${JSON.stringify(environment)};
  const env = JSON.parse(fs.readFileSync(file, 'utf8'));
  const [,,, , command, name, value] = args;
  if (command === 'setenv' && name === 'DYLD_INSERT_LIBRARIES' && fs.existsSync(${JSON.stringify(failure)})) {
    const left = Number(fs.readFileSync(${JSON.stringify(failure)}, 'utf8')) - 1;
    if (left > 0) fs.writeFileSync(${JSON.stringify(failure)}, String(left));
    else fs.unlinkSync(${JSON.stringify(failure)});
    console.error('fixture insert write ' + (left > 0 ? 'failed' : 'restore failed'));
    ${failureMode === "stop" ? "process.kill(process.ppid, 'SIGTERM'); setTimeout(() => process.exit(1), 100); return;" : "process.exit(1);"}
  }
  if (command === 'getenv') process.stdout.write(env[name] || '');
  if (command === 'setenv') env[name] = value;
  if (command === 'unsetenv') delete env[name];
  fs.writeFileSync(file, JSON.stringify(env));
} else process.exit(1);
`,
        },
        async () => {
          const port = await freePortAsync();
          const child = Bun.spawn(
            [
              "node",
              "--require",
              preload,
              entrypoint,
              UDID,
              "--quiet",
              "--port",
              String(port),
              ...(failureMode.startsWith("token-") ? ["--require-token"] : []),
              ...(failureMode === "token-opt-in" ? ["--enable", "keychain"] : []),
            ],
            {
              env: {
                ...process.env,
                SERVE_SIM_STATE_DIR: state.dir,
                SERVE_SIM_SIMPB_DIR: state.dir,
              },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const timeout = setTimeout(() => child.kill("SIGKILL"), 8_000);
          const stderr = new Response(child.stderr).text();
          const reader = child.stdout.getReader();
          let output = "";
          try {
            while (!output.includes("\n")) {
              const { done, value } = await reader.read();
              if (done) {
                if (["stop", "missing-loader", "lock-timeout", "rollback"].includes(failureMode))
                  break;
                throw new Error(`No readiness: ${output} ${await stderr}`);
              }
              output += new TextDecoder().decode(value);
            }
            if (failureMode === "rollback") {
              expect(await child.exited).toBe(1);
              // Both causes reach the startup error, so a log shows which writes failed.
              const { error } = JSON.parse(output);
              expect(error).toContain("Could not restore capability launch state");
              expect(error).toContain("fixture insert write failed");
              expect(error).toContain("fixture insert write restore failed");
              return;
            }
            if (["stop", "missing-loader", "lock-timeout"].includes(failureMode)) {
              expect(await child.exited).toBe(failureMode === "stop" ? 0 : 1);
              const diagnostic = await stderr;
              expect(diagnostic).not.toContain("retrying separately");
              if (failureMode === "stop") expect(output).toBe("");
              else
                expect(JSON.parse(output)).toEqual({
                  error: expect.stringContaining(
                    failureMode === "missing-loader"
                      ? "Capability loader not built"
                      : "Timed out after 90s",
                  ),
                });
              const trace: string[][] = readFileSync(calls, "utf8")
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
              expect(
                trace.filter(
                  (a) =>
                    a[4] === "setenv" &&
                    a[5] === "DYLD_INSERT_LIBRARIES" &&
                    a[6]?.includes("libServeSimCapabilityLoader"),
                ),
              ).toHaveLength(failureMode === "stop" ? 1 : 0);
              expect(JSON.parse(readFileSync(environment, "utf8")).DYLD_INSERT_LIBRARIES).toBe(
                "/foreign.dylib",
              );
              return;
            }
            expect(JSON.parse(output.trim())).toMatchObject({ device: UDID, port });
            const launch = JSON.parse(readFileSync(join(state.dir, `launch-${UDID}.json`), "utf8"));
            expect(launch.sessionPids).toEqual([child.pid]);
            expect(launch.capabilities.clipboard.ownerPid).toBe(child.pid);
            if (failureMode === "token-default")
              expect(launch.capabilities.keychain).toBeUndefined();
            else expect(launch.capabilities.keychain.ownerPid).toBe(child.pid);
            const trace: string[][] = readFileSync(calls, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
            expect(trace.filter((a) => a[1] === "bootstatus")).toHaveLength(1);
            // Keychain uses a startup dylib, so arming the loader alone differs from enabling keychain:
            // - "publish": failed combined write, rollback, separate loader arming, then defaults adds keychain.
            // - "token-opt-in": `--enable keychain` separates loader arming from defaults adding keychain.
            // - "none" / "token-default": single combined write or deferred-only clipboard.
            const expectedInsertWrites =
              failureMode === "publish" ? 4 : failureMode === "token-opt-in" ? 2 : 1;
            expect(
              trace.filter((a) => a[4] === "setenv" && a[5] === "DYLD_INSERT_LIBRARIES"),
            ).toHaveLength(expectedInsertWrites);
            const armedInsert = JSON.parse(readFileSync(environment, "utf8"))
              .DYLD_INSERT_LIBRARIES as string;
            expect(armedInsert).toContain("libServeSimCapabilityLoader.dylib");
            if (failureMode === "token-default") {
              expect(armedInsert).not.toContain("libSimKeychainStartup.dylib");
            } else {
              expect(armedInsert).toContain("libSimKeychainStartup.dylib");
            }
            expect(trace.some((a) => ["install", "launch", "openurl"].includes(a[1]!))).toBe(false);
            child.kill("SIGTERM");
            while (!(await reader.read()).done) {}
            expect(await child.exited).toBe(0);
            if (failFirst) expect(await stderr).toContain("retrying separately");
            else expectStartupDiagnostics(await stderr);
            expect(JSON.parse(readFileSync(environment, "utf8")).DYLD_INSERT_LIBRARIES).toBe(
              "/foreign.dylib",
            );
          } finally {
            clearTimeout(timeout);
            child.kill("SIGKILL");
            await child.exited;
            reader.releaseLock();
          }
        },
      );
    } finally {
      rmSync(loader, { force: true });
      rmSync(keychain, { force: true });
      rmSync(keychainStartup, { force: true });
      state.restore();
    }
  },
  15_000,
);

async function runCLI(args: string[], env: Record<string, string | undefined>, preload?: string) {
  const child = Bun.spawn(
    [
      "node",
      "--unhandled-rejections=strict",
      ...(preload ? ["--require", preload] : []),
      entrypoint,
      ...args,
    ],
    {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const deadline = setTimeout(() => child.kill("SIGKILL"), 8_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await child.exited;
  }
}

test.each([
  ["relative", false],
  ["relative", "before"],
  ["relative", "after"],
  ["missing", false],
  ["missing", "before"],
  ["missing", "after"],
] as const)(
  "camera injection rejects a %s caller dylib before resolving a device (quiet=%s)",
  async (kind, quiet) => {
    const state = useTempStateDir();
    const log = join(state.dir, "calls.jsonl");
    const guard = kind === "relative" ? "guard.dylib" : join(state.dir, "missing.dylib");
    try {
      await withShimsAsync(
        {
          xcrun: `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(1);
`,
        },
        async () => {
          // A device name forces resolution; the refusing shim prevents helper startup on old code.
          const result = await runCLI(
            [
              ...(quiet === "before" ? ["--quiet"] : []),
              "camera",
              "dev.example.app",
              "-d",
              "Caller validation test",
              ...(quiet === "after" ? ["--quiet"] : []),
            ],
            {
              SERVE_SIM_ADDITIONAL_DYLIBS: guard,
            },
          );
          expect(result.exitCode).toBe(1);
          if (quiet) {
            expect(JSON.parse(result.stdout)).toEqual({ error: `${diagnostic}: ${guard}` });
            expect(result.stderr).toBe("");
          } else {
            expect(result.stderr).toContain(diagnostic);
          }
          expect(existsSync(log)).toBe(false);
        },
      );
    } finally {
      state.restore();
    }
  },
  15_000,
);

test.each(["status", "--stop-webcam"])(
  "camera %s stays available when a caller dylib disappears",
  async (command) => {
    const state = useTempStateDir();
    try {
      const result = await runCLI(["camera", command, "-d", UDID, "--quiet"], {
        SERVE_SIM_ADDITIONAL_DYLIBS: join(state.dir, "missing.dylib"),
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject(
        command === "status" ? { udid: UDID, alive: false } : { udid: UDID, stopped: true },
      );
      expect(result.stderr).toBe("");
    } finally {
      state.restore();
    }
  },
  15_000,
);

test("quiet preview reports a caller dylib removed after boot as one startup JSON error", async () => {
  const state = useTempStateDir();
  const guard = join(state.dir, "guard.dylib");
  const log = join(state.dir, "calls.jsonl");
  const count = join(state.dir, "bootstatus-count");
  const preload = join(state.dir, "preload.cjs");
  writeFileSync(guard, "");
  // The CLI uses absolute GUI commands; keep them away from the host's Xcode and Simulator.
  writeFileSync(
    preload,
    `const cp = require('node:child_process');
const original = cp.execFileSync;
cp.execFileSync = function(file, ...args) {
  if (file === '/usr/bin/xcode-select') return ${JSON.stringify(join(state.dir, "fake-xcode"))};
  if (file === '/usr/bin/open') throw new Error('GUI opening forbidden in this test');
  return original.call(this, file, ...args);
};
require('node:module').syncBuiltinESMExports();
`,
  );
  try {
    await withShimsAsync(
      {
        xcrun: `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[1] === 'list') console.log(JSON.stringify({devices: {iOS: [{udid: '${UDID}', state: 'Booted'}]}}));
if (args[1] === 'bootstatus') {
  const file = ${JSON.stringify(count)};
  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1;
  fs.writeFileSync(file, String(n));
  if (n === 1) fs.unlinkSync(${JSON.stringify(guard)});
}
if (args[3] === 'launchctl') {
  const file = ${JSON.stringify(state.dir)} + '/' + args[5];
  if (args[4] === 'getenv' && fs.existsSync(file)) console.log(fs.readFileSync(file, 'utf8'));
  if (args[4] === 'setenv') fs.writeFileSync(file, args[6]);
  if (args[4] === 'unsetenv') fs.rmSync(file, {force: true});
}
`,
      },
      async () => {
        // This bundle has no clipboard reader or keychain library next to it, and their warnings
        // would reach stderr.
        const result = await runCLI(
          [UDID, "--quiet", "--port", "0", "--disable", "clipboard", "--disable", "keychain"],
          {
            SERVE_SIM_ADDITIONAL_DYLIBS: guard,
            SERVE_SIM_CAPTURE_CA_DIR: join(state.dir, "ca"),
          },
          preload,
        );
        expect(result.exitCode).toBe(1);
        expect(result.stdout.trim().split("\n")).toHaveLength(1);
        expect(JSON.parse(result.stdout)).toEqual({ error: `${diagnostic}: ${guard}` });
        expectStartupDiagnostics(result.stderr);
        const calls: string[][] = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(calls.filter((args) => args[1] === "bootstatus")).toHaveLength(1);
      },
    );
  } finally {
    state.restore();
  }
}, 15_000);

test("plain preview initializes its exact target once and clears only stale inserts before ready", async () => {
  const state = useTempStateDir();
  const guard = join(state.dir, "guard.dylib");
  const staleLoader = join(state.dir, "libServeSimCapabilityLoader.dylib");
  const environment = join(state.dir, "launchctl.json");
  const log = join(state.dir, "calls.jsonl");
  const bootFinished = join(state.dir, "boot-finished");
  const preload = join(state.dir, "preload.cjs");
  const retained = `/caller-owned.dylib:${guard}`;
  writeFileSync(guard, "");
  writeFileSync(staleLoader, "");
  writeFileSync(
    environment,
    JSON.stringify({ DYLD_INSERT_LIBRARIES: `${retained}:${staleLoader}` }),
  );
  writeFileSync(
    preload,
    `const cp = require('node:child_process');
const original = cp.execFileSync;
cp.execFileSync = function(file, ...args) {
  if (file === '/usr/bin/xcode-select') return ${JSON.stringify(join(state.dir, "fake-xcode"))};
  if (file === '/usr/bin/open') throw new Error('GUI opening forbidden in this test');
  return original.call(this, file, ...args);
};
require('node:module').syncBuiltinESMExports();
`,
  );
  try {
    await withShimsAsync(
      {
        xcrun: `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] !== 'simctl') process.exit(1);
if (args[1] === 'list') {
  console.log(JSON.stringify({ devices: { iOS: [{ udid: '${UDID}', state: 'Booted' }] } }));
} else if (args[1] === 'bootstatus' && args[2] === '${UDID}' && args[3] === '-b') {
  if (!process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES?.split(':').includes(${JSON.stringify(guard)})) process.exit(1);
  fs.writeFileSync(${JSON.stringify(bootFinished)}, 'ready');
} else if (args[1] === 'spawn' && args[2] === '${UDID}' && args[3] === 'launchctl') {
  if (!fs.existsSync(${JSON.stringify(bootFinished)})) process.exit(1);
  const file = ${JSON.stringify(environment)};
  const values = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (args[4] === 'getenv') console.log(values[args[5]] ?? '');
  else if (args[4] === 'setenv') values[args[5]] = args[6];
  else if (args[4] === 'unsetenv') delete values[args[5]];
  else process.exit(1);
  fs.writeFileSync(file, JSON.stringify(values));
} else process.exit(1);
`,
      },
      async () => {
        const port = await freePortAsync();
        // This bundle has no clipboard reader or keychain library next to it, and their warnings
        // would reach stderr.
        const child = Bun.spawn(
          [
            "node",
            "--unhandled-rejections=strict",
            "--require",
            preload,
            entrypoint,
            UDID,
            "--quiet",
            "--port",
            String(port),
            "--host",
            "127.0.0.1",
            "--disable",
            "clipboard",
            "--disable",
            "keychain",
          ],
          {
            env: {
              ...process.env,
              SERVE_SIM_STATE_DIR: state.dir,
              SERVE_SIM_ADDITIONAL_DYLIBS: guard,
              SERVE_SIM_CAPTURE_CA_DIR: join(state.dir, "ca"),
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const deadline = setTimeout(() => child.kill("SIGKILL"), 8_000);
        const stderr = new Response(child.stderr).text();
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let stdout = "";
        try {
          while (!stdout.includes("\n")) {
            const { done, value } = await reader.read();
            if (done) throw new Error(`Preview exited before ready: ${stdout}\n${await stderr}`);
            stdout += decoder.decode(value, { stream: true });
          }
          const ready = JSON.parse(stdout.trim());
          expect(ready).toMatchObject({ device: UDID, port, url: `http://127.0.0.1:${port}` });
          const health = await fetch(`${ready.url}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          });
          expect(health.status).toBe(200);
          expect(await health.json()).toEqual({ status: "ok" });
          const calls: string[][] = readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(calls.filter((args) => args[1] === "bootstatus")).toEqual([
            ["simctl", "bootstatus", UDID, "-b"],
          ]);
          expect(calls.some((args) => args[1] === "spawn" && args[4] === "getenv")).toBe(true);
          expect(
            calls.filter((args) => ["install", "launch", "openurl"].includes(args[1]!)),
          ).toEqual([]);
          expect(
            calls.filter((args) => args[1] === "spawn").every((args) => args[2] === UDID),
          ).toBe(true);
          expect(JSON.parse(readFileSync(environment, "utf8")).DYLD_INSERT_LIBRARIES).toBe(
            retained,
          );
          expect(
            JSON.parse(readFileSync(join(state.dir, `server-${UDID}.json`), "utf8")),
          ).toMatchObject({ device: UDID, pid: child.pid, port });
          child.kill("SIGTERM");
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            stdout += decoder.decode(value, { stream: true });
          }
          expect(await child.exited).toBe(0);
          expect(stdout.trim().split("\n")).toHaveLength(1);
          expectStartupDiagnostics(await stderr);
          expect(existsSync(join(state.dir, `server-${UDID}.json`))).toBe(false);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
          clearTimeout(deadline);
          reader.releaseLock();
        }
      },
    );
  } finally {
    state.restore();
  }
}, 15_000);
