import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  writeSync,
  fchmodSync,
  readSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  linkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, posix } from "node:path";
import { ReadableStream, DecompressionStream } from "node:stream/web";
import { untar, TarTypeFlag, streamToAsyncIterable } from "multitars";
import { appArchiveHeaders } from "./app-archive-headers";
import {
  isUnsupportedAppArchive,
  UNSUPPORTED_INSTALL_FORMAT,
} from "../../../../@expo/hub-client/src/app-drop/format";
import { resolveAppSourceLink, type AppSourceLink } from "./app-source-links";
import { KEPT_GROUP_SUFFIX, redactHostPaths } from "./host-actions-utils";

const MAX_BYTES = 2 * 1024 ** 3;
const MAX_ENTRIES = 100_000;
type ArchiveLink = AppSourceLink & { name: string };

function safePath(name: string): boolean {
  return (
    name.length > 0 &&
    Buffer.byteLength(name) <= 4096 &&
    !posix.isAbsolute(name) &&
    !name.split("/").includes("..")
  );
}

const isMetadata = (name: string) => name.startsWith("._") || name === "__MACOSX";
const isHidden = (name: string) => name.startsWith(".") || name === "__MACOSX";

/** `.app` directories outside other bundles, relative to `directory`. Links never count. */
function findApps(directory: string, skip: (name: string) => boolean, relative = ""): string[] {
  return readdirSync(join(directory, relative), { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || skip(entry.name)) return [];
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.name.endsWith(".app") ? [path] : findApps(directory, skip, path);
  });
}

/** The EAS worker's order: fewer path segments first, then segment by segment. */
function compareRelativePaths(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  if (left.length !== right.length) return left.length - right.length;
  for (let i = 0; i < left.length; i++)
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  return 0;
}

/**
 * An archive path for an error the drop UI shows as is: quoted, with control, format and line
 * separator characters replaced, at most 60 characters, and unchanged by host path redaction.
 */
