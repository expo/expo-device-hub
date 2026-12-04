import { afterEach, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import * as realClientControl from "../../socket/client-control";
import type { ExecResult } from "../../socket/client-control";
import { TIME_ZONE_WRITE_TIMEOUT_MS } from "../../time-zone";

// Drive the real panel with the control socket replaced by a scripted server: launchd's zone,
// the zone SpringBoard started with, and the stale flag status derives from them. Each
// SpringBoard restart answers with the next queued result, or waits while `hold` is set. A write
// waits while its option has a hold in `writeHolds`, and status reports it only once it lands. A
// write whose option has an error in `writeErrors` fails and changes nothing.
const restarts: ExecResult[] = [];
const writes: string[] = [];
const deadlines: Record<string, number> = {};
const writeHolds: Record<string, Promise<void>> = {};
const writeErrors: Record<string, Error> = {};
let zone = "host";
let springBoardZone = "host";
let appearance = "light";
let hold: Promise<void> | null = null;
mock.module("../../socket/client-control", () => ({
  ...realClientControl,
  hostUiRequest: async (payload: { option?: string; value?: string }) => {
    if (payload.option) {
      writes.push(`${payload.option} ${payload.value}`);
      await writeHolds[payload.option];
      if (writeErrors[payload.option]) throw writeErrors[payload.option];
      if (payload.option === "time-zone") zone = payload.value!;
      if (payload.option === "appearance") appearance = payload.value!;
      return null;
    }
    return {
      appearance,
      "time-zone": zone,
      "springboard-time-zone-stale": zone === springBoardZone ? "no" : "yes",
    };
  },
  runHostAction: async (action: string) => {
    expect(action).toBe("springboard.restart");
    await hold;
    const result = restarts.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
    if (result.exitCode === 0) springBoardZone = zone;
    return result;
  },
}));
// Record each request deadline by the option it is for.
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
let nextDeadline = "";
AbortSignal.timeout = (ms: number) => {
  if (nextDeadline) deadlines[nextDeadline] = ms;
  return realTimeout(ms);
};
const { ClockControl, SimulatorSettingsTool } =
  await import("../../client/components/simulator-settings-tool");
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  restarts.length = 0;
  writes.length = 0;
  zone = "host";
  springBoardZone = "host";
  appearance = "light";
  hold = null;
  for (const option of Object.keys(writeHolds)) delete writeHolds[option];
  for (const option of Object.keys(writeErrors)) delete writeErrors[option];
  nextDeadline = "";
});

async function mount() {
  await act(async () => {
    renderer = create(<SimulatorSettingsTool udid="one" runtime="iOS-26-5" />);
  });
}

async function remount() {
  await act(async () => renderer.unmount());
  await mount();
}

const timeZoneSelect = () =>
  renderer.root.find(
    (node) => node.props.label === "Time Zone" && typeof node.props.onChange === "function",
  );

