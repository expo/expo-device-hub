// The numeric ID of the stream selection that a `camera.enable`, `camera.inject`, or
// `camera.switch` host action committed. No remote reply carries it; serve-sim keeps it here,
// keyed by the result object that `runHostActionAsync` returns, and the frame relay reads it
// for the helper's `frames` handshake.
//
// This module imports nothing. The relay (`frames.ts`) is a published source, so every source
// that it imports is published too, and the sources of `preview.ts` are not.
// @ref LLP 0003#camera-actions — keep camera streamSelection out of remote replies
const streamSelections = new WeakMap<object, number>();

/** Keeps the selection ID for `result`, the object that `runHostActionAsync` is about to return. */
export function keepCameraActionStreamSelection(result: object, selection: number): void {
  streamSelections.set(result, selection);
}

/**
 * The selection ID that a `camera.enable`, `camera.inject`, or `camera.switch` action committed.
 * `result` must be the object that `runHostActionAsync` returned for that action.
 */
export function cameraActionStreamSelection(result: object): number | undefined {
  return streamSelections.get(result);
}
