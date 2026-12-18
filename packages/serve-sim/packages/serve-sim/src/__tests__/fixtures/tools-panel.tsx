import { spyOn } from "bun:test";
import * as appDetection from "../../client/components/app-detection-tool";
import * as appPermissions from "../../client/components/app-permissions-tool";
import * as axTree from "../../client/components/ax-tree-tool";
import * as camera from "../../client/components/camera-tool";
import * as crash from "../../client/components/crash-tool";
import * as egressGuard from "../../client/components/egress-guard-tool";
import * as eventLog from "../../client/components/event-log-tool";
import * as metrics from "../../client/components/metrics-tool";
import * as mic from "../../client/components/mic-tool";
import * as networkCapture from "../../client/components/network-capture-tool";
import * as streamSettings from "../../client/components/stream-settings-tool";
import { ToolsPanel } from "../../client/components/tools-panel";
import * as location from "../../client/location-emulation-tool";
import { DEFAULT_STREAM_CONTROL_SETTINGS } from "../../stream-settings";

/** The sidebar's other tools fetch and animate; stub them so only its Simulator section runs. */
export function stubOtherSidebarTools(): () => void {
  const spies = [
    spyOn(appDetection, "AppDetectionTool"),
    spyOn(metrics, "MetricsTool"),
    spyOn(mic, "MicTool"),
    spyOn(networkCapture, "NetworkCaptureTool"),
    spyOn(egressGuard, "EgressGuardTool"),
    spyOn(eventLog, "EventLogTool"),
    spyOn(axTree, "AxTreeTool"),
    spyOn(camera, "CameraTool"),
    spyOn(location, "LocationEmulationTool"),
    spyOn(appPermissions, "AppPermissionsTool"),
    spyOn(streamSettings, "StreamSettingsTool"),
    spyOn(crash, "CrashTool"),
  ];
  for (const spy of spies) spy.mockImplementation(() => <></>);
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/** An open sidebar on one device. */
export function toolsPanel(udid: string) {
  const noop = () => {};
  return (
    <ToolsPanel
      open
      onClose={noop}
      udid={udid}
      deviceRuntime="iOS-26-5"
      currentApp={null}
      axOverlayEnabled={false}
      onToggleAxOverlay={noop}
      streamSettings={DEFAULT_STREAM_CONTROL_SETTINGS}
      onStreamPlaybackSettingsChange={noop}
      onStreamEncoderSettingsChange={noop}
      activeCodec="h264"
      peer={{ peerConnection: null, subscribeStats: () => () => {} }}
      avccSupported
      streamSettingsPending={false}
      width={320}
    />
  );
}
