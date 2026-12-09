import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mock } from "bun:test";
import { stateDir } from "../../state-paths";

mock.module("../../runtime", () => {
  throw new Error("Camera must not import the HTTP/WebSocket runtime");
});
mock.module("../../state", () => {
  throw new Error("Camera must not import preview state");
});

const events = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
const listeners = events.map((event) => process.rawListeners(event));
const entries = readdirSync(stateDir());
const camera = await import("../../capabilities/camera");
const helper = await import("../../capabilities/camera/helper");
const assets = await import("../../capabilities/camera/assets");
const frames = await import("../../capabilities/camera/frames");
const media = await import("../../capabilities/camera/media");
const runtime = await import("../../capabilities/camera/runtime");
const capabilities = await import("../../capabilities");

assert.equal(camera.readCameraStatus, helper.readCameraStatus);
assert.equal(camera.sendCameraHelperCommand, helper.sendCameraHelperCommand);
assert.equal(camera.locateCameraHelper, assets.locateCameraHelper);
assert.equal(camera.buildCameraHelper, assets.buildCameraHelper);
assert.equal(camera.writeCameraFrame, frames.writeCameraFrame);
assert.equal(camera.resolveSourceArg, media.resolveSourceArg);
assert.equal(camera.cameraCapability, runtime.cameraCapability);
assert.equal(camera.stopCameraHelperDuringShutdown, runtime.stopCameraHelperDuringShutdown);
assert.deepEqual(capabilities.registeredCapabilities(), []);
assert.deepEqual(
  events.map((event) => process.rawListeners(event)),
  listeners,
);
assert.deepEqual(readdirSync(stateDir()), entries);
console.log("Camera imports share one implementation without setup or host runtime imports.");
