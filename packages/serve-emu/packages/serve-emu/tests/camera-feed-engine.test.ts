import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEnvironmentIni,
  CameraEngineError,
  isValidJpegFrame,
  isValidWebcamIdSyntax,
  parseEmulatorWebcamList,
  parseIniValues,
} from "../src/camera.ts";
import { LiveSlotWriter } from "../src/camera-feed-files.ts";

/** Minimal valid JPEG frame carrying an identifiable payload marker (no decode needed). */
function fakeJpeg(tag: string): Uint8Array<ArrayBuffer> {
  const body = Buffer.from(tag, "utf8");
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...body, 0xff, 0xd9]);
}

describe("JPEG and webcam validation", () => {
  test("accepts valid SOI..EOI JPEGs and rejects short, missing SOI, missing EOI, and trailing bytes", () => {
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9))).toBe(true);
    expect(isValidJpegFrame(fakeJpeg("hello"))).toBe(true);

    // Too short (< 4 bytes)
    expect(isValidJpegFrame(Uint8Array.of())).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xd9))).toBe(false);
    // Missing SOI
    expect(isValidJpegFrame(Uint8Array.of(0x00, 0xd8, 0xff, 0xd9))).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff, 0xd9))).toBe(false);
    // Missing EOI (truncated after scan start)
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xda, 0x01, 0x02))).toBe(false);
    // Trailing bytes after EOI
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9, 0x00))).toBe(false);
    expect(isValidJpegFrame(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9, 0x0a))).toBe(false);
  });

  test("validates webcam ID syntax and blocks newline / control character injection", () => {
    expect(isValidWebcamIdSyntax("0x124000046d08e5")).toBe(true);
    expect(isValidWebcamIdSyntax("a".repeat(256))).toBe(true);

    expect(isValidWebcamIdSyntax("")).toBe(false);
    expect(isValidWebcamIdSyntax(" ")).toBe(false);
    expect(isValidWebcamIdSyntax(" 0x123")).toBe(false);
    expect(isValidWebcamIdSyntax("0x123 ")).toBe(false);
    expect(isValidWebcamIdSyntax("a".repeat(257))).toBe(false);
    expect(isValidWebcamIdSyntax("cam\nscene.mode = imagefile:/etc/passwd")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\rfoo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\0foo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\x1ffoo")).toBe(false);
    expect(isValidWebcamIdSyntax("cam\x7ffoo")).toBe(false);
    expect(isValidWebcamIdSyntax(null)).toBe(false);
  });

  test("parses emulator -webcam-list output (modern and legacy Linux) using raw host IDs, deduplicated", () => {
    const output = [
      "List of web cameras connected to the computer:",
      " Camera 'HD Pro Webcam C920' can be specified by label as 'webcam0' or by id as '0x124000046d08e5' and will use pixel format 'NV12'",
      " Camera 'HD Pro Webcam C920 Duplicate' can be specified by label as 'webcam1' or by id as '0x124000046d08e5' and will use pixel format 'NV12'",
      " Camera 'MacBook Pro Camera' can be specified by label as 'webcam2' or by id as '6C707041-05AC-0011-000C-000000000001' and will use pixel format 'NV12'",
      " Camera 'webcam3' is connected to device '/dev/video0' on channel 0 using pixel format 'YUYV'",
      "",
    ].join("\n");
    expect(parseEmulatorWebcamList(output)).toEqual([
      { id: "0x124000046d08e5", name: "HD Pro Webcam C920" },
      { id: "6C707041-05AC-0011-000C-000000000001", name: "MacBook Pro Camera" },
      { id: "/dev/video0", name: "/dev/video0" },
    ]);
  });

  test("buildEnvironmentIni refuses control characters, empty, and padded values; parseIniValues skips empty keys", () => {
    expect(buildEnvironmentIni()).toBe("version = 1\n");
    expect(buildEnvironmentIni("imagefile:/tmp/a.jpg")).toBe(
      "version = 1\nscene.mode = imagefile:/tmp/a.jpg\n",
    );
    expect(() => buildEnvironmentIni("")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni(" imagefile:/tmp/a.jpg")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni("imagefile:/tmp/a.jpg ")).toThrow(CameraEngineError);
    expect(() => buildEnvironmentIni("imagefile:/tmp/a\nscene.mode = color:#000000")).toThrow(
      CameraEngineError,
    );
    expect(() => buildEnvironmentIni("webcam:id\r\nbackground.image.filename = /etc/x")).toThrow(
      CameraEngineError,
    );

    const parsed = parseIniValues("=orphan\n  =also-orphan\nversion = 1\n");
    expect(parsed.has("")).toBe(false);
    expect(parsed.get("version")).toBe("1");
  });

  test("LiveSlotWriter validates slotCount and never wraps onto the active slot", async () => {
    expect(() => new LiveSlotWriter("emulator-5554", 1)).toThrow(RangeError);
    expect(() => new LiveSlotWriter("emulator-5554", 1.5)).toThrow(RangeError);

    const dir = await mkdtemp(join(tmpdir(), "serve-emu-slot-writer-"));
    try {
      const writer = new LiveSlotWriter("emulator-5554", 3);
      const first = await writer.writeFrame(dir, fakeJpeg("f1"));
      expect(first.slotIndex).toBe(0);
      writer.markActive(first.slotIndex);

      const second = await writer.writeFrame(dir, fakeJpeg("f2"));
      const third = await writer.writeFrame(dir, fakeJpeg("f3"));
      // Even after 2 failed reloads (no markActive), the next write must skip active slot 0.
      const fourth = await writer.writeFrame(dir, fakeJpeg("f4"));
      expect([second.slotIndex, third.slotIndex, fourth.slotIndex]).toEqual([1, 2, 1]);

      writer.clearActive();
      const fifth = await writer.writeFrame(dir, fakeJpeg("f5"));
      expect(fifth.slotIndex).toBe(2);
      const sixth = await writer.writeFrame(dir, fakeJpeg("f6"));
      expect(sixth.slotIndex).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