// Zone writes run through a latest-wins queue, so let it drain inside act.
async function selectZone(zone: string) {
  const select = timeZoneSelect();
  await act(async () => {
    nextDeadline = "time-zone";
    select.props.onChange(zone);
    nextDeadline = "";
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

const appearanceSelect = () =>
  renderer.root.find(
    (node) => node.props.label === "Appearance" && typeof node.props.onChange === "function",
  );

async function selectAppearance(value: string) {
  await act(async () => {
    appearanceSelect().props.onChange(value);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

// Picks and Back to the host time both send through the Date & Time row's onChange.
async function pickClock(value: string) {
  const clock = renderer.root.findByType(ClockControl);
  await act(async () => {
    nextDeadline = "clock";
    clock.props.onChange(value);
    nextDeadline = "";
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

/** A promise for `hold` or `writeHolds`, and the function that ends it. */
function held(): [Promise<void>, () => Promise<void>] {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return [
    promise,
    () =>
      act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }),
  ];
}

const restartButton = () =>
  renderer.root.findAll(
    (node) => node.type === "button" && node.props["aria-label"] === "Restart SpringBoard",
  )[0];
const warned = () => restartButton() !== undefined;

async function restart(result: Partial<ExecResult>) {
  restarts.push({ exitCode: 0, stdout: "", stderr: "", ...result });
  await act(async () => {
    restartButton()!.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

test("a zone change shows the warning; the same zone does not", async () => {
  await mount();
  await selectZone("host");
  expect(writes).toEqual(["time-zone host"]);
  expect(warned()).toBe(false);
  await selectZone("Asia/Tokyo");
  expect(warned()).toBe(true);
});

test("selecting SpringBoard's zone again hides the warning", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  await selectZone("Europe/Berlin");
  expect(warned()).toBe(true);
  await selectZone("host");
  expect(warned()).toBe(false);
});

test("the warning comes from the server, so it survives a remount", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  await remount();
  expect(warned()).toBe(true);
  // SpringBoard still runs in host, so host ends the warning after the remount too.
  await selectZone("host");
  expect(warned()).toBe(false);
});

test("a zone changed elsewhere, such as the CLI, shows the warning", async () => {
  zone = "Asia/Tokyo";
  await mount();
  expect(warned()).toBe(true);
});

test("a failed restart keeps the warning and shows stderr; a successful one hides it", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  await restart({ exitCode: 1, stderr: "SpringBoard did not restart" });
  expect(warned()).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("SpringBoard did not restart");
  await restart({ exitCode: 0 });
  expect(warned()).toBe(false);
  // SpringBoard now runs in Tokyo.
  await selectZone("host");
  expect(warned()).toBe(true);
  await selectZone("Asia/Tokyo");
  expect(warned()).toBe(false);
});

test("the Time Zone select is locked while SpringBoard restarts", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  await act(async () => {
    restartButton()!.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(timeZoneSelect().props.disabled).toBe(true);
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(timeZoneSelect().props.disabled).toBe(false);
});

// Another row's write ends `pending`; the restart and the zone write keep their own state.
test("another row's write or a clock pick does not unlock the zone select or Restart while SpringBoard restarts", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  const [restartHold, endRestart] = held();
  hold = restartHold;
  await act(async () => {
    restartButton()!.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  await selectAppearance("dark");
  expect(timeZoneSelect().props.disabled).toBe(true);
  expect(restartButton()!.props.disabled).toBe(true);
  await pickClock("2030-01-01T09:00");
  expect(writes.at(-1)).toBe("clock 2030-01-01T09:00");
  expect(timeZoneSelect().props.disabled).toBe(true);
  expect(restartButton()!.props.disabled).toBe(true);
  await endRestart();
  expect(timeZoneSelect().props.disabled).toBe(false);
});

test("another row's write does not unlock Restart while a zone write runs", async () => {
  zone = "Asia/Tokyo";
  await mount();
  const [zoneHold, endZoneWrite] = held();
  writeHolds["time-zone"] = zoneHold;
  await selectZone("Europe/Berlin");
  await selectAppearance("dark");
  expect(restartButton()!.props.disabled).toBe(true);
  await endZoneWrite();
  expect(restartButton()!.props.disabled).toBe(false);
});

// The status read after a zone write or a restart can land before another row's write does.
test("a zone write or a restart leaves another row's write in flight alone", async () => {
  await mount();
  const [appearanceHold, endAppearanceWrite] = held();
  writeHolds.appearance = appearanceHold;
  await selectAppearance("dark");
  await selectZone("Asia/Tokyo");
  expect(warned()).toBe(true);
  expect(appearanceSelect().props.value).toBe("dark");
  await restart({ exitCode: 0 });
  expect(warned()).toBe(false);
  expect(appearanceSelect().props.value).toBe("dark");
  await endAppearanceWrite();
  expect(appearanceSelect().props.value).toBe("dark");
});

test("a failed zone write leaves another row's write in flight alone", async () => {
  await mount();
  const [appearanceHold, endAppearanceWrite] = held();
  writeHolds.appearance = appearanceHold;
  writeErrors["time-zone"] = new Error("The simulator was booted with TZ=UTC");
  await selectAppearance("dark");
  await selectZone("Asia/Tokyo");
  expect(JSON.stringify(renderer.toJSON())).toContain("booted with TZ=UTC");
  expect(timeZoneSelect().props.value).toBe("host");
  expect(appearanceSelect().props.value).toBe("dark");
  await endAppearanceWrite();
  expect(appearanceSelect().props.value).toBe("dark");
});

test("a clock write leaves another row's write in flight alone", async () => {
  await mount();
  const [appearanceHold, endAppearanceWrite] = held();
  writeHolds.appearance = appearanceHold;
  await selectAppearance("dark");
  await pickClock("2030-01-01T09:00");
  expect(writes.at(-1)).toBe("clock 2030-01-01T09:00");
  expect(appearanceSelect().props.value).toBe("dark");
  await endAppearanceWrite();
  expect(appearanceSelect().props.value).toBe("dark");
});

// The server's longest zone write, rollback included, outlasts the default host-action deadline.
// A clock write also waits for the zone and clock locks (30 s each), then the device lock (90 s).
test("zone and clock writes wait as long as the server's longest zone write", async () => {
  await mount();
  await selectZone("Asia/Tokyo");
  expect(deadlines["time-zone"]).toBe(TIME_ZONE_WRITE_TIMEOUT_MS);
  expect(TIME_ZONE_WRITE_TIMEOUT_MS).toBeGreaterThan(120_000);
  for (const value of ["2030-01-01T09:00", "host"]) {
    deadlines.clock = 0;
    await pickClock(value);
    expect(writes.at(-1)).toBe(`clock ${value}`);
    expect(deadlines.clock).toBe(TIME_ZONE_WRITE_TIMEOUT_MS);
  }
});
