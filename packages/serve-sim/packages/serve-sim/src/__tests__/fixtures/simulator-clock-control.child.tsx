import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import * as realControl from "../../socket/client-control";
import { Select } from "../../client/components/select";
import { SettingSwitch } from "../../client/components/setting-switch";

const status: {
  clock: string;
  "time-zone": string;
  "host-time-zone"?: string;
  "clock-host-time"?: string;
  "springboard-time-zone-stale"?: string;
  "reduce-motion"?: string;
} = {
  clock: "2030-01-01T09:00:00+09:00",
  "time-zone": "Asia/Tokyo",
  "host-time-zone": "Asia/Tokyo",
};
const initialStatus = { ...status };
const calls: Array<{ device: string; option?: string; value?: string }> = [];
let setError: string | null = null;
let readError: string | null = null;
let emptyStatus = false;
let nextRead: Promise<typeof status | null> | null = null;
let blockedSet: Promise<void> | null = null;
let blockedZoneSet: Promise<void> | null = null;
mock.module("../../socket/client-control", () => ({
  ...realControl,
  hostUiRequest: async (request: { device: string; option?: string; value?: string }) => {
    calls.push(request);
    if (request.option && setError) throw new Error(setError);
    if (request.option) {
      if (request.option === "time-zone" && blockedZoneSet) await blockedZoneSet;
      else if (blockedSet) await blockedSet;
      return undefined;
    }
    if (nextRead) {
      const read = nextRead;
      nextRead = null;
      return await read;
    }
    if (readError) throw new Error(readError);
    return emptyStatus ? null : { ...status };
  },
  runHostAction: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
}));
const { ClockControl, SimulatorSettingsTool } =
  await import("../../client/components/simulator-settings-tool");
const { stubOtherSidebarTools, toolsPanel } = await import("./tools-panel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: ReactTestRenderer | undefined;
let elapsed = 0;
let tick = () => {};
let pickerValue = "";
let pickerBlocked = false;
let focused = 0;
const input = {
  value: "",
  showPicker: () => {
    if (pickerBlocked) {
      throw new DOMException("showPicker() called from cross-origin iframe.", "SecurityError");
    }
    pickerValue = input.value;
  },
  focus: () => void focused++,
};
const changes: string[] = [];
const intervals = new Map<unknown, { delay: number; callback: () => void }>();

async function mountPanel() {
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, delay: number) => {
    const timer = originalSet(callback, 1_000_000_000);
    intervals.set(timer, { delay, callback });
    return timer;
  }) as typeof setInterval);
  spyOn(globalThis, "clearInterval").mockImplementation(((
    timer: ReturnType<typeof setInterval>,
  ) => {
    intervals.delete(timer);
    originalClear(timer);
  }) as typeof clearInterval);
  await act(async () => {
    renderer = create(<SimulatorSettingsTool udid="test-device" runtime="iOS-26-5" />, {
      createNodeMock: (node) => (node.type === "input" ? input : null),
    });
  });
}
const polls = () => [...intervals.values()].filter((timer) => timer.delay === 30_000);
async function poll() {
  expect(polls()).toHaveLength(1);
  await act(async () => polls()[0]!.callback());
}

async function mount(value = status.clock, zone = status["time-zone"], hostTime?: string) {
  elapsed = 0;
  spyOn(performance, "now").mockImplementation(() => elapsed);
  const original = globalThis.setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    tick = callback;
    return original(callback, 1_000_000_000);
  }) as typeof setInterval);
  await act(async () => {
    renderer = create(
      <ClockControl
        value={value}
        zone={zone}
        hostTime={hostTime}
        disabled={false}
        onChange={(value) => changes.push(value)}
      />,
      { createNodeMock: (node) => (node.type === "input" ? input : null) },
    );
  });
}
const field = () => renderer!.root.findByProps({ type: "datetime-local" });
const blur = () =>
  renderer!.root
    .findByType(ClockControl)
    .findAllByType("span")
    .find((node) => node.props.onBlur)!
    .props.onBlur({ relatedTarget: null });
