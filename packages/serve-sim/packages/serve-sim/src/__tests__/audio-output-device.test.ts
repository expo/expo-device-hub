import { describe, expect, test } from "bun:test";
import { homedir } from "os";

import type { AudioOutputConfig } from "../audio-output/config";
import { DeviceAudioOutput, type AudioCaptureTarget } from "../audio-output/device-audio";
import type { AudioTapProcessOptions } from "../audio-output/helper";

class FakeTarget implements AudioCaptureTarget {
  enabled: boolean[] = [];
  pushed = 0;
  onPeers?: (count: number) => void;
  unsubscribed = false;

  setAudioOutputEnabled(enabled: boolean): void {
    this.enabled.push(enabled);
  }

  pushAudio(): boolean {
    this.pushed += 1;
    return true;
  }

  constructor(private readonly unsubscribeDelayMs = 0) {}

  async subscribeAudioPeers(onChange: (count: number) => void): Promise<() => Promise<void>> {
    this.onPeers = onChange;
    return async () => {
      if (this.unsubscribeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, this.unsubscribeDelayMs));
      }
      this.unsubscribed = true;
    };
  }

  peers(count: number): void {
    this.onPeers!(count);
  }
}

class FakeProcess {
  started = false;
  stopped = false;
  droppedChunks = 0;
  /** Set to hold stop() open until the test releases it. */
  stopGate?: Promise<void>;
  constructor(readonly options: AudioTapProcessOptions) {}
  start(): void {
    this.started = true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopGate;
  }
}

class FailingTarget extends FakeTarget {
  override async subscribeAudioPeers(): Promise<() => Promise<void>> {
    throw new Error("no native capture");
  }
}

const enabled: AudioOutputConfig = { enabled: true, helperPath: "/h" };

