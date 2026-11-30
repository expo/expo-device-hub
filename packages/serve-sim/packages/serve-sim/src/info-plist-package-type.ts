// Reads `CFBundlePackageType` from an XML or binary property list in-process. The app install
// worker uses it on untrusted archive contents. A helper process could outlive the action, and
// a reader that accepts a plist `plutil` refuses could pick the wrong app, so the whole plist is
// checked first, with bounded work. Where this reader and `plutil` differ, this reader refuses.
// @ref LLP 0003#installing-a-simulator-app — refuse what plutil refuses, and some valid plists

const KEY = "CFBundlePackageType";
/** Containers nested deeper than this are refused. */
const MAX_DEPTH = 254;
/** Work units (objects and references) a binary plist may need. */
const MAX_STEPS = 4_000_000;

export class InfoPlistError extends Error {
  constructor(reason: string) {
    super(`Not a readable property list: ${reason}.`);
  }
}

/**
 * The `CFBundlePackageType` string, or null when the top level is not a dictionary or the key is
 * missing or holds another type. Throws `InfoPlistError` for every plist that `plutil -lint`
 * refuses (the differential tests check this), and also for some that it reads: the key twice in the top-level dictionary, text,
 * processing instructions or a second value around `<plist>`, OpenStep and JSON plists,
 * `bplist0x` other than `bplist00`, declared encodings other than UTF-8 and UTF-16, XML 1.1,
 * more than 254 nested containers, and lenient integer, real, date and Base64 forms.
 */
export function infoPlistPackageType(data: Uint8Array): string | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.toString("latin1", 0, 6) === "bplist") return binaryPackageType(bytes);
  return xmlPackageType(bytes);
}

// ---- Binary plists ----

function uint(bytes: Buffer, at: number, size: number, end = bytes.length): number {
  if (at < 0 || at + size > end) throw new InfoPlistError("binary value out of bounds");
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[at + i]!;
  if (!Number.isSafeInteger(value)) throw new InfoPlistError("binary value too large");
  return value;
}