const button = () => renderer!.root.findByProps({ "aria-label": "Date & Time" });
async function advance(ms: number) {
  elapsed = ms;
  await act(async () => tick());
}
async function change(value: string) {
  await act(async () => field().props.onChange({ target: { value } }));
}
async function settle() {
  await act(async () => Bun.sleep(650));
}
afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  mock.restore();
  calls.length = 0;
  changes.length = 0;
  setError = null;
  readError = null;
  emptyStatus = false;
  nextRead = null;
  blockedSet = null;
  blockedZoneSet = null;
  Object.assign(status, initialStatus);
  delete status["springboard-time-zone-stale"];
  delete status["reduce-motion"];
  delete status["clock-host-time"];
  intervals.clear();
  input.value = "";
  pickerValue = "";
  pickerBlocked = false;
  focused = 0;
  tick = () => {};
});

test("the label ticks and reopening starts at the current simulator time", async () => {
  await mount();
  await advance(3_600_000);
  expect(button().props.children).toBe("2030-01-01 10:00");
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T10:00");
  // Refresh at open too: background tabs can throttle interval callbacks.
  elapsed += 3_600_000;
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T11:00");
});

test("clock ticks respect a daylight saving transition", async () => {
  await mount("2030-03-10T01:59:00-05:00", "America/New_York");
  await advance(60_000);
  expect(button().props.children).toBe("2030-03-10 03:00");
});

test("clock ticks keep the reported offset where this browser's tz data disagrees", async () => {
  // The server reads offsets from the Mac's tz data, which can be newer than the browser's.
  await mount("2030-01-01T09:00:00-07:00", "America/Los_Angeles");
  expect(button().props.children).toBe("2030-01-01 09:00");
  await advance(60_000);
  expect(button().props.children).toBe("2030-01-01 09:01");
});

test("historical UTC fallback edits keep their UTC meaning", async () => {
  await mount("1971-01-01T00:00:01Z", "Africa/Monrovia");
  await act(async () => button().props.onClick());
  await change("1971-01-01T00:01");
  await settle();
  expect(changes).toEqual(["1971-01-01T00:01Z"]);
});

test("a clock tick does not replace fields while the picker is open", async () => {
  await mount();
  await act(async () => button().props.onClick());
  input.value = "2035-06-01T09:30";
  await advance(120_000);
  expect(input.value).toBe("2035-06-01T09:30");
});

test("a browser without the simulator zone ticks with an explicit UTC label", async () => {
  await mount(status.clock, "unavailable/browser-zone");
  await advance(60_000);
  expect(button().props.children).toBe("2030-01-01 00:01 UTC");
});

test("reset cancels an unsettled pick", async () => {
  await mount();
  await change("2035-06-01T09:30");
  await act(async () =>
    renderer!.root.findByProps({ "aria-label": "Back to the host time" }).props.onClick(),
  );
  await settle();
  expect(changes).toEqual(["host"]);
});

test("unmount cancels an unsettled pick", async () => {
  await mount();
  await change("2035-06-01T09:30");
  await act(async () => renderer!.unmount());
  renderer = undefined;
  await settle();
  expect(changes).toEqual([]);
});

test("switching devices cancels a picker edit queued for the previous device", async () => {
  await mount();
  await change("2035-06-01T09:30");
  await act(async () => {
    renderer!.update(
      <ClockControl
        key="second-device"
        value="host"
        zone="UTC"
        disabled={false}
        onChange={(value) => changes.push(value)}
      />,
    );
  });
  await settle();
  expect(changes).toEqual([]);
  expect(button().props.children).toBe("Host default");
});

test("the sidebar drops a pick queued for the previous device", async () => {
  // `mock.restore` in `afterEach` ends the stubs.
  stubOtherSidebarTools();
  await act(async () => {
    renderer = create(toolsPanel("first-device"), {
      createNodeMock: (node) => (node.type === "input" ? input : null),
    });
  });
  await change("2035-06-01T09:30");
  await act(async () => renderer!.update(toolsPanel("second-device")));
  await settle();
  expect(calls.filter((call) => call.option === "clock")).toEqual([]);
});

