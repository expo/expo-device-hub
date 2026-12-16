import { describe, expect, test } from "bun:test";

import {
  androidMicrophoneAudioPath,
  androidMicrophoneErrorMessage,
  androidMicrophoneLoopPath,
  androidMicrophoneReplayPath,
  androidMicrophoneWsUrlFor,
  applyMicrophoneRead,
  encodeBrowserMicPcmFrame,
  NO_ANDROID_MICROPHONE,
  parseAndroidMicrophoneStatus,
  parseAndroidMicrophoneWsMessage,
  type AndroidMicrophoneRead,
} from "../android-microphone";
import { type DeviceMicrophoneSource } from "../types";

const silence = {
  serial: "emulator-5554",
  supported: true,
  stream: "idle",
  source: { kind: "silence" },
  lastError: null,
};

describe("Android microphone status contract", () => {
  test("normalizes a silent microphone and drops the serial", () => {
    expect(parseAndroidMicrophoneStatus({ ok: true, microphone: silence })).toEqual({
      supported: true,
      status: { supported: true, stream: "idle", source: { kind: "silence" }, lastError: null },
    });
  });

  test("normalizes an audio file source", () => {
    const source: DeviceMicrophoneSource = {
      kind: "audio",
      label: "hello.wav",
      loop: false,
      positionMs: 1200,
      durationMs: 4000,
      finished: false,
    };
    const parsed = parseAndroidMicrophoneStatus({
      ok: true,
      microphone: { ...silence, stream: "streaming", source, lastError: "call failed once" },
    });
    expect(parsed?.status).toEqual({
      supported: true,
      stream: "streaming",
      source,
      lastError: "call failed once",
    });
  });

  test("normalizes a live stream source", () => {
    const source: DeviceMicrophoneSource = {
      kind: "stream",
      label: "browser",
      sampleRate: 48_000,
      bufferedMs: 40,
      droppedMs: 0,
    };
    const parsed = parseAndroidMicrophoneStatus({
      ok: true,
      microphone: { ...silence, stream: "waiting", source },
    });
    expect(parsed?.status.source).toEqual(source);
    expect(parsed?.status.stream).toBe("waiting");
  });

  test("keeps a paused call", () => {
    const parsed = parseAndroidMicrophoneStatus({
      ok: true,
      microphone: { ...silence, stream: "paused" },
    });
    expect(parsed?.status.stream).toBe("paused");
  });

  test("reports a physical device as unsupported", () => {
    const parsed = parseAndroidMicrophoneStatus({
      ok: true,
      microphone: { ...silence, supported: false },
    });
    expect(parsed?.supported).toBe(false);
    expect(parsed?.status.supported).toBe(false);
  });

  test("rejects malformed payloads", () => {
    const reject = (payload: unknown) => expect(parseAndroidMicrophoneStatus(payload)).toBeNull();
    reject(null);
    reject("microphone");
    reject({ microphone: silence });
    reject({ ok: false, microphone: silence });
    reject({ ok: true });
    reject({ ok: true, microphone: [] });
    reject({ ok: true, microphone: { ...silence, supported: "yes" } });
    reject({ ok: true, microphone: { ...silence, stream: "recording" } });
    reject({ ok: true, microphone: { ...silence, source: null } });
    reject({ ok: true, microphone: { ...silence, source: { kind: "host" } } });
    reject({
      ok: true,
      microphone: { ...silence, source: { kind: "audio", label: "a", loop: false } },
    });
    reject({
      ok: true,
      microphone: {
        ...silence,
        source: {
          kind: "audio",
          label: "a",
          loop: "no",
          positionMs: 0,
          durationMs: 1,
          finished: false,
        },
      },
    });
    reject({
      ok: true,
      microphone: {
        ...silence,
        source: { kind: "stream", label: "a", sampleRate: Number.NaN, bufferedMs: 0, droppedMs: 0 },
      },
    });
  });

  test("reads a missing or malformed lastError as none", () => {
    const { lastError: _dropped, ...withoutError } = silence;
    expect(
      parseAndroidMicrophoneStatus({ ok: true, microphone: withoutError })?.status.lastError,
    ).toBeNull();
    expect(
      parseAndroidMicrophoneStatus({ ok: true, microphone: { ...silence, lastError: 500 } })?.status
        .lastError,
    ).toBeNull();
  });
});

