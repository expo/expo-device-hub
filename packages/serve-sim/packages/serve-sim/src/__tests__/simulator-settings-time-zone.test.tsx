import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { CollapsibleSection } from "../client/components/collapsible-section";
import { Select } from "../client/components/select";
import { SettingSwitch } from "../client/components/setting-switch";
import { ClockControl, SimulatorSettingsTool } from "../client/components/simulator-settings-tool";
import * as clientControl from "../socket/client-control";
import { TIME_ZONE_WRITE_TIMEOUT_MS } from "../time-zone";
import { stubOtherSidebarTools, toolsPanel } from "./fixtures/tools-panel";

type UiPayload = Parameters<typeof clientControl.hostUiRequest>[0];
type Reply = Awaited<ReturnType<typeof clientControl.hostUiRequest>>;

const STATUS = { appearance: "light", "reduce-motion": "off", "time-zone": "host" };

let renderer: ReactTestRenderer | undefined;
let restore: (() => void) | undefined;
let unstub: (() => void) | undefined;
let previousAct: unknown;

beforeEach(() => {
  previousAct = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(async () => {
  try {
    await act(async () => renderer?.unmount());
  } finally {
    renderer = undefined;
    restore?.();
    restore = undefined;
    unstub?.();
    unstub = undefined;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: previousAct });
  }
});

function mockUi(answer: (payload: UiPayload) => Promise<Reply>) {
  const spy = spyOn(clientControl, "hostUiRequest").mockImplementation((payload) =>
    answer(payload),
  );
  restore = () => spy.mockRestore();
  return spy;
}

async function mount() {
  await act(async () => {
    renderer = create(<SimulatorSettingsTool udid="ABC" runtime="iOS-26-4" />);
  });
  return renderer!;
}

const zoneSelect = (r: ReactTestRenderer) =>
  r.root.find((node) => node.type === Select && node.props.label === "Time Zone");
const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());