test("a framed page that may not open the picker edits the field in place", async () => {
  pickerBlocked = true;
  await mount();
  await act(async () => button().props.onClick());
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props["aria-label"]),
  ).not.toContain("Date & Time");
  expect(field().props.tabIndex).toBe(0);
  expect(field().props["aria-hidden"]).toBeUndefined();
  expect(field().props["aria-label"]).toBe("Date & Time");
  expect(field().props.className).not.toContain("pointer-events-none");
  expect(focused).toBe(1);
  // Not left editing before the field takes focus: the shown time still ticks.
  await advance(60_000);
  expect(input.value).toBe("2030-01-01T09:01");
  await act(async () => field().props.onFocus());
  // Typing the year passes through 0002, 0020 and 0203; only the value at blur is sent.
  for (const year of ["0002", "0020", "0203", "2035"]) {
    await change(`${year}-06-01T09:30`);
    await settle();
  }
  expect(changes).toEqual([]);
  await act(async () => blur());
  expect(changes).toEqual(["2035-06-01T09:30"]);
  expect(button().type).toBe("button");
  expect(field().props.tabIndex).toBe(-1);
});

test("Enter sends the field typed in place and Escape drops it", async () => {
  pickerBlocked = true;
  await mount();
  const key = async (name: string) =>
    act(async () =>
      field().props.onKeyDown({
        key: name,
        currentTarget: { blur },
      }),
    );
  await act(async () => button().props.onClick());
  await act(async () => field().props.onFocus());
  await change("2036-02-03T04:05");
  await key("Escape");
  expect(changes).toEqual([]);
  await act(async () => button().props.onClick());
  await act(async () => field().props.onFocus());
  await change("2036-02-03T04:05");
  await key("Enter");
  expect(changes).toEqual(["2036-02-03T04:05"]);
});

test("a field cleared in place sends nothing on blur", async () => {
  pickerBlocked = true;
  await mount();
  await act(async () => button().props.onClick());
  await act(async () => field().props.onFocus());
  await change("2035-06-01T09:30");
  // Clearing one segment empties the whole value.
  await change("");
  await act(async () => blur());
  expect(changes).toEqual([]);
});

test("the host-default picker uses the server's wall time when browser tz rules disagree", async () => {
  spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T17:00:00Z"));
  await mount("host", "America/Los_Angeles", "2030-01-01T10:00:00-07:00");
  await act(async () => button().props.onClick());
  // This browser applies UTC-8 in January, but the server's selected zone uses UTC-7.
  expect(pickerValue).toBe("2030-01-01T10:00");
  await change("2030-07-01T10:00");
  await settle();
  expect(changes).toEqual(["2030-07-01T10:00"]);
});

test("reset readback refreshes the authoritative host-default picker sample", async () => {
  status["clock-host-time"] = "2030-01-01T09:00:00+09:00";
  await mountPanel();
  status.clock = "host";
  status["clock-host-time"] = "2030-01-01T11:00:00+09:00";
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("host"));
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T11:00");
});

const zoneSelect = () =>
  renderer!.root.findAllByType(Select).find((node) => node.props.label === "Time Zone")!;

test("a pending zone write disables the clock and discards the old zone's inline draft", async () => {
  status.clock = "host";
  status["clock-host-time"] = "2030-01-01T09:00:00+09:00";
  pickerBlocked = true;
  await mountPanel();
  await act(async () => button().props.onClick());
  await act(async () => field().props.onFocus());
  await change("2035-01-01T09:00");
  let finishZone = () => {};
  blockedZoneSet = new Promise<void>((resolve) => (finishZone = resolve));
  try {
    await act(async () => zoneSelect().props.onChange("UTC"));
    expect(renderer!.root.findByType(ClockControl).props.disabled).toBe(true);
    expect(field().props.tabIndex).toBe(-1);
  } finally {
    status["time-zone"] = "UTC";
    status["clock-host-time"] = "2030-01-01T00:00:00Z";
    await act(async () => finishZone());
  }
  expect(calls.filter((call) => call.option === "clock")).toEqual([]);
  await act(async () => button().props.onClick());
  expect(input.value).toBe("2030-01-01T00:00");
});

