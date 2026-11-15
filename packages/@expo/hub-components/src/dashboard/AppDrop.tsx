import { useEffect, useRef, useState, type DragEvent } from "react";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import {
  APP_FOLDER_GUIDANCE,
  APP_FOLDER_UNREADABLE,
  describeUploadError,
  isAppArchiveName,
  isUnsupportedAppArchive,
  UNSUPPORTED_DROP,
  UNSUPPORTED_INSTALL_FORMAT,
  type DeviceClient,
} from "@expo/hub-client";
import { bg, border, Button, font, radius, text, textSize, CloseIcon } from "../primitives";

const GUIDANCE =
  "Drop a Simulator .app folder or .tar.gz/.tgz archive. Use an archive for apps with symlinks: browsers may leave them out.";

const NO_BACKEND = "App drops work only on an iOS Simulator after it connects.";

// A progress or success notice has a title only. An error has serve-sim's title, body and details.
type Notice = { deviceId: string; title: string; body?: string; details?: string; done: boolean };

// A counter, not crypto.randomUUID: browsers expose randomUUID only in secure
// contexts, and the Hub also runs on LAN http origins.
let nextNoticeId = 0;

/**
 * Drops do not wait for the video stream: an install opens its own connection. A file
 * drop that the page does not cancel makes the browser open the file, which can unload
 * the page and lose the queued drops. So the hook also cancels file drops outside the
 * panel, for example on the sidebar.
 *
 * `bottom` is the notice stack's distance from the panel's bottom edge, in pixels. Set it
 * above any bar at the bottom of the panel, so the notices do not cover its buttons.
 */
