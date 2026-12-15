import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MicTool } from "../client/components/mic-tool";
import { MicInlineBanner, MicSourcePreview, MicStatusPill } from "../client/components/mic-tool-ui";
import { actionTimeoutMs } from "../host-actions-utils";
import {
  MIC_COMMAND_TIMEOUT_MS,
  MIC_LARGE_AUDIO_BYTES,
  MIC_LARGE_AUDIO_WARNING,
  MIC_POLL_INTERVAL_MS,
  type MicPillState,
  audioFileExtension,
  isAudioFile,
  isMicFileSourceKey,
  isOversizedMicAudio,
  micActionParams,
  micSourceKey,
  micStatusConnected,
  micStatusEnabled,
  micStatusLanded,
  micStatusSourceKey,
  nextMicPillState,
  requestMicStatus,
} from "../client/utils/mic";

const HOOK_ERROR =
  "Microphone HAL hooks could not bind all CoreAudio symbols on this simulator runtime.";
// What `GET /helper/<udid>/mic/status` returns at session start: the helper runs on silence.
const IDLE = {
  alive: true,
  source: "silence",
  playbackState: "idle" as const,
  connected: false,
  loop: false,
};
const PILL_STATES: MicPillState[] = ["ready", "armed", "active", "disconnected", "error"];

