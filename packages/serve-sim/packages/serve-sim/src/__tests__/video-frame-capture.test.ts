import { afterEach, beforeEach, expect, test } from "bun:test";
import { createFrameKeeper, frameCopySize } from "../client/simulator/video-frame-capture";

test("a frame copy keeps its aspect and fits the longest edge", () => {
  expect(frameCopySize(1206, 2622)).toEqual({ width: 589, height: 1280 });
  expect(frameCopySize(2752, 2064)).toEqual({ width: 1280, height: 960 });
});

test("a frame already within the limit is copied at its own size", () => {
  expect(frameCopySize(390, 844)).toEqual({ width: 390, height: 844 });
});

// A canvas that records draws and serializes to a JPEG URL once drawn on.
class FakeCanvas {
  width = 0;
  height = 0;
  draws: number[][] = [];
  context: { drawImage: (...args: unknown[]) => void } | null = {
    drawImage: (_video, ...rect) => this.draws.push(rect as number[]),
  };
  getContext() {
    return this.context;
  }
  toDataURL(type: string) {
    return this.draws.length ? `data:${type};base64,frame` : "data:,";
  }
}
const canvases: FakeCanvas[] = [];
const originalDocument = globalThis.document;
beforeEach(() => {
  globalThis.document = {
    createElement: () => {
      const canvas = new FakeCanvas();
      canvases.push(canvas);
      return canvas;
    },
  } as unknown as Document;
});
afterEach(() => {
  globalThis.document = originalDocument;
  canvases.length = 0;
});

const video = (videoWidth: number, videoHeight: number, readyState = 2) =>
  ({ videoWidth, videoHeight, readyState }) as HTMLVideoElement;

test("the kept frame is drawn at the copy size and freed once read", () => {
  const keeper = createFrameKeeper();
  keeper.keep(video(1206, 2622));
  expect(canvases[0]!.draws).toEqual([[0, 0, 589, 1280]]);
  expect(keeper.toDataUrl()).toBe("data:image/jpeg;base64,frame");
  expect(canvases[0]!.width).toBe(0);
  expect(keeper.toDataUrl()).toBeNull();
});

test("a video with no decoded frame keeps nothing", () => {
  const keeper = createFrameKeeper();
  keeper.keep(video(1206, 2622, 1));
  keeper.keep(video(0, 0));
  expect(canvases).toEqual([]);
  expect(keeper.toDataUrl()).toBeNull();
});

test("a resize that cannot be drawn does not return the cleared canvas", () => {
  const keeper = createFrameKeeper();
  keeper.keep(video(390, 844));
  canvases[0]!.context = null;
  keeper.keep(video(844, 390));
  expect(keeper.toDataUrl()).toBeNull();
});
