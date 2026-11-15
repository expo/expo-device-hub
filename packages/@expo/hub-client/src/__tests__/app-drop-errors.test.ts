import { describe, expect, test } from "bun:test";
import { APP_NOT_OPENED, UNSUPPORTED_INSTALL_FORMAT } from "../app-drop/format";
import { APP_FOLDER_GUIDANCE, APP_FOLDER_UNREADABLE } from "../app-drop/folder";
import { describeUploadError, UNSUPPORTED_DROP } from "../app-drop/errors";

describe("describeUploadError", () => {
  test.each([
    [
      "device-build.ipa",
      "This is a device build. Drop a Simulator .app folder or a .tar.gz archive.",
    ],
    ["Build.ZIP", "Zip archives are not supported. Drop the .app folder or a .tar.gz archive."],
    [
      "Build.tgz",
      "This file is not a valid .tar.gz archive. Drop a Simulator .app folder or a .tar.gz archive.",
    ],
  ])("says why %s cannot be installed", (name, body) => {
    // The host prints the same text with a trailing newline.
    expect(describeUploadError(name, "app", `${UNSUPPORTED_INSTALL_FORMAT}\n`)).toEqual({
      title: `Cannot install ${name}`,
      body,
    });
  });

  test.each(["notes.txt", "clip.webm", "photo.tiff"])(
    "names the formats the preview takes when %s is dropped",
    (name) => {
      expect(describeUploadError(name, "media", UNSUPPORTED_DROP)).toEqual({
        title: `Cannot add ${name}`,
        body: "Drop a JPEG, PNG, GIF, HEIC or WebP image, an MP4 or MOV video, a Simulator .app folder, or a .tar.gz archive.",
      });
    },
  );

  test("lists only app drops for any other file on an app drop target", () => {
    expect(describeUploadError("Notes.txt", "app", UNSUPPORTED_DROP)).toEqual({
      title: "Cannot add Notes.txt",
      body: "Drop a Simulator .app folder or a .tar.gz archive.",
    });
  });

  test("says an installed app did not open and keeps the launch error", () => {
    expect(
      describeUploadError("App.app", "app", `${APP_NOT_OPENED}\nsimctl launch failed\n`),
    ).toEqual({
      title: "Installed App.app",
      body: "The app did not open. Open it from the Home Screen.",
      details: "simctl launch failed",
    });
  });

  test("names a folder that is not an app", () => {
    expect(describeUploadError("Photos", "app", APP_FOLDER_GUIDANCE)).toEqual({
      title: "Photos is not a Simulator app",
      body: "Drop a Simulator .app folder or a .tar.gz archive.",
    });
  });

  test("suggests an archive for an unreadable folder and keeps the browser error", () => {
    const text = describeUploadError("App.app", "app", `${APP_FOLDER_UNREADABLE}\naccess denied.`);
    expect(text.title).toBe("Cannot read App.app");
    expect(text.body).toContain("Folder drops can lose symlinks");
    expect(text.details).toBe("access denied.");
    expect(describeUploadError("App.app", "app", APP_FOLDER_UNREADABLE).details).toBeUndefined();
  });

  test("shows the first line of a host error and keeps the full text as details", () => {
    expect(describeUploadError("App.tgz", "app", "  first line\r\nsecond line\n")).toEqual({
      title: "Could not install App.tgz",
      body: "first line",
      details: "first line\r\nsecond line",
    });
  });

  test("keeps a short one-line error without details", () => {
    expect(describeUploadError("clip.mov", "media", "File too large (max 500MB)")).toEqual({
      title: "Could not add clip.mov to Photos",
      body: "File too large (max 500MB)",
    });
  });

  test.each(["exec-ws closed", "exec-ws timeout", "exec-ws error"])(
    "says an install may still finish after %s",
    (message) => {
      expect(describeUploadError("App.tgz", "app", message)).toEqual({
        title: "Could not confirm that App.tgz installed",
        body: "Lost the connection to the Simulator. The install may still finish; check the device before you retry.",
        details: message,
      });
      expect(describeUploadError("clip.mov", "media", message, true)).toEqual({
        title: "Could not confirm that clip.mov was added to Photos",
        body: "Lost the connection to the Simulator. The file may still be added; check Photos before you retry.",
        details: message,
      });
    },
  );

  test("asks for the drop again when the connection closed before the install", () => {
    expect(describeUploadError("App.tgz", "app", "exec-ws closed", false)).toEqual({
      title: "Could not install App.tgz",
      body: "Lost the connection to the Simulator. Drop the app again.",
      details: "exec-ws closed",
    });
    expect(describeUploadError("clip.mov", "media", "exec-ws timeout", false)).toEqual({
      title: "Could not add clip.mov to Photos",
      body: "Lost the connection to the Simulator. Drop the file again.",
      details: "exec-ws timeout",
    });
  });

  test("moves a long one-line error into details and falls back to a generic message", () => {
    const long = "x".repeat(91);
    expect(describeUploadError("App.tgz", "app", long)).toMatchObject({
      body: long,
      details: long,
    });
    expect(describeUploadError("App.tgz", "app")).toEqual({
      title: "Could not install App.tgz",
      body: "Installation failed",
    });
  });
});

test("the package entry exports the drop error text and format checks", async () => {
  const entry = await import("../index");
  expect(entry.describeUploadError).toBe(describeUploadError);
  expect(entry.UNSUPPORTED_DROP).toBe(UNSUPPORTED_DROP);
  expect(entry.UNSUPPORTED_INSTALL_FORMAT).toBe(UNSUPPORTED_INSTALL_FORMAT);
  expect(entry.APP_FOLDER_GUIDANCE).toBe(APP_FOLDER_GUIDANCE);
  expect(entry.isAppArchiveName("App.tar.gz")).toBe(true);
  expect(entry.isUnsupportedAppArchive("Device.ipa")).toBe(true);
});