describe("Android microphone socket messages", () => {
  test("parses a status message and preserves the acknowledged serial", () => {
    expect(
      parseAndroidMicrophoneWsMessage(JSON.stringify({ type: "mic-status", microphone: silence })),
    ).toEqual({
      type: "mic-status",
      serial: "emulator-5554",
      microphone: {
        supported: true,
        status: { supported: true, stream: "idle", source: { kind: "silence" }, lastError: null },
      },
    });
  });

  test("parses a status message with a missing or blank serial as null", () => {
    const { serial: _dropped, ...withoutSerial } = silence;
    expect(
      parseAndroidMicrophoneWsMessage(
        JSON.stringify({ type: "mic-status", microphone: withoutSerial }),
      ),
    ).toEqual({
      type: "mic-status",
      serial: null,
      microphone: {
        supported: true,
        status: { supported: true, stream: "idle", source: { kind: "silence" }, lastError: null },
      },
    });
    expect(
      parseAndroidMicrophoneWsMessage(
        JSON.stringify({ type: "mic-status", microphone: { ...silence, serial: "   " } }),
      ),
    ).toMatchObject({ type: "mic-status", serial: null });
    expect(
      parseAndroidMicrophoneWsMessage(
        JSON.stringify({ type: "mic-status", microphone: { ...silence, serial: 5554 } }),
      ),
    ).toMatchObject({ type: "mic-status", serial: null });
  });

  test("parses each stop reason", () => {
    for (const reason of ["replaced", "stopped", "shutdown"] as const) {
      expect(
        parseAndroidMicrophoneWsMessage(JSON.stringify({ type: "mic-stopped", reason })),
      ).toEqual({ type: "mic-stopped", reason });
    }
  });

  test("parses an error message", () => {
    expect(
      parseAndroidMicrophoneWsMessage(JSON.stringify({ type: "error", error: "bad frame" })),
    ).toEqual({ type: "error", error: "bad frame" });
  });

  test("rejects messages that it does not know", () => {
    const reject = (raw: unknown) => expect(parseAndroidMicrophoneWsMessage(raw)).toBeNull();
    reject("not json");
    reject("null");
    reject("[]");
    reject(new ArrayBuffer(4));
    reject(undefined);
    reject(JSON.stringify({ type: "mic-status", microphone: { supported: true } }));
    reject(JSON.stringify({ type: "mic-stopped", reason: "crashed" }));
    reject(JSON.stringify({ type: "error", error: 500 }));
    reject(JSON.stringify({ type: "frame" }));
  });
});

describe("Android microphone errors", () => {
  test("prefers the backend's message", () => {
    expect(androidMicrophoneErrorMessage(409, { ok: false, error: "no audio clip loaded" })).toBe(
      "no audio clip loaded",
    );
  });

  test("falls back to the HTTP status", () => {
    expect(androidMicrophoneErrorMessage(500, null)).toBe("Microphone update failed (500)");
    expect(androidMicrophoneErrorMessage(413, { error: 413 })).toBe(
      "Microphone update failed (413)",
    );
  });
});

describe("Android microphone paths", () => {
  test("an upload plays once unless it asks for a loop", () => {
    expect(androidMicrophoneAudioPath()).toBe("/api/microphone/audio?loop=false");
    expect(androidMicrophoneAudioPath({})).toBe("/api/microphone/audio?loop=false");
    expect(androidMicrophoneAudioPath({ loop: false })).toBe("/api/microphone/audio?loop=false");
    expect(androidMicrophoneAudioPath({ loop: true })).toBe("/api/microphone/audio?loop=true");
  });

  test("an upload carries an encoded label", () => {
    expect(androidMicrophoneAudioPath({ label: "my clip & more.wav" })).toBe(
      "/api/microphone/audio?loop=false&label=my+clip+%26+more.wav",
    );
    expect(androidMicrophoneAudioPath({ loop: true, label: "   " })).toBe(
      "/api/microphone/audio?loop=true",
    );
  });

  test("a label longer than the backend's limit is cut", () => {
    const path = androidMicrophoneAudioPath({ label: "x".repeat(300) });
    expect(new URLSearchParams(path.split("?")[1]).get("label")).toBe("x".repeat(200));
  });

  test("a loop change names the flag", () => {
    expect(androidMicrophoneLoopPath(true)).toBe("/api/microphone/audio?loop=true");
    expect(androidMicrophoneLoopPath(false)).toBe("/api/microphone/audio?loop=false");
  });

  test("a replay keeps the loop flag unless it names one", () => {
    expect(androidMicrophoneReplayPath()).toBe("/api/microphone/replay");
    expect(androidMicrophoneReplayPath({})).toBe("/api/microphone/replay");
    expect(androidMicrophoneReplayPath({ loop: true })).toBe("/api/microphone/replay?loop=true");
    expect(androidMicrophoneReplayPath({ loop: false })).toBe("/api/microphone/replay?loop=false");
  });

  test("the socket URL keeps the base path and names the device", () => {
    expect(
      androidMicrophoneWsUrlFor("http://localhost:8081/_expo/plugins/serve-emu/", "emulator-5554"),
    ).toBe("ws://localhost:8081/_expo/plugins/serve-emu/ws/microphone?device=emulator-5554");
    expect(androidMicrophoneWsUrlFor("https://hub.example.test/vendor/serve-emu", null)).toBe(
      "wss://hub.example.test/vendor/serve-emu/ws/microphone",
    );
  });

  test("the socket URL carries the sample rate and the label", () => {
    expect(
      androidMicrophoneWsUrlFor("http://localhost:3300", "emulator-5554", {
        sampleRate: 48_000,
        label: "browser mic",
      }),
    ).toBe(
      "ws://localhost:3300/ws/microphone?device=emulator-5554&sampleRate=48000&label=browser+mic",
    );
  });
});

