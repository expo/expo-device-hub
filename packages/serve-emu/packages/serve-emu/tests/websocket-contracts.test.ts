import { describe, expect, test } from "bun:test";
import {
  isWsClientMessage,
  parseWsClientJson,
  parseWsClientMessage,
  parseWsMicClientJson,
  parseWsMicServerMessage,
  parseWsServerMessage,
  type WsServerMessage,
} from "../src/shared/websocket-contracts.ts";

function serverMessageName(message: WsServerMessage): string {
  if ("type" in message) return message.type;
  return message.ok ? "ack" : "failure";
}

describe("WebSocket contracts", () => {
  test("parses gesture metadata and reset requests", () => {
    expect(
      parseWsClientMessage({ type: "tap", x: 0.5, y: 0.25, ack: false, record: false }),
    ).toEqual({ type: "tap", x: 0.5, y: 0.25, ack: false, record: false });
    expect(parseWsClientMessage({ type: "reset-video", ack: false })).toEqual({
      type: "reset-video",
      ack: false,
    });
  });

  test("validates JSON and option types", () => {
    expect(parseWsClientJson('{"type":"home"}')).toEqual({ type: "home" });
    expect(() => parseWsClientJson("{")).toThrow("valid JSON");
    expect(() => parseWsClientMessage({ type: "home", ack: "no" })).toThrow(
      "ack must be a boolean",
    );
    expect(isWsClientMessage({ type: "tap", x: 2, y: 0 })).toBe(false);
  });

  test("parses every server text envelope", () => {
    const messages = [
      parseWsServerMessage({ ok: true }),
      parseWsServerMessage({ ok: false, error: "bad gesture" }),
      parseWsServerMessage({ type: "video-session", size: { width: 1080, height: 2400 } }),
    ];
    expect(messages.map(serverMessageName)).toEqual(["ack", "failure", "video-session"]);
    expect(() =>
      parseWsServerMessage({ type: "video-session", size: { width: 0, height: 2400 } }),
    ).toThrow("positive finite");
  });
});

describe("microphone WebSocket contracts", () => {
  test("parses the stop message and rejects anything else", () => {
    expect(parseWsMicClientJson('{"type":"stop"}')).toEqual({ type: "stop" });
    expect(() => parseWsMicClientJson("{")).toThrow("valid JSON");
    expect(() => parseWsMicClientJson('{"type":"play"}')).toThrow('must be "stop"');
    expect(() => parseWsMicClientJson("[]")).toThrow("must be an object");
  });

  test("parses every server text envelope", () => {
    const microphone = {
      serial: "emulator-5554",
      supported: true,
      stream: "waiting",
      source: { kind: "stream", label: "tab", sampleRate: 48_000, bufferedMs: 0, droppedMs: 0 },
      lastError: null,
    };
    expect(parseWsMicServerMessage({ type: "mic-status", microphone })).toEqual({
      type: "mic-status",
      microphone,
    } as never);
    for (const reason of ["replaced", "stopped", "shutdown"]) {
      expect(parseWsMicServerMessage({ type: "mic-stopped", reason })).toEqual({
        type: "mic-stopped",
        reason,
      } as never);
    }
    expect(parseWsMicServerMessage({ type: "error", error: "bad frame" })).toEqual({
      type: "error",
      error: "bad frame",
    });
    expect(() => parseWsMicServerMessage({ type: "mic-stopped", reason: "gone" })).toThrow(
      "stop reason",
    );
    expect(() => parseWsMicServerMessage({ type: "mic-status", microphone: {} })).toThrow();
    expect(() => parseWsMicServerMessage({ type: "error" })).toThrow("unsupported");
  });
});