test("a zone change cancels a native picker value before its debounce submits in another zone", async () => {
  await mountPanel();
  await change("2035-01-01T09:00");
  let finishZone = () => {};
  blockedZoneSet = new Promise<void>((resolve) => (finishZone = resolve));
  try {
    await act(async () => zoneSelect().props.onChange("UTC"));
    await settle();
    expect(calls.filter((call) => call.option === "clock")).toEqual([]);
  } finally {
    status["time-zone"] = "UTC";
    status.clock = "2030-01-01T00:00:00Z";
    await act(async () => finishZone());
  }
});

test("a failed zone readback cannot reuse the old zone's host-default picker seed", async () => {
  status.clock = "host";
  status["clock-host-time"] = "2030-01-01T09:00:00+09:00";
  await mountPanel();
  readError = "Zone readback failed";
  await act(async () => zoneSelect().props.onChange("UTC"));
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("");
});

test("a clock-only read cannot republish a host sample from the old zone during a zone write", async () => {
  status.clock = "host";
  status["clock-host-time"] = "2030-01-01T09:00:00+09:00";
  await mountPanel();
  let finishClock = () => {};
  blockedSet = new Promise<void>((resolve) => (finishClock = resolve));
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("host"));
  let finishZone = () => {};
  blockedZoneSet = new Promise<void>((resolve) => (finishZone = resolve));
  await act(async () => zoneSelect().props.onChange("UTC"));
  try {
    // This clock read completes while the zone write still reports the previous Tokyo setting.
    await act(async () => finishClock());
    expect(renderer!.root.findByType(ClockControl).props.hostTime).toBe("unsupported");
    expect(renderer!.root.findByType(ClockControl).props.zone).toBe("UTC");
  } finally {
    status["time-zone"] = "UTC";
    status["clock-host-time"] = "2030-01-01T00:00:00Z";
    await act(async () => finishZone());
  }
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T00:00");
});

test.each(["America/New_York", "host"])(
  "a clock-only read adopts external %s and its host sample together",
  async (zone) => {
    if (zone === "host") status["time-zone"] = "host";
    status["clock-host-time"] = "2030-01-01T09:00:00+09:00";
    await mountPanel();
    let finishClock = () => {};
    blockedSet = new Promise<void>((resolve) => (finishClock = resolve));
    await act(async () => renderer!.root.findByType(ClockControl).props.onChange("host"));
    // Another client changes the zone before reset's clock-only readback completes.
    status["time-zone"] = zone;
    status["host-time-zone"] = "America/New_York";
    status["springboard-time-zone-stale"] = "yes";
    status.clock = "host";
    status["clock-host-time"] = "2029-12-31T19:00:00-05:00";
    await act(async () => finishClock());
    expect(calls.filter((call) => call.option === "time-zone")).toEqual([]);
    expect(zoneSelect().props.value).toBe(zone);
    expect(renderer!.root.findByProps({ "aria-label": "Restart SpringBoard" })).toBeDefined();
    expect(renderer!.root.findByType(ClockControl).props.zone).toBe("America/New_York");
    expect(renderer!.root.findByType(ClockControl).props.hostTime).toBe(
      "2029-12-31T19:00:00-05:00",
    );
    await act(async () => button().props.onClick());
    expect(pickerValue).toBe("2029-12-31T19:00");
  },
);

for (const changedZone of [false, true]) {
  test(`a poll ${changedZone ? "cancels an old-zone" : "preserves a same-zone"} inline draft`, async () => {
    pickerBlocked = true;
    await mountPanel();
    await act(async () => button().props.onClick());
    await act(async () => field().props.onFocus());
    input.value = "2035-01-01T09:00";
    await change(input.value);
    status.clock = changedZone ? "2030-01-01T00:00:00Z" : "2030-01-01T09:01:00+09:00";
    if (changedZone) status["time-zone"] = "UTC";
    await poll();
    if (changedZone) {
      expect(field().props.tabIndex).toBe(-1);
      expect(calls.filter((call) => call.option === "clock")).toEqual([]);
    } else {
      expect(input.value).toBe("2035-01-01T09:00");
      await act(async () => blur());
      expect(calls.find((call) => call.option === "clock")?.value).toBe("2035-01-01T09:00");
    }
  });
}