function binaryPackageType(bytes: Buffer): string | null {
  if (bytes.toString("latin1", 0, 8) !== "bplist00")
    throw new InfoPlistError("unsupported binary version");
  // The 32-byte trailer: 6 unused bytes, offset and reference sizes, then three 64-bit fields:
  // object count, top object, and offset table position. The table ends at the trailer.
  const trailer = bytes.length - 32;
  if (trailer < 9) throw new InfoPlistError("binary plist too short");
  const offsetSize = bytes[trailer + 6]!;
  const refSize = bytes[trailer + 7]!;
  const count = uint(bytes, trailer + 8, 8);
  const top = uint(bytes, trailer + 16, 8);
  const table = uint(bytes, trailer + 24, 8);
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8)
    throw new InfoPlistError("bad binary trailer sizes");
  if (count < 1 || top >= count || table < 9 || table + count * offsetSize !== trailer)
    throw new InfoPlistError("bad binary trailer");
  let steps = 0;
  const step = (units: number) => {
    steps += units;
    if (steps > MAX_STEPS) throw new InfoPlistError("binary plist needs too much work");
  };
  step(count);
  const offsets = Array.from({ length: count }, (_, i) => {
    const at = uint(bytes, table + i * offsetSize, offsetSize);
    if (at < 8 || at >= table) throw new InfoPlistError("binary offset out of bounds");
    return at;
  });
  const refAt = (at: number) => {
    const ref = uint(bytes, at, refSize, table);
    if (ref >= count) throw new InfoPlistError("binary reference out of bounds");
    return offsets[ref]!;
  };
  // The length in a marker's low nibble, or, when it is 15, in the integer object after it.
  const lengthAt = (at: number): [length: number, start: number] => {
    const length = bytes[at]! & 0x0f;
    if (length !== 0x0f) return [length, at + 1];
    const marker = bytes[at + 1];
    if (at + 1 >= table || marker === undefined || marker >> 4 !== 0x1 || (marker & 0x0f) > 4)
      throw new InfoPlistError("bad binary length");
    const size = 1 << (marker & 0x0f);
    return [uint(bytes, at + 2, size, table), at + 2 + size];
  };
  const fits = (start: number, size: number) => {
    if (start + size > table) throw new InfoPlistError("binary object out of bounds");
  };
  /** Checks one object and returns the offsets of its children. */
  const check = (at: number): number[] => {
    step(1);
    const marker = bytes[at]!;
    const info = marker & 0x0f;
    switch (marker >> 4) {
      case 0x0:
        // null, false, true
        if (marker !== 0x00 && marker !== 0x08 && marker !== 0x09)
          throw new InfoPlistError("bad binary marker");
        return [];
      case 0x1:
        if (info > 4) throw new InfoPlistError("bad binary integer");
        fits(at + 1, 1 << info);
        return [];
      case 0x2:
        if (info !== 2 && info !== 3) throw new InfoPlistError("bad binary real");
        fits(at + 1, 1 << info);
        return [];
      case 0x3:
        if (marker !== 0x33) throw new InfoPlistError("bad binary date");
        fits(at + 1, 8);
        return [];
      case 0x4: {
        const [length, start] = lengthAt(at);
        fits(start, length);
        return [];
      }
      case 0x5: {
        // plutil reads bytes above 0x7f as Latin-1.
        const [length, start] = lengthAt(at);
        fits(start, length);
        return [];
      }
      case 0x6: {
        // plutil accepts unpaired surrogates.
        const [length, start] = lengthAt(at);
        fits(start, length * 2);
        return [];
      }
      case 0x8:
        // A UID of 1 to 16 bytes, whose value plutil requires to fit in 32 bits.
        fits(at + 1, info + 1);
        for (let i = at + 1; i < at + 1 + info + 1 - 4; i++)
          if (bytes[i]) throw new InfoPlistError("binary UID too large");
        return [];
      case 0xa:
      case 0xc: {
        // An array or a set.
        const [length, start] = lengthAt(at);
        fits(start, length * refSize);
        step(length);
        return Array.from({ length }, (_, i) => refAt(start + i * refSize));
      }
      case 0xd: {
        const [length, start] = lengthAt(at);
        fits(start, 2 * length * refSize);
        step(2 * length);
        const children = Array.from({ length: 2 * length }, (_, i) => refAt(start + i * refSize));
        for (let i = 0; i < length; i++)
          if (bytes[children[i]!]! >> 4 !== 0x5 && bytes[children[i]!]! >> 4 !== 0x6)
            throw new InfoPlistError("binary dictionary key is not a string");
        return children;
      }
      default:
        throw new InfoPlistError("unsupported binary object");
    }
  };
  // Depth-first over object offsets. Each offset is checked once, however many references
  // point to it, and a container that contains itself is refused.
  const done = new Set<number>();
  const open = new Set<number>();
  const root = offsets[top]!;
  const stack: { at: number; children: number[]; next: number }[] = [];
  const enter = (at: number) => {
    if (open.has(at)) throw new InfoPlistError("binary container contains itself");
    if (done.has(at)) return;
    const children = check(at);
    const type = bytes[at]! >> 4;
    if (type !== 0xa && type !== 0xc && type !== 0xd) {
      done.add(at);
      return;
    }
    // The stack holds the open containers only.
    if (stack.length >= MAX_DEPTH) throw new InfoPlistError("nesting too deep");
    open.add(at);
    stack.push({ at, children, next: 0 });
  };
  enter(root);
  while (stack.length) {
    const frame = stack.at(-1)!;
    if (frame.next < frame.children.length) enter(frame.children[frame.next++]!);
    else {
      stack.pop();
      open.delete(frame.at);
      done.add(frame.at);
    }
  }
  if (bytes[root]! >> 4 !== 0xd) return null;
  const [entries, start] = lengthAt(root);
  // Compare encoded lengths before decoding, so a long key costs nothing.
  const isKey = (at: number) => {
    const [length, from] = lengthAt(at);
    if (length !== KEY.length) return false;
    if (bytes[at]! >> 4 === 0x5) return bytes.toString("latin1", from, from + length) === KEY;
    return utf16(bytes.subarray(from, from + length * 2)) === KEY;
  };
  let value: string | null = null;
  let found = false;
  for (let i = 0; i < entries; i++) {
    if (!isKey(refAt(start + i * refSize))) continue;
    if (found) throw new InfoPlistError(`${KEY} appears twice`);
    found = true;
    const at = refAt(start + (entries + i) * refSize);
    const [length, from] = lengthAt(at);
    if (bytes[at]! >> 4 === 0x5) value = bytes.toString("latin1", from, from + length);
    else if (bytes[at]! >> 4 === 0x6) value = utf16(bytes.subarray(from, from + length * 2));
    else value = null;
  }
  return value;
}

const UTF16LE = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

/** Decodes a binary UTF-16BE string. Only "APPL" matters, so unpaired surrogates may stay. */
function utf16(data: Uint8Array): string {
  return Buffer.from(data).swap16().toString("utf16le");
}

