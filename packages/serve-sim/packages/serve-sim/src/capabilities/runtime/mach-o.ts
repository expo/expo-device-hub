import { closeSync, fstatSync, openSync, readFileSync } from "fs";

// From <mach-o/loader.h>, <mach-o/fat.h> and <mach-o/nlist.h>.
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MACH_HEADER_64_SIZE = 32;
const LC_SYMTAB = 0x2;
const SYMTAB_COMMAND_SIZE = 24;
const NLIST_64_SIZE = 16;
const N_STAB = 0xe0;
const N_PEXT = 0x10;
const N_TYPE = 0x0e;
const N_SECT = 0x0e;
const N_EXT = 0x01;

/**
 * Whether a Mach-O image exports `symbol`, by its linker name (`_main` for `main`): the LC_SYMTAB
 * symbol table names it as an external symbol defined in a section. A universal image exports it
 * only when every slice does, so the answer does not depend on the slice the simulator loads. A
 * 32-bit, malformed or truncated image exports nothing.
 */
export function machOExportsSymbol(image: Uint8Array, symbol: string): boolean {
  if (image.byteLength < 8) return false;
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  // The fat header and its entries are big-endian.
  const magic = view.getUint32(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return thinExportsSymbol(image, symbol);
  const wide = magic === FAT_MAGIC_64;
  const slices = view.getUint32(4);
  const entrySize = wide ? 32 : 20;
  if (slices === 0 || 8 + slices * entrySize > image.byteLength) return false;
  for (let index = 0; index < slices; index++) {
    const entry = 8 + index * entrySize;
    const offset = wide ? Number(view.getBigUint64(entry + 8)) : view.getUint32(entry + 8);
    const size = wide ? Number(view.getBigUint64(entry + 16)) : view.getUint32(entry + 12);
    if (offset + size > image.byteLength) return false;
    if (!thinExportsSymbol(image.subarray(offset, offset + size), symbol)) return false;
  }
  return true;
}

function thinExportsSymbol(image: Uint8Array, symbol: string): boolean {
  if (image.byteLength < MACH_HEADER_64_SIZE) return false;
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  // A 64-bit image for Apple's processors is little-endian.
  if (view.getUint32(0, true) !== MH_MAGIC_64) return false;
  const commands = view.getUint32(16, true);
  const end = MACH_HEADER_64_SIZE + view.getUint32(20, true);
  if (end > image.byteLength) return false;
  let command = MACH_HEADER_64_SIZE;
  for (let index = 0; index < commands; index++) {
    if (command + 8 > end) return false;
    const size = view.getUint32(command + 4, true);
    if (size < 8 || command + size > end) return false;
    if (view.getUint32(command, true) === LC_SYMTAB) {
      return size >= SYMTAB_COMMAND_SIZE && symbolTableExports(image, view, command, symbol);
    }
    command += size;
  }
  return false;
}

function symbolTableExports(
  image: Uint8Array,
  view: DataView,
  command: number,
  symbol: string,
): boolean {
  const symbols = view.getUint32(command + 8, true);
  const count = view.getUint32(command + 12, true);
  const strings = view.getUint32(command + 16, true);
  const stringsSize = view.getUint32(command + 20, true);
  if (symbols + count * NLIST_64_SIZE > image.byteLength) return false;
  if (strings + stringsSize > image.byteLength) return false;
  const name = new TextEncoder().encode(`${symbol}\0`);
  for (let index = 0; index < count; index++) {
    const entry = symbols + index * NLIST_64_SIZE;
    const type = image[entry + 4]!;
    // Debugger entries and private externs are not exports.
    if ((type & N_EXT) === 0 || (type & (N_STAB | N_PEXT)) !== 0) continue;
    if ((type & N_TYPE) !== N_SECT || image[entry + 5] === 0) continue;
    const offset = view.getUint32(entry, true);
    if (offset + name.length > stringsSize) continue;
    if (name.every((byte, at) => image[strings + offset + at] === byte)) return true;
  }
  return false;
}

const fileExports = new Map<string, { size: bigint; modifiedNs: bigint; exported: boolean }>();

/**
 * machOExportsSymbol for the image at `path`; false when it cannot be read. The answer is kept
 * until the file's size or modification time changes.
 */
export function fileExportsSymbol(path: string, symbol: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const { size, mtimeNs } = fstatSync(fd, { bigint: true });
    const key = `${path}\0${symbol}`;
    const cached = fileExports.get(key);
    if (cached?.size === size && cached.modifiedNs === mtimeNs) return cached.exported;
    const exported = machOExportsSymbol(readFileSync(fd), symbol);
    fileExports.set(key, { size, modifiedNs: mtimeNs, exported });
    return exported;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}
