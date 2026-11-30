import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfoPlistError, infoPlistPackageType } from "../info-plist-package-type";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "info-plist-package-type-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const xml = (top: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${top}\n</plist>\n`;
const dict = (body: string) => xml(`<dict>\n${body}\n</dict>`);
const KEY = "<key>CFBundlePackageType</key>";

/** What plutil reads: the string value, null for another type or no key, or "unreadable". */
function plutilPackageType(file: string): string | null {
  if (spawnSync("plutil", ["-lint", "-s", file]).status !== 0) return "unreadable";
  const read = spawnSync(
    "plutil",
    ["-extract", "CFBundlePackageType", "raw", "-expect", "string", "-n", "-o", "-", file],
    { encoding: "utf8" },
  );
  return read.status === 0 ? read.stdout : null;
}

const readable: [string, string][] = [
  ["an app", dict(`${KEY}<string>APPL</string>`)],
  ["a framework", dict(`${KEY}<string>FMWK</string>`)],
  ["no key", dict("<key>CFBundleIdentifier</key><string>com.example</string>")],
  ["an empty dictionary", xml("<dict/>")],
  ["a padded string", dict(`${KEY}<string> APPL </string>`)],
  ["a trailing newline", dict(`${KEY}<string>APPL\n</string>`)],
  ["an empty string", dict(`${KEY}<string/>`)],
  ["data", dict(`${KEY}<data>APPL</data>`)],
  ["a dictionary", dict(`${KEY}<dict><key>APPL</key><string>x</string></dict>`)],
  ["an array", dict(`${KEY}<array><string>APPL</string></array>`)],
  ["an integer", dict(`${KEY}<integer>1</integer>`)],
  ["a boolean", dict(`${KEY}<true/>`)],
  ["a nested key", dict(`<key>N</key><dict>${KEY}<string>APPL</string></dict>`)],
  ["an array at the top", xml("<array><string>APPL</string></array>")],
  ["a string at the top", xml("<string>APPL</string>")],
  ["character references", dict(`${KEY}<string>A&#80;&#x50;L</string>`)],
  ["CDATA", dict(`${KEY}<string><![CDATA[APPL]]></string>`)],
  ["entities in the key", dict(`<key>CFBundle&#80;ackageType</key><string>APPL</string>`)],
  ["a padded key", dict(`<key> CFBundlePackageType</key><string>APPL</string>`)],
  ["comments", dict(`<!-- a -->${KEY}<!-- b --><string>APPL</string><!-- c -->`)],
  ["a non-ASCII value", dict(`${KEY}<string>APPLé</string>`)],
  ["other values first", dict(`<key>A</key><array><dict/></array>${KEY}<string>APPL</string>`)],
];

test.each(readable)("matches plutil for %s, as XML and as binary", (label, contents) => {
  const file = join(root, `${label.replace(/\W/g, "-")}.plist`);
  writeFileSync(file, contents);
  const expected = plutilPackageType(file);
  expect(expected).not.toBe("unreadable");
  expect(infoPlistPackageType(readFileSync(file))).toBe(expected);
  execFileSync("plutil", ["-convert", "binary1", file]);
  expect(readFileSync(file).subarray(0, 8).toString()).toBe("bplist00");
  expect(infoPlistPackageType(readFileSync(file))).toBe(expected);
});

/** A binary plist with one dictionary entry whose value is a UTF-16BE string. */
function utf16BinaryPlist(value: string): Buffer {
  const key = Buffer.concat([Buffer.from([0x5f, 0x10, 19]), Buffer.from("CFBundlePackageType")]);
  const string = Buffer.concat([
    Buffer.from([0x60 | value.length]),
    Buffer.from(value, "utf16le").swap16(),
  ]);
  const objects = [Buffer.from([0xd1, 1, 2]), key, string];
  const offsets: number[] = [];
  let at = 8;
  for (const object of objects) {
    offsets.push(at);
    at += object.length;
  }
  const trailer = Buffer.alloc(32);
  trailer[6] = 1;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(3n, 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...objects, Buffer.from(offsets), trailer]);
}

test("reads a UTF-16 string from a binary plist, as plutil does", () => {
  const file = join(root, "utf16.plist");
  writeFileSync(file, utf16BinaryPlist("APPL"));
  expect(plutilPackageType(file)).toBe("APPL");
  expect(infoPlistPackageType(readFileSync(file))).toBe("APPL");
});

const valid = utf16BinaryPlist("APPL");
const corrupt = (change: (bytes: Buffer) => void) => {
  const bytes = Buffer.from(valid);
  change(bytes);
  return bytes;
};

test.each([
  ["an empty file", ""],
  ["plain text", "APPL"],
  ["JSON", '{"CFBundlePackageType":"APPL"}'],
  ["text before the root", `x${dict(`${KEY}<string>APPL</string>`)}`],
  ["two root elements", `${dict("")}<plist/>`],
  ["a missing end tag", dict(`${KEY}<string>APPL`)],
  ["a mismatched end tag", dict(`${KEY}<string>APPL</key>`)],
  ["a bare ampersand", dict(`${KEY}<string>A&PL</string>`)],
  ["an unknown entity", dict(`${KEY}<string>&custom;</string>`)],
  ["a NUL character reference", dict(`${KEY}<string>&#0;</string>`)],
  [
    "a DTD internal subset",
    `<?xml version="1.0"?><!DOCTYPE plist [<!ENTITY a "APPL">]><plist><dict>${KEY}<string>&a;</string></dict></plist>`,
  ],
  ["a key without a value", dict(KEY)],
  ["text in the dictionary", dict(`x${KEY}<string>APPL</string>`)],
  ["a value in place of a key", dict(`<string>APPL</string><string>APPL</string>`)],
  ["the key twice", dict(`${KEY}<string>APPL</string>${KEY}<string>APPL</string>`)],
  ["too deep a nesting", xml(`${"<array>".repeat(300)}${"</array>".repeat(300)}`)],
  ["a truncated binary plist", valid.subarray(0, valid.length - 1)],
  ["a binary offset past the table", corrupt((bytes) => (bytes[bytes.length - 33 - 2] = 200))],
  ["a binary top object past the count", corrupt((bytes) => (bytes[bytes.length - 9] = 9))],
  ["a zero reference size", corrupt((bytes) => (bytes[bytes.length - 25] = 0))],
  ["a binary string past the table", corrupt((bytes) => (bytes[8 + 3 + 22] = 0x6f))],
])("throws for %s", (_label, contents) => {
  expect(() => infoPlistPackageType(Buffer.from(contents))).toThrow(InfoPlistError);
});

test("rejects 1 MiB of hostile text quickly", () => {
  for (const text of [
    `<plist${" ".repeat(1024 ** 2)}x>`,
    "<a>".repeat(350_000),
    "&".repeat(1024 ** 2),
    `<plist><dict>${"<!--".repeat(250_000)}`,
  ]) {
    const started = performance.now();
    expect(() => infoPlistPackageType(Buffer.from(text))).toThrow(InfoPlistError);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});
