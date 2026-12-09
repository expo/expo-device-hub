/**
 * Feed file paths, atomic writes, `environment.ini` persistence, rotating live
 * JPEG slot writer, and serial-scoped file cleanup for `environment` mode.
 * @ref LLP 0030#feed-engine-rules — rules 3, 4, and 13 (slots, atomic rename, cleanup)
 */
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  buildEnvironmentIni,
  hasControlCharacters,
  parseIniValues,
  type RemoveEngineFilesOptions,
  type StoredCameraImage,
} from "./camera-feed-validation.ts";

export function sanitizeCameraSerial(serial: string): string {
  return serial.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function cameraPlaceholderPath(serial: string, root: string): string {
  return join(root, `${sanitizeCameraSerial(serial)}-placeholder.png`);
}

export function cameraLiveSlotPath(serial: string, slot: number, root: string): string {
  return join(root, `${sanitizeCameraSerial(serial)}-live-${slot}.jpg`);
}

export function cameraStoredImagePath(serial: string, seq: number, root: string): string {
  return join(root, `${sanitizeCameraSerial(serial)}-image-${seq}-${randomUUID().slice(0, 8)}.png`);
}

/**
 * Atomically write `<avdDir>/environment.ini` via temp file + rename so the
 * emulator never reads a partial file at launch.
 * @ref LLP 0030#launch-preparation — write-then-rename before boot
 */
export async function writeEnvironmentIni(avdDir: string, sceneMode?: string): Promise<void> {
  const text = buildEnvironmentIni(sceneMode);
  const target = join(avdDir, "environment.ini");
  const staging = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, text, "utf8");
    await rename(staging, target);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

/** Atomically write bytes to `targetPath` via a sibling `.tmp` file + rename (rule 4). */
export async function writeFileAtomic(
  targetPath: string,
  root: string,
  bytes: Uint8Array,
): Promise<void> {
  await mkdir(root, { recursive: true });
  const staging = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, bytes);
    await rename(staging, targetPath);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

type SlotCache = {
  root: string;
  dirReady: boolean;
  slots: ReadonlyArray<{ path: string; tmpPath: string; iniText: string }>;
};

export type WrittenLiveSlot = {
  path: string;
  iniText: string;
  slotIndex: number;
};

/**
 * Rotating live JPEG slot writer with precomputed slot paths / `environment.ini`
 * text, one-time directory creation (with `ENOENT` recovery), active-slot
 * protection against wrap-around on failed reloads, and fixed per-slot `.tmp`
 * write-then-rename.
 */
export class LiveSlotWriter {
  readonly #serial: string;
  readonly #slotCount: number;
  #nextSlot = 0;
  #activeSlotIndex: number | null = null;
  #slotCache: SlotCache | null = null;

  constructor(serial: string, slotCount: number) {
    if (!Number.isInteger(slotCount) || slotCount < 2) {
      throw new RangeError(`slotCount must be an integer >= 2 (received ${slotCount})`);
    }
    this.#serial = serial;
    this.#slotCount = slotCount;
  }

  markActive(slotIndex: number): void {
    this.#activeSlotIndex = slotIndex;
  }

  clearActive(): void {
    this.#activeSlotIndex = null;
  }

  async writeFrame(root: string, jpeg: Uint8Array): Promise<WrittenLiveSlot> {
    const cache = this.#getSlotCache(root);
    let slotIndex = this.#nextSlot;
    // @ref LLP 0030#feed-engine-rules — rules 3 and 10: never overwrite the active slot after failed reloads
    if (slotIndex === this.#activeSlotIndex) {
      slotIndex = (slotIndex + 1) % this.#slotCount;
    }
    this.#nextSlot = (slotIndex + 1) % this.#slotCount;

    const slot = cache.slots[slotIndex]!;
    if (!cache.dirReady) {
      await mkdir(root, { recursive: true });
      cache.dirReady = true;
    }
    try {
      try {
        await writeFile(slot.tmpPath, jpeg);
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code === "ENOENT") {
          await mkdir(root, { recursive: true });
          cache.dirReady = true;
          await writeFile(slot.tmpPath, jpeg);
        } else {
          throw writeError;
        }
      }
      await rename(slot.tmpPath, slot.path);
    } catch (error) {
      await unlink(slot.tmpPath).catch(() => {});
      throw error;
    }
    return { path: slot.path, iniText: slot.iniText, slotIndex };
  }

  reset(): void {
    this.#slotCache = null;
    this.#activeSlotIndex = null;
  }

  #getSlotCache(root: string): SlotCache {
    if (this.#slotCache !== null && this.#slotCache.root === root) {
      return this.#slotCache;
    }
    const slots = Array.from({ length: this.#slotCount }, (_, slot) => {
      const path = cameraLiveSlotPath(this.#serial, slot, root);
      const iniText = buildEnvironmentIni(`imagefile:${path}`);
      return { path, tmpPath: `${path}.tmp`, iniText };
    });
    this.#slotCache = { root, dirReady: false, slots };
    return this.#slotCache;
  }
}

