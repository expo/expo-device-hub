import { useEffect, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import type { ClipboardToast } from "../hooks/use-clipboard-toast";
import { useCoarsePointer } from "../hooks/use-coarse-pointer";
import type { UploadToast } from "../hooks/use-upload-toasts";
import { browserMayAllow, takeFramePermissionGrant } from "../utils/frame-permission";
import { installToastHoverGuard } from "../utils/toast-hover";

const INPUT_SOCKET_ERROR_TOAST_ID = "simulator-input-error";

export function ServeSimToaster() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (ref.current) return installToastHoverGuard(ref.current);
  }, []);

  return (
    <Toaster
      ref={ref}
      theme="dark"
      position="bottom-center"
      visibleToasts={4}
      gap={8}
      offset={{ bottom: 24 }}
      toastOptions={{ unstyled: true }}
      style={{ zIndex: 2147483647 }}
      containerAriaLabel="serve-sim notifications"
    />
  );
}

export function showInputSocketError(reason: string): void {
  toast.custom(
    () => (
      <div
        role="alert"
        className="max-w-[320px] rounded-md border border-white/12 bg-panel px-3 py-2 font-mono text-[12px] text-white shadow-lg"
      >
        Simulator input failed: {reason}
      </div>
    ),
    { id: INPUT_SOCKET_ERROR_TOAST_ID },
  );
}

export function dismissInputSocketError(): void {
  toast.dismiss(INPUT_SOCKET_ERROR_TOAST_ID);
}

const CAMERA_GRANT_TOAST_ID = "camera-allowed";

/**
 * After the embedding page reloads this frame for a camera request: a success message only when the
 * frame policy shows the grant, a neutral one when the browser has no policy API to check it, and
 * nothing when the browser has recorded a camera denial for this page. Same rules as clipboard-read.
 */
export async function cameraFrameGrantToast(): Promise<ClipboardToast | null> {
  const grant = takeFramePermissionGrant("camera");
  if (!grant || !(await browserMayAllow("camera"))) return null;
  return grant === "allowed"
    ? { status: "success", message: "Camera allowed. Pick Browser camera again" }
    : { status: "info", message: "Pick Browser camera again" };
}

export function showCameraFrameGrant(): void {
  void cameraFrameGrantToast().then((content) => {
    if (content)
      toast.custom(() => <ClipboardToastContent toast={content} />, { id: CAMERA_GRANT_TOAST_ID });
  });
}

const MICROPHONE_GRANT_TOAST_ID = "microphone-allowed";

export async function microphoneFrameGrantToast(): Promise<ClipboardToast | null> {
  const grant = takeFramePermissionGrant("microphone");
  if (!grant || !(await browserMayAllow("microphone"))) return null;
  return grant === "allowed"
    ? { status: "success", message: "Microphone allowed. Pick Browser microphone again" }
    : { status: "info", message: "Pick Browser microphone again" };
}

export function showMicrophoneFrameGrant(): void {
  void microphoneFrameGrantToast().then((content) => {
    if (content) {
      toast.custom(() => <ClipboardToastContent toast={content} />, {
        id: MICROPHONE_GRANT_TOAST_ID,
      });
    }
  });
}

