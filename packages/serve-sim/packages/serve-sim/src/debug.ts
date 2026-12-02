import createDebug from "debug";

// Namespaces are scoped under `serve-sim:*` so `DEBUG=serve-sim*` enables all
// of them. The most common stream-died debugging path is:
//   serve-sim:state    — state file lifecycle (helper alive? sim booted?)
//   serve-sim:helper   — helper spawn / readiness / exit
//   serve-sim:mw       — middleware state selection + stale-helper recycling
//   serve-sim:cli      — top-level command dispatch
//   serve-sim:keyboard - software-keyboard reads and toggles
//   serve-sim:camera   — camera helper lifecycle and browser frame stream
//   serve-sim:ui       — how long each step of a `ui` setting change takes
export const debugCli = createDebug("serve-sim:cli");
export const debugHelper = createDebug("serve-sim:helper");
export const debugState = createDebug("serve-sim:state");
export const debugMw = createDebug("serve-sim:mw");
export const debugKeyboard = createDebug("serve-sim:keyboard");
export const debugPasteboard = createDebug("serve-sim:pasteboard");
export const debugCamera = createDebug("serve-sim:camera");
export const debugUi = createDebug("serve-sim:ui");
