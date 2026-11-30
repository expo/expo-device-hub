import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfoPlistError, infoPlistPackageType } from "../info-plist-package-type";

// The worker trusts this reader only if it accepts nothing that plutil refuses, and reads the
// same CFBundlePackageType as plutil whenever both accept a plist.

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
const APP = `${KEY}<string>APPL</string>`;

let files = 0;
function file(contents: string | Buffer) {
  const path = join(root, `${files++}.plist`);
  writeFileSync(path, contents);
  return path;
}

/** plutil's verdict: the string value, null for another type or no key, or "refuses". */
function plutil(path: string): string | null {
  if (spawnSync("plutil", ["-lint", "-s", path]).status !== 0) return "refuses";
  const read = spawnSync(
    "plutil",
    ["-extract", "CFBundlePackageType", "raw", "-expect", "string", "-n", "-o", "-", path],
    { encoding: "utf8" },
  );
  return read.status === 0 ? read.stdout : null;
}

function ours(bytes: Buffer): string | null {
  try {
    return infoPlistPackageType(bytes);
  } catch (error) {
    expect(error).toBeInstanceOf(InfoPlistError);
    return "refuses";
  }
}

const readable: [string, string][] = [
  ["an app", dict(APP)],
  ["a framework", dict(`${KEY}<string>FMWK</string>`)],
  ["no key", dict("<key>CFBundleIdentifier</key><string>com.example</string>")],
  ["an empty dictionary", xml("<dict/>")],
  ["a padded string", dict(`${KEY}<string> APPL </string>`)],
  ["a trailing newline", dict(`${KEY}<string>APPL\n</string>`)],
  ["an empty string", dict(`${KEY}<string/>`)],
  ["data", dict(`${KEY}<data>APPL</data>`)],
  ["empty data", dict(`${KEY}<data></data>`)],
  ["a dictionary", dict(`${KEY}<dict><key>APPL</key><string>x</string></dict>`)],
  ["an array", dict(`${KEY}<array><string>APPL</string></array>`)],
  ["an integer", dict(`${KEY}<integer>+18446744073709551615</integer>`)],
  ["a real", dict(`${KEY}<real>.5e-3</real>`)],
  ["a date", dict(`${KEY}<date>2020-01-02T03:04:05Z</date>`)],
  ["a boolean", dict(`${KEY}<true/>`)],
  ["a nested key", dict(`<key>N</key><dict>${APP}</dict>`)],
  ["an array at the top", xml("<array><string>APPL</string></array>")],
  ["a string at the top", xml("<string>APPL</string>")],
  ["character references", dict(`${KEY}<string>A&#80;&#x50;L</string>`)],
  ["leading zeros", dict(`${KEY}<string>&#0000065;&#x0050;PL</string>`)],
  ["a NUL character reference", dict(`${KEY}<string>APPL&#0;</string>`)],
  ["CDATA", dict(`${KEY}<string>A<![CDATA[PP]]>L</string>`)],
  ["]]> in a string", dict(`${KEY}<string>APPL]]></string>`)],
  ["control characters", dict(`${KEY}<string>APPL\u0001</string>`)],
  ["entities in the key", dict(`<key>CFBundle&#80;ackageType</key><string>APPL</string>`)],
  ["a padded key", dict(`<key> CFBundlePackageType</key><string>APPL</string>`)],
  ["comments", dict(`<!-- a -- b -->${KEY}<!-- b --><string>APPL</string><!-- c -->`)],
  ["a key in a value's place", dict(`${KEY}<key>APPL</key>`)],
  ["attributes on values", dict(`<key a="1">CFBundlePackageType</key><string b='2'>APPL</string>`)],
  ["no declaration", `<plist version="1.0"><dict>${APP}</dict></plist>`],
  ["spaces in end tags", dict(`${KEY}<string>APPL</string >`)],
  ["a non-ASCII value", dict(`${KEY}<string>APPLé</string>`)],
  ["other values first", dict(`<key>A</key><array><dict/></array>${APP}`)],
];

test.each(readable)("reads %s as plutil does, as XML and as binary", (_label, contents) => {
  const path = file(contents);
  const expected = plutil(path);
  expect(expected).not.toBe("refuses");
  expect(ours(readFileSync(path))).toBe(expected);
  execFileSync("plutil", ["-convert", "binary1", path]);
  expect(readFileSync(path).subarray(0, 8).toString()).toBe("bplist00");
  expect(ours(readFileSync(path))).toBe(expected);
});