function displayName(path: string): string {
  const characters = Array.from(path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"));
  const short = characters.length > 60 ? `…${characters.slice(-59).join("")}` : characters.join("");
  const quoted = `"${short.replace(/[\\"]/g, "\\$&")}"`;
  // A name such as `Payload/var/folders/x.app` must not read as a host path.
  return redactHostPaths(quoted) === quoted ? quoted : quoted.replaceAll("/", "\\/");
}

function chooseApp(directory: string): string {
  let apps = findApps(directory, isHidden);
  // The EAS search never enters dot folders. serve-sim used to install `.build/…/MyApp.app`,
  // so it still does when nothing else matches. AppleDouble files and __MACOSX never count.
  if (!apps.length) apps = findApps(directory, isMetadata);
  if (!apps.length) throw new Error("App archive contains no .app bundle.");
  if (apps.length > 1) {
    const listed = apps.sort(compareRelativePaths).slice(0, 3).map(displayName);
    if (apps.length > 3) listed.push("…");
    throw new Error(
      `App archive contains ${apps.length} .app bundles (${listed.join(", ")}). Keep one.`,
    );
  }
  return join(directory, apps[0]!);
}

const MAX_INFO_PLIST_BYTES = 1024 ** 2;
const UNREADABLE_INFO_PLIST =
  "The Info.plist at the root of the app archive is not a readable property list.";

/**
 * True when the extraction root holds an app's contents, as in `tar -C MyApp.app .`: its
 * Info.plist has the string `CFBundlePackageType` `APPL`, as the EAS worker requires. A root
 * Info.plist that plutil refuses fails the install; a search could install a nested app.
 */
function isAppBundle(directory: string): boolean {
  let fd: number;
  try {
    // Links resolve inside the extraction root, so follow them like any reader would.
    fd = openSync(join(directory, "Info.plist"), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(UNREADABLE_INFO_PLIST);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(UNREADABLE_INFO_PLIST);
    if (info.size > MAX_INFO_PLIST_BYTES)
      throw new Error("The Info.plist at the root of the app archive is larger than 1 MiB.");
    const data = Buffer.alloc(info.size);
    let read = 0;
    while (read < data.length) {
      const count = readSync(fd, data, read, data.length - read, read);
      if (!count) throw new Error(UNREADABLE_INFO_PLIST);
      read += count;
    }
    // XML or binary only: plutil also reads OpenStep text, which no app build writes.
    if (!isXmlOrBinary(data)) throw new Error(UNREADABLE_INFO_PLIST);
    return plutilPackageType(data) === "APPL";
  } finally {
    closeSync(fd);
  }
}

/**
 * A binary plist: `bplist`, two version digits, and a trailer whose sizes and offset table fit the
 * file. Or XML: after a byte order mark, the root element is `<plist>`, with only whitespace, a
 * declaration, processing instructions, comments, and a DOCTYPE before it. OpenStep text, such as
 * `{…}`, `<1234>`, or `bplistFoo = bar;`, is neither.
 */
function isXmlOrBinary(data: Buffer): boolean {
  if (/^bplist\d\d$/.test(data.toString("latin1", 0, 8)) && data.length >= 40) {
    const trailer = data.length - 32;
    const table = data.readBigUInt64BE(trailer + 24);
    return [data[trailer + 6]!, data[trailer + 7]!].every((size) => size >= 1 && size <= 8)
      ? table >= 8n && table < BigInt(trailer)
      : false;
  }
  // UTF-8, UTF-32 (LE, BE), and UTF-16 (BE, LE) byte order marks, longest first.
  const marks = ["efbbbf", "fffe0000", "0000feff", "feff", "fffe"];
  const mark = marks.find((hex) => data.toString("hex", 0, hex.length / 2) === hex);
  // Before the root element only ASCII matters, which UTF-16 and UTF-32 pad with NUL bytes.
  const text = data.toString("latin1", (mark?.length ?? 0) / 2).replaceAll("\0", "");
  let at = 0;
  for (;;) {
    while (" \t\r\n".includes(text[at] ?? "x")) at++;
    const [open, close] = text.startsWith("<?", at)
      ? ["<?", "?>"]
      : text.startsWith("<!--", at)
        ? ["<!--", "-->"]
        : text.startsWith("<!DOCTYPE", at)
          ? ["<!DOCTYPE", ">"]
          : [];
    if (!open) return /^<plist[\s>/]/.test(text.slice(at, at + 7));
    const end = text.indexOf(close!, at + open.length);
    if (end === -1) return false;
    at = end + close!.length;
  }
}

/**
 * plutil checks the whole plist and reads `CFBundlePackageType` as macOS does. It gets the bytes
 * on stdin, so it opens no path in the extraction folder. The parent runs this worker in its own
 * process group and kills the group on timeout or shutdown, so plutil cannot outlive the action.
 */
// @ref LLP 0003#installing-a-simulator-app — plutil decides, on stdin, inside the killable group
function plutilPackageType(data: Buffer): string | null {
  const plutil = (args: string[]) => {
    // plutil prints a string as UTF-8: up to three times its size in the plist, as one byte
    // of a Windows-1252 XML plist can become three, so 4 MiB covers a 1 MiB plist.
    const run = spawnSync("plutil", [...args, "-"], {
      input: data,
      timeout: 30_000,
      maxBuffer: 4 * MAX_INFO_PLIST_BYTES,
    });
    if (run.error || run.signal)
      throw new Error("plutil could not check the Info.plist at the root of the app archive.");
    return run;
  };
  if (plutil(["-lint", "-s"]).status !== 0) throw new Error(UNREADABLE_INFO_PLIST);
  const read = plutil([
    "-extract",
    "CFBundlePackageType",
    "raw",
    "-expect",
    "string",
    "-n",
    "-o",
    "-",
  ]);
  return read.status === 0 ? read.stdout.toString() : null;
}

/** The longest path below `directory`, relative to it, in bytes, with the names on disk. */
function longestPathBytes(directory: string, relative = ""): number {
  let longest = 0;
  for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    longest = Math.max(longest, Buffer.byteLength(path));
    // Links are not followed: they resolve inside the root, where their targets are counted.
    if (entry.isDirectory()) longest = Math.max(longest, longestPathBytes(directory, path));
  }
  return longest;
}

// macOS PATH_MAX is 1024 bytes, including the terminating NUL.
const MAX_PATH_BYTES = 1023;

/**
 * simctl installs only a folder named `*.app`, and the parent accepts only paths inside
 * `directory`. So move the root entries into a new bundle folder there. Links stay valid:
 * they resolve inside the root, and the whole tree moves together.
 */
function moveRootIntoBundle(directory: string, longestEntryBytes: number): string {
  const entries = readdirSync(directory);
  // Each entry can take at most one candidate name, so one of these is free.
  for (let attempt = 0; attempt <= entries.length; attempt++) {
    const bundle = join(directory, attempt ? `App-${attempt}.app` : "App.app");
    // Check before moving anything: the new folder makes every path longer.
    if (Buffer.byteLength(bundle) + 1 + longestEntryBytes > MAX_PATH_BYTES)
      throw new Error("App archive contains a path that is too long to install.");
    try {
      mkdirSync(bundle, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    for (const entry of entries) renameSync(join(directory, entry), join(bundle, entry));
    return bundle;
  }
  throw new Error("App archive contains conflicting entries.");
}

/** Only the killable preparation child calls this, never the serving process. */
// @ref LLP 0003#installing-a-simulator-app — private bounded extraction and contained links
export async function prepareAppInstall(path: string, directory: string): Promise<string> {
  if (isUnsupportedAppArchive(path)) throw new Error(UNSUPPORTED_INSTALL_FORMAT);
  let fd: number;
  try {
    // Check and read the same inode; a FIFO replacement cannot wait for a writer.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    // Preserve simctl's diagnostics for missing direct paths.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return path;
    throw error;
  }
  try {
    const source = fstatSync(fd);
    if (source.isDirectory()) return path;
    if (!source.isFile())
      throw new Error("App install source must be a regular file or .app directory.");
    const header = Buffer.alloc(2);
    if (readSync(fd, header, 0, 2, 0) !== 2 || header[0] !== 0x1f || header[1] !== 0x8b)
      throw new Error(UNSUPPORTED_INSTALL_FORMAT);
    if (source.size > MAX_BYTES) throw new Error("App archive exceeds the compressed size limit.");
    try {
      // The parent starts this worker as the leader of its own process group, so its PID is the
      // group ID. Written before the folder exists, the marker covers every file the group writes,
      // also when the parent dies: no cleanup removes the folder while that group lives.
      // @ref LLP 0003#installing-a-simulator-app — the marker comes first, or there is no folder
      writeFileSync(directory + KEPT_GROUP_SUFFIX, String(process.pid), {
        flag: "wx",
        mode: 0o600,
      });
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(
          "Previous app files still need cleanup. Retry the install or check the host logs.",
        );
      throw error;
    }
    const links = new Map<string, ArchiveLink>();
    const names = new Map<string, TarTypeFlag>();
    // The extraction folder is new and private. A folder or file that already exists under a new
    // spelling is another spelling of an earlier entry, so the file system decides what collides.
    // @ref LLP 0003#installing-a-simulator-app — refuse names the volume treats as one
    const conflict = (error: unknown) =>
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? new Error("App archive contains conflicting entries.")
        : error;
    const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
    // Each folder is made once, without `recursive`, under its exact archive spelling.
    const made = new Set<string>([""]);
    const makeFolder = (path: string) => {
      const missing: string[] = [];
      for (let folder = path; !made.has(folder); folder = parentOf(folder)) missing.push(folder);
      for (const folder of missing.reverse()) {
        try {
          mkdirSync(join(directory, folder), { mode: 0o700 });
        } catch (error) {
          throw conflict(error);
        }
        made.add(folder);
      }
    };
    const paths = new Map<string, boolean>([["", true]]);
    let bytes = 0,
      entries = 0;
    let compressed = 0;
    const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        const chunk = new Uint8Array(Math.min(64 * 1024, source.size - compressed));
        const read = chunk.length ? readSync(fd, chunk, 0, chunk.length, compressed) : 0;
        if (!read) controller.close();
        else {
          compressed += read;
          controller.enqueue(chunk.subarray(0, read));
        }
      },
    });
    const body = input
      .pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(appArchiveHeaders(MAX_BYTES, MAX_ENTRIES));
    const reader = body.getReader();
    // Let untar finish at the TAR terminator without canceling our reader. Drain
    // the remaining gzip stream below so a bad trailer cannot escape validation.
    const chunks = {
      [Symbol.asyncIterator]() {
        return {
          next: () => reader.read(),
          return: async () => ({ done: true as const, value: undefined }),
        };
      },
    };
    try {
      for await (const entry of untar(chunks)) {
        const name = entry.name;
        if (!safePath(name)) throw new Error("App archive contains an unsafe path.");
        bytes += entry.size;
        if (bytes > MAX_BYTES || ++entries > MAX_ENTRIES)
          throw new Error("App archive exceeds the expanded size limit.");
        const normalized = posix.normalize(name).replace(/\/$/, "").replace(/^\.$/, "");
        const previous = names.get(normalized);
        if (
          previous &&
          !(previous === TarTypeFlag.DIRECTORY && entry.typeflag === TarTypeFlag.DIRECTORY)
        )
          throw new Error("App archive contains conflicting entries.");
        names.set(normalized, entry.typeflag);
        const components = normalized.split("/");
        components.pop();
        while (components.length) {
          const parent = components.join("/");
          if (paths.get(parent) === false)
            throw new Error("App archive contains conflicting entries.");
          paths.set(parent, true);
          components.pop();
        }
        const directoryEntry = entry.typeflag === TarTypeFlag.DIRECTORY;
        if (paths.get(normalized) === true && !directoryEntry)
          throw new Error("App archive contains conflicting entries.");
        paths.set(normalized, directoryEntry);
        const destination = join(directory, normalized);
        if (entry.typeflag === TarTypeFlag.SYMLINK || entry.typeflag === TarTypeFlag.LINK) {
          const target = entry.linkname ?? "";
          if (!target || Buffer.byteLength(target) > 4096 || posix.isAbsolute(target))
            throw new Error("App archive contains an unsafe link.");
          links.set(normalized, {
            name: normalized,
            target,
            hard: entry.typeflag === TarTypeFlag.LINK,
          });
          // Reserve every parent before links exist. Filesystem aliases of a
          // required folder must collide instead of redirecting later writes.
          makeFolder(parentOf(normalized));
          continue;
        }
        if (entry.typeflag === TarTypeFlag.DIRECTORY) {
          makeFolder(normalized);
          continue;
        }
        makeFolder(parentOf(normalized));
        const mode = (entry.mode & 0o700) | 0o600;
        let output: number;
        try {
          output = openSync(
            destination,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            mode,
          );
        } catch (error) {
          throw conflict(error);
        }
        try {
          for await (const chunk of streamToAsyncIterable(entry.stream())) {
            let written = 0;
            while (written < chunk.length)
              written += writeSync(output, chunk, written, chunk.length - written);
          }
          fchmodSync(output, mode);
        } finally {
          closeSync(output);
        }
      }
      while (!(await reader.read()).done) {
        /* Validate the gzip trailer within the same stream budget. */
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    for (const name of names.keys()) {
      const parents = name.split("/");
      parents.pop();
      while (parents.length) {
        if (links.has(parents.join("/")))
          throw new Error("App archive contains an entry through a link.");
        parents.pop();
      }
    }
    const targets = new Map<string, string>();
    for (const link of links.values()) {
      const target = resolveAppSourceLink(link.name, paths, links);
      if (link.hard && paths.get(target) !== false)
        throw new Error("App archive contains an unsupported link target.");
      targets.set(link.name, target);
    }
    for (const link of links.values()) {
      const destination = join(directory, link.name);
      try {
        if (link.hard) linkSync(join(directory, targets.get(link.name)!), destination);
        else symlinkSync(link.target, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error("App archive contains conflicting entries.");
        throw error;
      }
    }
    // @ref LLP 0003#installing-a-simulator-app — pick the app like the EAS worker, but refuse several
    if (isAppBundle(directory)) return moveRootIntoBundle(directory, longestPathBytes(directory));
    return chooseApp(directory);
  } finally {
    closeSync(fd);
  }
}
