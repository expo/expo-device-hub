import { expect, test } from "bun:test";
import { frameCopySize } from "../client/simulator/video-frame-capture";

test("a frame copy keeps its aspect and fits the longest edge", () => {
  expect(frameCopySize(1206, 2622)).toEqual({ width: 589, height: 1280 });
  expect(frameCopySize(2752, 2064)).toEqual({ width: 1280, height: 960 });
});

test("a frame already within the limit is copied at its own size", () => {
  expect(frameCopySize(390, 844)).toEqual({ width: 390, height: 844 });
});
