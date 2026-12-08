/** A single line of `adb devices -l` output. */
export interface AdbDevice {
  /** The device serial (e.g. `"emulator-5554"` or `"27151JEGR11854"`). */
  serial: string;
  /** The connection state: `"device"`, `"offline"`, `"unauthorized"`, … */
  state: string;
  /** Trailing `key:value` fields (e.g. `product`, `model`, `transport_id`). */
  fields: Record<string, string>;
}

const HEADER = "List of devices attached";

/**
 * Parse the output of `adb devices -l` into one entry per attached device.
 *
 * The header line, blank lines, and `* daemon …` status lines are ignored.
 * Never throws.
 */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  const devices: AdbDevice[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === HEADER || line.startsWith("*")) continue;

    const [serial, state, ...rest] = line.split(/\s+/);
    if (!serial || !state) continue;

    devices.push({ serial, state, fields: parseFields(rest) });
  }

  return devices;
}

/** Whether a device is online and ready for commands (`state === "device"`). */
export function isOnline(device: AdbDevice): boolean {
  return device.state === "device";
}

/** A loopback serial can be a forwarded device or a local Android runtime. */
export function adbTransport({ serial, fields }: AdbDevice): "usb" | "wifi" | undefined {
  if (fields.usb) return "usb";
  if (/\._adb-tls-connect\._tcp\.?$/i.test(serial)) return "wifi";
  if (!/^(?:\[[^\]]+\]|[^:/\s]+):\d+$/.test(serial)) return undefined;

  let host: string;
  try {
    host = new URL(`http://${serial}`).hostname;
  } catch {
    return undefined;
  }
  if (
    host === "localhost" ||
    host === "localhost." ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  ) {
    return undefined;
  }
  return "wifi";
}

function parseFields(tokens: string[]): Record<string, string> {
  const fields: Record<string, string> = {};

  for (const token of tokens) {
    const separator = token.indexOf(":");
    if (separator <= 0) continue;

    fields[token.slice(0, separator)] = token.slice(separator + 1);
  }

  return fields;
}
