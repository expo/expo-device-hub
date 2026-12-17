import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { permissions } from "../permissions";
import { uiSettings } from "../ui-settings";
import { installShims, simctlListJson } from "./helpers";

// simctl lists the shut-down simulator first, so a first-match lookup picks the wrong one.
const SHUT_DOWN = "AAAAAAAA-1111-2222-3333-444444444444";
const BOOTED = "BBBBBBBB-1111-2222-3333-444444444444";
const LIST = simctlListJson({
  "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
    { udid: SHUT_DOWN, name: "Twin phone", state: "Shutdown" },
    { udid: BOOTED, name: "Twin phone", state: "Booted" },
  ],
});
// `simctl ui <udid> appearance` prints the UDID it was given, so the test sees the target.
const XCRUN = `#!/bin/sh
if [ "$1" = simctl ] && [ "$2" = list ]; then
  cat <<'SERVE_SIM_DEVICES'
${LIST}
SERVE_SIM_DEVICES
  exit 0
fi
if [ "$1" = simctl ] && [ "$2" = ui ]; then echo "$3"; exit 0; fi
exit 1
`;

let shims: ReturnType<typeof installShims>;
let stdout: string[];
const restores: (() => void)[] = [];

beforeEach(() => {
  shims = installShims({ xcrun: XCRUN });
  stdout = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(" "));
  });
  const exit = spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
    throw new Error(`process.exit(${String(code)})`);
  });
  restores.push(
    () => log.mockRestore(),
    () => exit.mockRestore(),
  );
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  shims.restore();
});

test("ui -d <name> reads the booted simulator when two share the name", async () => {
  await uiSettings(["appearance", "-d", "Twin phone"]);
  expect(stdout.at(-1)).toBe(BOOTED.toLowerCase());
});

test("permissions list -d <name> reads the booted simulator when two share the name", async () => {
  await permissions(["list", "-d", "Twin phone", "--quiet"]);
  expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ udid: BOOTED });
});
