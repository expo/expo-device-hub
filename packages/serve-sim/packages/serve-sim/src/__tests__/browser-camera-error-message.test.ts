import { describe, expect, test } from "bun:test";
import { browserCameraErrorMessage } from "../client/utils/browser-camera";

function namedError(name: string, message = "browser detail") {
  const error = new Error(message);
  error.name = name;
  return error;
}

const REFUSED =
  "Camera access was refused. Allow the camera in this page's site settings, then pick Browser camera again.";
const NOT_FOUND = "No camera found on this device. Connect a camera or choose an image or video.";
const BUSY = "The camera is busy. Close other apps using it, then pick Browser camera again.";
const RETRY = "Could not open the camera. Pick Browser camera to retry.";

describe("browserCameraErrorMessage", () => {
  for (const [name, expected] of [
    ["NotAllowedError", REFUSED],
    ["SecurityError", REFUSED],
    ["NotFoundError", NOT_FOUND],
    ["OverconstrainedError", NOT_FOUND],
    ["NotReadableError", BUSY],
  ] as const) {
    test(`${name} explains what the user can do instead of the browser's text`, () => {
      expect(browserCameraErrorMessage(namedError(name))).toBe(expected);
    });
  }

  test("another error shows its own message", () => {
    expect(browserCameraErrorMessage(namedError("AbortError", "The request was aborted."))).toBe(
      "The request was aborted.",
    );
    expect(browserCameraErrorMessage(new Error("the webcam is busy"))).toBe("the webcam is busy");
  });

  test("an error with no message, or a value that is not an error, asks for a retry", () => {
    expect(browserCameraErrorMessage(namedError("AbortError", ""))).toBe(RETRY);
    expect(browserCameraErrorMessage("NotAllowedError")).toBe(RETRY);
    expect(browserCameraErrorMessage({ name: "NotAllowedError", message: "x" })).toBe(RETRY);
    expect(browserCameraErrorMessage(undefined)).toBe(RETRY);
  });
});
