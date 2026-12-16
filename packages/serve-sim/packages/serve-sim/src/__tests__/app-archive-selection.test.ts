import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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
import { dirname, join, relative } from "node:path";
import { create } from "tar";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { prepareAppInstall } from "../app-install-worker";
import { redactHostPaths } from "../host-actions-utils";

// Which bundle an archive installs. The rules match the EAS worker's `downloadBuildAsync`
// (expo/eas-cli#4984), except that several apps are refused, not ranked, and dot folders
// still count when nothing else does.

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

const xml = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${body}</dict></plist>\n`;

function plist(fields: Record<string, string>) {
  return xml(
    Object.entries(fields)
      .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
      .join(""),
  );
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
async function prepare(cwd: string, entries: string[], system = false, directory?: string) {
  const archive = join(root, "input.tgz");
  // node-tar's `create` did not finish on a hard link under Bun, so links use macOS tar.
  if (system)
    execFileSync("tar", ["-czf", archive, "-C", cwd, ...entries], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  else await create({ cwd, file: archive, gzip: true }, entries);
  directory ??= join(root, "extracted");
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

test("a root Info.plist that is a link inside the archive counts", async () => {
  const app = await bundle("Linked.app", "com.example.linked");
  await bundle("Linked.app/Watch/LinkedWatch.app", "com.example.linked.watchkitapp");
  await mkdir(join(app, "Resources"));
  await writeFile(join(app, "Resources/Info.plist"), await readFile(join(app, "Info.plist")));
  await rm(join(app, "Info.plist"));
  await symlink("Resources/Info.plist", join(app, "Info.plist"));
  const { directory, app: prepared } = await prepare(app, ["."]);
  expect(prepared).toBe("App.app");
  expect(await readlink(join(directory, prepared, "Info.plist"))).toBe("Resources/Info.plist");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.linked");
});

test("a normal archive installs the outer bundle, not its watch app", async () => {
  await bundle("MyApp.app", "com.example.myapp");
  await bundle("MyApp.app/Watch/MyWatch.app", "com.example.myapp.watchkitapp");
  const { directory, app: prepared } = await prepare(source, ["MyApp.app"]);
  expect(prepared).toBe("MyApp.app");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.myapp");
});

test.each([
  ["a framework package type", plist({ CFBundlePackageType: "FMWK" })],
  ["no package type", plist({ CFBundleIdentifier: "com.example.root" })],
  ["a padded string", plist({ CFBundlePackageType: " APPL " })],
  ["a trailing newline", plist({ CFBundlePackageType: "APPL\n" })],
  // `plutil -extract … raw` prints these as `APPL`.
  ["data whose Base64 is APPL", xml("<key>CFBundlePackageType</key><data>APPL</data>")],
  [
    "a dictionary with the key APPL",
    xml("<key>CFBundlePackageType</key><dict><key>APPL</key><string>x</string></dict>"),
  ],
  [
    "the key only in a nested dictionary",
    xml("<key>Nested</key><dict><key>CFBundlePackageType</key><string>APPL</string></dict>"),
  ],
  [
    "an array at the top level",
    '<?xml version="1.0"?><plist version="1.0"><array><string>APPL</string></array></plist>',
  ],
])("a root Info.plist with %s does not make the root the app", async (_label, contents) => {
  await bundle("Payload/Main.app", "com.example.main");
  await writeFile(join(source, "Info.plist"), contents);
  const { app } = await prepare(source, ["Info.plist", "Payload"]);
  expect(app).toBe("Payload/Main.app");
});

const UNREADABLE = "The Info.plist at the root of the app archive is not a readable property list.";

test.each([
  ["a file that is not a property list", async () => writeFile(join(source, "Info.plist"), "x")],
  [
    "a JSON property list",
    async () => {
      await writeFile(join(source, "Info.plist"), plist({ CFBundlePackageType: "APPL" }));
      execFileSync("plutil", ["-convert", "json", join(source, "Info.plist")]);
    },
  ],
  ["a folder", async () => mkdir(join(source, "Info.plist"))],
  [
    "a link to a folder",
    async () => {
      await mkdir(join(source, "Folder"));
      await symlink("Folder", join(source, "Info.plist"));
    },
  ],
])("a root Info.plist that is %s fails the install", async (_label, write) => {
  await bundle("Payload/Main.app", "com.example.main");
  await bundle("Payload/Main.app/Watch/W.app", "com.example.main.watchkitapp");
  await write();
  await expect(prepare(source, readdirSync(source))).rejects.toThrow(UNREADABLE);
});

test("a root Info.plist larger than 1 MiB fails the install", async () => {
  await bundle("Payload/Main.app", "com.example.main");
  await writeFile(
    join(source, "Info.plist"),
    plist({ CFBundlePackageType: "APPL", Padding: "x".repeat(1024 ** 2) }),
  );
  await expect(prepare(source, ["Info.plist", "Payload"])).rejects.toThrow(
    "The Info.plist at the root of the app archive is larger than 1 MiB.",
  );
});

test("macOS metadata and dot entries are never apps when another app exists", async () => {
  await bundle("MyApp.app", "com.example.myapp");
  // AppleDouble files and folders, as macOS tar and Archive Utility add them.
  await writeFile(join(source, "._MyApp.app"), "AppleDouble");
  await bundle("._Ghost.app", "com.example.ghost");
  await bundle("__MACOSX/MyApp.app", "com.example.metadata");
  await bundle("Payload/__MACOSX/Nested.app", "com.example.nested-metadata");
  // EAS skips dot folders, so an app outside them wins.
  await bundle(".hidden/Hidden.app", "com.example.hidden");
  await bundle(".Dot.app", "com.example.dot");
  const { app } = await prepare(source, readdirSync(source));
  expect(app).toBe("MyApp.app");
});

test.each([
  [".build/Debug-iphonesimulator/MyApp.app"],
  [".derivedData/Build/Products/Debug-iphonesimulator/MyApp.app"],
  [".MyApp.app"],
])("an app only in a dot folder still installs: %s", async (path) => {
  await bundle(path, "com.example.myapp");
  await bundle(`${path}/Watch/MyWatch.app`, "com.example.myapp.watchkitapp");
  await writeFile(join(source, "._MyApp.app"), "AppleDouble");
  const { app } = await prepare(source, readdirSync(source));
  expect(app).toBe(path);
});

test.each([
  ["only __MACOSX", ["__MACOSX/MyApp.app"]],
  ["only AppleDouble folders", ["._MyApp.app", ".build/._Other.app"]],
  ["no app", []],
])("an archive with %s has no app", async (_label, paths) => {
  for (const path of paths) await bundle(path, "com.example.metadata");
  await writeFile(join(source, "readme"), "no app");
  await expect(prepare(source, readdirSync(source))).rejects.toThrow(
    "App archive contains no .app bundle.",
  );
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
  ["two top-level apps", ["B.app", "A.app"], '2 .app bundles ("A.app", "B.app")'],
  [
    "apps at different depths",
    ["Payload/A.app", "B.app"],
    '2 .app bundles ("B.app", "Payload/A.app")',
  ],
  [
    "more apps than the message lists",
    ["E.app", "D.app", "C.app", "B.app", "A.app"],
    '5 .app bundles ("A.app", "B.app", "C.app", …)',
  ],
  [
    "two apps in dot folders",
    [".build/A.app", ".build/B.app"],
    '2 .app bundles (".build/A.app", ".build/B.app")',
  ],
])("an archive with %s is refused", async (_label, paths, listed) => {
  for (const path of paths) await bundle(path, `com.example.${path.replace(/\W/g, "")}`);
  await expect(prepare(source, readdirSync(source))).rejects.toThrow(
    `App archive contains ${listed}. Keep one.`,
  );
});

test("the refusal names stay short, printable, quoted, and intact after redaction", async () => {
  const long = `${"Long".repeat(20)}.app`;
  await bundle(long, "com.example.long");
  await bundle("Bad\nName‮ .app", "com.example.bad");
  // Names that read as several entries or as prose.
  await bundle("A.app, B.app", "com.example.comma");
  await bundle('Q"(x).app', "com.example.quote");
  const failure = await prepare(source, readdirSync(source)).catch((error: Error) => error);
  const message = (failure as Error).message;
  expect(message).toBe(
    `App archive contains 4 .app bundles ("A.app, B.app", "Bad?Name??.app", "…${long.slice(-59)}", …). Keep one.`,
  );
  expect(redactHostPaths(message)).toBe(message);
});

test("a quote in a name is escaped", async () => {
  await bundle('Q"(x).app', "com.example.quote");
  await bundle("R.app", "com.example.r");
  await expect(prepare(source, readdirSync(source))).rejects.toThrow(
    'App archive contains 2 .app bundles ("Q\\"(x).app", "R.app"). Keep one.',
  );
});

test("a name that looks like a host path survives redaction", async () => {
  await bundle("Payload/var/folders/x/V.app", "com.example.tmp");
  await bundle("W.app", "com.example.w");
  const failure = await prepare(source, readdirSync(source)).catch((error: Error) => error);
  const message = (failure as Error).message;
  expect(message).toBe(
    'App archive contains 2 .app bundles ("W.app", "Payload\\/var\\/folders\\/x\\/V.app"). Keep one.',
  );
  expect(redactHostPaths(message)).toBe(message);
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

test.each([
  ["a file", async (app: string) => writeFile(join(app, "App.app"), "file")],
  ["a link", async (app: string) => symlink("linked", join(app, "App.app"))],
])("a root %s named App.app moves into App-1.app", async (_label, write) => {
  const app = await bundle("Linked.app", "com.example.linked");
  await write(app);
  const { directory, app: prepared } = await prepare(app, ["."]);
  expect(prepared).toBe("App-1.app");
  expect(readdirSync(directory)).toEqual(["App-1.app"]);
  expect(readdirSync(join(directory, prepared)).sort()).toEqual([
    "App.app",
    "Info.plist",
    "linked",
  ]);
});

test("a root entry that differs from App.app only in case does not block the move", async () => {
  const app = await bundle("Cased.app", "com.example.cased");
  await mkdir(join(app, "app.APP"));
  await writeFile(join(app, "app.APP/file"), "inside");
  const { directory, app: prepared } = await prepare(app, ["."]);
  // On a case-insensitive volume the names collide, so the bundle takes the next name.
  const probe = join(root, "probe");
  await mkdir(join(probe, "app.APP"), { recursive: true });
  expect(prepared).toBe(existsSync(join(probe, "App.app")) ? "App-1.app" : "App.app");
  expect(await readFile(join(directory, prepared, "app.APP/file"), "utf8")).toBe("inside");
  expect(bundleIdentifier(join(directory, prepared))).toBe("com.example.cased");
});

test("a move that would make a path too long fails before it moves anything", async () => {
  const app = await bundle("Long.app", "com.example.long");
  const name = "f".repeat(250);
  await writeFile(join(app, name), "x");
  // The longest entry still fits once extracted, but not inside the new App.app folder.
  // macOS allows 1023 bytes per path, after links such as /var are resolved, and 255 per name.
  // The install folder is under a resolved path too (UPLOAD_DIR).
  const target = 1023 - 1 - name.length - 4;
  let directory = realpathSync(root);
  for (let room = target - directory.length - 1; room > 0; room = target - directory.length - 1)
    directory = join(directory, "d".repeat(Math.min(200, room)));
  await mkdir(dirname(directory), { recursive: true });
  expect(join(directory, name).length).toBeLessThanOrEqual(1023);
  expect(join(directory, "App.app", name).length).toBeGreaterThan(1023);
  await expect(prepare(app, ["Info.plist", "long", name], false, directory)).rejects.toThrow(
    "App archive contains a path that is too long to install.",
  );
  expect(readdirSync(directory).sort()).toEqual(["Info.plist", name, "long"].sort());
});

/** A binary plist from objects; object 0 is the top. */
function binaryPlist(objects: Buffer[], offsetSize = 1, refSize = 1) {
  const offsets: number[] = [];
  let next = 8;
  for (const object of objects) {
    offsets.push(next);
    next += object.length;
  }
  const table = Buffer.alloc(offsets.length * offsetSize);
  offsets.forEach((offset, i) => table.writeUIntBE(offset, i * offsetSize, offsetSize));
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(offsets.length), 8);
  trailer.writeBigUInt64BE(BigInt(next), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...objects, table, trailer]);
}
const ascii = (text: string) =>
  Buffer.concat([
    Buffer.from(text.length < 15 ? [0x50 | text.length] : [0x5f, 0x10, text.length]),
    Buffer.from(text),
  ]);
const APP = "<key>CFBundlePackageType</key><string>APPL</string>";

/** A flat archive with a watch app, whose root Info.plist holds `info`. */
async function flatWithWatch(info: string | Buffer) {
  const app = await bundle("MyApp.app", "com.example.myapp");
  await bundle("MyApp.app/Watch/MyWatch.app", "com.example.myapp.watchkitapp");
  await writeFile(join(app, "Info.plist"), info);
  return app;
}

// plutil refuses each of these, so the install fails instead of picking the watch app.
test.each([
  ["an incomplete nested dictionary", xml(`${APP}<key>X</key><dict><key>a</key></dict>`)],
  ["an unknown value", xml(`${APP}<key>X</key><bogus/>`)],
  ["an empty <data/>", xml(`${APP}<key>X</key><data/>`)],
  ["an upper-case <STRING>", xml("<key>CFBundlePackageType</key><STRING>APPL</STRING>")],
  [
    "a bad binary reference in another entry",
    binaryPlist([
      Buffer.from([0xd2, 1, 2, 3, 9]),
      ascii("CFBundlePackageType"),
      ascii("V"),
      ascii("APPL"),
    ]),
  ],
])("a root Info.plist with %s fails the install", async (_label, info) => {
  await expect(prepare(await flatWithWatch(info), ["."])).rejects.toThrow(UNREADABLE);
});

test.each([
  ["an OpenStep plist", "{ CFBundlePackageType = APPL; }"],
  ["an OpenStep string", "APPL"],
  ["OpenStep data with digits", "<1234>"],
  ["OpenStep data with hex letters", "<abcd>"],
  [
    "OpenStep text that starts like a binary header",
    "bplistFoo = bar; CFBundlePackageType = APPL;",
  ],
  ["OpenStep text with a binary version", "bplist00 = bar; CFBundlePackageType = APPL;"],
  // Without a <plist> root, the processing instruction does not matter.
  ["XML without a <plist> root", `<dict>${APP}</dict>`],
  [
    "XML without a <plist> root after a processing instruction",
    `<?build stamp?><dict>${APP}</dict>`,
  ],
])(
  "a root Info.plist that is %s fails the install, though plutil reads it",
  async (_label, info) => {
    await expect(prepare(await flatWithWatch(info), ["."])).rejects.toThrow(UNREADABLE);
  },
);

/** Text as UTF-32 with a byte order mark, which Node cannot encode on its own. */
function utf32(text: string, bigEndian: boolean) {
  const points = Array.from(text, (character) => character.codePointAt(0)!);
  const bytes = Buffer.alloc(4 * (points.length + 1));
  [0xfeff, ...points].forEach((point, i) =>
    bigEndian ? bytes.writeUInt32BE(point, 4 * i) : bytes.writeUInt32LE(point, 4 * i),
  );
  return bytes;
}

test.each([
  ["64 spaces", `${" ".repeat(64)}${xml(APP)}`],
  ["a comment before <plist>", `<!-- built --><plist version="1.0"><dict>${APP}</dict></plist>`],
  [
    "a processing instruction before <plist>",
    `<?build stamp?><plist version="1.0"><dict>${APP}</dict></plist>`,
  ],
  ["UTF-32LE with a byte order mark", utf32(xml(APP), false)],
  ["UTF-32BE with a byte order mark", utf32(xml(APP), true)],
])("XML after %s still marks the root bundle", async (_label, info) => {
  const { app } = await prepare(await flatWithWatch(info), ["."]);
  expect(app).toBe("App.app");
});

test("a large binary plist without APPL leads to the search, not a plutil failure", async () => {
  // 400,000 snowmen: about 800 KB as UTF-16 in the plist, 1.2 MB as UTF-8 from plutil.
  const file = join(root, "large.plist");
  writeFileSync(
    file,
    xml(`<key>CFBundlePackageType</key><string>${"\u2603".repeat(400_000)}</string>`),
  );
  execFileSync("plutil", ["-convert", "binary1", file]);
  const info = await readFile(file);
  expect(info.length).toBeLessThan(1024 ** 2);
  expect((await prepare(await flatWithWatch(info), ["."])).app).toBe("Watch/MyWatch.app");
});

/** What the worker must do with a root Info.plist, from the host plutil's verdict. */
function plutilOutcome(info: string | Buffer): "refuses" | "App.app" | "Watch/MyWatch.app" {
  const file = join(root, "verdict.plist");
  writeFileSync(file, info);
  if (spawnSync("plutil", ["-lint", "-s", file]).status !== 0) return "refuses";
  const read = spawnSync(
    "plutil",
    ["-extract", "CFBundlePackageType", "raw", "-expect", "string", "-n", "-o", "-", file],
    { encoding: "utf8" },
  );
  return read.status === 0 && read.stdout === "APPL" ? "App.app" : "Watch/MyWatch.app";
}

// Cases where a hand-written reader and plutil disagreed. The worker follows plutil.
const twoKeys = binaryPlist([
  Buffer.from([0xd2, 1, 1, 2, 3]),
  ascii("CFBundlePackageType"),
  ascii("FMWK"),
  ascii("APPL"),
]);
const objects256 = [Buffer.from([0xd1, 1, 2]), ascii("CFBundlePackageType"), ascii("APPL")];
while (objects256.length < 256) objects256.push(Buffer.from([0x09]));
test.each([
  [
    "a reference with 8 digits",
    xml("<key>CFBundlePackageType</key><string>&#00000065;PPL</string>"),
  ],
  [
    "a reference with 9 digits",
    xml("<key>CFBundlePackageType</key><string>&#000000065;PPL</string>"),
  ],
  [
    "a reference with 20 digits",
    xml("<key>CFBundlePackageType</key><string>&#99999999999999999999;</string>"),
  ],
  ["a <!--> comment start", xml(`<!-->${APP}<!-- x -->`)],
  ["a <!--> comment start and CDATA", xml(`<!-->${APP}<![CDATA[-->]]>${APP}`)],
  [
    "an encoding inside standalone",
    `<?xml version="1.0" standalone="encoding='bogus'"?><plist version="1.0"><dict>${APP}</dict></plist>`,
  ],
  [
    "UTF-7 named inside standalone",
    `<?xml version="1.0" standalone="encoding='utf-7'"?><plist version="1.0"><dict><key>CFBundlePackageType</key><string>AP+AFA-L</string></dict></plist>`,
  ],
  ["the key twice in XML", xml(`<key>CFBundlePackageType</key><string>FMWK</string>${APP}`)],
  ["the key twice in binary", twoKeys],
  ["256 binary objects with 1-byte references", binaryPlist(objects256, 2, 1)],
  [
    "a 1-byte offset table after byte 255",
    binaryPlist([
      Buffer.from([0xd1, 1, 2]),
      ascii("CFBundlePackageType"),
      ascii("APPL"),
      Buffer.concat([Buffer.from([0x4f, 0x10, 240]), Buffer.alloc(240)]),
    ]),
  ],
  ["UTF-16LE XML", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml(APP), "utf16le")])],
  [
    "UTF-16BE XML",
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(xml(APP), "utf16le").swap16()]),
  ],
])("a root Info.plist with %s gets plutil's answer", async (_label, info) => {
  const expected = plutilOutcome(info);
  const prepared = prepare(await flatWithWatch(info), ["."]);
  if (expected === "refuses") await expect(prepared).rejects.toThrow(UNREADABLE);
  else expect((await prepared).app).toBe(expected);
});

/** A gzip tar from raw headers, so names can differ only in case or normalization. */
async function prepareEntries(
  entries: [name: string, type: "File" | "Directory", body?: string][],
) {
  const blocks = entries.flatMap(([name, type, body = ""]) => {
    const header = new Header({ path: name, type, size: Buffer.byteLength(body), mode: 0o755 });
    header.encode();
    const padded = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
    padded.write(body);
    return [Buffer.from(header.block!), padded];
  });
  const archive = join(root, "raw.tgz");
  await writeFile(archive, gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
  return prepareAppInstall(archive, join(root, "extracted"));
}

/** Whether this volume treats two names as one. */
function collide(first: string, second: string) {
  const probe = join(root, `probe-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(probe, first), { recursive: true });
  return existsSync(join(probe, second));
}

