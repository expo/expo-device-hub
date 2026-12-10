import WebSocket from "ws";
// Convert a US-keyboard text string into a sequence of USB HID Usage Page 0x07
// keyboard events (`down`/`up`) suitable for the serve-sim WS key opcode (0x06).
//
// Mirrors the AXe `type` command's character coverage: A-Z, a-z, 0-9, space,
// newline, tab, and the standard ASCII punctuation reachable on a US layout.

const LEFT_SHIFT = 0xe1;

// Char → { usage, shift } for US keyboard physical keys.
type KeySpec = { usage: number; shift: boolean };

function buildMap(): Record<string, KeySpec> {
  const map: Record<string, KeySpec> = {};

  for (let i = 0; i < 26; i++) {
    const usage = 0x04 + i;
    map[String.fromCharCode(0x61 + i)] = { usage, shift: false }; // a-z
    map[String.fromCharCode(0x41 + i)] = { usage, shift: true }; // A-Z
  }

  // Digits row: 1..9 then 0
  const digits = "1234567890";
  const digitShifted = "!@#$%^&*()";
  for (let i = 0; i < 10; i++) {
    const usage = 0x1e + i;
    map[digits[i]!] = { usage, shift: false };
    map[digitShifted[i]!] = { usage, shift: true };
  }

  const rest: Array<[string, string, number]> = [
    // [plain, shifted, usage]
    ["-", "_", 0x2d],
    ["=", "+", 0x2e],
    ["[", "{", 0x2f],
    ["]", "}", 0x30],
    ["\\", "|", 0x31],
    [";", ":", 0x33],
    ["'", '"', 0x34],
    ["`", "~", 0x35],
    [",", "<", 0x36],
    [".", ">", 0x37],
    ["/", "?", 0x38],
  ];
  for (const [plain, shifted, usage] of rest) {
    map[plain] = { usage, shift: false };
    map[shifted] = { usage, shift: true };
  }

  map[" "] = { usage: 0x2c, shift: false };
  map["\n"] = { usage: 0x28, shift: false }; // Enter
  map["\t"] = { usage: 0x2b, shift: false }; // Tab

  return map;
}

export const US_KEYBOARD_MAP: Readonly<Record<string, KeySpec>> = buildMap();

export type KeyEvent = { type: "down" | "up"; usage: number; key?: string; shifted?: boolean };

export class UnsupportedCharacterError extends Error {
  constructor(public readonly char: string) {
    super(`Unsupported character: ${JSON.stringify(char)}`);
  }
}

export class UnknownKeyError extends Error {
  constructor(public readonly key: string) {
    super(`Unknown key: ${JSON.stringify(key)}`);
  }
}

/** Named modifier keys mapped to USB HID Usage Page 0x07 modifier codes. */
export const KEY_MODIFIERS: Readonly<Record<string, number>> = {
  control: 0xe0,
  ctrl: 0xe0,
  shift: 0xe1,
  alt: 0xe2,
  option: 0xe2,
  command: 0xe3,
  cmd: 0xe3,
  meta: 0xe3,
};

export const KEY_MODIFIER_NAMES = [
  "command",
  "cmd",
  "meta",
  "shift",
  "control",
  "ctrl",
  "alt",
  "option",
] as const;

export type KeyModifierName = (typeof KEY_MODIFIER_NAMES)[number];

/** Named special keys mapped to USB HID Usage Page 0x07 codes. */
export const NAMED_KEYS: Readonly<Record<string, number>> = {
  enter: 0x28,
  return: 0x28,
  escape: 0x29,
  esc: 0x29,
  backspace: 0x2a,
  delete: 0x2a,
  tab: 0x2b,
  space: 0x2c,
  caps_lock: 0x39,
  capslock: 0x39,
  f1: 0x3a,
  f2: 0x3b,
  f3: 0x3c,
  f4: 0x3d,
  f5: 0x3e,
  f6: 0x3f,
  f7: 0x40,
  f8: 0x41,
  f9: 0x42,
  f10: 0x43,
  f11: 0x44,
  f12: 0x45,
  insert: 0x49,
  home: 0x4a,
  page_up: 0x4b,
  pageup: 0x4b,
  forward_delete: 0x4c,
  forwarddelete: 0x4c,
  end: 0x4d,
  page_down: 0x4e,
  pagedown: 0x4e,
  arrow_right: 0x4f,
  arrowright: 0x4f,
  right: 0x4f,
  arrow_left: 0x50,
  arrowleft: 0x50,
  left: 0x50,
  arrow_down: 0x51,
  arrowdown: 0x51,
  down: 0x51,
  arrow_up: 0x52,
  arrowup: 0x52,
  up: 0x52,
};

/**
 * Convert a named special key (e.g. `"enter"`, `"backspace"`, `"arrow_up"`) or
 * a single US-keyboard character plus optional modifiers into HID key events.
 */