export function UploadToastContent({ toast }: { toast: UploadToast }) {
  const isError = toast.status === "error";
  const isUploading = toast.status === "uploading";
  const transferring = isUploading && toast.progress !== null;
  const pct = toast.progress != null ? Math.round(toast.progress * 100) : 0;

  return (
    <div
      data-testid="upload-toast"
      className={`flex w-[min(320px,calc(100vw-32px))] flex-col gap-1.5 px-3 py-2 bg-panel border border-white/12 rounded-lg text-white/90 text-[12px] font-mono shadow-[0_8px_24px_rgba(0,0,0,0.45)] ${isError ? "select-text cursor-text" : "select-none cursor-default"}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span
          className="size-1.5 rounded-full shrink-0 [transition:background_0.3s]"
          style={{
            background: isUploading
              ? "#a5b4fc"
              : toast.status === "success"
                ? "#4ade80"
                : "#f87171",
          }}
        />
        <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
          {isUploading && transferring && `Uploading ${toast.name}… ${pct}%`}
          {isUploading &&
            !transferring &&
            (toast.kind === "app" ? `Installing ${toast.name}…` : `Adding ${toast.name}…`)}
          {toast.status === "success" &&
            (toast.kind === "app" ? `Installed ${toast.name}` : `Added ${toast.name} to Photos`)}
          {isError && `${toast.name}: ${toast.message ?? "Upload failed"}`}
        </span>
      </div>
      {isUploading && (
        <div className="relative h-[3px] w-full bg-white/8 rounded-[2px] overflow-hidden">
          {transferring ? (
            <div
              className="h-full bg-accent rounded-[2px] [transition:width_120ms_linear]"
              style={{ width: `${pct}%` }}
            />
          ) : (
            <div className="serve-sim-toast-indeterminate absolute top-0 left-0 h-full w-[40%] bg-accent rounded-[2px]" />
          )}
        </div>
      )}
    </div>
  );
}

export type ShareLinkToast = {
  url: string;
  copied: boolean;
  carriesToken: boolean;
};

export function ShareLinkToastContent({ toast }: { toast: ShareLinkToast }) {
  return (
    <div
      data-testid="share-link-toast"
      className="flex w-[min(360px,calc(100vw-32px))] flex-col gap-1.5 px-3 py-2 bg-panel border border-white/12 rounded-lg text-white/90 text-[12px] font-mono shadow-[0_8px_24px_rgba(0,0,0,0.45)] select-text cursor-default"
    >
      <div className="flex items-center gap-2 min-w-0">
        <span
          className="size-1.5 rounded-full shrink-0"
          style={{ background: toast.copied ? "#4ade80" : "#fbbf24" }}
        />
        <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-semibold">
          {toast.copied ? "Share link copied" : "Copy this share link"}
        </span>
      </div>
      {!toast.copied && (
        <input
          readOnly
          value={toast.url}
          aria-label="Share link"
          onFocus={(e) => e.currentTarget.select()}
          className="w-full min-w-0 h-7 px-2 rounded-md bg-black/40 border border-white/12 text-white/90 text-[11px] font-mono outline-none focus:border-accent"
        />
      )}
      <span className="text-white/60 leading-snug">
        {toast.carriesToken
          ? "The link includes the access token. Anyone who has it can control this simulator."
          : "Anyone who can reach this address can open it."}
      </span>
    </div>
  );
}

export function pasteFieldHint(coarsePointer: boolean): string {
  return coarsePointer ? "Long-press and paste" : "Press ⌘V or Ctrl+V to paste";
}

function PasteField({ message, onSubmit }: { message: string; onSubmit: (text: string) => void }) {
  const [text, setText] = useState("");
  const coarsePointer = useCoarsePointer();
  const field = useRef<HTMLTextAreaElement>(null);
  // Preact renders autoFocus as the autofocus attribute, which browsers ignore after page load.
  useEffect(() => field.current?.focus(), []);
  return (
    <form
      className="flex flex-col gap-1.5 flex-1 min-w-0"
      onSubmit={(event) => {
        event.preventDefault();
        if (text) onSubmit(text);
      }}
    >
      <span className="break-words whitespace-normal">{message}</span>
      <div className="flex items-end gap-2 min-w-0">
        {/* A textarea keeps pasted line breaks; an input would strip them. */}
        <textarea
          ref={field}
          data-suspend-keyboard-capture
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={pasteFieldHint(coarsePointer)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label="Text to paste into the simulator"
          className="flex-1 min-w-0 max-h-24 resize-none px-2 py-1 rounded bg-black/40 border border-white/15 text-white/90 text-[12px] outline-none focus:border-white/35"
        />
        <button
          type="submit"
          disabled={!text}
          className="shrink-0 px-2 py-0.5 rounded border border-white/20 text-white/90 hover:bg-white/10 disabled:opacity-40"
        >
          Send
        </button>
      </div>
    </form>
  );
}

export function ClipboardToastContent({
  toast,
  onCopy,
  onPaste,
}: {
  toast: ClipboardToast;
  onCopy?: () => void;
  onPaste?: (text: string) => void;
}) {
  const pending = toast.status === "pending";
  const dotColor =
    pending || toast.status === "paste" || toast.status === "info"
      ? "#a5b4fc"
      : toast.status === "success"
        ? "#4ade80"
        : toast.status === "manual"
          ? "#fcd34d"
          : "#f87171";

  return (
    <div
      data-testid="clipboard-toast"
      className={`flex w-[min(320px,calc(100vw-32px))] items-center gap-2 px-3 py-2 bg-panel border border-white/12 rounded-lg text-white/90 text-[12px] font-mono shadow-[0_8px_24px_rgba(0,0,0,0.45)] ${toast.status === "error" ? "select-text cursor-text" : "select-none cursor-default"}`}
    >
      <span
        className={`size-1.5 rounded-full shrink-0 ${pending ? "animate-pulse" : ""}`}
        style={{ background: dotColor }}
      />
      {toast.status === "paste" && onPaste ? (
        <PasteField message={toast.message} onSubmit={onPaste} />
      ) : (
        <span className="min-w-0 flex-1 break-words whitespace-normal">{toast.message}</span>
      )}
      {toast.status === "manual" && (
        <button
          type="button"
          onClick={onCopy}
          className="shrink-0 px-2 py-0.5 rounded border border-white/20 text-white/90 hover:bg-white/10"
        >
          Copy
        </button>
      )}
    </div>
  );
}
