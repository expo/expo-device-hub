import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { detectMediaKind, resolveSourceArg } from "../capabilities/camera/media";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "serve-sim-camera-media-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeTempFile(name: string, bytes: Buffer | Uint8Array | string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, bytes);
  return filePath;
}

describe("detectMediaKind", () => {
  test("detects common video extensions (case-insensitive)", () => {
    for (const ext of [
      "mp4",
      "MP4",
      "m4v",
      "mov",
      "qt",
      "avi",
      "mkv",
      "webm",
      "mpg",
      "mpeg",
      "3gp",
      "3g2",
      "ts",
      "wmv",
    ]) {
      expect(detectMediaKind(`/nonexistent/clip.${ext}`)).toBe("video");
    }
  });

  test("detects common image extensions (case-insensitive)", () => {
    for (const ext of [
      "png",
      "PNG",
      "jpg",
      "jpeg",
      "gif",
      "heic",
      "heif",
      "webp",
      "bmp",
      "tif",
      "tiff",
    ]) {
      expect(detectMediaKind(`/nonexistent/photo.${ext}`)).toBe("image");
    }
  });

  test("sniffs video magic bytes for extensionless files", () => {
    const mp4 = writeTempFile(
      "sniff-mp4",
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
    );
    const avi = writeTempFile(
      "sniff-avi",
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20]),
    );
    const mkv = writeTempFile("sniff-mkv", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]));

    expect(detectMediaKind(mp4)).toBe("video");
    expect(detectMediaKind(avi)).toBe("video");
    expect(detectMediaKind(mkv)).toBe("video");
  });

  test("sniffs image magic bytes for extensionless files", () => {
    const webp = writeTempFile(
      "sniff-webp",
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
    );
    const png = writeTempFile(
      "sniff-png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const jpeg = writeTempFile("sniff-jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    const gif = writeTempFile("sniff-gif", Buffer.from("GIF89a\x01\x00\x01\x00"));
    const bmp = writeTempFile("sniff-bmp", Buffer.from([0x42, 0x4d, 0x36, 0x00]));

    expect(detectMediaKind(webp)).toBe("image");
    expect(detectMediaKind(png)).toBe("image");
    expect(detectMediaKind(jpeg)).toBe("image");
    expect(detectMediaKind(gif)).toBe("image");
    expect(detectMediaKind(bmp)).toBe("image");
  });

  test("returns null for unknown bytes, empty files, or missing files", () => {
    const text = writeTempFile("sniff-txt", "hello world");
    const empty = writeTempFile("sniff-empty", Buffer.alloc(0));
    const riffOther = writeTempFile(
      "sniff-wav",
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]),
    );

    expect(detectMediaKind(text)).toBeNull();
    expect(detectMediaKind(empty)).toBeNull();
    expect(detectMediaKind(riffOther)).toBeNull();
    expect(detectMediaKind(join(dir, "does-not-exist"))).toBeNull();
  });
});

describe("resolveSourceArg", () => {
  test("resolves image and video files to absolute paths", () => {
    const png = writeTempFile("frame.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const mp4 = writeTempFile(
      "clip-no-ext",
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
    );

    expect(resolveSourceArg({ file: png })).toEqual({ kind: "image", arg: resolve(png) });
    expect(resolveSourceArg({ file: mp4 })).toEqual({ kind: "video", arg: resolve(mp4) });
  });

  test("throws when file media type cannot be detected", () => {
    const unknown = writeTempFile("not-media", "plain text");
    expect(() => resolveSourceArg({ file: unknown })).toThrow(
      `Could not detect image/video type for: ${resolve(unknown)}`,
    );
  });

  test("resolves default and named webcams", () => {
    expect(resolveSourceArg({ webcam: true })).toEqual({ kind: "webcam", arg: undefined });
    expect(resolveSourceArg({ webcam: "FaceTime HD Camera" })).toEqual({
      kind: "webcam",
      arg: "FaceTime HD Camera",
    });
  });

  test("defaults to placeholder when no source is given", () => {
    expect(resolveSourceArg({})).toEqual({ kind: "placeholder" });
  });
});
