import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capabilityLoaderPath } from "../capabilities/runtime/assets";
import { fileExportsSymbol, machOExportsSymbol } from "../capabilities/runtime/mach-o";
import { clockDylib } from "../clock-capability";

const HOOK = "_serve_sim_set_wall_clock_offset";
const N_EXT = 0x01;
const N_PEXT = 0x10;
const N_SECT = 0x0e;
// Any of these bits makes the entry a debugger entry, whatever the rest says.
const N_STAB = 0x20;

/** A 64-bit image with only a symbol table; its string table ends the file. */
function thinImage(symbols: { name: string; type: number; section?: number }[]): Buffer {
  const strings = Buffer.from(`\0${symbols.map(({ name }) => `${name}\0`).join("")}`);
  const symbolsAt = 32 + 24;
  const stringsAt = symbolsAt + symbols.length * 16;
  const image = Buffer.alloc(stringsAt + strings.length);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(0x0100000c, 4); // arm64
  image.writeUInt32LE(6, 12); // a dylib
  image.writeUInt32LE(1, 16);
  image.writeUInt32LE(24, 20);
  image.writeUInt32LE(0x2, 32); // LC_SYMTAB
  image.writeUInt32LE(24, 36);
  image.writeUInt32LE(symbolsAt, 40);
  image.writeUInt32LE(symbols.length, 44);
  image.writeUInt32LE(stringsAt, 48);
  image.writeUInt32LE(strings.length, 52);
  let name = 1;
  symbols.forEach(({ name: text, type, section = 1 }, index) => {
    const entry = symbolsAt + index * 16;
    image.writeUInt32LE(name, entry);
    image[entry + 4] = type;
    image[entry + 5] = (type & N_SECT) === N_SECT ? section : 0;
    name += text.length + 1;
  });
  strings.copy(image, stringsAt);
  return image;
}

/** A universal image of `slices`, each at a 16 KB boundary, as lipo lays them out. */
function fatImage(slices: Buffer[], wide = false): Buffer {
  const entrySize = wide ? 32 : 20;
  const offsets: number[] = [];
  let end = 0x4000;
  for (const slice of slices) {
    offsets.push(end);
    end = Math.ceil((end + slice.length) / 0x4000) * 0x4000;
  }
  const image = Buffer.alloc(end);
  image.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  image.writeUInt32BE(slices.length, 4);
  slices.forEach((slice, index) => {
    const entry = 8 + index * entrySize;
    image.writeUInt32BE(0x0100000c, entry);
    if (wide) {
      image.writeBigUInt64BE(BigInt(offsets[index]!), entry + 8);
      image.writeBigUInt64BE(BigInt(slice.length), entry + 16);
      image.writeUInt32BE(14, entry + 24);
    } else {
      image.writeUInt32BE(offsets[index]!, entry + 8);
      image.writeUInt32BE(slice.length, entry + 12);
      image.writeUInt32BE(14, entry + 16);
    }
    slice.copy(image, offsets[index]!);
  });
  return image;
}

const exported = thinImage([
  { name: "_serve_sim_startup", type: N_SECT | N_EXT },
  { name: HOOK, type: N_SECT | N_EXT },
]);

test("finds an external symbol defined in a section, by its whole name", () => {
  expect(machOExportsSymbol(exported, HOOK)).toBe(true);
  expect(machOExportsSymbol(exported, "_serve_sim_set_wall_clock")).toBe(false);
  expect(machOExportsSymbol(exported, `${HOOK}_ns`)).toBe(false);
  expect(machOExportsSymbol(exported.subarray(0), "_serve_sim_startup")).toBe(true);
});

test("a symbol that is local, undefined, private or a debugger entry is not an export", () => {
  for (const type of [
    N_SECT,
    N_EXT,
    N_SECT | N_EXT | N_PEXT,
    N_PEXT | N_SECT,
    N_STAB | N_SECT | N_EXT,
  ]) {
    expect(machOExportsSymbol(thinImage([{ name: HOOK, type }]), HOOK)).toBe(false);
  }
  // In a section's type, but with no section.
  expect(
    machOExportsSymbol(thinImage([{ name: HOOK, type: N_SECT | N_EXT, section: 0 }]), HOOK),
  ).toBe(false);
});