describe("browser microphone PCM frames", () => {
  test("a frame is the sample rate as a uint32 LE, then the PCM", () => {
    const frame = encodeBrowserMicPcmFrame(new Uint8Array([1, 2, 3, 4]), 48_000);
    expect([...frame]).toEqual([0x80, 0xbb, 0x00, 0x00, 1, 2, 3, 4]);
    expect(new DataView(frame.buffer).getUint32(0, true)).toBe(48_000);
  });

  test("a view with an offset sends only its own bytes", () => {
    const backing = new Uint8Array([9, 9, 9, 5, 6, 7, 8, 9]);
    const frame = encodeBrowserMicPcmFrame(backing.subarray(3, 7), 44_100);
    expect([...frame]).toEqual([0x44, 0xac, 0x00, 0x00, 5, 6, 7, 8]);
    expect(frame.byteOffset).toBe(0);
    expect(frame.buffer.byteLength).toBe(8);
  });

  test("an empty chunk is a header only", () => {
    expect(encodeBrowserMicPcmFrame(new Uint8Array(), 8_000).byteLength).toBe(4);
  });

  test("a rate that the backend refuses throws", () => {
    const pcm = new Uint8Array(2);
    expect(() => encodeBrowserMicPcmFrame(pcm, 7_999)).toThrow(RangeError);
    expect(() => encodeBrowserMicPcmFrame(pcm, 192_001)).toThrow(RangeError);
    expect(() => encodeBrowserMicPcmFrame(pcm, 44_100.5)).toThrow(RangeError);
    expect(() => encodeBrowserMicPcmFrame(pcm, Number.NaN)).toThrow(RangeError);
    expect(encodeBrowserMicPcmFrame(pcm, 8_000).byteLength).toBe(6);
    expect(encodeBrowserMicPcmFrame(pcm, 192_000).byteLength).toBe(6);
  });
});

describe("applying a microphone read", () => {
  const read: AndroidMicrophoneRead = {
    supported: true,
    status: { supported: true, stream: "idle", source: { kind: "silence" }, lastError: null },
  };
  const streaming: AndroidMicrophoneRead = {
    supported: true,
    status: {
      supported: true,
      stream: "streaming",
      source: {
        kind: "stream",
        label: "browser",
        sampleRate: 48_000,
        bufferedMs: 20,
        droppedMs: 0,
      },
      lastError: null,
    },
  };

  test("starts with no status and no support", () => {
    expect(NO_ANDROID_MICROPHONE).toEqual({ status: null, supported: false });
  });

  test("an accepted read replaces the state and keeps identity when unchanged", () => {
    const next = applyMicrophoneRead(NO_ANDROID_MICROPHONE, read, false);
    expect(next).toEqual({
      status: read.status,
      supported: true,
    });
    expect(applyMicrophoneRead(next, { supported: true, status: { ...read.status } }, false)).toBe(
      next,
    );
  });

  test("a failed read keeps the last good state", () => {
    const held = applyMicrophoneRead(NO_ANDROID_MICROPHONE, streaming, false);
    expect(applyMicrophoneRead(held, null, false)).toBe(held);
  });

  test("a stale read never replaces a newer write", () => {
    const held = applyMicrophoneRead(NO_ANDROID_MICROPHONE, streaming, false);
    expect(applyMicrophoneRead(held, read, true)).toBe(held);
  });

  test("an accepted read can turn support off", () => {
    const held = applyMicrophoneRead(NO_ANDROID_MICROPHONE, read, false);
    const physical: AndroidMicrophoneRead = {
      supported: false,
      status: { ...read.status, supported: false },
    };
    expect(applyMicrophoneRead(held, physical, false).supported).toBe(false);
  });

  test("androidMicrophoneErrorMessage extracts both string and structured Hub error payloads", () => {
    expect(androidMicrophoneErrorMessage(400, { error: "bad wav" })).toBe("bad wav");
    expect(
      androidMicrophoneErrorMessage(401, {
        ok: false,
        error: { code: "unauthorized", message: "Session token required" },
      }),
    ).toBe("Session token required");
    expect(
      androidMicrophoneErrorMessage(403, {
        ok: false,
        error: { code: "forbidden", message: "Forbidden origin" },
      }),
    ).toBe("Forbidden origin");
    expect(androidMicrophoneErrorMessage(500, { ok: false, error: { code: "oops" } })).toBe(
      "Microphone update failed (500)",
    );
  });
});