describe("time zone row", () => {
  test("a failed zone read shows Retry, and Retry unlocks the row", async () => {
    let zone = "unsupported";
    mockUi(async (payload) => ("option" in payload ? {} : { ...STATUS, "time-zone": zone }));
    const r = await mount();
    expect(text(r)).toContain("Could not read the simulator time zone");
    expect(zoneSelect(r).props.disabled).toBe(true);

    zone = "Asia/Tokyo";
    const retry = r.root.find((node) => node.type === "button" && node.props.children === "Retry");
    await act(async () => retry.props.onClick());
    expect(text(r)).not.toContain("Could not read the simulator time zone");
    expect(zoneSelect(r).props.disabled).toBe(false);
    expect(zoneSelect(r).props.value).toBe("Asia/Tokyo");
  });

  test("a write to another row keeps the failed-read banner and Retry", async () => {
    mockUi(async (payload) =>
      "option" in payload ? {} : { ...STATUS, "time-zone": "unsupported" },
    );
    const r = await mount();
    const motion = r.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    await act(async () => void motion.props.onChange(true));
    expect(text(r)).toContain("Could not read the simulator time zone");
    expect(
      r.root.findAll((node) => node.type === "button" && node.props.children === "Retry"),
    ).toHaveLength(1);
    expect(zoneSelect(r).props.disabled).toBe(true);
  });

  test("a refused zone write keeps its error and Retry after the re-sync", async () => {
    mockUi(async (payload) => {
      if ("option" in payload) throw new Error("invalid value for time-zone: Asia/Tokyo");
      return STATUS;
    });
    const r = await mount();
    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    await act(async () => {});
    expect(text(r)).toContain("invalid value for time-zone: Asia/Tokyo");
    expect(
      r.root.findAll((node) => node.type === "button" && node.props.children === "Retry"),
    ).toHaveLength(1);
    expect(zoneSelect(r).props.value).toBe("host");
  });

  test("quick picks write one zone at a time, and only the last one after the first", async () => {
    const writes: string[] = [];
    let zone = "host";
    let finishFirst = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "time-zone": zone };
      if (payload.option !== "time-zone") return {};
      writes.push(String(payload.value));
      if (writes.length === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
      zone = String(payload.value);
      return {};
    });
    const r = await mount();

    // `void`: the old handler returned the write itself, and `act` would wait for it.
    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    // Another row's write ends `pending`, which enables the zone row while Tokyo is in flight.
    const motion = r.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    await act(async () => void motion.props.onChange(true));
    expect(zoneSelect(r).props.disabled).toBe(false);
    await act(async () => void zoneSelect(r).props.onChange("Europe/Berlin"));
    await act(async () => void zoneSelect(r).props.onChange("America/New_York"));
    expect(writes).toEqual(["Asia/Tokyo"]);

    await act(async () => finishFirst());
    await act(async () => {});
    expect(writes).toEqual(["Asia/Tokyo", "America/New_York"]);
    expect(zoneSelect(r).props.value).toBe("America/New_York");
  });

  test("a failed zone write reads the zone back before the next queued pick", async () => {
    const writes: string[] = [];
    let zone = "host";
    let reads = 0;
    let failFirst = () => {};
    let answerRead = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) {
        const read = { ...STATUS, "time-zone": zone };
        // The first read hydrates; hold the read-back after the failed write.
        if (++reads === 2) await new Promise<void>((resolve) => (answerRead = resolve));
        return read;
      }
      if (payload.option !== "time-zone") return {};
      writes.push(String(payload.value));
      if (writes.length === 1) {
        await new Promise<void>((resolve) => (failFirst = resolve));
        throw new Error("Timed out setting time-zone");
      }
      zone = String(payload.value);
      return {};
    });
    const r = await mount();

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    const motion = r.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    await act(async () => void motion.props.onChange(true));
    await act(async () => void zoneSelect(r).props.onChange("Europe/Berlin"));
    await act(async () => failFirst());
    expect(reads).toBe(2);
    expect(writes).toEqual(["Asia/Tokyo"]);

    // The read-back answers with the zone from before Berlin; Berlin must still win.
    await act(async () => answerRead());
    await act(async () => {});
    expect(writes).toEqual(["Asia/Tokyo", "Europe/Berlin"]);
    expect(zoneSelect(r).props.value).toBe("Europe/Berlin");
  });

  test("another row's failed write does not leave the zone row on the old zone", async () => {
    let zone = "host";
    let finishZone = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "time-zone": zone };
      if (payload.option !== "time-zone") throw new Error("Failed to set reduce-motion");
      await new Promise<void>((resolve) => (finishZone = resolve));
      zone = String(payload.value);
      return {};
    });
    const r = await mount();

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    const motion = r.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    // Its re-sync runs while the zone write holds, so it reads the old zone.
    await act(async () => void motion.props.onChange(true));
    expect(zoneSelect(r).props.value).toBe("host");

    await act(async () => finishZone());
    await act(async () => {});
    expect(zoneSelect(r).props.value).toBe("Asia/Tokyo");
    expect(text(r)).toContain("Failed to set reduce-motion");
  });

  test("a pick queued on one device does not change the next device's row", async () => {
    unstub = stubOtherSidebarTools();
    const writes: { device: string; value: string }[] = [];
    let finishFirst = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) {
        return {
          ...STATUS,
          "time-zone": payload.device === "second-device" ? "Europe/Paris" : "host",
        };
      }
      if (payload.option !== "time-zone") return {};
      writes.push({ device: String(payload.device), value: String(payload.value) });
      if (writes.length === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
      return {};
    });
    await act(async () => {
      renderer = create(toolsPanel("first-device"));
    });
    const r = renderer!;

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    const motion = r.root.find(
      (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
    );
    await act(async () => void motion.props.onChange(true));
    await act(async () => void zoneSelect(r).props.onChange("Europe/Berlin"));
    await act(async () => r.update(toolsPanel("second-device")));
    expect(zoneSelect(r).props.value).toBe("Europe/Paris");

    await act(async () => finishFirst());
    await act(async () => {});
    // The queued pick still goes to the device it was made on, but not into this panel.
    expect(writes).toEqual([
      { device: "first-device", value: "Asia/Tokyo" },
      { device: "first-device", value: "Europe/Berlin" },
    ]);
    expect(zoneSelect(r).props.value).toBe("Europe/Paris");
    expect(zoneSelect(r).props.disabled).toBe(false);
  });

  test("a zone write waits as long as the server's longest zone write", async () => {
    const deadlines: Record<string, number> = {};
    let lastDeadline = 0;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      lastDeadline = ms;
      return realTimeout(ms);
    });
    try {
      mockUi(async (payload) => {
        if (!("option" in payload)) return STATUS;
        deadlines[String(payload.option)] = lastDeadline;
        return {};
      });
      const r = await mount();
      await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
      const motion = r.root.find(
        (node) => node.type === SettingSwitch && node.props.label === "Reduce Motion",
      );
      await act(async () => void motion.props.onChange(true));
      // The server waits up to 30 s for the zone lock, then writes.
      expect(deadlines).toEqual({
        "time-zone": TIME_ZONE_WRITE_TIMEOUT_MS,
        "reduce-motion": 15_000,
      });
    } finally {
      timeout.mockRestore();
    }
  });

  test("a failed zone write leaves another row's write in flight alone", async () => {
    let motion = "off";
    let failZone = () => {};
    let finishMotion = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "reduce-motion": motion };
      if (payload.option === "time-zone") {
        await new Promise<void>((resolve) => (failZone = resolve));
        throw new Error("The simulator was booted with TZ=UTC");
      }
      await new Promise<void>((resolve) => (finishMotion = resolve));
      motion = String(payload.value);
      return {};
    });
    const r = await mount();
    const motionSwitch = () =>
      r.root.find((node) => node.type === SettingSwitch && node.props.label === "Reduce Motion");

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    await act(async () => void motionSwitch().props.onChange(true));
    // Its read-back runs while the Reduce Motion write holds, so the server still reports off.
    await act(async () => failZone());
    await act(async () => {});
    expect(text(r)).toContain("booted with TZ=UTC");
    expect(zoneSelect(r).props.value).toBe("host");
    expect(motionSwitch().props.checked).toBe(true);

    await act(async () => finishMotion());
    expect(motionSwitch().props.checked).toBe(true);
  });

  test("switching away and back reads the zone again once a write in flight lands", async () => {
    unstub = stubOtherSidebarTools();
    let zone = "host";
    let finishFirst = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "time-zone": zone };
      if (payload.option !== "time-zone") return {};
      await new Promise<void>((resolve) => (finishFirst = resolve));
      zone = String(payload.value);
      return {};
    });
    await act(async () => {
      renderer = create(toolsPanel("first-device"));
    });
    const r = renderer!;

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    await act(async () => r.update(toolsPanel("second-device")));
    await act(async () => r.update(toolsPanel("first-device")));
    expect(zoneSelect(r).props.value).toBe("host");

    await act(async () => finishFirst());
    await act(async () => {});
    expect(zoneSelect(r).props.value).toBe("Asia/Tokyo");
  });

  test("switching away and back reads the clock again once a zone write lands", async () => {
    unstub = stubOtherSidebarTools();
    let zone = "host";
    // A set clock keeps its instant, so its wall time moves with the zone.
    let clock = "2035-06-01T09:30:00-07:00";
    let finishFirst = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "time-zone": zone, clock };
      if (payload.option !== "time-zone") return {};
      await new Promise<void>((resolve) => (finishFirst = resolve));
      zone = String(payload.value);
      clock = "2035-06-02T01:30:00+09:00";
      return {};
    });
    await act(async () => {
      renderer = create(toolsPanel("first-device"));
    });
    const r = renderer!;
    const clockControl = () => r.root.find((node) => node.type === ClockControl);

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    await act(async () => r.update(toolsPanel("second-device")));
    await act(async () => r.update(toolsPanel("first-device")));
    expect(clockControl().props.value).toBe("2035-06-01T09:30:00-07:00");

    await act(async () => finishFirst());
    await act(async () => {});
    expect(zoneSelect(r).props.value).toBe("Asia/Tokyo");
    expect(clockControl().props.value).toBe("2035-06-02T01:30:00+09:00");
  });

  test("a pick after switching away and back queues behind the one in flight", async () => {
    unstub = stubOtherSidebarTools();
    const writes: string[] = [];
    let zone = "host";
    let finishFirst = () => {};
    mockUi(async (payload) => {
      if (!("option" in payload)) return { ...STATUS, "time-zone": zone };
      if (payload.option !== "time-zone") return {};
      writes.push(String(payload.value));
      if (writes.length === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
      zone = String(payload.value);
      return {};
    });
    await act(async () => {
      renderer = create(toolsPanel("first-device"));
    });
    const r = renderer!;

    await act(async () => void zoneSelect(r).props.onChange("Asia/Tokyo"));
    await act(async () => r.update(toolsPanel("second-device")));
    await act(async () => r.update(toolsPanel("first-device")));
    await act(async () => void zoneSelect(r).props.onChange("Europe/Berlin"));
    expect(writes).toEqual(["Asia/Tokyo"]);

    await act(async () => finishFirst());
    await act(async () => {});
    expect(writes).toEqual(["Asia/Tokyo", "Europe/Berlin"]);
    expect(zoneSelect(r).props.value).toBe("Europe/Berlin");
  });

  test("a collapsed Simulator section stays collapsed on the next device", async () => {
    unstub = stubOtherSidebarTools();
    mockUi(async (payload) => ("option" in payload ? {} : STATUS));
    await act(async () => {
      renderer = create(toolsPanel("first-device"));
    });
    const r = renderer!;
    const section = () => r.root.find((node) => node.type === CollapsibleSection);

    await act(async () => section().props.onOpenChange(false));
    await act(async () => r.update(toolsPanel("second-device")));
    expect(section().props.open).toBe(false);
  });
});
