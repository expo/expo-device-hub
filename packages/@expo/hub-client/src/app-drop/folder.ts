// The browser exposes file contents, but not POSIX modes or symlink metadata.
export interface AppFolderEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file?: (ok: (file: File) => void, fail: (error: DOMException) => void) => void;
  createReader?: () => {
    readEntries: (
      ok: (entries: AppFolderEntry[]) => void,
      fail: (error: DOMException) => void,
    ) => void;
  };
}

export const APP_FOLDER_GUIDANCE = "Drop a Simulator .app folder or a .tar.gz/.tgz archive.";
// Every folder read failure starts with this text, so the preview can match it.
export const APP_FOLDER_UNREADABLE =
  "Could not read the app folder. Drop a .tar.gz/.tgz archive instead; archives keep symlinks and file permissions.";

export const APP_FOLDER_LIMITS = { entries: 100000, bytes: 2 * 1024 ** 3 };
const encoder = new TextEncoder();
export type AppFolderItem = { path: string; file?: File };

export function folderReadError(error: unknown): Error {
  const message = error instanceof Error ? error.message : "Could not read app folder";
  return new Error(`${APP_FOLDER_UNREADABLE}\n${message}`, { cause: error });
}

export async function readFolder<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw folderReadError(error);
  }
}

function component(name: string): string {
  if (!name || name === "." || name === ".." || /[/\\]/.test(name) || name.includes("\0"))
    throw new Error("App folder contains an unsafe path");
  return name;
}

// Folder handles only work on the page, so the page lists the files and a
// Worker reads and packs them (see `./archive`).
export async function readAppFolder(entry: AppFolderEntry, limits = APP_FOLDER_LIMITS) {
  if (!entry.isDirectory || !/\.app$/i.test(entry.name)) throw new Error(APP_FOLDER_GUIDANCE);
  const pending = [{ entry, path: component(entry.name).replace(/\.app$/i, ".app") }];
  const items: AppFolderItem[] = [];
  const names = new Set<string>();
  let bytes = 0;
  while (pending.length) {
    const next = pending.pop()!;
    if (encoder.encode(next.path).length > 4096 || names.has(next.path))
      throw new Error("App folder contains an invalid or duplicate path");
    names.add(next.path);
    if (names.size > limits.entries)
      throw new Error("App folder has too many entries (max 100000)");
    if (next.entry.isDirectory && next.entry.createReader) {
      items.push({ path: next.path });
      const reader = await readFolder(() => next.entry.createReader!());
      for (;;) {
        const batch = await readFolder(
          () =>
            new Promise<AppFolderEntry[]>((resolve, reject) => reader.readEntries(resolve, reject)),
        );
        if (!batch.length) break;
        if (names.size + pending.length + batch.length > limits.entries)
          throw new Error("App folder has too many entries (max 100000)");
        for (const child of batch)
          pending.push({ entry: child, path: `${next.path}/${component(child.name)}` });
      }
    } else if (next.entry.isFile && next.entry.file) {
      const file = await readFolder(
        () => new Promise<File>((resolve, reject) => next.entry.file!(resolve, reject)),
      );
      bytes += file.size;
      if (!Number.isSafeInteger(bytes) || bytes > limits.bytes)
        throw new Error("App folder is too large (max 2GB before compression)");
      items.push({ path: next.path, file });
    } else {
      throw new Error(APP_FOLDER_UNREADABLE);
    }
  }

  return { items, bytes };
}
