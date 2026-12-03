import { runHostAction } from "../../socket/client-control";
import type { AppFolderEntry } from "../../../../../../@expo/hub-client/src/app-drop/folder";
import { isAppArchiveName } from "../../../../../../@expo/hub-client/src/app-drop/format";
import {
  appOpened,
  DROP_MAX_FILE_SIZE,
  FILE_TOO_LARGE,
  streamFileToHost,
  uploadAndInstallAppFolder,
  uploadAndInstallFile,
  type AppDropTransport,
  type DropKind,
} from "../../../../../../@expo/hub-client/src/app-drop/upload";
import { packAppInWorker } from "./pack-app-in-worker";

// The upload loop, folder packing and app format checks are shared with
// HubClient (`@expo/hub-client/src/app-drop`). Bun.build bundles them into the
// preview; the exported functions below default to the preview's own channel.
export {
  APP_ARCHIVE_TOO_LARGE,
  DROP_CHUNK_BYTES,
  DROP_MAX_FILE_SIZE,
  arrayBufferToBase64,
  fileExtension,
  type AppDropTransport,
  type DropKind,
} from "../../../../../../@expo/hub-client/src/app-drop/upload";

// ─── File drop (drag media onto the simulator) ───
//
// Media → `xcrun simctl addmedia`   (Photos)
// Device archives are diagnosed before uploading.
//
// Files are streamed to the host in base64 chunks over the action channel, which decodes and
// appends each one. No sonner dep here, so uploads surface in an inline toast list.

export const DROP_MEDIA_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/webp",
  "video/mp4",
  "video/quicktime",
]);

// Custom drag flavor carrying a path that already exists on the host (e.g. the
// screenshot pill). Dropping it on the simulator skips the upload and adds the
// file to Photos in place. A non-text MIME type so text editors ignore it.
export const DROP_HOST_PATH_TYPE = "application/x-serve-sim-host-path";

// Add a host-resident image/video straight to Photos — no upload round-trip,
// since the file is already on disk.
export async function addHostMediaToPhotos(path: string, udid: string) {
  const result = await runHostAction("media.add", { udid, path });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `addmedia failed (exit ${result.exitCode})`);
  }
}

export function dropKindFor(file: File): DropKind | null {
  if (isAppArchiveName(file.name)) return "app";
  if (DROP_MEDIA_MIME_TYPES.has(file.type)) return "media";
  return null;
}

// Stream a file to the host upload directory in base64 chunks. Used by the camera
// panel to stage image/video sources for `serve-sim camera --file`.
// Caller is responsible for the lifetime of the temp file.
export async function uploadFileToTmp(file: File, prefix: string, ext: string): Promise<string> {
  if (file.size > DROP_MAX_FILE_SIZE) {
    throw new Error(FILE_TOO_LARGE);
  }
  return await streamFileToHost(
    file,
    `${prefix}-${crypto.randomUUID()}.${ext}`,
    undefined,
    runHostAction,
  );
}

/** The outcome of a drop. `opened` is true only when the host reports that it opened the app. */
export type DropResult = { opened: boolean };

export async function uploadDroppedFile(
  file: File,
  kind: DropKind,
  udid: string,
  onProgress: (progress: number | null) => void,
  transport: AppDropTransport = runHostAction,
): Promise<DropResult> {
  const reply = await uploadAndInstallFile(file, kind, udid, onProgress, transport);
  return { opened: kind === "app" && appOpened(reply) };
}

export async function uploadDroppedAppFolder(
  entry: AppFolderEntry,
  udid: string,
  onProgress: (progress: number | null) => void,
  transport: AppDropTransport = runHostAction,
): Promise<DropResult> {
  const reply = await uploadAndInstallAppFolder(
    entry,
    udid,
    onProgress,
    transport,
    packAppInWorker,
  );
  return { opened: appOpened(reply) };
}