test.each([
  ["UTF-16LE", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dict(APP), "utf16le")])],
  [
    "UTF-16BE",
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(dict(APP), "utf16le").swap16()]),
  ],
  [
    "UTF-16LE declared as UTF-16",
    Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(dict(APP).replace("UTF-8", "UTF-16"), "utf16le"),
    ]),
  ],
  [
    "UTF-8 with a byte order mark",
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(dict(APP))]),
  ],
])("reads a %s XML plist as plutil does", (_label, contents) => {
  expect(plutil(file(contents))).toBe("APPL");
  expect(ours(contents)).toBe("APPL");
});

// ---- Binary plists built by hand ----

const ascii = (text: string) =>
  Buffer.concat([
    Buffer.from(text.length < 15 ? [0x50 | text.length] : [0x5f, 0x10, text.length]),
    Buffer.from(text, "latin1"),
  ]);
/** A binary plist from objects; object 0 is the top. References are `refSize` bytes. */
function binary(
  objects: Buffer[],
  { gap = 0, offsets, size = 1 }: { gap?: number; offsets?: number[]; size?: number } = {},
) {
  const at: number[] = [];
  let next = 8;
  for (const object of objects) {
    at.push(next);
    next += object.length;
  }
  const entries = offsets ?? at;
  const table = Buffer.alloc(entries.length * size);
  entries.forEach((offset, i) => table.writeUIntBE(offset, i * size, size));
  const trailer = Buffer.alloc(32);
  trailer[6] = size;
  trailer[7] = size;
  trailer.writeBigUInt64BE(BigInt(entries.length), 8);
  trailer.writeBigUInt64BE(BigInt(next), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...objects, table, Buffer.alloc(gap), trailer]);
}
/** {CFBundlePackageType: APPL, V: value}, with the value as object 4. */
const app = (value: Buffer, top = [0xd2, 1, 2, 3, 4]) =>
  binary([Buffer.from(top), ascii("CFBundlePackageType"), ascii("V"), ascii("APPL"), value]);
const utf16String = (text: string) =>
  Buffer.concat([Buffer.from([0x60 | text.length]), Buffer.from(text, "utf16le").swap16()]);

test.each([
  ["a plain value", app(Buffer.from([0x09]))],
  [
    "a UTF-16 value",
    binary([Buffer.from([0xd1, 1, 2]), ascii("CFBundlePackageType"), utf16String("APPL")]),
  ],
  ["null", app(Buffer.from([0x00]))],
  ["a 16-byte integer", app(Buffer.concat([Buffer.from([0x14]), Buffer.alloc(16)]))],
  ["a UID", app(Buffer.from([0x80, 1]))],
  [
    "a 16-byte UID that fits in 32 bits",
    app(
      Buffer.concat([Buffer.from([0x8f]), Buffer.alloc(12), Buffer.from([0xff, 0xff, 0xff, 0xff])]),
    ),
  ],
  ["a set", app(Buffer.from([0xc1, 3]))],
  ["a byte above 0x7f in an ASCII string", app(Buffer.from([0x51, 0xe9]))],
  ["an unpaired surrogate", app(Buffer.from([0x61, 0xd8, 0x00]))],
  [
    "an unreachable object with a bad marker",
    binary([
      Buffer.from([0xd1, 1, 2]),
      ascii("CFBundlePackageType"),
      ascii("APPL"),
      Buffer.from([0xff]),
    ]),
  ],
])("reads a binary plist with %s as plutil does", (_label, contents) => {
  const expected = plutil(file(contents));
  expect(expected).toBe("APPL");
  expect(ours(contents)).toBe(expected);
});

