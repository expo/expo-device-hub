import { type DeviceCameraStatus } from "../types";

/** Test data for the camera socket tests. The browser camera tests add the fakes of the browser objects. */

/** A complete minimal JPEG: SOI, then EOI. */
export const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0xff, 0xd9]);

export function cameraStatus(overrides: Partial<DeviceCameraStatus> = {}): DeviceCameraStatus {
  return {
    wiredAtLaunch: false,
    feeds: [],
    mode: "environment",
    liveSupported: true,
    emulatorRestartRequired: false,
    source: "browser",
    webcamId: null,
    streaming: false,
    inUse: true,
    activeCameras: [{ cameraId: "10", facing: "back" }],
    physicalRotation: 1,
    ...overrides,
  };
}
