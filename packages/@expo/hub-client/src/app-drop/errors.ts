import { APP_NOT_OPENED, UNSUPPORTED_INSTALL_FORMAT } from "./format";
import { APP_FOLDER_GUIDANCE, APP_FOLDER_UNREADABLE } from "./folder";
import type { DropKind } from "./upload";
import { TRANSPORT_ERRORS } from "../transport-errors";

/** The message for a dropped file that the drop target does not take. */
export const UNSUPPORTED_DROP = "Unsupported file type";

export type UploadErrorText = {
  /** Names the file. */
  title: string;
  /** What to do next, or the first line of a host error. */
  body: string;
  /** The full error text, when the body shows only part of it. */
  details?: string;
};

const DROP_AN_APP = "Drop a Simulator .app folder or a .tar.gz archive.";
// About two lines of body text in the 320px toast.
const BODY_MAX_CHARS = 90;

/**
 * Turn a rejected drop into a title, a body and optional details.
 *
 * `installStarted: false` says that the connection closed before the install
 * or Photos request was sent. Without it, a lost connection may have left the
 * host still working on the request.
 */
export function describeUploadError(
  name: string,
  kind: DropKind,
  message = "",
  installStarted?: boolean,
): UploadErrorText {
  // Host output ends with a newline.
  const text = message.trim();
  if (TRANSPORT_ERRORS.includes(text)) {
    // The host does not stop an install when the connection closes.
    if (installStarted === false) {
      return {
        title: kind === "app" ? `Could not install ${name}` : `Could not add ${name} to Photos`,
        body: `Lost the connection to the Simulator. Drop the ${kind === "app" ? "app" : "file"} again.`,
        details: text,
      };
    }
    return kind === "app"
      ? {
          title: `Could not confirm that ${name} installed`,
          body: "Lost the connection to the Simulator. The install may still finish; check the device before you retry.",
          details: text,
        }
      : {
          title: `Could not confirm that ${name} was added to Photos`,
          body: "Lost the connection to the Simulator. The file may still be added; check Photos before you retry.",
          details: text,
        };
  }
  if (text === UNSUPPORTED_INSTALL_FORMAT) {
    const body = /\.ipa$/i.test(name)
      ? `This is a device build. ${DROP_AN_APP}`
      : /\.zip$/i.test(name)
        ? "Zip archives are not supported. Drop the .app folder or a .tar.gz archive."
        : // The host rejects an archive without a gzip header.
          `This file is not a valid .tar.gz archive. ${DROP_AN_APP}`;
    return { title: `Cannot install ${name}`, body };
  }
  if (text === UNSUPPORTED_DROP) {
    return {
      title: `Cannot add ${name}`,
      // An "app" drop target (the Hub dashboard) does not take media. Name the media formats:
      // a .webm video or a .tiff image is still a video or an image.
      body:
        kind === "app"
          ? DROP_AN_APP
          : "Drop a JPEG, PNG, GIF, HEIC or WebP image, an MP4 or MOV video, a Simulator .app folder, or a .tar.gz archive.",
    };
  }
  if (text === APP_FOLDER_GUIDANCE) {
    return { title: `${name} is not a Simulator app`, body: DROP_AN_APP };
  }
  if (text.startsWith(APP_FOLDER_UNREADABLE)) {
    const cause = text.slice(APP_FOLDER_UNREADABLE.length).trim();
    return {
      title: `Cannot read ${name}`,
      body: "Drop a .tar.gz archive instead. Folder drops can lose symlinks and file permissions.",
      details: cause || undefined,
    };
  }
  if (text.startsWith(APP_NOT_OPENED)) {
    const cause = text.slice(APP_NOT_OPENED.length).trim();
    return {
      title: `Installed ${name}`,
      body: "The app did not open. Open it from the Home Screen.",
      details: cause || undefined,
    };
  }
  const full = text || (kind === "app" ? "Installation failed" : "Upload failed");
  const body = full.split(/\r?\n/, 1)[0]!.trim();
  return {
    title: kind === "app" ? `Could not install ${name}` : `Could not add ${name} to Photos`,
    body,
    details: full !== body || body.length > BODY_MAX_CHARS ? full : undefined,
  };
}
