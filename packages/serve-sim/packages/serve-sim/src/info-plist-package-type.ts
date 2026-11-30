// Reads `CFBundlePackageType` from an XML or binary property list in-process. The app install
// worker uses it on untrusted archive contents, so a helper process cannot outlive the action.

const KEY = "CFBundlePackageType";
const MAX_XML_DEPTH = 256;

export class InfoPlistError extends Error {
  constructor() {
    super("Not a readable XML or binary property list.");
  }
}

/**
 * The `CFBundlePackageType` string, or null when the top level is not a dictionary or the key is
 * missing or holds another type. Throws `InfoPlistError` when the data is not a well-formed
 * XML or binary plist. Formats that `plutil` also reads, such as JSON, count as unreadable.
 */
export function infoPlistPackageType(data: Uint8Array): string | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return bytes.toString("latin1", 0, 8) === "bplist00"
    ? binaryPackageType(bytes)
    : xmlPackageType(bytes.toString("utf8"));
}

function uint(bytes: Buffer, at: number, size: number): number {
  if (at < 0 || at + size > bytes.length) throw new InfoPlistError();
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[at + i]!;
  if (!Number.isSafeInteger(value)) throw new InfoPlistError();
  return value;
}

function binaryPackageType(bytes: Buffer): string | null {
  // The 32-byte trailer: 6 unused bytes, then offset and reference sizes, then three 64-bit
  // fields: object count, top object, and offset table position.
  const trailer = bytes.length - 32;
  if (trailer < 8) throw new InfoPlistError();
  const offsetSize = bytes[trailer + 6]!;
  const refSize = bytes[trailer + 7]!;
  const count = uint(bytes, trailer + 8, 8);
  const top = uint(bytes, trailer + 16, 8);
  const table = uint(bytes, trailer + 24, 8);
  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    top >= count ||
    table < 8 ||
    table + count * offsetSize > trailer
  )
    throw new InfoPlistError();
  const objectAt = (ref: number) => {
    if (ref >= count) throw new InfoPlistError();
    const at = uint(bytes, table + ref * offsetSize, offsetSize);
    if (at < 8 || at >= table) throw new InfoPlistError();
    return at;
  };
  // A length of 15 in the marker means an integer object with the real length follows.
  const lengthAt = (at: number): [length: number, start: number] => {
    const length = bytes[at]! & 0x0f;
    if (length !== 0x0f) return [length, at + 1];
    const marker = bytes[at + 1];
    if (marker === undefined || marker >> 4 !== 0x1 || (marker & 0x0f) > 3)
      throw new InfoPlistError();
    const size = 1 << (marker & 0x0f);
    return [uint(bytes, at + 2, size), at + 2 + size];
  };
  const stringAt = (ref: number): string | null => {
    const at = objectAt(ref);
    const type = bytes[at]! >> 4;
    // 0x5: ASCII string, 0x6: UTF-16BE string. Other types are not strings.
    if (type !== 0x5 && type !== 0x6) return null;
    const [length, start] = lengthAt(at);
    const end = start + (type === 0x6 ? length * 2 : length);
    if (end > table) throw new InfoPlistError();
    if (type === 0x5) return bytes.toString("latin1", start, end);
    return Buffer.from(bytes.subarray(start, end)).swap16().toString("utf16le");
  };
  const dictionary = objectAt(top);
  if (bytes[dictionary]! >> 4 !== 0xd) return null;
  const [entries, start] = lengthAt(dictionary);
  if (start + 2 * entries * refSize > table) throw new InfoPlistError();
  let value: string | null = null;
  let found = false;
  for (let i = 0; i < entries; i++) {
    if (stringAt(uint(bytes, start + i * refSize, refSize)) !== KEY) continue;
    if (found) throw new InfoPlistError();
    found = true;
    value = stringAt(uint(bytes, start + (entries + i) * refSize, refSize));
  }
  return value;
}

type XmlElement = { name: string; children: XmlElement[]; text: string };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z]+);)?/g, (_match, entity) => {
    if (!entity) throw new InfoPlistError();
    if (entity in ENTITIES) return ENTITIES[entity]!;
    const code = entity[1] === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff))
      throw new InfoPlistError();
    return String.fromCodePoint(code);
  });
}

/** The single root element. Supports what XML plists use; a DTD internal subset is refused. */
function parseXml(text: string): XmlElement {
  const document: XmlElement = { name: "", children: [], text: "" };
  const stack = [document];
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const until = (token: string, from: number) => {
    const end = text.indexOf(token, from);
    if (end === -1) throw new InfoPlistError();
    return end;
  };
  while (at < text.length) {
    const current = stack.at(-1)!;
    const tag = text.indexOf("<", at);
    const chunk = text.slice(at, tag === -1 ? text.length : tag);
    if (current === document) {
      if (chunk.trim()) throw new InfoPlistError();
    } else current.text += decodeEntities(chunk);
    if (tag === -1) break;
    if (text.startsWith("<!--", tag)) at = until("-->", tag + 4) + 3;
    else if (text.startsWith("<?", tag)) at = until("?>", tag + 2) + 2;
    else if (text.startsWith("<![CDATA[", tag)) {
      if (current === document) throw new InfoPlistError();
      const end = until("]]>", tag + 9);
      current.text += text.slice(tag + 9, end);
      at = end + 3;
    } else if (text.startsWith("<!DOCTYPE", tag)) {
      const end = until(">", tag);
      if (current !== document || text.slice(tag, end).includes("[")) throw new InfoPlistError();
      at = end + 1;
    } else if (text.startsWith("</", tag)) {
      const end = until(">", tag);
      if (current === document || text.slice(tag + 2, end).trim() !== current.name)
        throw new InfoPlistError();
      stack.pop();
      at = end + 1;
    } else {
      const end = until(">", tag);
      const body = text.slice(tag + 1, end);
      const empty = body.endsWith("/");
      const name = /^[A-Za-z_][\w.-]*/.exec(body)?.[0];
      const attributes = body.slice(name?.length ?? 0, empty ? -1 : undefined);
      if (
        !name ||
        !/^(?:\s+[A-Za-z_:][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*$/.test(attributes) ||
        (current === document && document.children.length > 0) ||
        stack.length > MAX_XML_DEPTH
      )
        throw new InfoPlistError();
      const element: XmlElement = { name, children: [], text: "" };
      current.children.push(element);
      if (!empty) stack.push(element);
      at = end + 1;
    }
  }
  if (stack.length !== 1 || document.children.length !== 1) throw new InfoPlistError();
  return document.children[0]!;
}

function xmlPackageType(text: string): string | null {
  const plist = parseXml(text);
  if (plist.name !== "plist" || plist.children.length !== 1 || plist.text.trim())
    throw new InfoPlistError();
  const dictionary = plist.children[0]!;
  if (dictionary.name !== "dict") return null;
  const entries = dictionary.children;
  if (dictionary.text.trim() || entries.length % 2) throw new InfoPlistError();
  let value: string | null = null;
  let found = false;
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i]!;
    const entry = entries[i + 1]!;
    if (key.name !== "key" || key.children.length) throw new InfoPlistError();
    if (key.text !== KEY) continue;
    if (found) throw new InfoPlistError();
    found = true;
    value = entry.name === "string" && !entry.children.length ? entry.text : null;
  }
  return value;
}
