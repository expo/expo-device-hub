import { type ComponentType, useEffect, useRef, useState } from "react";

import {
  KeyboardCapture,
  useMobileViewport,
  type AgentInteraction,
  type DeviceClient,
  type DeviceScreenProps,
  type ScreenSize,
} from "@expo/hub-client";
import type { DeviceModelScreenProps } from "@expo/hub-client/models";
import { type DeviceModelAssets } from "@expo/hub-client/models/catalog";
import type { DeviceShapeProps, ScreenShape } from "@expo/hub-client/shapes";
import {
  bg,
  border,
  CloseIcon,
  FullScreenIcon,
  IconButton,
  layer,
  textSize,
  tone,
} from "../primitives";
import { CORNER_BUTTON_SIZE, MOBILE_CORNER_BUTTON_TOP } from "./cornerButtons";
import { type Device } from "./data";
import { DEVICE_TITLE_HEIGHT, DeviceTitle } from "./DeviceTitle";
import { deviceScreenLoading } from "./DeviceScreenStatus";
import { type ClipboardRequest, ClipboardToaster, useClipboardToast } from "./ClipboardToast";
import { PhoneFrame, type PhoneFrameFoldPreview } from "./PhoneFrame";
import { useMicrophoneFrameGrantToast } from "./MicrophoneFrameGrantToast";
import { useModelUnavailableToast } from "./ModelPreviewToast";
import { ScreenshotToaster, useScreenshotToast } from "./ScreenshotToast";
import { BrowserMicrophonePill, STREAM_CONTROLS_HEIGHT, StreamControls } from "./StreamControls";
import { useElementHeight } from "./useElementHeight";
import { useInertSiblings } from "./useInertSiblings";

/** Space between the title pill and the top of the device frame. */
const TITLE_GAP = 32;
/** Space between the bottom of the device frame and the toolbar. */
const CONTROLS_GAP = 32;
/** Horizontal edge inset of mobile corner controls, matching `FloatingSidebarToggle`. */
const MOBILE_CORNER_INSET = 24;
/** Minimum horizontal clearance between opposite mobile corner controls. */
const MOBILE_CORNER_GAP = 12;

/**
 * Center panel: the selected device's stream and its controls. Rendered as the
 * gray canvas between the white sidebars — `bg.subtle` from edge to edge,
 * separated from each sidebar by the same `border.default` hairline that
 * divides the inspector sections.
 *
 * Desktop anchors the title and toolbar to the frame and reserves their height
 * as padding. Mobile hides the title and uses a normal-flow footer, so fitting
 * and toolbar wrapping happen in one layout without waiting for an observer.
 */
