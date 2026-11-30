import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { create } from "tar";
import { prepareAppInstall } from "../app-install-worker";

// Which bundle an archive installs. The rules match the EAS worker's `downloadBuildAsync`
// (expo/eas-cli#4984), except that several top-level apps are refused, not ranked.

let root: string;
let source: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-archive-selection-"));
  source = join(root, "source");
  await mkdir(source);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function plist(fields: Record<string, string>) {
  const body = Object.entries(fields)
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>\n`;
}

/** Writes an app bundle under `source`, with an executable named after the last id part. */
async function bundle(path: string, bundleId: string, packageType = "APPL") {
  const directory = join(source, path);
  const executable = bundleId.split(".").at(-1)!;
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "Info.plist"),
    plist({
      CFBundleIdentifier: bundleId,
      CFBundleExecutable: executable,
      CFBundlePackageType: packageType,
    }),
  );
  await writeFile(join(directory, executable), bundleId, { mode: 0o755 });
  return directory;
}

/** Packs `entries` from `cwd` and returns the prepared app, relative to the extraction folder. */
async function prepare(cwd: string, entries: string[], system = false) {
  const archive = join(root, "input.tgz");
  // node-tar's `create` did not finish on a hard link under Bun, so links use macOS tar.
  if (system)
    execFileSync("tar", ["-czf", archive, "-C", cwd, ...entries], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  else await create({ cwd, file: archive, gzip: true }, entries);
  const directory = join(root, "extracted");
  return { directory, app: relative(directory, await prepareAppInstall(archive, directory)) };
}

function bundleIdentifier(app: string) {
  return execFileSync(
    "plutil",
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")],
    { encoding: "utf8" },
  ).trim();
}

test("a flat archive with a nested watch app installs the root bundle", async () => {
  const app = await bundle("MyApp.app", "com.example.myapp");
  await bundle("MyApp.app/Watch/MyWatch.app", "com.example.myapp.watchkitapp");
  // `tar -czf app.tgz -C MyApp.app .` names entries `./Info.plist` and so on.
  const { directory, app: prepared } = await prepare(app, ["."]);
  expect(prepared).toBe("App.app");
  // The root entries moved into the bundle, so the folder holds nothing else.
  expect(readdirSync(directory)).toEqual(["App.app"]);
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.myapp");
  expect((await stat(join(directory, prepared, "myapp"))).mode & 0o100).toBe(0o100);
  expect(bundleIdentifier(join(directory, prepared, "Watch/MyWatch.app"))).toBe(
    "com.example.myapp.watchkitapp",
  );
});

test("a flat archive without a nested app installs the root bundle", async () => {
  const app = await bundle("Solo.app", "com.example.solo");
  const { directory, app: prepared } = await prepare(app, ["Info.plist", "solo"]);
  expect(prepared).toBe("App.app");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.solo");
});

test("a binary root Info.plist also marks the root bundle", async () => {
  const app = await bundle("Binary.app", "com.example.binary");
  await bundle("Binary.app/Watch/BinaryWatch.app", "com.example.binary.watchkitapp");
  execFileSync("plutil", ["-convert", "binary1", join(app, "Info.plist")]);
  expect((await readFile(join(app, "Info.plist"))).subarray(0, 8).toString()).toBe("bplist00");
  const { directory, app: prepared } = await prepare(app, ["."]);
  expect(prepared).toBe("App.app");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.binary");
});

test("a normal archive installs the outer bundle, not its watch app", async () => {
  await bundle("MyApp.app", "com.example.myapp");
  await bundle("MyApp.app/Watch/MyWatch.app", "com.example.myapp.watchkitapp");
  const { directory, app: prepared } = await prepare(source, ["MyApp.app"]);
  expect(prepared).toBe("MyApp.app");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.myapp");
});

test.each([
  ["a framework's Info.plist", plist({ CFBundlePackageType: "FMWK" })],
  ["an Info.plist without a package type", plist({ CFBundleIdentifier: "com.example.root" })],
  ["a file that is not a property list", "not a plist"],
])("%s at the root does not make the root the app", async (_label, contents) => {
  await bundle("Payload/Main.app", "com.example.main");
  await writeFile(join(source, "Info.plist"), contents);
  const { app } = await prepare(source, ["Info.plist", "Payload"]);
  expect(app).toBe("Payload/Main.app");
});

test("macOS metadata and dot entries are never apps", async () => {
  await bundle("MyApp.app", "com.example.myapp");
  // AppleDouble files and folders, as macOS tar and Archive Utility add them.
  await writeFile(join(source, "._MyApp.app"), "AppleDouble");
  await bundle("._Ghost.app", "com.example.ghost");
  await bundle("__MACOSX/MyApp.app", "com.example.metadata");
  await bundle("Payload/__MACOSX/Nested.app", "com.example.nested-metadata");
  await bundle(".hidden/Hidden.app", "com.example.hidden");
  const { app } = await prepare(source, [
    "MyApp.app",
    "._MyApp.app",
    "._Ghost.app",
    "__MACOSX",
    "Payload",
    ".hidden",
  ]);
  expect(app).toBe("MyApp.app");
});

test("files and links named like an app are not candidates", async () => {
  await bundle("ZMain.app", "com.example.zmain");
  await bundle("ZMain.app/Watch/Nested.app", "com.example.zmain.watchkitapp");
  await symlink("ZMain.app/Watch/Nested.app", join(source, "AAlias.app"));
  await writeFile(join(source, "Plain.app"), "not a bundle");
  const { app } = await prepare(source, ["AAlias.app", "Plain.app", "ZMain.app"]);
  expect(app).toBe("ZMain.app");
});

test.each([
  ["two top-level apps", ["A.app", "B.app"]],
  ["apps at different depths", ["Payload/A.app", "B.app"]],
  ["no app", ["readme"]],
])("an archive with %s is refused", async (_label, paths) => {
  for (const path of paths)
    if (path.endsWith(".app")) await bundle(path, `com.example.${path.replace(/\W/g, "")}`);
    else await writeFile(join(source, path), "no app");
  const tops = [...new Set(paths.map((path) => path.split("/")[0]!))];
  await expect(prepare(source, tops)).rejects.toThrow(
    "App archive must contain exactly one .app bundle.",
  );
});

test("the root bundle keeps its links and does not reuse an entry's name", async () => {
  const app = await bundle("Linked.app", "com.example.linked");
  // A root entry named like the bundle folder must stay inside the bundle.
  await bundle("Linked.app/App.app", "com.example.linked.inner");
  await mkdir(join(app, "Frameworks/Lib.framework"), { recursive: true });
  await writeFile(join(app, "Frameworks/Lib.framework/Lib"), "library");
  await symlink("Frameworks/Lib.framework", join(app, "Current"));
  await link(join(app, "linked"), join(app, "linked-copy"));
  const { directory, app: prepared } = await prepare(app, ["."], true);
  expect(prepared).toBe("App-1.app");
  expect(readdirSync(directory)).toEqual(["App-1.app"]);
  const wrapped = join(directory, prepared);
  expect(bundleIdentifier(wrapped)).toBe("com.example.linked");
  expect(bundleIdentifier(join(wrapped, "App.app"))).toBe("com.example.linked.inner");
  expect(await readlink(join(wrapped, "Current"))).toBe("Frameworks/Lib.framework");
  expect(await readFile(join(wrapped, "Current/Lib"), "utf8")).toBe("library");
  expect((await stat(join(wrapped, "linked-copy"))).ino).toBe(
    (await stat(join(wrapped, "linked"))).ino,
  );
});