function setup(config: AudioOutputConfig = enabled) {
  let now = 1_000;
  const processes: FakeProcess[] = [];
  const timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
  const logs: string[] = [];
  const audio = new DeviceAudioOutput("UDID", config, {
    now: () => now,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    createProcess: (options) => {
      const process = new FakeProcess(options);
      processes.push(process);
      return process;
    },
    log: (message) => logs.push(message),
  });
  return {
    audio,
    processes,
    timers,
    logs,
    advance: (ms: number) => (now += ms),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const chunk = Buffer.alloc(3_840);

describe("DeviceAudioOutput", () => {
  test("starts the helper for the first audio peer and stops it after the last", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    const panel = new FakeTarget();
    audio.attach(main);
    audio.attach(panel);
    expect(main.enabled).toEqual([true]);
    expect(processes).toHaveLength(0);

    main.peers(1);
    expect(processes).toHaveLength(1);
    expect(processes[0]!.started).toBe(true);
    expect(processes[0]!.options.args).toEqual(["--udid", "UDID"]);
    expect(audio.status()).toMatchObject({ state: "starting", peers: 1 });

    // A second peer, on another capture of the same device, shares the helper.
    panel.peers(1);
    main.peers(2);
    expect(processes).toHaveLength(1);
    expect(audio.status().peers).toBe(3);

    main.peers(0);
    expect(processes[0]!.stopped).toBe(false);
    panel.peers(0);
    expect(processes[0]!.stopped).toBe(true);
    await flush();
    expect(audio.status()).toMatchObject({ state: "idle", peers: 0 });
  });

  test("a connected peer keeps capture running until it closes, whether or not it listens", () => {
    // Muting happens in the browser. The server counts every connected peer that accepted audio.
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onChunks([chunk]);
    expect(main.pushed).toBe(1);
    expect(processes[0]!.stopped).toBe(false);
  });

  test("feeds only captures that have audio peers", () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    const panel = new FakeTarget();
    audio.attach(main);
    audio.attach(panel);
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "ready" });
    processes[0]!.options.onEvent?.({ event: "processes", names: ["App"] });
    processes[0]!.options.onChunks([chunk, chunk]);
    expect([main.pushed, panel.pushed]).toEqual([2, 0]);
    expect(audio.status()).toMatchObject({ state: "running", processes: ["App"] });
  });

  test("restarts when a peer arrives while the previous helper is stopping", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    main.peers(0);
    main.peers(1);
    expect(processes).toHaveLength(1);
    await flush();
    expect(processes).toHaveLength(2);
    expect(processes[1]!.started).toBe(true);
  });

  test("a helper failure turns audio off for new offers, keeps the targets, and retries later", async () => {
    const { audio, processes, timers, logs, advance } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onExit({
      failure: { code: "permission-required", message: "approve it" },
      exitCode: 3,
      signal: null,
    });
    expect(main.enabled).toEqual([true, false]);
    expect(audio.status()).toMatchObject({
      state: "unavailable",
      reason: "permission-required",
      message: "approve it",
      retryAt: 31_000,
    });
    expect(logs.join("\n")).toContain("Audio output unavailable for UDID: permission-required");
    expect(timers.map((timer) => timer.ms)).toEqual([30_000]);

    // Peers come and go during the wait: no restart before the timer.
    main.peers(0);
    main.peers(1);
    expect(processes).toHaveLength(1);

    advance(30_000);
    timers[0]!.callback();
    expect(main.enabled).toEqual([true, false, true]);
    expect(processes).toHaveLength(2);

    // A second failure in a row waits twice as long.
    processes[1]!.options.onExit({
      failure: { code: "tap-failed", message: "" },
      exitCode: 5,
      signal: null,
    });
    expect(timers.map((timer) => timer.ms)).toEqual([30_000, 60_000]);
  });

  test("a long healthy run resets the wait", () => {
    const { audio, processes, timers, advance } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    const fail = (index: number) =>
      processes[index]!.options.onExit({
        failure: { code: "exited", message: "" },
        exitCode: 1,
        signal: null,
      });
    fail(0);
    advance(30_000);
    timers[0]!.callback();
    processes[1]!.options.onEvent?.({ event: "ready" });
    advance(120_000);
    fail(1);
    expect(timers.map((timer) => timer.ms)).toEqual([30_000, 30_000]);
  });

  test("a long run that never became ready does not reset the wait", () => {
    const { audio, processes, timers, advance } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    const fail = (index: number) =>
      processes[index]!.options.onExit({
        failure: { code: "exited", message: "" },
        exitCode: 1,
        signal: null,
      });
    fail(0);
    advance(30_000);
    timers[0]!.callback();
    // The second helper hangs before it sends audio, then fails.
    advance(120_000);
    fail(1);
    expect(timers.map((timer) => timer.ms)).toEqual([30_000, 60_000]);
  });

  test("a capture whose push throws does not stop audio for the others", () => {
    const { audio, processes } = setup();
    const broken = new FakeTarget();
    const main = new FakeTarget();
    broken.pushAudio = () => {
      throw new Error("capture released");
    };
    audio.attach(broken);
    audio.attach(main);
    broken.peers(1);
    main.peers(1);
    expect(() => processes[0]!.options.onChunks([chunk, chunk])).not.toThrow();
    expect(main.pushed).toBe(2);
  });

  test("a stop that serve-sim asked for is not a failure", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    main.peers(0);
    // The exit of a stopped helper arrives after serve-sim let it go.
    processes[0]!.options.onExit({ failure: null, exitCode: 0, signal: null });
    await flush();
    expect(audio.status()).toMatchObject({ state: "idle" });
  });

  test("a helper that exits by itself without a failure still waits before a restart", () => {
    const { audio, processes, timers } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onExit({ failure: null, exitCode: 0, signal: null });
    expect(processes).toHaveLength(1);
    expect(audio.status()).toMatchObject({ state: "unavailable", reason: "exited" });
    expect(timers.map((timer) => timer.ms)).toEqual([30_000]);
  });

  test("a host format change restarts the helper at once, but only once before a healthy run", async () => {
    const { audio, processes, timers } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    // The helper contract: exit 5 with this message is safe to restart.
    const formatChanged = {
      code: "tap-failed" as const,
      message: "the tap's format changed from 48000.0 Hz to 44100.0 Hz, 32-bit",
    };
    processes[0]!.options.onExit({ failure: formatChanged, exitCode: 5, signal: null });
    expect(processes).toHaveLength(2);
    expect(main.enabled).toEqual([true]);
    expect(timers).toEqual([]);
    expect(audio.status().state).toBe("starting");
    // A second change before a healthy run uses the normal backoff.
    processes[1]!.options.onExit({ failure: formatChanged, exitCode: 5, signal: null });
    expect(processes).toHaveLength(2);
    expect(audio.status()).toMatchObject({ state: "unavailable", reason: "tap-failed" });
    expect(timers.map((timer) => timer.ms)).toEqual([30_000]);
  });

  test("a format change event restarts only after the old helper stopped", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    let release = () => {};
    processes[0]!.stopGate = new Promise<void>((resolve) => (release = resolve));
    processes[0]!.options.onEvent?.({
      event: "error",
      code: "tap-failed",
      message: "the tap's format changed from 48000.0 Hz to 44100.0 Hz, 32-bit",
    });
    expect(processes[0]!.stopped).toBe(true);
    expect(processes).toHaveLength(1);
    release();
    await flush();
    expect(processes).toHaveLength(2);
    expect(audio.status().state).toBe("starting");
  });

  test("leaves the capture alone when audio output is off", () => {
    const { audio, processes } = setup({ enabled: false, reason: "disabled" });
    const main = new FakeTarget();
    audio.attach(main);
    // The native publisher starts with audio off, so it answers audio m-lines inactive.
    expect(main.enabled).toEqual([]);
    expect(main.onPeers).toBeUndefined();
    expect(processes).toHaveLength(0);
    expect(audio.status()).toMatchObject({ state: "off", reason: "disabled", peers: 0 });
  });

  test("close stops the helper, unsubscribes, and ignores later peers", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    await audio.close();
    expect(processes[0]!.stopped).toBe(true);
    expect(main.unsubscribed).toBe(true);
    main.peers(1);
    audio.attach(new FakeTarget());
    expect(processes).toHaveLength(1);
  });

  test("detaching a capture drops its peers", async () => {
    const { audio, processes } = setup();
    const panel = new FakeTarget();
    audio.attach(panel);
    panel.peers(1);
    audio.detach(panel);
    expect(processes[0]!.stopped).toBe(true);
    await flush();
    expect(panel.unsubscribed).toBe(true);
    expect(audio.status().peers).toBe(0);
  });

  test("counts dropped chunks across helper runs", async () => {
    const { audio, processes, timers } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.droppedChunks = 3;
    expect(audio.status().droppedChunks).toBe(3);
    processes[0]!.options.onExit({
      failure: { code: "exited", message: "" },
      exitCode: 1,
      signal: null,
    });
    expect(audio.status().droppedChunks).toBe(3);
    timers[0]!.callback();
    processes[1]!.droppedChunks = 2;
    expect(audio.status().droppedChunks).toBe(5);
    main.peers(0);
    await flush();
    expect(audio.status().droppedChunks).toBe(5);
  });

  test("forgets the helper's process list when the helper stops", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "processes", names: ["App"] });
    main.peers(0);
    await flush();
    expect(audio.status()).not.toHaveProperty("processes");
  });

  test("an error event makes audio unavailable without waiting for the exit", async () => {
    const { audio, processes, timers } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "error", code: "permission-required", message: "m" });
    expect(audio.status()).toMatchObject({ state: "unavailable", reason: "permission-required" });
    expect(main.enabled).toEqual([true, false]);
    expect(processes[0]!.stopped).toBe(true);
    // The exit that follows is the same failure, not a second one.
    processes[0]!.options.onExit({
      failure: { code: "permission-required", message: "m" },
      exitCode: 3,
      signal: null,
    });
    await flush();
    expect(timers.map((timer) => timer.ms)).toEqual([30_000]);
    expect(audio.status()).toMatchObject({ state: "unavailable" });
  });

  test("an error event with an unknown code waits for the exit", () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "error", code: "later-code", message: "m" });
    expect(audio.status().state).toBe("starting");
    expect(processes[0]!.stopped).toBe(false);
  });

  test("explains an invalid config", () => {
    const { audio, logs } = setup({
      enabled: false,
      reason: "invalid-config",
      detail: "SERVE_SIM_AUDIO_TAP_BIN must be absolute",
    });
    expect(audio.status()).toMatchObject({
      state: "off",
      reason: "invalid-config",
      message: "SERVE_SIM_AUDIO_TAP_BIN must be absolute",
    });
    expect(logs).toEqual([
      "[serve-sim] Audio output is off for UDID: SERVE_SIM_AUDIO_TAP_BIN must be absolute",
    ]);
  });

  test("explains an invalid config once per process, not for each session", () => {
    const config: AudioOutputConfig = {
      enabled: false,
      reason: "invalid-config",
      detail: "SERVE_SIM_AUDIO_TAP_FREQUENCY must be 1 to 20000",
    };
    // A screenshot makes a short session each time; the log must not repeat.
    expect(setup(config).logs).toHaveLength(1);
    expect(setup(config).logs).toEqual([]);
  });

  test("close waits for every capture to unsubscribe", async () => {
    const { audio } = setup();
    const main = new FakeTarget(50);
    audio.attach(main);
    await flush();
    await audio.close();
    expect(main.unsubscribed).toBe(true);
  });

  test("the status hides host paths that the log keeps", () => {
    const { audio, processes, logs } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    const path = `${homedir()}/bin/serve-sim-audio-tap`;
    processes[0]!.options.onExit({
      failure: { code: "permission-required", message: `allow ${path}` },
      exitCode: 3,
      signal: null,
    });
    expect(audio.status().message).toBe("allow ~/bin/serve-sim-audio-tap");
    expect(logs.join("\n")).toContain(path);
  });

  test("a reboot stops the helper without a failure and starts a new one after", async () => {
    const { audio, processes, timers, logs } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    await audio.suspend();
    expect(processes[0]!.stopped).toBe(true);
    // The old helper reports its own exit after the stop.
    processes[0]!.options.onExit({ failure: null, exitCode: 0, signal: null });
    main.peers(2);
    await flush();
    expect(processes).toHaveLength(1);
    expect(audio.status()).toMatchObject({ state: "idle", peers: 2 });
    audio.resume();
    expect(processes).toHaveLength(2);
    expect(processes[1]!.started).toBe(true);
    expect(timers).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("close waits for a helper that an error event stopped", async () => {
    const { audio, processes } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    let release!: () => void;
    processes[0]!.stopGate = new Promise((resolve) => (release = resolve));
    processes[0]!.options.onEvent?.({ event: "error", code: "tap-failed", message: "" });
    let closed = false;
    const closing = audio.close().then(() => (closed = true));
    await flush();
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
  });

  test("a capture whose peer watch fails stays out of audio", async () => {
    const { audio, logs } = setup();
    const main = new FailingTarget();
    audio.attach(main);
    await flush();
    expect(main.enabled).toEqual([true, false]);
    expect(audio.status().peers).toBe(0);
    expect(logs.join("\n")).toContain("audio peer watch failed");
  });

  test("a usage error does not retry", () => {
    const { audio, processes, timers, logs } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onExit({
      failure: { code: "usage", message: "--frequency" },
      exitCode: 2,
      signal: null,
    });
    expect(audio.status()).toMatchObject({ state: "unavailable", reason: "usage" });
    expect(audio.status()).not.toHaveProperty("retryAt");
    expect(timers).toEqual([]);
    expect(logs.join("\n")).toContain("Not retrying");
    main.peers(0);
    main.peers(1);
    expect(processes).toHaveLength(1);
  });

  test("a usage error event stops at once and does not retry", () => {
    const { audio, processes, timers } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "error", code: "usage", message: "--frequency" });
    expect(audio.status()).toMatchObject({ state: "unavailable", reason: "usage" });
    expect(processes[0]!.stopped).toBe(true);
    expect(timers).toEqual([]);
  });

  test("a peer watch failure survives a capture that is already gone", async () => {
    const { audio } = setup();
    const main = new FailingTarget();
    main.setAudioOutputEnabled = (enabled: boolean) => {
      main.enabled.push(enabled);
      if (!enabled) throw new Error("capture released");
    };
    audio.attach(main);
    await flush();
    expect(main.enabled).toEqual([true, false]);
    expect(audio.status().peers).toBe(0);
  });

  test("close waits for a capture that was detached just before", async () => {
    const { audio } = setup();
    const panel = new FakeTarget(50);
    audio.attach(panel);
    await flush();
    void audio.detach(panel);
    await audio.close();
    expect(panel.unsubscribed).toBe(true);
  });

  test("a long healthy run that serve-sim stopped resets the wait", async () => {
    const { audio, processes, timers, advance } = setup();
    const main = new FakeTarget();
    audio.attach(main);
    main.peers(1);
    const fail = (index: number) =>
      processes[index]!.options.onExit({
        failure: { code: "exited", message: "" },
        exitCode: 1,
        signal: null,
      });
    fail(0);
    advance(30_000);
    timers[0]!.callback();
    processes[1]!.options.onChunks([chunk]);
    // The second run streams for 10 minutes, then the last viewer leaves.
    advance(600_000);
    main.peers(0);
    await flush();
    main.peers(1);
    expect(processes).toHaveLength(3);
    fail(2);
    expect(timers.map((timer) => timer.ms)).toEqual([30_000, 30_000]);
  });

  test("a capture that throws does not stop the failure handling for the others", async () => {
    const { audio, processes, timers } = setup();
    const broken = new FakeTarget();
    const main = new FakeTarget();
    audio.attach(broken);
    audio.attach(main);
    broken.setAudioOutputEnabled = (enabled: boolean) => {
      broken.enabled.push(enabled);
      throw new Error("capture released");
    };
    main.peers(1);
    processes[0]!.options.onEvent?.({ event: "error", code: "tap-failed", message: "" });
    expect(main.enabled).toEqual([true, false]);
    expect(processes[0]!.stopped).toBe(true);
    expect(timers.map((timer) => timer.ms)).toEqual([30_000]);
    await flush();
    timers[0]!.callback();
    expect(main.enabled).toEqual([true, false, true]);
    expect(processes).toHaveLength(2);
  });

  test("a capture that cannot take audio settings stays out of audio and does not throw", async () => {
    const { audio, logs } = setup();
    const released = new FakeTarget();
    released.setAudioOutputEnabled = () => {
      throw new Error("capture released");
    };
    const sync = new FakeTarget();
    sync.subscribeAudioPeers = () => {
      throw new Error("no native method");
    };
    expect(() => audio.attach(released)).not.toThrow();
    expect(() => audio.attach(sync)).not.toThrow();
    await flush();
    expect(released.onPeers).toBeUndefined();
    expect(audio.status().peers).toBe(0);
    expect(logs.join("\n")).toContain("capture released");
    expect(logs.join("\n")).toContain("no native method");
  });
});