test("a truncated image exports nothing, wherever it is cut", () => {
  for (let length = 0; length < exported.length; length++) {
    expect(machOExportsSymbol(exported.subarray(0, length), HOOK)).toBe(false);
  }
});

test("other files are not images", () => {
  expect(machOExportsSymbol(Buffer.from("pinned loader fixture, not a native image"), HOOK)).toBe(
    false,
  );
  expect(machOExportsSymbol(Buffer.alloc(0), HOOK)).toBe(false);
  // A 32-bit image.
  const narrow = Buffer.from(exported);
  narrow.writeUInt32LE(0xfeedface, 0);
  expect(machOExportsSymbol(narrow, HOOK)).toBe(false);
});

test("a universal image exports a symbol only when every slice does", () => {
  const lacking = thinImage([{ name: "_serve_sim_startup", type: N_SECT | N_EXT }]);
  for (const wide of [false, true]) {
    expect(machOExportsSymbol(fatImage([exported, exported], wide), HOOK)).toBe(true);
    expect(machOExportsSymbol(fatImage([exported, lacking], wide), HOOK)).toBe(false);
    expect(machOExportsSymbol(fatImage([], wide), HOOK)).toBe(false);
  }
  const image = fatImage([exported]);
  // A slice that would run past the end of the file.
  expect(machOExportsSymbol(image.subarray(0, image.length - 0x4000 + 40), HOOK)).toBe(false);
});

test.skipIf(!existsSync(capabilityLoaderPath()))(
  "the built capability loader exports the wall-clock hook, thin or universal",
  () => {
    const loader = readFileSync(capabilityLoaderPath());
    expect(machOExportsSymbol(loader, HOOK)).toBe(true);
    expect(machOExportsSymbol(fatImage([loader]), HOOK)).toBe(true);
    expect(machOExportsSymbol(fatImage([loader], true), HOOK)).toBe(true);
    expect(machOExportsSymbol(loader, "_no_such_symbol")).toBe(false);
    expect(machOExportsSymbol(loader.subarray(0, 4096), HOOK)).toBe(false);
  },
);

// The clock image calls the hook, so its symbol table names it, undefined.
test.skipIf(!existsSync(clockDylib()))("the built clock image does not export the hook", () => {
  const clock = readFileSync(clockDylib());
  expect(machOExportsSymbol(clock, HOOK)).toBe(false);
  if (existsSync(capabilityLoaderPath())) {
    expect(machOExportsSymbol(fatImage([readFileSync(capabilityLoaderPath()), clock]), HOOK)).toBe(
      false,
    );
  }
});

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mach-o-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test("reads a file once until its size or modification time changes", () => {
  const path = join(directory, "libServeSimCapabilityLoader.dylib");
  expect(fileExportsSymbol(path, HOOK)).toBe(false);
  writeFileSync(path, exported);
  expect(fileExportsSymbol(path, HOOK)).toBe(true);
  // The same size and time: the answer read before.
  const lacking = Buffer.from(exported);
  lacking.write("_serve_sim_set_wall_clock_offsex", exported.length - HOOK.length - 1);
  const { atime, mtime } = { atime: new Date(1_000_000), mtime: new Date(2_000_000) };
  utimesSync(path, atime, mtime);
  expect(fileExportsSymbol(path, HOOK)).toBe(true);
  writeFileSync(path, lacking);
  utimesSync(path, atime, mtime);
  expect(fileExportsSymbol(path, HOOK)).toBe(true);
  // Another time: read again.
  utimesSync(path, atime, new Date(3_000_000));
  expect(fileExportsSymbol(path, HOOK)).toBe(false);
  writeFileSync(path, "not a native image");
  expect(fileExportsSymbol(path, HOOK)).toBe(false);
});