// Every case here makes plutil refuse the plist, so the reader must refuse it too.
test.each([
  ["an incomplete nested dictionary", dict(`${APP}<key>X</key><dict><key>a</key></dict>`)],
  ["an unknown element", dict(`${APP}<key>X</key><bogus/>`)],
  ["an upper-case element", dict(`${KEY}<STRING>APPL</STRING>`)],
  ["an entity named after an object property", dict(`${KEY}<string>&valueOf;</string>`)],
  ["the constructor entity", dict(`${KEY}<string>&constructor;</string>`)],
  ["an empty <data/>", dict(`${APP}<key>D</key><data/>`)],
  ["CDATA in data", dict(`${APP}<key>D</key><data><![CDATA[AAAA]]></data>`)],
  ["a reference in an integer", dict(`${APP}<key>I</key><integer>&#49;</integer>`)],
  ["CDATA in an integer", dict(`${APP}<key>I</key><integer><![CDATA[1]]></integer>`)],
  ["an integer out of range", dict(`${APP}<key>I</key><integer>18446744073709551616</integer>`)],
  ["a comment in a string", dict(`${KEY}<string>AP<!-- x -->PL</string>`)],
  ["a surrogate reference", dict(`${KEY}<string>&#xD800;</string>`)],
  ["a bare ampersand", dict(`${KEY}<string>A&PL</string>`)],
  ["a missing end tag", dict(`${KEY}<string>APPL`)],
  ["a mismatched end tag", dict(`${KEY}<string>APPL</key>`)],
  ["a key without a value", dict(`${APP}<key>A</key>`)],
  ["text in a dictionary", dict(`x${APP}`)],
  ["two values in <plist>", xml(`<dict>${APP}</dict><dict/>`)],
  ["an empty <plist>", '<?xml version="1.0"?><plist version="1.0"></plist>'],
  [
    "invalid UTF-8",
    Buffer.concat([
      Buffer.from(dict(`${KEY}<string>`)),
      Buffer.from([0xc3]),
      Buffer.from("</string></dict></plist>"),
    ]),
  ],
  ["an empty file", ""],
  ["a JSON plist", '{"CFBundlePackageType":"APPL"}'],
  ["a truncated binary plist", app(Buffer.from([0x09])).subarray(0, -1)],
  ["a bad reference in an unrelated entry", app(Buffer.from([0x09]), [0xd2, 1, 2, 3, 9])],
  ["a binary container that contains itself", app(Buffer.from([0xa1, 4]))],
  [
    "a binary dictionary key that is not a string",
    binary([Buffer.from([0xd1, 1, 2]), Buffer.from([0x10, 1]), ascii("APPL")]),
  ],
  ["a 2-byte binary real", app(Buffer.from([0x21, 0, 0]))],
  ["a binary fill byte", app(Buffer.from([0x0f]))],
  ["a binary UID above 32 bits", app(Buffer.from([0x84, 1, 0, 0, 0, 0]))],
  [
    "an offset past the objects",
    binary([Buffer.from([0xd1, 1, 2]), ascii("CFBundlePackageType"), ascii("APPL")], {
      offsets: [8, 11, 250],
    }),
  ],
])("refuses %s, as plutil does", (_label, contents) => {
  const bytes = Buffer.from(contents);
  expect(plutil(file(bytes))).toBe("refuses");
  expect(ours(bytes)).toBe("refuses");
});

test("refuses a gap between the binary offset table and the trailer, as plutil does", () => {
  const bytes = binary([Buffer.from([0xd1, 1, 2]), ascii("CFBundlePackageType"), ascii("APPL")], {
    gap: 3,
  });
  expect(plutil(file(bytes))).toBe("refuses");
  expect(ours(bytes)).toBe("refuses");
});

