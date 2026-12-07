import type { StreamMode } from "./shared/api-contracts.ts";

const EMULATOR_SERIAL = /^emulator-(\d+)$/;

export type EmulatorSerial = {
  consolePort: string;
};

export function parseEmulatorSerial(serial: string): EmulatorSerial | null {
  const match = serial.match(EMULATOR_SERIAL);
  return match ? { consolePort: match[1]! } : null;
}

export function isEmulatorSerial(serial: string): boolean {
  return parseEmulatorSerial(serial) !== null;
}

export function availableStreamModesForSerial(serial: string, aimSerial?: string): StreamMode[] {
  const modes: StreamMode[] = ["scrcpy"];
  if (isEmulatorSerial(serial)) modes.push("grpc-screenshot");
  if (serial === aimSerial) modes.push("aim");
  return modes;
}

/** Default to the configured source only on devices that can serve it. */
export function defaultStreamModeForSerial(
  serial: string,
  preferred?: StreamMode,
  aimSerial?: string,
): StreamMode {
  const mode = preferred ?? (serial === aimSerial ? "aim" : "scrcpy");
  return availableStreamModesForSerial(serial, aimSerial).includes(mode) ? mode : "scrcpy";
}
