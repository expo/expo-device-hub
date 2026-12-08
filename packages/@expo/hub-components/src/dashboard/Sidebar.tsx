import { type ReactNode } from "react";

import { Logo, SidebarToggle, bg } from "../primitives";
import { SIDEBAR_SECTION_INSET } from "./CollapsibleSection";
import { DeviceSection } from "./DeviceSection";
import {
  type AddDeviceOutcome,
  type AddDeviceTarget,
  type Device,
  type NewDeviceOptions,
  type Platform,
} from "./data";

export type SidebarProps = {
  /** Running iOS simulators and connected physical iOS devices. */
  simulators: Device[];
  /** Android emulators and connected Android devices. */
  emulators: Device[];
  /** Shut-down simulators offered in the add-simulator picker. */
  recentSimulators: Device[];
  /** Shut-down emulators offered in the add-emulator picker. */
  recentEmulators: Device[];
  /** Installed iOS runtimes and their compatible simulator models. */
  simulatorOptions: NewDeviceOptions;
  /** Installed Android system images and compatible emulator profiles. */
  emulatorOptions: NewDeviceOptions;
  /** Devices with an unexpired Argent interaction. */
  agentDeviceIds?: readonly string[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** Starts the existing or new device chosen in either add-device picker. */
  onAddDevice?: (target: AddDeviceTarget) => Promise<AddDeviceOutcome>;
  /** When set, a sidebar toggle is shown right-aligned in the logo row. */
  onToggle?: () => void;
  /** Glyph of that toggle: `"close"` for a full-screen overlay that is dismissed. */
  toggleIcon?: "sidebar" | "close";
  /** Space above the header in px. A phone passes less so the header lines up with its corner buttons. */
  topInset?: number;
  /** Restrict the sidebar to one platform. Both sections render by default. */
  platform?: Platform;
  /** Column width in px, driven by the resize handle. Defaults to 320. */
  width?: number;
  /** Rendered below the device lists, edge to edge, in the same scrolling area. */
  children?: ReactNode;
};

/**
 * Left column: simulators + emulators lists, then `children` below them. The
 * dashboard passes the device inspector as `children`, so it scrolls with the lists.
 * The header, the lists and the inspector sections share {@link SIDEBAR_SECTION_INSET}.
 */
export function Sidebar({
  simulators,
  emulators,
  recentSimulators,
  recentEmulators,
  simulatorOptions,
  emulatorOptions,
  agentDeviceIds = [],
  selectedId,
  onSelect,
  onAddDevice,
  onToggle,
  toggleIcon = "sidebar",
  topInset = 32,
  platform,
  width = 320,
  children,
}: SidebarProps) {
  return (
    <aside
      style={{
        display: "flex",
        flexDirection: "column",
        width: `min(${width}px, 100vw)`,
        flexShrink: 0,
        height: "var(--hub-viewport-height, 100dvh)",
        boxSizing: "border-box",
        padding: `${topInset}px 0 0`,
        backgroundColor: bg.default,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: `0 ${SIDEBAR_SECTION_INSET}px 24px`,
        }}
      >
        <Logo />
        {onToggle && <SidebarToggle icon={toggleIcon} onClick={onToggle} />}
      </div>
      <div
        style={{
          display: "flex",
          flex: 1,
          minHeight: 0,
          flexDirection: "column",
          overflowX: "hidden",
          overflowY: "auto",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column" }}>
          {platform !== "android" && (
            <DeviceSection
              title="Simulators"
              addLabel="Add simulator"
              kind="simulator"
              emptyLabel={
                onAddDevice
                  ? "No booted simulators. Use the + button to add one."
                  : "No booted simulators."
              }
              devices={simulators.filter((device) => !device.physical)}
              recent={recentSimulators}
              options={simulatorOptions}
              agentDeviceIds={agentDeviceIds}
              selectedId={selectedId}
              onSelect={onSelect}
              onAdd={onAddDevice}
            />
          )}
          {platform !== "ios" && (
            <DeviceSection
              title="Emulators"
              addLabel="Add emulator"
              kind="emulator"
              emptyLabel={
                onAddDevice
                  ? "No booted emulators. Use the + button to add one."
                  : "No booted emulators."
              }
              devices={emulators.filter((device) => !device.physical)}
              recent={recentEmulators}
              options={emulatorOptions}
              agentDeviceIds={agentDeviceIds}
              selectedId={selectedId}
              onSelect={onSelect}
              onAdd={onAddDevice}
            />
          )}
          {platform !== "android" && (
            <DeviceSection
              title="iOS Devices"
              addLabel=""
              kind="simulator"
              emptyLabel="No connected iOS devices."
              devices={simulators.filter((device) => device.physical)}
              recent={[]}
              options={simulatorOptions}
              agentDeviceIds={agentDeviceIds}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          )}
          {platform !== "ios" && (
            <DeviceSection
              title="Android Devices"
              addLabel=""
              kind="emulator"
              emptyLabel="No connected Android devices."
              devices={emulators.filter((device) => device.physical)}
              recent={[]}
              options={emulatorOptions}
              agentDeviceIds={agentDeviceIds}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          )}
        </div>
        {children}
      </div>
    </aside>
  );
}