export function useAppDrop(
  backend: DeviceClient["appInstall"],
  deviceId: string,
  { bottom = 16 }: { bottom?: number } = {},
) {
  const queue = useRef(Promise.resolve());
  const [over, setOver] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, Notice>>({});
  useEffect(() => {
    if (typeof window === "undefined") return;
    // React handlers run first, so this sees only drags that no drop target took.
    const cancel = (event: globalThis.DragEvent) => {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      // The "not allowed" cursor; the browser then does not fire the drop.
      if (event.type === "dragover") event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", cancel);
    window.addEventListener("drop", cancel);
    return () => {
      window.removeEventListener("dragover", cancel);
      window.removeEventListener("drop", cancel);
    };
  }, []);
  const update = (id: string, title: string, done = false) =>
    setMessages((current) => ({ ...current, [id]: { deviceId, title, done } }));
  // The same title, body and details as the serve-sim preview's drop errors.
  const fail = (id: string, name: string, error: string, installStarted?: boolean) => {
    const text = describeUploadError(name, "app", error, installStarted);
    setMessages((current) => ({
      ...current,
      [id]: { deviceId, done: true, ...text },
    }));
  };
  const onDrop = (event: DragEvent) => {
    if (event.dataTransfer.files.length === 0) return;
    // Cancel the drop even without a backend (Android, or an iOS device that has not
    // connected yet): drops for other devices can still be queued.
    event.preventDefault();
    event.stopPropagation();
    setOver(null);
    if (!backend) {
      for (const file of Array.from(event.dataTransfer.files)) {
        setMessages((current) => ({
          ...current,
          [`app-drop-${++nextNoticeId}`]: {
            deviceId,
            title: `Cannot install ${file.name}`,
            body: NO_BACKEND,
            done: true,
          },
        }));
      }
      return;
    }
    // Acquire directory handles while this browser event is live.
    const entries = Array.from(event.dataTransfer.items)
      .filter((item) => item.kind === "file")
      .map((item) =>
        typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null,
      );
    for (const [index, file] of Array.from(event.dataTransfer.files).entries()) {
      const entry = entries[index];
      const id = `app-drop-${++nextNoticeId}`;
      const folder = !!entry?.isDirectory;
      // The same checks and texts as the serve-sim preview, without its media drops.
      if (folder || /\.app$/i.test(file.name)) {
        if (!folder || !/\.app$/i.test(entry.name)) {
          // A folder without .app is not an app; a .app without a folder entry cannot be read.
          fail(id, file.name, folder ? APP_FOLDER_GUIDANCE : APP_FOLDER_UNREADABLE);
          continue;
        }
      } else if (isUnsupportedAppArchive(file.name)) {
        fail(id, file.name, UNSUPPORTED_INSTALL_FORMAT);
        continue;
      } else if (!isAppArchiveName(file.name)) {
        fail(id, file.name, UNSUPPORTED_DROP);
        continue;
      }
      update(id, `Waiting to upload ${file.name}…`);
      const install = async () => {
        // progress(null) comes just before the install request is sent.
        let installStarted = false;
        const progress = (value: number | null) => {
          if (value === null) installStarted = true;
          update(
            id,
            value === null
              ? `Installing ${file.name}…`
              : `Uploading ${file.name}… ${Math.round(value * 100)}%`,
          );
        };
        progress(0);
        try {
          const result = folder
            ? await backend.installFolder(entry!, progress)
            : await backend.installFile(file, progress);
          // An older Simulator server installs without opening the app.
          update(id, `Installed ${result?.opened ? "and opened " : ""}${file.name}`, true);
        } catch (error) {
          fail(id, file.name, error instanceof Error ? error.message : "", installStarted);
        }
      };
      queue.current = queue.current.then(install, install);
    }
  };
  return {
    props: {
      onDrop,
      onDragOver: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        // Without this, the drop does not reach onDrop and the browser opens the file.
        event.preventDefault();
        if (!backend) return;
        event.dataTransfer.dropEffect = "copy";
        setOver(deviceId);
      },
      onDragLeave: (event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setOver(null);
      },
    },
    notice: (
      <>
        {backend && over === deviceId && (
          <div
            data-testid="app-drop-overlay"
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 10,
              pointerEvents: "none",
              border: `2px dashed ${border.info}`,
              background: bg.overlay,
              color: text.default,
              display: "grid",
              placeItems: "center",
              ...textSize.base,
            }}
          >
            {GUIDANCE}
          </div>
        )}
        <div
          aria-live="polite"
          style={{
            position: "absolute",
            bottom,
            // Left, not right: the device toaster uses the bottom-right corner.
            left: 16,
            zIndex: 11,
            width: "min(320px,90%)",
            display: "grid",
            gap: 8,
            maxHeight: "40%",
            overflowY: "auto",
          }}
        >
          {Object.entries(messages)
            .filter(([, notice]) => notice.deviceId === deviceId)
            .map(([id, { title, body, details, done }]) => (
              <div
                key={id}
                data-testid="app-drop-notice"
                style={{
                  background: bg.default,
                  color: text.default,
                  border: `1px solid ${border.default}`,
                  borderRadius: radius.md,
                  padding: 12,
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                }}
              >
                {/* The title, body and details lines of the screenshot toast and boot error. */}
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    flex: 1,
                    minWidth: 0,
                    maxHeight: 160,
                    overflowY: "auto",
                    overflowWrap: "anywhere",
                  }}
                >
                  <span
                    data-testid="app-drop-notice-title"
                    style={{ ...textSize.sm, lineHeight: 1.3, fontWeight: 600 }}
                  >
                    {title}
                  </span>
                  {body && (
                    <span
                      data-testid="app-drop-notice-body"
                      style={{ ...textSize.xs, lineHeight: 1.3, color: text.secondary }}
                    >
                      {body}
                    </span>
                  )}
                  {details && (
                    <details style={{ marginTop: 4 }}>
                      <summary style={{ ...textSize.xs, color: text.tertiary, cursor: "pointer" }}>
                        Details
                      </summary>
                      <pre
                        data-testid="app-drop-notice-details"
                        style={{
                          ...textSize.xs,
                          margin: "4px 0 0",
                          padding: "6px 8px",
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                          backgroundColor: bg.subtle,
                          border: `1px solid ${border.default}`,
                          borderRadius: radius.md,
                          fontFamily: font.mono,
                        }}
                      >
                        {details}
                      </pre>
                    </details>
                  )}
                </span>
                {done && (
                  <Button
                    type="button"
                    theme="quaternary"
                    size="2xs"
                    style={{ flexShrink: 0 }}
                    onClick={() => setMessages(({ [id]: _dismissed, ...rest }) => rest)}
                  >
                    <CloseIcon size={12} />
                    <VisuallyHidden>Dismiss app upload</VisuallyHidden>
                  </Button>
                )}
              </div>
            ))}
        </div>
      </>
    ),
  };
}