export function keyPressToKeyEvents(key: string, modifiers: readonly string[] = []): KeyEvent[] {
  const normalized = key.trim().toLowerCase().replace(/-/g, "_");
  const namedUsage = Object.hasOwn(NAMED_KEYS, normalized) ? NAMED_KEYS[normalized] : undefined;
  let usage: number;
  let implicitShift = false;
  let printableKey: string | undefined;

  if (namedUsage !== undefined) {
    usage = namedUsage;
  } else if (key.length === 1 && Object.hasOwn(US_KEYBOARD_MAP, key)) {
    const spec = US_KEYBOARD_MAP[key]!;
    usage = spec.usage;
    implicitShift = spec.shift;
    if (modifiers.length === 0 && spec.shift) printableKey = key;
  } else {
    throw new UnknownKeyError(key);
  }

  const modifierUsages: number[] = [];
  const seenModifiers = new Set<number>();
  for (const mod of modifiers) {
    const normalizedMod = mod.trim().toLowerCase();
    const modUsage = Object.hasOwn(KEY_MODIFIERS, normalizedMod)
      ? KEY_MODIFIERS[normalizedMod]
      : undefined;
    if (modUsage === undefined) {
      throw new UnknownKeyError(mod);
    }
    if (!seenModifiers.has(modUsage)) {
      seenModifiers.add(modUsage);
      modifierUsages.push(modUsage);
    }
  }
  if (implicitShift && !seenModifiers.has(LEFT_SHIFT)) {
    seenModifiers.add(LEFT_SHIFT);
    modifierUsages.push(LEFT_SHIFT);
  }

  const events: KeyEvent[] = [];
  for (const modUsage of modifierUsages) {
    events.push({ type: "down", usage: modUsage });
  }
  events.push({
    type: "down",
    usage,
    ...(printableKey !== undefined ? { key: printableKey, shifted: true } : {}),
  });
  events.push({ type: "up", usage });
  for (let i = modifierUsages.length - 1; i >= 0; i--) {
    events.push({ type: "up", usage: modifierUsages[i]! });
  }
  return events;
}

/** Send a sequence of key events to a serve-sim WS endpoint using the 0x06
 *  (WS_MSG_KEY) opcode. Each event is sent as one binary frame. */
export async function sendKeyEventsToWs(
  wsUrl: string,
  events: ReadonlyArray<KeyEvent>,
  // iOS coalesces events arriving in the same tick, so a small gap keeps long strings reliable.
  { token, perEventDelayMs = 4 }: { token?: string; perEventDelayMs?: number } = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(
      wsUrl,
      token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    );
    ws.binaryType = "arraybuffer";
    let acknowledged = false;
    const timeout = setTimeout(
      () => {
        reject(new Error("Simulator keyboard input did not finish. Retry with a shorter string."));
        ws.close();
      },
      Math.max(30_000, events.length * 1_000),
    );

    ws.onclose = ({ code, reason }) => {
      clearTimeout(timeout);
      if (acknowledged) resolve();
      else
        reject(
          new Error(
            `Keyboard input interrupted (${code}${reason ? `: ${reason}` : ""}). Some text may not have been delivered.`,
          ),
        );
    };

    ws.onmessage = ({ data }) => {
      const response = Buffer.from(data as ArrayBuffer);
      if (response[0] !== 0x91) return;
      if (response[1] === 1) {
        acknowledged = true;
        ws.close(1000);
      } else {
        reject(new Error("Simulator keyboard input failed. Check the preview logs and retry."));
        ws.close();
      }
    };

    ws.onopen = async () => {
      try {
        for (const ev of events) {
          if (ws.readyState !== WebSocket.OPEN) return;
          const json = new TextEncoder().encode(JSON.stringify(ev));
          const msg = new Uint8Array(1 + json.length);
          msg[0] = 0x06; // WS_MSG_KEY
          msg.set(json, 1);
          ws.send(msg);
          if (perEventDelayMs > 0) {
            await new Promise((r) => setTimeout(r, perEventDelayMs));
          }
        }
        if (ws.readyState === WebSocket.OPEN) ws.send(Uint8Array.of(0x11));
      } catch (err) {
        ws.close();
        reject(err);
      }
    };

    ws.onerror = () => {
      reject(new Error(`WebSocket connection failed: ${wsUrl}`));
    };
  });
}

export function textToKeyEvents(text: string): KeyEvent[] {
  const events: KeyEvent[] = [];
  for (const ch of text) {
    // Normalize CRLF / lone CR to a single Enter press.
    if (ch === "\r") continue;
    const spec = US_KEYBOARD_MAP[ch];
    if (!spec) throw new UnsupportedCharacterError(ch);
    if (spec.shift) events.push({ type: "down", usage: LEFT_SHIFT });
    events.push({
      type: "down",
      usage: spec.usage,
      ...(spec.shift ? { key: ch, shifted: true } : {}),
    });
    events.push({ type: "up", usage: spec.usage });
    if (spec.shift) events.push({ type: "up", usage: LEFT_SHIFT });
  }
  return events;
}

export function textToKeyEventsLenient(text: string): { events: KeyEvent[]; skipped: string[] } {
  const events: KeyEvent[] = [];
  const skipped: string[] = [];
  for (const ch of text) {
    if (ch === "\r") continue;
    const spec = US_KEYBOARD_MAP[ch];
    if (!spec) {
      skipped.push(ch);
      continue;
    }
    if (spec.shift) events.push({ type: "down", usage: LEFT_SHIFT });
    events.push({
      type: "down",
      usage: spec.usage,
      ...(spec.shift ? { key: ch, shifted: true } : {}),
    });
    events.push({ type: "up", usage: spec.usage });
    if (spec.shift) events.push({ type: "up", usage: LEFT_SHIFT });
  }
  return { events, skipped };
}