const STORED_IMAGE_SUFFIX_PATTERN = /^image-(\d+)-[A-Za-z0-9_-]+\.png$/;

/**
 * Resolve the persisted `environment`-mode still image for `serial` from the
 * running AVD's `<avdDir>/environment.ini` (the single source of truth for the
 * active scene). Returns `{ path, seq }` only when `version = 1` and
 * `scene.mode` is `imagefile:<path>` pointing directly to an existing versioned
 * still-image file for `serial` inside `root`; otherwise returns `null`
 * (placeholder).
 * @ref LLP 0030#feed-engine-rules — rule 13: environment.ini is the source of truth for stored still images
 * @ref LLP 0008#disposal — recovery from the running AVD's environment.ini
 */
export async function readStoredCameraImage(
  serial: string,
  root: string,
  avdDir: string | null | undefined,
): Promise<StoredCameraImage | null> {
  if (!avdDir) return null;
  let text: string;
  try {
    text = await readFile(join(avdDir, "environment.ini"), "utf8");
  } catch {
    return null;
  }
  const values = parseIniValues(text);
  if (values.get("version") !== "1") return null;
  const sceneMode = values.get("scene.mode");
  if (!sceneMode || !sceneMode.startsWith("imagefile:")) return null;
  const rawPath = sceneMode.slice("imagefile:".length);
  if (!rawPath || hasControlCharacters(rawPath)) return null;

  const normalizedPath = resolve(rawPath);
  const name = basename(normalizedPath);
  const prefix = `${sanitizeCameraSerial(serial)}-`;
  if (!name.startsWith(prefix)) return null;
  const match = name.slice(prefix.length).match(STORED_IMAGE_SUFFIX_PATTERN);
  if (!match) return null;
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq)) return null;

  let realRoot: string;
  let realFile: string;
  try {
    [realRoot, realFile] = await Promise.all([realpath(root), realpath(normalizedPath)]);
  } catch {
    return null;
  }
  if (dirname(realFile) !== realRoot || basename(realFile) !== name) return null;
  try {
    if (!(await stat(realFile)).isFile()) return null;
  } catch {
    return null;
  }
  return { path: join(root, name), seq };
}

/** Remove all engine-managed files for `serial` (slots, versioned still images, placeholder, temps). */
export async function removeEngineFiles(
  serial: string,
  root: string,
  options: RemoveEngineFilesOptions = {},
): Promise<void> {
  const prefix = `${sanitizeCameraSerial(serial)}-`;
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  const matches = names.filter((name) => {
    if (!name.startsWith(prefix)) return false;
    const suffix = name.slice(prefix.length);
    return (
      /^live-\d+\.jpg(?:\.(?:[^.]+\.)?tmp)?$/.test(suffix) ||
      /^image-\d+-[^.]+?\.png(?:\.(?:[^.]+\.)?tmp)?$/.test(suffix) ||
      (!options.keepPlaceholder && /^placeholder\.png(?:\.(?:[^.]+\.)?tmp)?$/.test(suffix))
    );
  });
  await Promise.all(matches.map((name) => unlink(join(root, name)).catch(() => {})));
}