const INFO = plist({ CFBundlePackageType: "APPL" });
test.each([
  ["case", "__MACOSX", "__macosx"],
  ["composed and decomposed accents", "Ké", "Ké"],
  ["a Kelvin sign", "Key", "Key"],
  ["ß and ss", "Straße", "Strasse"],
  ["ß and ẞ", "Straße", "Straẞe"],
  // Names that a wide Unicode fold would join, but APFS keeps apart.
  ["a superscript digit", "x²", "x2"],
  ["full-width and ASCII", "Ａ", "A"],
  ["a dotless i", "ı", "i"],
  ["half-width and full-width katakana", "ｱ", "ア"],
  ["a circled digit", "icon①", "icon1"],
])(
  "folders that differ by %s conflict only when the volume joins them",
  async (_label, first, second) => {
    // A folder of each spelling, the second holding the app, as in `__macosx/Real.app`.
    const prepared = prepareEntries([
      [`${first}/`, "Directory"],
      [`${second}/MyApp.app/Info.plist`, "File", INFO],
    ]);
    if (collide(first, second))
      await expect(prepared).rejects.toThrow("App archive contains conflicting entries.");
    else expect(relative(join(root, "extracted"), await prepared)).toBe(`${second}/MyApp.app`);
  },
);

test.each([
  ["a superscript digit", "x².png", "x2.png"],
  ["full-width and ASCII", "Ａ.txt", "A.txt"],
  ["case", "Foo.dat", "foo.dat"],
  ["ẞ and ss", "ẞ", "ss"],
])(
  "files that differ by %s conflict only when the volume joins them",
  async (_label, first, second) => {
    const prepared = prepareEntries([
      ["MyApp.app/Info.plist", "File", INFO],
      [`MyApp.app/${first}`, "File", "first"],
      [`MyApp.app/${second}`, "File", "second"],
    ]);
    if (collide(first, second))
      await expect(prepared).rejects.toThrow("App archive contains conflicting entries.");
    else {
      const app = await prepared;
      expect(await readFile(join(app, first), "utf8")).toBe("first");
      expect(await readFile(join(app, second), "utf8")).toBe("second");
    }
  },
);

test("the same spelling twice is not a conflict", async () => {
  const app = await prepareEntries([
    ["Ké/", "Directory"],
    ["Ké/", "Directory"],
    ["Ké/MyApp.app/Info.plist", "File", INFO],
  ]);
  expect(relative(join(root, "extracted"), app)).toBe("Ké/MyApp.app");
});