test("a successful set reads back a canonical clock instead of freezing the optimistic pick", async () => {
  await act(async () => {
    renderer = create(<SimulatorSettingsTool udid="test-device" runtime="iOS-26-5" />);
  });
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2030-01-01T09:00"));
  expect(calls.filter((call) => !call.option)).toHaveLength(2);
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
});

test("a refused pick keeps its error visible while reading back the current clock", async () => {
  await act(async () => {
    renderer = create(<SimulatorSettingsTool udid="test-device" runtime="iOS-26-5" />);
  });
  setError = "This local time does not exist: daylight saving time skips it.";
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2030-03-10T02:30"));
  const messages = renderer!.root.findAllByType("span").map((node) => node.props.children);
  expect(messages).toContain(setError);
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
});

for (const failure of ["rejected", "empty"] as const) {
  test(`a successful set with ${failure} readback marks the clock unavailable until Retry succeeds`, async () => {
    await act(async () => {
      renderer = create(<SimulatorSettingsTool udid="test-device" runtime="iOS-26-5" />);
    });
    if (failure === "rejected") readError = "Clock status connection closed";
    else emptyStatus = true;
    const expectedError = readError ?? "Unexpected simulator-settings reply";
    await act(async () =>
      renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"),
    );
    expect(calls.some((call) => call.option === "clock" && call.value === "2035-06-01T09:30")).toBe(
      true,
    );
    const messages = () => renderer!.root.findAllByType("span").map((node) => node.props.children);
    expect(messages()).toContain(expectedError);
    expect(button().props.children).toBe("Unavailable");
    expect(button().props.disabled).toBe(true);
    readError = null;
    emptyStatus = false;
    const retry = renderer!.root
      .findAllByType("button")
      .find((node) => node.props.children === "Retry")!;
    await act(async () => retry.props.onClick());
    expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
    expect(button().props.children).toBe("2030-01-01 09:00");
    expect(button().props.disabled).toBe(false);
    expect(messages()).not.toContain(expectedError);
    expect(
      renderer!.root.findAllByType("button").some((node) => node.props.children === "Retry"),
    ).toBe(false);
  });
}

test("host-zone metadata keeps the clock ticking through DST and polls canonical changes", async () => {
  Object.assign(status, {
    clock: "2030-03-10T01:59:50-05:00",
    "time-zone": "host",
    "host-time-zone": "America/New_York",
  });
  elapsed = 0;
  spyOn(performance, "now").mockImplementation(() => elapsed);
  await mountPanel();
  expect(button().props.children).toBe("2030-03-10 01:59");
  expect(renderer!.root.findByType(ClockControl).props.zone).toBe("America/New_York");
  elapsed = 30_000;
  await act(async () => [...intervals.values()].find((timer) => timer.delay === 1000)!.callback());
  expect(button().props.children).toBe("2030-03-10 03:00");
  status.clock = "2030-03-10T03:00:20-04:00";
  await poll();
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
  expect(button().props.children).toBe("2030-03-10 03:00");
});

for (const zone of ["host", "unavailable/browser-zone"]) {
  test(`an unknown zone ${zone} displays UTC and submits UTC instead of guessing an offset`, async () => {
    await mount("2030-03-10T01:59:50-05:00", zone);
    await advance(30_000);
    expect(button().props.children).toBe("2030-03-10 07:00 UTC");
    await act(async () => button().props.onClick());
    expect(pickerValue).toBe("2030-03-10T07:00");
    await change("2030-07-01T09:00");
    await settle();
    expect(changes).toEqual(["2030-07-01T09:00Z"]);
  });
}

test("host metadata resolves the clock zone while host selection and cross-season edits stay local", async () => {
  Object.assign(status, {
    clock: "2030-01-01T09:00:00-05:00",
    "time-zone": "host",
    "host-time-zone": "America/New_York",
  });
  await mountPanel();
  expect(renderer!.root.findByType(ClockControl).props.zone).toBe("America/New_York");
  const zoneSelect = renderer!.root
    .findAllByType(Select)
    .find((node) => node.props.label === "Time Zone")!;
  expect(zoneSelect.props.value).toBe("host");
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T09:00");
  await change("2030-07-01T09:00");
  await settle();
  expect(calls.find((call) => call.option === "clock")?.value).toBe("2030-07-01T09:00");
});