// plutil reads these, but the reader refuses them; the install then fails with a clear error.
test.each([
  ["the key twice in XML", dict(`${APP}${APP}`)],
  [
    "the key twice in binary",
    binary([Buffer.from([0xd2, 1, 1, 2, 2]), ascii("CFBundlePackageType"), ascii("APPL")]),
  ],
  ["text after </plist>", `${dict(APP)}x`],
  ["a processing instruction after </plist>", `${dict(APP)}<?pi?>`],
  ["a value before <plist>", `<string/>${dict(APP)}`],
  ["an OpenStep plist", "{ CFBundlePackageType = APPL; }"],
  ["an OpenStep string", "APPL"],
  ["bplist01", Buffer.concat([Buffer.from("bplist01"), app(Buffer.from([0x09])).subarray(8)])],
  [
    "a declared Latin-1 encoding",
    '<?xml version="1.0" encoding="ISO-8859-1"?><plist><dict><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  ],
  [
    "XML 1.1",
    '<?xml version="1.1"?><plist><dict><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  ],
  [
    "255 nested XML arrays",
    dict(`${APP}<key>A</key>${"<array>".repeat(254)}${"</array>".repeat(254)}`),
  ],
  ["an integer with a hex prefix", dict(`${APP}<key>I</key><integer>0x10</integer>`)],
  ["lenient Base64", dict(`${APP}<key>D</key><data>A</data>`)],
])("refuses %s, which plutil reads", (_label, contents) => {
  const bytes = Buffer.from(contents);
  expect(plutil(file(bytes))).not.toBe("refuses");
  expect(ours(bytes)).toBe("refuses");
});

test("refuses 255 nested binary containers", () => {
  // Object 0 is the top dictionary; objects 1-254 are arrays that each hold the next one.
  const ref = (n: number) => [n >> 8, n & 0xff];
  const objects = [Buffer.from([0xd1, ...ref(256), ...ref(1)])];
  for (let i = 1; i < 255; i++) objects.push(Buffer.from([0xa1, ...ref(i + 1)]));
  objects.push(Buffer.from([0x09]), ascii("CFBundlePackageType"));
  const bytes = binary(objects, { size: 2 });
  expect(plutil(file(bytes))).not.toBe("refuses");
  expect(ours(bytes)).toBe("refuses");
});

test("reads hostile binary and XML plists of 1 MiB quickly", () => {
  // Every key and value is one long string, so a reader that decodes each key takes seconds.
  const hostile = (utf16: boolean) => {
    const entries = 261_000;
    const length = 524_000;
    const top = Buffer.alloc(6 + 2 * entries, 1);
    top[0] = 0xdf;
    top[1] = 0x12;
    top.writeUInt32BE(entries, 2);
    const string = Buffer.alloc(6 + length, utf16 ? 0 : 0x61);
    string[0] = utf16 ? 0x6f : 0x5f;
    string[1] = 0x12;
    string.writeUInt32BE(utf16 ? length / 2 : length, 2);
    const table = Buffer.alloc(8);
    table.writeUInt32BE(8, 0);
    table.writeUInt32BE(8 + top.length, 4);
    const trailer = Buffer.alloc(32);
    trailer[6] = 4;
    trailer[7] = 1;
    trailer.writeBigUInt64BE(2n, 8);
    trailer.writeBigUInt64BE(BigInt(8 + top.length + string.length), 24);
    return Buffer.concat([Buffer.from("bplist00"), top, string, table, trailer]);
  };
  for (const bytes of [
    hostile(false),
    hostile(true),
    Buffer.from(`<plist${" ".repeat(1024 ** 2)}x>`),
    Buffer.from("<a>".repeat(340_000)),
    Buffer.from(dict(`${KEY}<string>${"&amp;".repeat(200_000)}</string>`)),
    Buffer.from(`<plist><dict>${"<!--".repeat(250_000)}`),
  ]) {
    expect(bytes.length).toBeLessThanOrEqual(1024 ** 2 + 16);
    const started = performance.now();
    ours(bytes);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

test("a seeded differential fuzz finds nothing plutil refuses that the reader accepts", () => {
  let seed = 20261130;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(random() * n);
  const source = dict(
    `${APP}<key>A</key><array><integer>-5</integer><real>1.5</real><true/><date>2020-01-02T03:04:05Z</date><data>AAEC</data></array><key>N</key><dict><key>K</key><string>a &amp; b</string></dict>`,
  );
  const binarySource = readFileSync(
    (() => {
      const path = file(source);
      execFileSync("plutil", ["-convert", "binary1", path]);
      return path;
    })(),
  );
  const snippets = [
    "<bogus/>",
    "<data/>",
    "</dict>",
    "<dict>",
    "&foo;",
    "<![CDATA[x]]>",
    "<!-- c -->",
    "<key>k</key>",
    "x",
    "&#0;",
    "<integer>&#49;</integer>",
    APP,
  ];
  const directory = join(root, "fuzz");
  mkdirSync(directory);
  const mutants: string[] = [];
  for (let i = 0; i < 300; i++) {
    let bytes = Buffer.from(i % 2 ? binarySource : source);
    for (let round = 0; round <= int(3); round++) {
      const at = int(bytes.length);
      if (i % 2 === 0 && int(2))
        bytes = Buffer.concat([
          bytes.subarray(0, at),
          Buffer.from(snippets[int(snippets.length)]!),
          bytes.subarray(at),
        ]);
      else if (int(3)) bytes[at] = int(256);
      else bytes = Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + 1 + int(4))]);
    }
    const path = join(directory, `${i}.plist`);
    writeFileSync(path, bytes);
    mutants.push(path);
  }
  const lint = spawnSync("plutil", ["-lint", ...mutants], { encoding: "utf8" }).stdout;
  const accepted = new Set(
    lint
      .split("\n")
      .filter((line) => line.endsWith(": OK"))
      .map((line) => line.slice(0, -4)),
  );
  let refusedByBoth = 0;
  for (const path of mutants) {
    const mine = ours(readFileSync(path));
    if (!accepted.has(path)) {
      expect({ path, mine }).toEqual({ path, mine: "refuses" });
      refusedByBoth++;
    } else if (mine !== "refuses") expect({ path, mine }).toEqual({ path, mine: plutil(path) });
  }
  expect(refusedByBoth).toBeGreaterThan(50);
});