// ---- XML plists ----

const ENTITIES = new Map([
  ["lt", "<"],
  ["gt", ">"],
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
]);
const SPACE = /^[ \t\r\n]*$/;

function decodeXml(bytes: Buffer): { text: string; encoding: "utf-8" | "bom" } {
  try {
    // The byte order mark decides; plutil ignores the declared encoding then.
    if (bytes[0] === 0xff && bytes[1] === 0xfe)
      return { text: UTF16LE.decode(bytes.subarray(2)), encoding: "bom" };
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      if (bytes.length % 2) throw new Error();
      return { text: UTF16LE.decode(Buffer.from(bytes.subarray(2)).swap16()), encoding: "bom" };
    }
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      encoding: "utf-8",
    };
  } catch {
    throw new InfoPlistError("bad text encoding");
  }
}

function xmlPackageType(bytes: Buffer): string | null {
  const { text, encoding } = decodeXml(bytes);
  let at = 0;
  const fail = (reason: string): never => {
    throw new InfoPlistError(reason);
  };
  const isSpace = (code: number) =>
    code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
  const skipSpace = () => {
    while (at < text.length && isSpace(text.charCodeAt(at))) at++;
  };
  const until = (token: string) => {
    const end = text.indexOf(token, at);
    if (end === -1) fail(`missing ${token}`);
    return end;
  };
  const comment = () => {
    at = until("-->") + 3;
  };
  /** Whitespace and comments, as allowed around elements. */
  const junk = () => {
    for (;;) {
      skipSpace();
      if (text.startsWith("<!--", at)) comment();
      else return;
    }
  };
  const attributes = (source: string): Map<string, string> => {
    const found = new Map<string, string>();
    const pattern = /[ \t\r\n]+([A-Za-z_:][\w.:-]*)[ \t\r\n]*=[ \t\r\n]*("[^"<&]*"|'[^'<&]*')/y;
    // A failed sticky match resets lastIndex, so keep the position separately.
    let index = 0;
    for (;;) {
      pattern.lastIndex = index;
      const match = pattern.exec(source);
      if (!match) break;
      if (found.has(match[1]!)) fail("bad attributes");
      found.set(match[1]!, match[2]!.slice(1, -1));
      index = pattern.lastIndex;
    }
    if (!SPACE.test(source.slice(index))) fail("bad attributes");
    return found;
  };

  // Prolog: an optional declaration, comments, and an optional DOCTYPE without a subset.
  if (/^<\?xml[ \t\r\n]/.test(text)) {
    const end = until("?>");
    const declaration = attributes(text.slice(5, end));
    const version = declaration.get("version");
    const declared = declaration.get("encoding")?.toLowerCase();
    if (version !== "1.0") fail("bad XML version");
    for (const name of declaration.keys())
      if (name !== "version" && name !== "encoding" && name !== "standalone")
        fail("bad XML declaration");
    if (
      declared !== undefined &&
      (encoding === "bom" ? declared !== "utf-8" && declared !== "utf-16" : declared !== "utf-8")
    )
      fail("unsupported XML encoding");
    at = end + 2;
  }
  junk();
  if (text.startsWith("<!DOCTYPE", at)) {
    const end = until(">");
    if (text.slice(at, end).includes("[")) fail("DTD internal subset");
    at = end + 1;
    junk();
  }

  type Tag = { name: string; empty: boolean; attributes: string };
  const openTag = (): Tag => {
    if (text[at] !== "<") fail("expected an element");
    const end = until(">");
    const body = text.slice(at + 1, end);
    const empty = body.endsWith("/");
    const name = /^[A-Za-z_][\w.-]*/.exec(body)?.[0];
    if (!name) fail("bad element");
    at = end + 1;
    return { name: name!, empty, attributes: body.slice(name!.length, empty ? -1 : undefined) };
  };
  const closeTag = (name: string) => {
    if (!text.startsWith(`</${name}`, at)) fail(`missing </${name}>`);
    at += name.length + 2;
    skipSpace();
    if (text[at] !== ">") fail(`bad </${name}>`);
    at++;
  };
  /**
   * The text of an element, up to its end tag. Only `string` and `key` may hold entity references
   * and CDATA: plutil refuses them in `integer` and `data`.
   */
  const content = (name: string): string => {
    const rich = name === "string" || name === "key";
    let value = "";
    const special = /[<&]/g;
    for (;;) {
      special.lastIndex = at;
      const next = special.exec(text)?.index;
      if (next === undefined) fail(`missing </${name}>`);
      value += text.slice(at, next);
      at = next!;
      if (!rich && !text.startsWith(`</${name}`, at)) fail(`markup in <${name}>`);
      if (text[at] === "&") {
        const end = text.indexOf(";", at);
        const entity = end === -1 ? undefined : text.slice(at + 1, end);
        let decoded = entity === undefined ? undefined : ENTITIES.get(entity);
        if (entity !== undefined && decoded === undefined) {
          const numeric = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/.exec(entity);
          const code = numeric
            ? numeric[1] !== undefined
              ? parseInt(numeric[1], 16)
              : parseInt(numeric[2]!, 10)
            : NaN;
          if (Number.isSafeInteger(code) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff))
            decoded = String.fromCodePoint(code);
        }
        if (decoded === undefined) fail("bad entity");
        value += decoded;
        at = end + 1;
      } else if (text.startsWith("<![CDATA[", at)) {
        at += 9;
        const end = until("]]>");
        value += text.slice(at, end);
        at = end + 3;
      } else {
        closeTag(name);
        return value;
      }
    }
  };
  const scalar = (tag: Tag): string => (tag.empty ? "" : content(tag.name));

  let depth = 0;
  let topLevel: { key: string; tag: Tag; value: string }[] | undefined;
  /** Checks one value element; returns the text of a `string`. */
  const value = (collect: boolean): { tag: Tag; text: string } => {
    const tag = openTag();
    attributes(tag.attributes);
    switch (tag.name) {
      case "dict": {
        if (++depth > MAX_DEPTH) fail("nesting too deep");
        const entries: { key: string; tag: Tag; value: string }[] = [];
        if (!tag.empty)
          for (;;) {
            junk();
            if (text.startsWith("</", at)) {
              closeTag("dict");
              break;
            }
            const key = openTag();
            if (key.name !== "key") fail("expected <key>");
            attributes(key.attributes);
            const name = scalar(key);
            junk();
            const entry = value(false);
            if (collect) entries.push({ key: name, tag: entry.tag, value: entry.text });
          }
        if (collect) topLevel = entries;
        depth--;
        return { tag, text: "" };
      }
      case "array":
        if (++depth > MAX_DEPTH) fail("nesting too deep");
        if (!tag.empty)
          for (;;) {
            junk();
            if (text.startsWith("</", at)) {
              closeTag("array");
              break;
            }
            value(false);
          }
        depth--;
        return { tag, text: "" };
      case "string":
      case "key":
        // plutil reads a <key> in a value's place as a string.
        return { tag: { ...tag, name: "string" }, text: scalar(tag) };
      case "integer": {
        const number = scalar(tag);
        if (!/^[+-]?[0-9]+$/.test(number)) fail("bad integer");
        const big = BigInt(number);
        if (big < -(2n ** 63n) || big > 2n ** 64n - 1n) fail("integer out of range");
        return { tag, text: "" };
      }
      case "real":
        if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(scalar(tag)))
          fail("bad real");
        return { tag, text: "" };
      case "date": {
        const date = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(scalar(tag));
        if (
          !date ||
          +date[2]! < 1 ||
          +date[2]! > 12 ||
          +date[3]! < 1 ||
          +date[3]! > 31 ||
          +date[4]! > 23 ||
          +date[5]! > 59 ||
          +date[6]! > 59
        )
          fail("bad date");
        return { tag, text: "" };
      }
      case "data": {
        // plutil refuses an empty <data/>, but not <data></data>.
        if (tag.empty) fail("empty <data/>");
        const data = scalar(tag).replace(/[ \t\r\n]/g, "");
        if (data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) fail("bad data");
        return { tag, text: "" };
      }
      case "true":
      case "false":
        if (!tag.empty) closeTag(tag.name);
        return { tag, text: "" };
      default:
        return fail(`unknown element <${tag.name}>`);
    }
  };

  const plist = openTag();
  if (plist.name !== "plist" || plist.empty) fail("expected <plist>");
  attributes(plist.attributes);
  junk();
  const root = value(true);
  junk();
  closeTag("plist");
  junk();
  if (at !== text.length) fail("text after </plist>");

  if (root.tag.name !== "dict") return null;
  let result: string | null = null;
  let found = false;
  for (const entry of topLevel!) {
    if (entry.key !== KEY) continue;
    if (found) fail(`${KEY} appears twice`);
    found = true;
    result = entry.tag.name === "string" ? entry.value : null;
  }
  return result;
}