test("an older host without zone metadata displays and edits explicitly in UTC", async () => {
  Object.assign(status, { clock: "2030-01-01T09:00:00-05:00", "time-zone": "host" });
  delete status["host-time-zone"];
  await mountPanel();
  expect(button().props.children).toBe("2030-01-01 14:00 UTC");
  await act(async () => button().props.onClick());
  expect(pickerValue).toBe("2030-01-01T14:00");
  await change("2030-07-01T09:00");
  await settle();
  expect(calls.find((call) => call.option === "clock")?.value).toBe("2030-07-01T09:00Z");
});

test("edits in a known simulator zone keep their local-time meaning", async () => {
  await mount(status.clock, "Asia/Tokyo");
  await act(async () => button().props.onClick());
  await change("2030-01-01T09:01");
  await settle();
  expect(changes).toEqual(["2030-01-01T09:01"]);
});

test("closing and unmounting the panel stop canonical clock polling", async () => {
  await mountPanel();
  expect(polls()).toHaveLength(1);
  await act(async () =>
    renderer!.root.findByType("details").props.onToggle({ currentTarget: { open: false } }),
  );
  expect(polls()).toHaveLength(0);
  await act(async () =>
    renderer!.root.findByType("details").props.onToggle({ currentTarget: { open: true } }),
  );
  expect(polls()).toHaveLength(1);
  await act(async () => renderer!.unmount());
  renderer = undefined;
  expect(intervals.size).toBe(0);
});

test("an open panel observes external overrides after host resets", async () => {
  status.clock = "host";
  await mountPanel();
  expect(button().props.children).toBe("Host default");
  expect(polls()).toHaveLength(1);

  status.clock = "2035-06-01T09:30:00+09:00";
  await poll();
  expect(button().props.children).toBe("2035-06-01 09:30");

  status.clock = "host";
  await poll();
  expect(button().props.children).toBe("Host default");
  expect(polls()).toHaveLength(1);

  status.clock = "2036-06-01T10:45:00+09:00";
  await poll();
  expect(button().props.children).toBe("2036-06-01 10:45");
});