describe("requestMicStatus", () => {
  test("reads structured status directly from the configured endpoint", async () => {
    const request = async (input: string, init: RequestInit) => {
      expect(input).toBe("/helper/DEVICE-A/mic/status");
      expect(init.cache).toBe("no-store");
      return Response.json({ ...IDLE, hookHealth: { flags: 0 } });
    };
    expect(await requestMicStatus("/helper/DEVICE-A/mic/status", request)).toEqual({
      ...IDLE,
      hookHealth: { flags: 0 },
    });
  });

  test("returns null for failed or malformed responses", async () => {
    expect(
      await requestMicStatus("/status", async () => new Response("no", { status: 503 })),
    ).toBeNull();
    expect(
      await requestMicStatus("/status", async () => Response.json(["not", "an", "object"])),
    ).toBeNull();
    expect(
      await requestMicStatus("/status", async () => Response.json({ error: "unavailable" })),
    ).toBeNull();
    expect(
      await requestMicStatus("/status", async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
    expect(await requestMicStatus("/status", async () => Response.json({ alive: false }))).toEqual({
      alive: false,
    });
  });
});

describe("micStatusLanded", () => {
  test("lands only when the helper is gone or reports a recognized source", () => {
    expect(micStatusLanded(null)).toBe(false);
    expect(micStatusLanded({ alive: true, error: "helper timeout" })).toBe(false);
    expect(micStatusLanded({ alive: true, source: "host" })).toBe(false);
    expect(micStatusLanded({ alive: false })).toBe(true);
    expect(micStatusLanded(IDLE)).toBe(true);
    expect(micStatusLanded({ alive: true, source: "stream", connected: true })).toBe(true);
  });
});

describe("micStatusConnected", () => {
  test("only a live file or stream that is producing audio is connected", () => {
    expect(micStatusConnected(null)).toBe(false);
    expect(micStatusConnected({ alive: false, source: "file", connected: true })).toBe(false);
    expect(micStatusConnected(IDLE)).toBe(false);
    expect(micStatusConnected({ alive: true, source: "silence", connected: true })).toBe(false);
    expect(micStatusConnected({ alive: true, source: "none", connected: true })).toBe(false);
    expect(micStatusConnected({ alive: true, source: "file", connected: false })).toBe(false);
    expect(micStatusConnected({ alive: true, source: "stream", connected: false })).toBe(false);
    expect(micStatusConnected({ alive: true, source: "file" })).toBe(false);
    expect(micStatusConnected({ alive: true, source: "file", connected: true })).toBe(true);
    expect(micStatusConnected({ alive: true, source: "stream", connected: true })).toBe(true);
  });
});

describe("micStatusEnabled", () => {
  test("silence, a dead helper, and a finished file are not an enabled source", () => {
    expect(micStatusEnabled(null)).toBe(false);
    expect(micStatusEnabled({ alive: false })).toBe(false);
    expect(micStatusEnabled(IDLE)).toBe(false);
    expect(micStatusEnabled({ alive: true, source: "none", connected: false })).toBe(false);
    // A file that does not loop reached its end: Replay or Enable starts it again.
    expect(
      micStatusEnabled({ alive: true, source: "file", playbackState: "ended", connected: false }),
    ).toBe(false);
    expect(micStatusEnabled({ alive: true, source: "file", connected: false })).toBe(false);
  });

  test("an armed or playing file and a selected stream are enabled", () => {
    expect(
      micStatusEnabled({ alive: true, source: "file", playbackState: "armed", connected: false }),
    ).toBe(true);
    expect(
      micStatusEnabled({ alive: true, source: "file", playbackState: "playing", connected: true }),
    ).toBe(true);
    expect(micStatusEnabled({ alive: true, source: "file", connected: true })).toBe(true);
    expect(micStatusEnabled({ alive: true, source: "stream", connected: true })).toBe(true);
    // The stream is selected with no tab sending audio: Disable still applies.
    expect(micStatusEnabled({ alive: true, source: "stream", connected: false })).toBe(true);
  });
});

describe("nextMicPillState", () => {
  test("the session-start helper on silence is ready, never disconnected", () => {
    for (const current of PILL_STATES) expect(nextMicPillState(current, IDLE)).toBe("ready");
    expect(nextMicPillState("ready", { alive: true, source: "none", connected: false })).toBe(
      "ready",
    );
  });

  test("a hook failure is an error from every state and every source", () => {
    for (const current of PILL_STATES) {
      expect(nextMicPillState(current, { ...IDLE, hookHealthError: HOOK_ERROR })).toBe("error");
    }
    expect(
      nextMicPillState("active", {
        alive: true,
        source: "file",
        connected: true,
        hookHealthError: HOOK_ERROR,
      }),
    ).toBe("error");
    expect(nextMicPillState("ready", { ...IDLE, hookHealthError: "" })).toBe("ready");
  });

  test("a playing file or a stream with audio is active", () => {
    for (const current of PILL_STATES) {
      expect(nextMicPillState(current, { alive: true, source: "file", connected: true })).toBe(
        "active",
      );
      expect(nextMicPillState(current, { alive: true, source: "stream", connected: true })).toBe(
        "active",
      );
    }
  });

  test("an armed file is armed until recording starts, and an ended file is ready", () => {
    for (const current of PILL_STATES) {
      expect(
        nextMicPillState(current, {
          alive: true,
          source: "file",
          playbackState: "armed",
          connected: false,
        }),
      ).toBe("armed");
    }
    expect(
      nextMicPillState("active", {
        alive: true,
        source: "file",
        playbackState: "ended",
        connected: false,
      }),
    ).toBe("ready");
    expect(nextMicPillState("active", { alive: true, source: "file", connected: false })).toBe(
      "ready",
    );
  });

  test("a stream with no tab sending audio is disconnected, and stays so", () => {
    const reply = { alive: true, source: "stream", connected: false };
    const first = nextMicPillState("active", reply);
    expect(first).toBe("disconnected");
    expect(nextMicPillState(first, reply)).toBe("disconnected");
    expect(nextMicPillState("ready", reply)).toBe("disconnected");
  });

  test("an active or armed helper that dies is disconnected for one poll, then ready", () => {
    const first = nextMicPillState("active", { alive: false });
    expect(first).toBe("disconnected");
    expect(nextMicPillState(first, { alive: false })).toBe("ready");

    const fromArmed = nextMicPillState("armed", { alive: false });
    expect(fromArmed).toBe("disconnected");
    expect(nextMicPillState(fromArmed, { alive: false })).toBe("ready");
  });

  test("a dead helper is ready when nothing was active", () => {
    expect(nextMicPillState("ready", { alive: false })).toBe("ready");
    expect(nextMicPillState("error", { alive: false })).toBe("ready");
  });

  test("a live helper that did not answer keeps the current state", () => {
    for (const current of PILL_STATES) {
      expect(nextMicPillState(current, { alive: true, error: "helper timeout" })).toBe(current);
    }
  });
});

describe("micSourceKey", () => {
  test("a file is identified by its path and its loop setting", () => {
    expect(micSourceKey("file", "/tmp/a.wav", true)).not.toBe(
      micSourceKey("file", "/tmp/a.wav", false),
    );
    expect(micSourceKey("file", "/tmp/a.wav", true)).not.toBe(
      micSourceKey("file", "/tmp/b.wav", true),
    );
  });

  test("silence and the browser ignore a leftover path and the loop setting", () => {
    expect(micSourceKey("silence", "/tmp/a.wav", true)).toBe(micSourceKey("silence", "", false));
    expect(micSourceKey("browser", "/tmp/a.wav", true)).toBe(micSourceKey("browser", "", false));
    expect(micSourceKey("browser", "", false)).not.toBe(micSourceKey("silence", "", false));
  });

  test("only the key of a file is a file key", () => {
    expect(isMicFileSourceKey(micSourceKey("file", "/tmp/a.wav", false))).toBe(true);
    expect(isMicFileSourceKey(micSourceKey("file", "speech.wav", true))).toBe(true);
    expect(isMicFileSourceKey(micSourceKey("browser", "", false))).toBe(false);
    expect(isMicFileSourceKey(micSourceKey("silence", "", false))).toBe(false);
    expect(isMicFileSourceKey(null)).toBe(false);
  });
});

describe("micStatusSourceKey", () => {
  test("maps the helper's sources to the panel's", () => {
    expect(micStatusSourceKey(IDLE)).toBe(micSourceKey("silence", "", false));
    expect(micStatusSourceKey({ source: "none" })).toBe(micSourceKey("silence", "", false));
    expect(micStatusSourceKey({ source: "stream" })).toBe(micSourceKey("browser", "", false));
    expect(micStatusSourceKey({ source: "file", arg: "/tmp/a.wav", loop: true })).toBe(
      micSourceKey("file", "/tmp/a.wav", true),
    );
    expect(micStatusSourceKey({ source: "file", arg: "/tmp/a.wav" })).toBe(
      micSourceKey("file", "/tmp/a.wav", false),
    );
  });

  test("returns null for a source the panel cannot show", () => {
    expect(micStatusSourceKey({})).toBeNull();
    expect(micStatusSourceKey({ source: "host" })).toBeNull();
    expect(micStatusSourceKey({ source: "webcam" })).toBeNull();
  });
});

describe("micActionParams", () => {
  test("a file sends its path and a boolean loop", () => {
    expect(micActionParams("file", " /tmp/a.wav ", true)).toEqual({
      source: "file",
      target: "/tmp/a.wav",
      loop: true,
    });
    expect(micActionParams("file", "/tmp/a.wav", false)).toEqual({
      source: "file",
      target: "/tmp/a.wav",
      loop: false,
    });
  });

  test("silence and the browser stream send neither a path nor a loop", () => {
    expect(micActionParams("silence", "/tmp/a.wav", true)).toEqual({ source: "silence" });
    expect(micActionParams("browser", "/tmp/a.wav", true)).toEqual({ source: "stream" });
  });
});

describe("isAudioFile", () => {
  test("accepts any audio MIME type", () => {
    expect(isAudioFile({ type: "audio/wav", name: "x" })).toBe(true);
    expect(isAudioFile({ type: "audio/mpeg", name: "x" })).toBe(true);
  });

  test("falls back to the extension when the MIME type is missing or generic", () => {
    for (const ext of ["wav", "mp3", "m4a", "aac", "caf", "aiff", "aif", "flac", "opus", "mp4"]) {
      expect(isAudioFile({ type: "", name: `clip.${ext}` })).toBe(true);
    }
    expect(isAudioFile({ type: "application/octet-stream", name: "CLIP.WAV" })).toBe(true);
    expect(isAudioFile({ type: "video/mp4", name: "clip.mp4" })).toBe(true);
  });

  test("rejects other files and WebM/Matroska/Ogg containers that CoreAudio cannot decode", () => {
    expect(isAudioFile({ type: "audio/webm", name: "clip.webm" })).toBe(false);
    expect(isAudioFile({ type: "audio/webm;codecs=opus", name: "clip.webm" })).toBe(false);
    expect(isAudioFile({ type: "", name: "clip.webm" })).toBe(false);
    expect(isAudioFile({ type: "audio/x-matroska", name: "clip.mka" })).toBe(false);
    expect(isAudioFile({ type: "audio/x-matroska;codecs=opus", name: "clip.mka" })).toBe(false);
    expect(isAudioFile({ type: "audio/matroska", name: "clip.mka" })).toBe(false);
    expect(isAudioFile({ type: "", name: "clip.mka" })).toBe(false);
    expect(isAudioFile({ type: "audio/ogg", name: "clip.ogg" })).toBe(false);
    expect(isAudioFile({ type: "audio/ogg; codecs=vorbis", name: "clip.ogg" })).toBe(false);
    expect(isAudioFile({ type: "", name: "clip.ogg" })).toBe(false);
    expect(isAudioFile({ type: "image/png", name: "photo.png" })).toBe(false);
    expect(isAudioFile({ type: "", name: "notes.txt" })).toBe(false);
    expect(isAudioFile({ type: "", name: "wav" })).toBe(false);
    expect(isAudioFile({})).toBe(false);
  });
});

describe("audioFileExtension", () => {
  test("uses the file's own extension, lower-cased", () => {
    expect(audioFileExtension({ type: "audio/wav", name: "Speech.WAV" })).toBe("wav");
    expect(audioFileExtension({ type: "", name: "a.b.m4a" })).toBe("m4a");
  });

  test("a name with no usable extension is staged as wav, never as an image", () => {
    expect(audioFileExtension({ type: "audio/wav", name: "speech" })).toBe("wav");
    expect(audioFileExtension({ type: "audio/wav", name: "speech." })).toBe("wav");
    expect(audioFileExtension({ type: "audio/wav", name: "clip.we/ird" })).toBe("wav");
  });
});

describe("isOversizedMicAudio", () => {
  test("flags audio above 100 MB only", () => {
    expect(isOversizedMicAudio({ size: MIC_LARGE_AUDIO_BYTES + 1 })).toBe(true);
    expect(isOversizedMicAudio({ size: MIC_LARGE_AUDIO_BYTES })).toBe(false);
    expect(MIC_LARGE_AUDIO_BYTES).toBe(100 * 1024 * 1024);
    expect(MIC_LARGE_AUDIO_WARNING).toContain(">100 MB");
  });
});

describe("MIC_POLL_INTERVAL_MS", () => {
  test("matches the camera's 3 s poll", () => {
    expect(MIC_POLL_INTERVAL_MS).toBe(3000);
  });
});

describe("MIC_COMMAND_TIMEOUT_MS", () => {
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a command with no reply ends the socket
  test("is longer than this action and one action of another page, each at the server's limit", () => {
    const configured = process.env.SERVE_SIM_ACTION_TIMEOUT_MS;
    delete process.env.SERVE_SIM_ACTION_TIMEOUT_MS;
    try {
      // The server runs the mic actions of a device one at a time, and stops each at this limit.
      const serverLimit = actionTimeoutMs();
      expect(serverLimit).toBe(120_000);
      expect(MIC_COMMAND_TIMEOUT_MS).toBe(2 * serverLimit + 30_000);
    } finally {
      if (configured !== undefined) process.env.SERVE_SIM_ACTION_TIMEOUT_MS = configured;
    }
  });
});

describe("MicStatusPill — UI state matrix", () => {
  test("Ready renders its label with no dot", () => {
    const html = renderToStaticMarkup(<MicStatusPill state="ready" />);
    expect(html).toContain("Ready");
    expect(html).toContain('data-mic-pill-state="ready"');
    expect(html).not.toContain("rounded-full");
  });

  test("Armed renders a warning dot", () => {
    const html = renderToStaticMarkup(<MicStatusPill state="armed" />);
    expect(html).toContain("Armed");
    expect(html).toContain('data-mic-pill-state="armed"');
    expect(html).toContain("bg-warning");
  });

  test("Active renders a success dot", () => {
    const html = renderToStaticMarkup(<MicStatusPill state="active" />);
    expect(html).toContain("Active");
    expect(html).not.toContain("Ready");
    expect(html).toContain("bg-success-emerald");
  });

  test("Disconnected renders a danger dot", () => {
    const html = renderToStaticMarkup(<MicStatusPill state="disconnected" />);
    expect(html).toContain("Disconnected");
    expect(html).not.toContain("Active");
    expect(html).toContain("bg-danger-soft");
  });

  test("Error renders 'Error' with a danger dot", () => {
    const html = renderToStaticMarkup(<MicStatusPill state="error" />);
    expect(html).toContain("Error");
    expect(html).toContain('data-mic-pill-state="error"');
    expect(html).toContain("bg-danger-soft");
    expect(html).not.toContain("Disconnected");
  });
});

describe("MicSourcePreview — source states", () => {
  test("silence invites the user to pick audio", () => {
    const html = renderToStaticMarkup(
      <MicSourcePreview mode="silence" fileName={null} micName={null} />,
    );
    expect(html).toContain("Select or drop audio");
  });

  test("a file shows its name and an Audio badge", () => {
    const html = renderToStaticMarkup(
      <MicSourcePreview mode="file" fileName="speech.wav" micName={null} />,
    );
    expect(html).toContain("speech.wav");
    expect(html).toContain("Audio");
  });

  test("the browser source names the viewer's microphone", () => {
    const html = renderToStaticMarkup(
      <MicSourcePreview mode="browser" fileName={null} micName="Laptop microphone" />,
    );
    expect(html).toContain("Browser");
    expect(html).toContain("Laptop microphone");
  });

  test("an upload in progress says so", () => {
    const html = renderToStaticMarkup(
      <MicSourcePreview mode="uploading" fileName="speech.wav" micName={null} />,
    );
    expect(html).toContain("Uploading…");
    expect(html).not.toContain("speech.wav");
  });
});

describe("MicInlineBanner — error / warning UI", () => {
  test("an error is an alert with the danger token", () => {
    const html = renderToStaticMarkup(<MicInlineBanner kind="error" message={HOOK_ERROR} />);
    expect(html).toContain(HOOK_ERROR);
    expect(html).toContain("danger");
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-mic-banner-kind="error"');
  });

  test("a warning is a status with the warning token", () => {
    const html = renderToStaticMarkup(
      <MicInlineBanner kind="warning" message={MIC_LARGE_AUDIO_WARNING} />,
    );
    expect(html).toContain("Large audio file");
    expect(html).toContain("warning");
    expect(html).toContain('role="status"');
  });
});

describe("MicTool — markup", () => {
  const html = renderToStaticMarkup(<MicTool udid="AABBCCDD-2222-3333-4444-555555555555" />);

  test("starts as a ready Microphone section with a silence dropzone", () => {
    expect(html).toContain("Microphone");
    expect(html).toContain('data-mic-pill-state="ready"');
    expect(html).toContain("Select or drop audio");
    expect(html).toContain('aria-label="Choose microphone source"');
    expect(html).toContain('aria-label="Enable"');
    expect(html).not.toContain("Disconnected");
  });

  test("loop defaults to off, and the toggle is disabled until a file is selected", () => {
    const loop = html.match(/<button[^>]*aria-label="Loop: off[^>]*>/)?.[0];
    expect(loop).toBeDefined();
    expect(loop).toContain('aria-pressed="false"');
    expect(loop).toContain("disabled");
  });

  test("the file picker accepts audio only", () => {
    const input = html.match(/<input[^>]*type="file"[^>]*>/)?.[0];
    expect(input).toContain('accept="audio/*');
    expect(input).not.toContain("image/");
  });

  test("has no host microphone control", () => {
    expect(html).not.toMatch(/host/i);
    expect(html).not.toMatch(/webcam/i);
    expect(html).not.toContain("Refresh");
  });
});
