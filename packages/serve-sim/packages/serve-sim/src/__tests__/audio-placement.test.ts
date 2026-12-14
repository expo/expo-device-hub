import { afterEach, expect, test } from "bun:test";
import { resolveAudioControlPlacement } from "../client/audio-placement";

const el = (fields: object) => fields as unknown as HTMLElement;
const body = el({ tag: "body" });
const duo = el({ tag: "duo-overlay" });
const row = el({ tag: "actions-row" });
const toolbar = el({ parentElement: row });
const anchorIn = (root: HTMLElement | null) => el({ closest: () => root });

afterEach(() => Reflect.deleteProperty(globalThis, "document"));

test("goes in this preview's own actions row", () => {
  const root = el({ querySelector: () => toolbar });
  expect(resolveAudioControlPlacement(anchorIn(root), duo)).toEqual({
    kind: "actions-row",
    target: row,
  });
});

test("a preview with no actions row (full screen, ?embed=1) uses the page corner", () => {
  Object.assign(globalThis, { document: { body } });
  const root = el({ querySelector: () => null });
  expect(resolveAudioControlPlacement(anchorIn(root), undefined)).toEqual({
    kind: "presentation",
    target: body,
  });
});

test("outside a preview: the Duo overlay if given, else inline", () => {
  expect(resolveAudioControlPlacement(anchorIn(null), duo)).toEqual({
    kind: "duo-overlay",
    target: duo,
  });
  expect(resolveAudioControlPlacement(null, undefined)).toEqual({ kind: "inline" });
});
