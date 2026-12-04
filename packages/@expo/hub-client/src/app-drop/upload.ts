import { isUnsupportedAppArchive, UNSUPPORTED_INSTALL_FORMAT } from "./format";
import type { AppFolderEntry } from "./folder";
import { randomId } from "../random-id";

// Uploads stream to the host in base64 chunks over the action channel, which
// decodes and appends each one; `app.install` or `media.add` then uses the
// staged file. HubClient and the serve-sim preview share this code. Every
// function here takes the transport as a required argument, so a caller
// cannot fall back to another page's channel by mistake.

/** The reply to one host action. An `app.install` that opened the app has `metadata.opened`. */
export type AppDropReply = {
  stdout: string;
  stderr: string;
  exitCode: number;
  metadata?: Record<string, unknown>;
};

/** Runs one typed host action over a caller-owned exec-ws channel. */
export type AppDropTransport = (
  action: string,
  params?: Record<string, string | number | boolean | string[] | undefined>,
) => Promise<AppDropReply>;

// @ref LLP 0003#installing-a-simulator-app — exit 0 alone does not say the app opened
/**
 * True only when the host says that it opened the app. A host without the
 * `launch` option strips it, installs, and replies exit 0 with no metadata.
 */
export function appOpened(reply: AppDropReply): boolean {
  return reply.metadata?.opened === true;
}

export type AppDropInstallOptions = {
  /** Open the app after it installs. Defaults to true. Media drops ignore it. */
  launch?: boolean;
};

/** Packs a dropped `.app` folder into a gzip tar stream. */
export type AppFolderPacker = (
  entry: AppFolderEntry,
  onProgress: (fraction: number) => void,
) => Promise<ReadableStream<Uint8Array<ArrayBuffer>>>;

export type DropKind = "media" | "app";

// 192KB of raw bytes per chunk → ~256KB of base64 per frame, well inside the channel's 4MB
// message cap, while sharply cutting round-trips on large uploads. Each chunk is decoded
// and appended on its own, so chunks are independent of each other.
export const DROP_CHUNK_BYTES = 196608;
export const DROP_MAX_FILE_SIZE = 500 * 1024 * 1024;
export const FILE_TOO_LARGE = "File too large (max 500MB)";
export const APP_ARCHIVE_TOO_LARGE = "App archive too large (max 500MB compressed)";

export function fileExtension(file: File): string {
  const name = file.name;
  const dot = name.lastIndexOf(".");
  if (dot >= 0) return name.slice(dot + 1).toLowerCase();
  if (file.type.startsWith("video/")) return "mp4";
  return "jpg";
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  // 32KB blocks keep fromCharCode's argument count under engine limits while
  // avoiding a per-byte concat loop that stalls the main thread on big files.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Bound each file read and base64 conversion to one action-channel chunk.
// Folder tar/gzip work runs in a worker; this is not a frame-latency guarantee.
export async function streamFileToHost(
  file: File,
  uploadId: string,
  onProgress: ((fraction: number) => void) | undefined,
  transport: AppDropTransport,
): Promise<string> {
  let lastReportedPct = 0;
  return streamToHost(
    file.stream(),
    uploadId,
    (written) => {
      const pct = Math.floor((written / file.size) * 100);
      if (pct !== lastReportedPct) {
        lastReportedPct = pct;
        onProgress?.(written / file.size);
      }
    },
    transport,
  );
}

async function appendChunk(
  uploadId: string,
  bytes: ArrayBuffer,
  first: boolean,
  transport: AppDropTransport,
): Promise<string> {
  const result = await transport("upload.append", {
    uploadId,
    data: arrayBufferToBase64(bytes),
    first,
  });
  if (result.exitCode !== 0)
    throw new Error(result.stderr || `Write failed (exit ${result.exitCode})`);
  return result.stdout.trim();
}

async function streamToHost(
  stream: ReadableStream<Uint8Array>,
  uploadId: string,
  onWritten: ((bytes: number) => void) | undefined,
  transport: AppDropTransport,
  tooLarge = FILE_TOO_LARGE,
) {
  const reader = stream.getReader();
  const buffer = new Uint8Array(DROP_CHUNK_BYTES);
  let used = 0,
    written = 0;
  let hostPath = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (written + used + value.byteLength > DROP_MAX_FILE_SIZE) throw new Error(tooLarge);
      for (let offset = 0; offset < value.byteLength; ) {
        const size = Math.min(buffer.length - used, value.length - offset);
        buffer.set(value.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used === buffer.length) {
          hostPath = await appendChunk(uploadId, buffer.buffer, written === 0, transport);
          written += used;
          used = 0;
          onWritten?.(written);
        }
      }
    }
    if (used) {
      hostPath = await appendChunk(
        uploadId,
        buffer.buffer.slice(0, used),
        written === 0,
        transport,
      );
      onWritten?.(written + used);
    }
    return hostPath;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Upload a dropped file, then install it (`app`) or add it to Photos (`media`).
 * Resolves the host's reply to the install or `media.add`.
 */
export async function uploadAndInstallFile(
  file: File,
  kind: DropKind,
  udid: string,
  onProgress: (progress: number | null) => void,
  transport: AppDropTransport,
  { launch = true }: AppDropInstallOptions = {},
): Promise<AppDropReply> {
  if (isUnsupportedAppArchive(file.name)) throw new Error(UNSUPPORTED_INSTALL_FORMAT);
  if (file.size > DROP_MAX_FILE_SIZE) {
    throw new Error(FILE_TOO_LARGE);
  }

  return installDroppedSource(
    kind,
    udid,
    kind === "app" ? "tgz" : fileExtension(file),
    onProgress,
    (uploadId) => streamFileToHost(file, uploadId, onProgress, transport),
    transport,
    launch,
  );
}

/** Pack a dropped `.app` folder, upload the archive and install it. Resolves the install reply. */
export async function uploadAndInstallAppFolder(
  entry: AppFolderEntry,
  udid: string,
  onProgress: (progress: number | null) => void,
  transport: AppDropTransport,
  pack: AppFolderPacker,
  { launch = true }: AppDropInstallOptions = {},
): Promise<AppDropReply> {
  return installDroppedSource(
    "app",
    udid,
    "tgz",
    onProgress,
    async (uploadId) => {
      const archive = await pack(entry, onProgress);
      await streamToHost(archive, uploadId, undefined, transport, APP_ARCHIVE_TOO_LARGE);
    },
    transport,
    launch,
  );
}

async function installDroppedSource(
  kind: DropKind,
  udid: string,
  ext: string,
  onProgress: (progress: number | null) => void,
  upload: (uploadId: string) => Promise<unknown>,
  transport: AppDropTransport,
  launch: boolean,
): Promise<AppDropReply> {
  const prefix = kind === "app" ? "serve-sim-install" : "serve-sim-upload";
  const uploadId = `${prefix}-${randomId()}.${ext}`;

  try {
    onProgress(0);
    await upload(uploadId);

    // install/addmedia gives no progress signal — flip to indeterminate.
    onProgress(null);
    // A dropped app opens after it installs unless the caller asks for an install only.
    const result = await transport(
      kind === "app" ? "app.install" : "media.add",
      kind === "app" ? { udid, uploadId, launch } : { udid, uploadId },
    );
    if (result.exitCode !== 0) {
      const label = kind === "app" ? "install" : "addmedia";
      throw new Error(result.stderr || `${label} failed (exit ${result.exitCode})`);
    }
    return result;
  } finally {
    void transport("upload.remove", { uploadId }).catch(() => {});
  }
}