export function StreamPanel({
  device,
  client,
  agentInteraction,
  DeviceScreen,
  DeviceModelScreen,
  DeviceShape,
  foldPreview,
  displayScreen,
  framed = true,
  showScreenShape = true,
  deviceModelAssets,
  screenShape,
  renderingOnCpu = false,
  onClipboardFallback,
}: {
  device: Device;
  client: DeviceClient;
  agentInteraction?: AgentInteraction | null;
  /** Live-stream renderer, injected from `@expo/hub-client` by the consumer. */
  DeviceScreen: ComponentType<DeviceScreenProps>;
  /** 3D renderer from `@expo/hub-client/models`; without it every device stays flat. */
  DeviceModelScreen?: ComponentType<DeviceModelScreenProps>;
  /** Screen shape clip from `@expo/hub-client/shapes`; without it the screen keeps generic corners. */
  DeviceShape?: ComponentType<DeviceShapeProps>;
  foldPreview?: PhoneFrameFoldPreview;
  /** Orientation-corrected screen sizer, injected from `@expo/hub-client`. */
  displayScreen: (screen?: ScreenSize | null) => ScreenSize | null;
  /**
   * Whether to draw the hairline seams toward the sidebars. Compact layouts
   * disable this so the center view reaches every viewport edge unbroken.
   */
  framed?: boolean;
  /** Viewer-local preference: clip the screen to its device shape, or show the plain video rectangle. */
  showScreenShape?: boolean;
  /** Consumer-owned 3D model files; a device whose model has no URL stays flat. */
  deviceModelAssets?: DeviceModelAssets;
  /** The device's screen shape from `useScreenShape`: the frame's proportions before the stream connects. */
  screenShape?: ScreenShape | null;
  /** The emulator renders on the CPU although the host has a usable GPU; the live status warns. */
  renderingOnCpu?: boolean;
  /** A toolbar Paste or Copy could not use the browser clipboard. Show the inspector's Clipboard section. */
  onClipboardFallback?: (request: ClipboardRequest) => void;
}) {
  const viewport = useMobileViewport();
  const [presentation, setPresentation] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const keyboardRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const wasTyping = useRef(false);
  const fullScreenRef = useRef<HTMLButtonElement | null>(null);
  const presenting = viewport.mobile && presentation;
  const typing = viewport.mobile && viewport.keyboardRaised;
  const toolbarHidden = presenting || typing;
  useEffect(() => {
    if (wasTyping.current && !typing) {
      keyboardRef.current?.blur();
      setKeyboardOpen(false);
    }
    wasTyping.current = typing;
  }, [typing]);
  // A full-screen stream covers the sidebars, so they must not take focus or clicks.
  useInertSiblings(panelRef, presenting);
  useEffect(() => {
    if (!viewport.mobile) {
      setPresentation(false);
      setKeyboardOpen(false);
    }
  }, [viewport.mobile]);
  useEffect(() => {
    setKeyboardOpen(false);
  }, [device.id]);
  useEffect(() => {
    if (!presenting) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setPresentation(false);
      if (!typing) fullScreenRef.current?.focus();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [presenting, typing]);
  const toggleKeyboard = () => {
    if (
      keyboardOpen &&
      (viewport.keyboardRaised || document.activeElement === keyboardRef.current)
    ) {
      keyboardRef.current?.blur();
      setKeyboardOpen(false);
    } else {
      keyboardRef.current?.focus();
      setKeyboardOpen(true);
    }
  };
  // The desktop toolbar can wrap to more rows, and the frame keeps clear of its real height.
  const controlsRef = useRef<HTMLDivElement>(null);
  const controlsHeight = useElementHeight(controlsRef, STREAM_CONTROLS_HEIGHT, !viewport.mobile);
  // PhoneFrame also knows whether the 3D model is loaded; until then the pill says Loading too.
  const [screenLoading, setScreenLoading] = useState(() => deviceScreenLoading(client));
  const captureScreenshot = useScreenshotToast(client, device.name);
  // A consumer that handles a failed 3D model shows 2D from then on, so a notice
  // that leaves by itself tells why. Without a handler the model keeps its own notice.
  const notifyModelUnavailable = useModelUnavailableToast(device.id);
  const onModelUnavailable = foldPreview?.onUnavailable;
  const framePreview =
    foldPreview && onModelUnavailable
      ? {
          ...foldPreview,
          onUnavailable: () => {
            notifyModelUnavailable();
            onModelUnavailable();
          },
        }
      : foldPreview;
  // Leave presentation in the same update that opens the inspector, restoring its
  // sibling interactivity before the Clipboard section can take focus.
  const clipboard = useClipboardToast(
    client,
    device.id,
    onClipboardFallback
      ? (request) => {
          setPresentation(false);
          onClipboardFallback(request);
        }
      : undefined,
  );
  // Command+V in the device screen reports through the clipboard toasts, as in serve-sim.
  const screenClient: DeviceClient = { ...client, pasteText: clipboard.pasteText };

  const [savingScreenshot, setSavingScreenshot] = useState(false);
  const saveScreenshot = async () => {
    setSavingScreenshot(true);
    try {
      await captureScreenshot();
    } finally {
      setSavingScreenshot(false);
    }
  };
  // Android has its own navigation buttons; iOS has only Home.
  const android = client.platform === "android";
  const browserMicrophone =
    client.browserMicrophoneState === "requesting" || client.browserMicrophoneState === "streaming"
      ? {
          state: client.browserMicrophoneState,
          onStop: () => client.stopBrowserMicrophone(),
        }
      : undefined;
  const showFloatingMicrophone =
    viewport.mobile && toolbarHidden && browserMicrophone !== undefined;
  // If a host frame reloaded the dashboard after granting `allow="microphone"`,
  // prompt the user to click "Use browser mic" again. Dismiss once capture starts.
  useMicrophoneFrameGrantToast(Boolean(client.capabilities.microphone), {
    dismiss: browserMicrophone !== undefined,
  });

  const controls = (
    <StreamControls
      orientationUnavailable={client.orientationUnavailable}
      onBack={android ? () => client.pressButton("back") : undefined}
      onHome={() => client.pressButton("home")}
      onRecents={android ? () => client.pressButton("recents") : undefined}
      onDismissKeyboard={android ? () => client.pressButton("hideKeyboard") : undefined}
      onReload={() => client.reload()}
      onRotate={() => client.rotate()}
      onSave={() => void saveScreenshot()}
      saving={savingScreenshot}
      clipboard={client.capabilities.clipboard}
      clipboardPending={client.clipboardPending}
      onPaste={() => void clipboard.pasteFromDevice()}
      onCopy={() => void clipboard.copyFromSimulator()}
      keyboard={
        viewport.mobile && client.sendKeyEvents
          ? { open: keyboardOpen, onToggle: toggleKeyboard }
          : undefined
      }
      browserMicrophone={toolbarHidden ? undefined : browserMicrophone}
    />
  );
  const foldError = client.fold?.error && (
    <div
      role="alert"
      style={{
        ...textSize.xs,
        color: tone.danger.text,
        textAlign: "center",
        maxWidth: "min(280px, 100cqw)",
        margin: "8px auto 0",
      }}
    >
      {client.fold.error}
    </div>
  );

  return (
    <section
      ref={panelRef}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setKeyboardOpen(false);
      }}
      style={{
        flex: 1,
        position: viewport.mobile ? "relative" : undefined,
        minWidth: 0,
        gap: viewport.mobile ? 8 : undefined,
        display: "flex",
        flexDirection: "column",
        padding: viewport.mobile
          ? `calc(${toolbarHidden && !showFloatingMicrophone ? 8 : 56}px + env(safe-area-inset-top, 0px)) 8px calc(8px + env(safe-area-inset-bottom, 0px))`
          : 40,
        ...(presenting
          ? ({
              position: "fixed",
              top: viewport.top,
              left: viewport.left,
              width: viewport.width,
              height: viewport.height,
              zIndex: layer.presentation,
            } as const)
          : {}),
        boxSizing: "border-box",
        backgroundColor: bg.subtle,
        borderLeft: framed ? `1px solid ${border.default}` : "none",
        borderRight: framed ? `1px solid ${border.default}` : "none",
        overflow: "hidden",
      }}
    >
      {viewport.mobile && (
        <>
          {client.sendKeyEvents && (
            <KeyboardCapture
              open={keyboardOpen}
              inputRef={keyboardRef}
              onKeys={client.sendKeyEvents}
            />
          )}
          {showFloatingMicrophone && (
            <div
              // Keep live microphone controls reachable while the mobile toolbar is hidden
              // (full screen or raised keyboard), pinned in the reserved top row clear of Exit full screen
              // and above the device frame so it never intercepts emulator taps.
              data-testid="mobile-microphone-controls"
              onMouseDownCapture={(event) => {
                if (typing || keyboardOpen) event.preventDefault();
              }}
              style={{
                position: "absolute",
                top: `calc(${MOBILE_CORNER_BUTTON_TOP}px + env(safe-area-inset-top, 0px))`,
                left: MOBILE_CORNER_INSET,
                maxWidth: typing
                  ? `calc(100% - ${MOBILE_CORNER_INSET * 2}px)`
                  : `calc(100% - ${MOBILE_CORNER_INSET * 2 + CORNER_BUTTON_SIZE + MOBILE_CORNER_GAP}px)`,
                minHeight: CORNER_BUTTON_SIZE,
                display: "flex",
                alignItems: "center",
                zIndex: layer.cornerButton,
              }}
            >
              <BrowserMicrophonePill {...browserMicrophone} elevated />
            </div>
          )}
          {!typing && (
            <div
              // Pinned to the top-right corner, opposite the sidebar toggle. Its layer stays
              // below the sidebar overlay, whose close button can share the corner.
              onMouseDownCapture={(event) => {
                if (typing || keyboardOpen) event.preventDefault();
              }}
              style={{
                position: "absolute",
                top: `calc(${MOBILE_CORNER_BUTTON_TOP}px + env(safe-area-inset-top, 0px))`,
                right: MOBILE_CORNER_INSET,
                zIndex: layer.cornerButton,
              }}
            >
              <IconButton
                ref={fullScreenRef}
                icon={presenting ? <CloseIcon size={20} /> : <FullScreenIcon />}
                label={presenting ? "Exit full screen" : "Full screen"}
                aria-pressed={presenting}
                onClick={() => setPresentation(!presenting)}
              />
            </div>
          )}
        </>
      )}
      <div
        data-testid="device-frame-viewport"
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          width: "100%",
          boxSizing: "border-box",
          // Container-query units resolve against the content box, so this
          // padding keeps the frame clear of the title above and toolbar below.
          padding: viewport.mobile
            ? 0
            : `${DEVICE_TITLE_HEIGHT + TITLE_GAP}px 0 ${controlsHeight + CONTROLS_GAP}px`,
          containerType: "size",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          data-testid="device-frame-anchor"
          style={{
            position: "relative",
            display: "flex",
            // Safari otherwise retains the stretched height when keyboard fitting narrows the frame.
            alignItems: viewport.mobile ? "center" : undefined,
            flexShrink: 0,
          }}
        >
          <PhoneFrame
            device={device}
            client={screenClient}
            preserveKeyboardFocus={viewport.mobile && keyboardOpen}
            agentInteraction={agentInteraction}
            onCopy={async () => {
              if (!client.clipboardPending) await clipboard.copyFromSimulator();
            }}
            DeviceScreen={DeviceScreen}
            DeviceModelScreen={DeviceModelScreen}
            DeviceShape={DeviceShape}
            foldPreview={framePreview}
            displayScreen={displayScreen}
            showScreenShape={showScreenShape}
            deviceModelAssets={deviceModelAssets}
            screenShape={screenShape}
            onLoadingChange={setScreenLoading}
          />
          {!viewport.mobile && (
            <div
              style={{
                position: "absolute",
                left: "50%",
                bottom: `calc(100% + ${TITLE_GAP}px)`,
                display: "flex",
                justifyContent: "center",
                width: "max-content",
                // Bound by the panel, not the frame: `cqw` resolves against the
                // viewport container, so long names keep the panel's width.
                maxWidth: "100cqw",
                transform: "translateX(-50%)",
                // The status popover opens over the screen, above the frame's own layers.
                zIndex: 3,
              }}
            >
              <DeviceTitle
                key={device.id}
                device={device}
                status={screenLoading ? "connecting" : client.status}
                recording={client.screenRecording}
                renderingOnCpu={renderingOnCpu}
              />
            </div>
          )}
          {!viewport.mobile && (
            <div
              ref={controlsRef}
              style={{
                position: "absolute",
                left: "50%",
                top: `calc(100% + ${CONTROLS_GAP}px)`,
                width: "max-content",
                maxWidth: "100cqw",
                transform: "translateX(-50%)",
              }}
            >
              {controls}
              {foldError}
            </div>
          )}
          <ClipboardToaster />
        </div>
      </div>
      {viewport.mobile && (
        <div
          onMouseDownCapture={(event) => {
            if (typing || keyboardOpen) event.preventDefault();
          }}
          style={{
            flexShrink: 0,
            // Full screen and a raised keyboard hide the bar to give the device room; the
            // phone's own keyboard controls dismiss the keyboard.
            display: toolbarHidden ? "none" : "flex",
            flexDirection: "column",
            alignItems: "center",
          }}
        >
          {controls}
          {foldError}
        </div>
      )}
      <ScreenshotToaster />
    </section>
  );
}