test("a hidden tab skips the clock poll and reads once when shown again", async () => {
  const listeners = new Set<() => void>();
  const page = {
    visibilityState: "visible",
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  const showOrHide = async (state: string) => {
    page.visibilityState = state;
    await act(async () => {
      for (const listener of listeners) listener();
    });
  };
  const global = globalThis as { document?: unknown };
  global.document = page;
  try {
    await mountPanel();
    const reads = () => calls.filter((call) => !call.option).length;
    const before = reads();
    await showOrHide("hidden");
    await poll();
    expect(reads()).toBe(before);
    status.clock = "2035-06-01T09:30:00+09:00";
    await showOrHide("visible");
    expect(reads()).toBe(before + 1);
    expect(button().props.children).toBe("2035-06-01 09:30");
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(listeners.size).toBe(0);
  } finally {
    delete global.document;
  }
});

for (const clock of ["host", initialStatus.clock]) {
  for (const failure of ["rejected", "empty"]) {
    test(`a ${clock} clock recovers polling after ${failure} status replies`, async () => {
      status.clock = clock;
      await mountPanel();
      if (failure === "rejected") readError = "Clock poll connection closed";
      else emptyStatus = true;
      const expectedError = readError ?? "Unexpected simulator-settings reply";

      await poll();
      const messages = () =>
        renderer!.root.findAllByType("span").map((node) => node.props.children);
      expect(button().props.children).toBe("Unavailable");
      expect(button().props.disabled).toBe(true);
      expect(messages()).toContain(expectedError);
      expect(polls()).toHaveLength(0);

      const retry = () =>
        renderer!.root.findAllByType("button").find((node) => node.props.children === "Retry")!;
      await act(async () => retry().props.onClick());
      expect(button().props.children).toBe("Unavailable");
      expect(messages()).toContain(expectedError);
      expect(polls()).toHaveLength(0);

      readError = null;
      emptyStatus = false;
      await act(async () => retry().props.onClick());
      expect(renderer!.root.findByType(ClockControl).props.value).toBe(clock);
      expect(button().props.children).toBe(clock === "host" ? "Host default" : "2030-01-01 09:00");
      expect(button().props.disabled).toBe(false);
      expect(messages()).not.toContain(expectedError);
      expect(polls()).toHaveLength(1);
    });
  }
}

test("a write to another row keeps the failed poll's Retry", async () => {
  await mountPanel();
  readError = "Clock poll connection closed";
  await poll();
  readError = null;
  const motion = renderer!.root.find(
    (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
  );
  await act(async () => motion.props.onChange(true));
  expect(calls.at(-1)).toEqual({ device: "test-device", option: "reduce-motion", value: "on" });
  const messages = () => renderer!.root.findAllByType("span").map((node) => node.props.children);
  expect(messages()).toContain("Could not read the simulator clock");
  expect(button().props.children).toBe("Unavailable");
  const retry = renderer!.root
    .findAllByType("button")
    .find((node) => node.props.children === "Retry")!;
  await act(async () => retry.props.onClick());
  expect(button().props.children).toBe("2030-01-01 09:00");
  expect(messages()).not.toContain("Could not read the simulator clock");
  expect(polls()).toHaveLength(1);
});

test("a stale poll reply cannot replace a clock mutation that started after the read", async () => {
  await mountPanel();
  let finishRead = (_status: typeof status) => {};
  nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
  await poll();
  let finishSet = () => {};
  blockedSet = new Promise<void>((resolve) => (finishSet = resolve));
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"));
  expect(calls.at(-1)?.option).toBe("clock");
  await act(async () => finishRead({ ...initialStatus }));
  expect(renderer!.root.findByType(ClockControl).props.value).toBe("2035-06-01T09:30");
  status.clock = "2035-06-01T09:30:00+09:00";
  await act(async () => finishSet());
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
});

for (const outcome of ["set", "refused"] as const) {
  test(`a ${outcome} clock pick reads again after another row's write discards its read`, async () => {
    await mountPanel();
    if (outcome === "refused") setError = "This local time does not exist.";
    let finishRead = (_status: typeof status) => {};
    nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
    await act(async () =>
      renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"),
    );
    expect(calls.at(-1)).toEqual({ device: "test-device" });
    setError = null;
    if (outcome === "set") status.clock = "2035-06-01T09:30:00+09:00";
    const motion = renderer!.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    await act(async () => motion.props.onChange(true));
    // The clock's read started before this write, so the panel discards its reply.
    await act(async () => finishRead({ ...initialStatus }));
    expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
  });
}

// The restart reads only the zone keys, so that read does not stand in for the clock's.
test("a clock pick reads again after a SpringBoard restart discards its read", async () => {
  status["springboard-time-zone-stale"] = "yes";
  await mountPanel();
  let finishRead = (_status: typeof status) => {};
  nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"));
  expect(calls.at(-1)).toEqual({ device: "test-device" });
  status.clock = "2035-06-01T09:30:00+09:00";
  const restart = renderer!.root.findByProps({ "aria-label": "Restart SpringBoard" });
  await act(async () => restart.props.onClick());
  await act(async () => finishRead({ ...initialStatus }));
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
});

test("a refused clock pick reads the clock back while a zone write still runs", async () => {
  await mountPanel();
  let finishSet = () => {};
  blockedSet = new Promise<void>((resolve) => (finishSet = resolve));
  const zoneSelect = renderer!.root
    .findAllByType(Select)
    .find((node) => node.props.label === "Time Zone")!;
  await act(async () => zoneSelect.props.onChange("America/New_York"));
  expect(calls.at(-1)?.option).toBe("time-zone");
  setError = "This local time does not exist.";
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"));
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(initialStatus.clock);
  setError = null;
  await act(async () => finishSet());
  expect(renderer!.root.findByType(ClockControl).props.value).toBe(status.clock);
});

for (const failure of ["rejected", "empty"] as const) {
  test(`a set clock shows Unavailable when a zone write's readback is ${failure}`, async () => {
    await mountPanel();
    let finishSet = () => {};
    blockedSet = new Promise<void>((resolve) => (finishSet = resolve));
    const zoneSelect = renderer!.root
      .findAllByType(Select)
      .find((node) => node.props.label === "Time Zone")!;
    await act(async () => zoneSelect.props.onChange("America/New_York"));
    if (failure === "rejected") readError = "Zone status connection closed";
    else emptyStatus = true;
    await act(async () => finishSet());
    expect(zoneSelect.props.value).toBe("America/New_York");
    expect(button().props.children).toBe("Unavailable");
    expect(
      renderer!.root.findAllByType("button").some((node) => node.props.children === "Retry"),
    ).toBe(true);
  });
}

test("a host clock stays when a zone write's readback fails", async () => {
  status.clock = "host";
  await mountPanel();
  readError = "Zone status connection closed";
  const zoneSelect = renderer!.root
    .findAllByType(Select)
    .find((node) => node.props.label === "Time Zone")!;
  await act(async () => zoneSelect.props.onChange("America/New_York"));
  expect(button().props.children).toBe("Host default");
});

const motionSwitch = () =>
  renderer!.root.find(
    (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
  );
const panelSelect = (label: string) =>
  renderer!.root.findAllByType(Select).find((node) => node.props.label === label)!;
const restartButton = () =>
  renderer!.root.findAll(
    (node) => node.type === "button" && node.props["aria-label"] === "Restart SpringBoard",
  )[0];

// Each read below starts before another row's write, so the panel discards its reply.
test("a zone write reads again after another row's write discards its read", async () => {
  await mountPanel();
  let finishRead = (_status: typeof status) => {};
  nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
  await act(async () => panelSelect("Time Zone").props.onChange("America/New_York"));
  expect(calls.at(-1)).toEqual({ device: "test-device" });
  Object.assign(status, {
    "time-zone": "America/New_York",
    "springboard-time-zone-stale": "yes",
  });
  await act(async () => motionSwitch().props.onChange(true));
  await act(async () => finishRead({ ...initialStatus }));
  expect(restartButton()).toBeDefined();
});

test("a SpringBoard restart reads again after another row's write discards its read", async () => {
  status["springboard-time-zone-stale"] = "yes";
  await mountPanel();
  let finishRead = (_status: typeof status) => {};
  nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
  await act(async () => restartButton()!.props.onClick());
  expect(calls.at(-1)).toEqual({ device: "test-device" });
  status["springboard-time-zone-stale"] = "no";
  await act(async () => motionSwitch().props.onChange(true));
  await act(async () => finishRead({ ...status, "springboard-time-zone-stale": "yes" }));
  expect(restartButton()).toBeUndefined();
});

test("a refused write reads again after another row's write discards its read", async () => {
  status["reduce-motion"] = "off";
  await mountPanel();
  setError = "Reduce Motion is not available.";
  let finishRead = (_status: typeof status) => {};
  nextRead = new Promise<typeof status>((resolve) => (finishRead = resolve));
  // Not awaited: the refused write waits for its read.
  await act(async () => void motionSwitch().props.onChange(true));
  expect(calls.at(-1)).toEqual({ device: "test-device" });
  setError = null;
  await act(async () => panelSelect("Appearance").props.onChange("dark"));
  await act(async () => finishRead({ ...status, "reduce-motion": "on" }));
  expect(motionSwitch().props.checked).toBe(false);
});

test("a clock pick's read keeps an error another row reported meanwhile", async () => {
  await mountPanel();
  let finishSet = () => {};
  blockedSet = new Promise<void>((resolve) => (finishSet = resolve));
  await act(async () => renderer!.root.findByType(ClockControl).props.onChange("2035-06-01T09:30"));
  const refused = "Reduce Motion is not available.";
  setError = refused;
  await act(async () => motionSwitch().props.onChange(true));
  setError = null;
  const messages = () => renderer!.root.findAllByType("span").map((node) => node.props.children);
  expect(messages()).toContain(refused);
  await act(async () => finishSet());
  expect(calls.at(-1)).toEqual({ device: "test-device" });
  expect(messages()).toContain(refused);
});
