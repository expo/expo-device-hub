import { expect, test } from "bun:test";
import {
  AUDIO_VOLUME_STORAGE_KEY,
  DEFAULT_AUDIO_VOLUME,
  clampAudioVolume,
  loadSavedAudioVolume,
  measureTimeDomainRms,
  saveAudioVolume,
} from "../client/audio-volume";

test("volume persistence clamps, rejects empty/corrupt strings, ignores throwing storage, and measures RMS", () => {
  expect([clampAudioVolume(-0.5), clampAudioVolume(1.5), clampAudioVolume(Number.NaN)]).toEqual([
    0,
    1,
    DEFAULT_AUDIO_VOLUME,
  ]);
  expect(measureTimeDomainRms(new Float32Array(0))).toBe(0);
  expect(measureTimeDomainRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);

  const map = new Map<string, string>();
  const store = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
  };
  expect(loadSavedAudioVolume(store)).toBe(DEFAULT_AUDIO_VOLUME);
  saveAudioVolume(0.42, store);
  expect(loadSavedAudioVolume(store)).toBe(0.42);
  expect([...map.keys()]).toEqual([AUDIO_VOLUME_STORAGE_KEY]);
  for (const bad of ["", "   ", "bad"]) {
    map.set(AUDIO_VOLUME_STORAGE_KEY, bad);
    expect(loadSavedAudioVolume(store)).toBe(DEFAULT_AUDIO_VOLUME);
  }
  const boom = () => {
    throw new Error("storage blocked");
  };
  expect(loadSavedAudioVolume({ getItem: boom })).toBe(DEFAULT_AUDIO_VOLUME);
  expect(() => saveAudioVolume(0.5, { setItem: boom })).not.toThrow();
});
