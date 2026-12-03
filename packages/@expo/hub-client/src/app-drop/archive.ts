import {
  iterableToStream,
  streamToAsyncIterable,
  tar,
  TarChunk,
  TarFile,
  TarTypeFlag,
} from "multitars";
import {
  APP_FOLDER_LIMITS,
  folderReadError,
  readAppFolder,
  readFolder,
  type AppFolderEntry,
  type AppFolderItem,
} from "./folder";

// Tar and gzip run in the packing Worker. Pages import `./folder` only, so
// multitars stays out of their bundles.

async function* fileContents(file: File) {
  try {
    yield* streamToAsyncIterable(file.stream());
  } catch (error) {
    throw folderReadError(error);
  }
}

async function fileMode(file: File): Promise<number> {
  const bytes = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const magic = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const executable =
    (bytes[0] === 35 && bytes[1] === 33) ||
    /^(feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|bebafeca|cafebabf|bfbafeca)$/.test(magic);
  return executable ? 0o700 : 0o600;
}

// @ref LLP 0003#installing-a-simulator-app — bounded browser packing shares the host install policy
export async function packAppFolder(
  entry: AppFolderEntry,
  onProgress: (fraction: number) => void,
  limits = APP_FOLDER_LIMITS,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const { items, bytes } = await readAppFolder(entry, limits);
  return packAppFolderItems(items, bytes, onProgress, limits);
}

export function packAppFolderItems(
  items: AppFolderItem[],
  bytes: number,
  onProgress: (fraction: number) => void,
  limits = APP_FOLDER_LIMITS,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let read = 0;
  let reportedPercent = 0;
  async function* entries() {
    for (const item of items) {
      if (!item.file) {
        yield new TarChunk([], {
          name: item.path,
          mode: 0o700,
          uid: 0,
          gid: 0,
          size: 0,
          mtime: 0,
          typeflag: TarTypeFlag.DIRECTORY,
          linkname: null,
          uname: null,
          gname: null,
          devmajor: 0,
          devminor: 0,
        });
      } else {
        const file = item.file;
        const mode = await readFolder(() => fileMode(file));
        const stream = iterableToStream(fileContents(file)).pipeThrough(
          new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
            transform(chunk, controller) {
              read += chunk.byteLength;
              if (read > limits.bytes) throw new Error("App folder exceeds its size limit");
              const fraction = bytes ? read / bytes : 1;
              const percent = Math.floor(fraction * 100);
              if (percent !== reportedPercent) {
                reportedPercent = percent;
                onProgress(fraction);
              }
              controller.enqueue(chunk);
            },
          }),
        );
        const part = TarFile.from(stream, item.path, {
          size: file.size,
          lastModified: file.lastModified,
        });
        part.mode = mode;
        yield part;
      }
    }
  }
  return iterableToStream(tar(entries())).pipeThrough(new CompressionStream("gzip"));
}
