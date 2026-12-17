// The token of the stream selection that a `mic.enable` or `mic.switch` host action committed.
// No reply has the token. serve-sim keeps it here, with the result object of the action as the
// key, and the relay reads it for the helper's `audio` handshake.
//
// This module imports nothing. The relay (`frames.ts`) is a published source, so every source
// that it imports is published too, and the sources of `preview.ts` are not.
// @ref LLP 0026#ios-cli-host-actions-and-status — rule 7: the token of a stream selection stays in serve-sim
const streamSelections = new WeakMap<object, string>();

/** Keeps the token for `result`, the object that `runHostActionAsync` is about to return. */
export function keepMicActionStreamSelection(result: object, selection: string): void {
  streamSelections.set(result, selection);
}

/**
 * The token of the stream selection that a `mic.enable` or `mic.switch` action committed.
 * `result` must be the object that `runHostActionAsync` returned for that action. A copy of it,
 * and what a client gets of it, has no token.
 */
export function micActionStreamSelection(result: object): string | undefined {
  return streamSelections.get(result);
}
