import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { AudioLines, Repeat, X } from "lucide-react";
import { PlayGlyph, StopGlyph } from "../icons";
import { runHostAction, stopMicAudio } from "../../socket/client-control";
import { uploadFileToTmp } from "../utils/drop";
import {
  BROWSER_MIC_FRAME_BLOCKED,
  BROWSER_MIC_UNSUPPORTED,
  type BrowserMicSession,
  browserMicErrorMessage,
  browserMicSupported,
  heldBrowserMic,
  holdBrowserMic,
  onBrowserMicFailure,
  releaseBrowserMic,
  reportBrowserMicFailure,
  startBrowserMic,
  stopBrowserMicExcept,
  takeBrowserMicFailure,
} from "../utils/browser-mic";
import { framePolicyBlocks, requestFramePermission } from "../utils/frame-permission";
import { sameSimulator } from "../utils/sim-endpoint";
import {
  MIC_LARGE_AUDIO_WARNING,
  MIC_POLL_INTERVAL_MS,
  type MicPillState,
  type MicPlaybackState,
  type MicSource,
  type MicStatusResponse,
  audioFileExtension,
  isAudioFile,
  isOversizedMicAudio,
  micActionParams,
  micSourceKey,
  micStatusEnabled,
  micStatusLanded,
  micStatusSourceKey,
  nextMicPillState,
  requestMicStatus,
} from "../utils/mic";
import { CollapsibleSection } from "./collapsible-section";
import {
  type MicSourcePreviewProps,
  MicInlineBanner,
  MicSourcePreview,
  MicStatusPill,
} from "./mic-tool-ui";

const PICK_SOURCE = "Choose an audio file or Browser microphone, then click Enable.";
const TAB_NOT_SENDING =
  "This tab is not sending microphone audio. Pick Browser microphone to connect it.";
const CHANGED_ELSEWHERE =
  "The microphone source changed in another session. Pick Browser microphone to reconnect this tab.";
const BROWSER_KEY = micSourceKey("browser", "", false);
const SILENCE_KEY = micSourceKey("silence", "", false);
const LEAVING_BROWSER_STATUS_ATTEMPTS = 3;
const LEAVING_BROWSER_STATUS_RETRY_MS = 200;

function parsePlaybackState(stdout: string, fallback: MicPlaybackState): MicPlaybackState {
  try {
    const parsed = JSON.parse(stdout) as { playbackState?: unknown; connected?: unknown };
    if (
      parsed.playbackState === "idle" ||
      parsed.playbackState === "armed" ||
      parsed.playbackState === "playing" ||
      parsed.playbackState === "ended"
    ) {
      return parsed.playbackState;
    }
    if (parsed.connected === true) return "playing";
  } catch {}
  return fallback;
}

function playbackStateFromStatus(reply: MicStatusResponse): MicPlaybackState {
  if (reply.alive !== true) return "idle";
  if (
    reply.playbackState === "idle" ||
    reply.playbackState === "armed" ||
    reply.playbackState === "playing" ||
    reply.playbackState === "ended"
  ) {
    return reply.playbackState;
  }
  if (reply.connected === true) return "playing";
  return "idle";
}

// The host microphone is never a source, so this panel has no control for it.
export function MicTool({ udid }: { udid: string }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<MicSource>("silence");
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [filePath, setFilePath] = useState<string>("");
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const [droppedFileName, setDroppedFileName] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCountRef = useRef(0);
  const [uploading, setUploading] = useState(false);
  const uploadSeqRef = useRef(0);
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // One-shot from frame 0 by default (matching CLI and Android); toggle Loop to repeat.
  const [loop, setLoop] = useState(false);
  const [pendingPrimary, setPendingPrimary] = useState<"enable" | "disable" | null>(null);
  const [awaitingPermission, setAwaitingPermission] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState(false);
  const [pendingPlay, setPendingPlay] = useState(false);
  const isBusy = pendingPrimary !== null || pendingSwitch || pendingPlay;
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // Comes from every status poll, so an action that clears `error` does not hide it.
  const [hookError, setHookError] = useState<string | null>(null);
  // True while a file or the browser microphone is the helper's source. Silence is the idle state.
  const [enabled, setEnabled] = useState(false);
  const [playbackState, setPlaybackState] = useState<MicPlaybackState>("idle");
  const [pillState, setPillState] = useState<MicPillState>("ready");

  const [browserLabel, setBrowserLabel] = useState<string | null>(null);
  const browserSessionRef = useRef<BrowserMicSession | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const operationRef = useRef(0);
  const browserOwnsHelperRef = useRef(false);
  const enablingRef = useRef(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  // The source this panel last applied or read from the helper. Null when the helper is not running.
  const appliedSourceRef = useRef<string | null>(null);
  const restoredFailureRef = useRef<string | null>(null);
  const commandsRef = useRef<Promise<unknown>>(Promise.resolve());

  const micAction = useCallback(
    (action: string, params: Record<string, string | boolean | undefined> = {}) => {
      const command = commandsRef.current.then(() => runHostAction(action, { ...params, udid }));
      commandsRef.current = command.catch(() => {});
      return command;
    },
    [udid],
  );

  const stopBrowserMic = useCallback(() => {
    releaseBrowserMic(udid);
    browserAbortRef.current?.abort();
    browserAbortRef.current = null;
    browserSessionRef.current?.stop();
    browserSessionRef.current = null;
    browserOwnsHelperRef.current = false;
    if (mountedRef.current) setBrowserLabel(null);
  }, [udid]);

  useEffect(() => {
    mountedRef.current = true;
    stopBrowserMicExcept(udid);
    const adopted = heldBrowserMic(udid);
    if (adopted) {
      browserSessionRef.current = adopted.session;
      browserAbortRef.current = adopted.abort;
      browserOwnsHelperRef.current = true;
      appliedSourceRef.current = BROWSER_KEY;
      setBrowserLabel(adopted.session.label);
      setSource("browser");
      setEnabled(true);
      setPillState("ready");
    } else {
      const failure = takeBrowserMicFailure(udid);
      restoredFailureRef.current = failure;
      if (failure) {
        setError(failure);
        setPillState("disconnected");
      }
    }
    const dropPendingWork = () => {
      operationRef.current++;
      busyRef.current = false;
      enablingRef.current = false;
    };
    const release = () => {
      operationRef.current++;
      const ownedBrowser = browserOwnsHelperRef.current;
      stopBrowserMic();
      busyRef.current = false;
      enablingRef.current = false;
      if (mountedRef.current) {
        setPendingPrimary(null);
        setAwaitingPermission(false);
        setPendingSwitch(false);
        setPendingPlay(false);
        if (ownedBrowser) {
          setEnabled(false);
          setPlaybackState("idle");
          setPillState("ready");
        }
      }
      if (ownedBrowser) void commandsRef.current.then(() => stopMicAudio(udid));
    };
    window.addEventListener("pagehide", release);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", release);
      if (heldBrowserMic(udid)) dropPendingWork();
      else release();
    };
  }, [stopBrowserMic, udid]);

  useEffect(
    () =>
      onBrowserMicFailure((failedUdid, abort, message) => {
        if (!sameSimulator(failedUdid, udid) || browserAbortRef.current !== abort) return;
        operationRef.current++;
        const ownedHelper = browserOwnsHelperRef.current;
        stopBrowserMic();
        busyRef.current = false;
        enablingRef.current = false;
        setPendingPrimary(null);
        setAwaitingPermission(false);
        setPendingSwitch(false);
        setPendingPlay(false);
        setEnabled(false);
        setPlaybackState("idle");
        setPillState("disconnected");
        setError(message);
        if (ownedHelper) void commandsRef.current.then(() => stopMicAudio(udid));
      }),
    [stopBrowserMic, udid],
  );

  const fetchMicStatus = useCallback(async () => {
    const endpoint = window.__SIM_PREVIEW__?.micStatusEndpoint;
    return endpoint ? requestMicStatus(endpoint) : null;
  }, []);

  const clearExternalCliFile = useCallback(() => {
    if (sourceRef.current === "file" && !filePathRef.current.startsWith("/")) {
      setSource("silence");
      setFilePath("");
      setDroppedFileName(null);
      setLoop(false);
      sourceRef.current = "silence";
      filePathRef.current = "";
    }
  }, []);

  const showHelperSource = useCallback((reply: MicStatusResponse): MicSource | null => {
    const key = micStatusSourceKey(reply);
    if (!key) return null;
    uploadSeqRef.current++;
    setUploading(false);
    const shown: MicSource =
      reply.source === "stream" ? "browser" : reply.source === "file" ? "file" : "silence";
    const path = shown === "file" ? (reply.arg ?? "") : "";
    setSource(shown);
    setFilePath(path);
    sourceRef.current = shown;
    filePathRef.current = path;
    setDroppedFileName(path ? (path.split("/").pop() ?? null) : null);
    if (shown === "file") setLoop(reply.loop === true);
    appliedSourceRef.current = key;
    return shown;
  }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (cancelled || inFlight || busyRef.current || document.visibilityState === "hidden") return;
      const generation = operationRef.current;
      inFlight = true;
      try {
        const reply = await fetchMicStatus();
        if (cancelled || generation !== operationRef.current || busyRef.current || !reply) return;
        if (typeof reply.hookHealthError === "string" && reply.hookHealthError) {
          setHookError(reply.hookHealthError);
        } else if (reply.alive !== true || typeof reply.source === "string") {
          setHookError(null);
        }
        setPillState((previous) => nextMicPillState(previous, reply));
        if (reply.alive !== true) {
          setEnabled(false);
          setPlaybackState("idle");
          appliedSourceRef.current = null;
          clearExternalCliFile();
          stopBrowserMic();
          return;
        }
        const observedSourceKey = micStatusSourceKey(reply);
        // The helper is running but did not answer: keep the source and the microphone.
        if (!observedSourceKey) return;
        setEnabled(micStatusEnabled(reply));
        setPlaybackState(playbackStateFromStatus(reply));
        if (observedSourceKey === appliedSourceRef.current) return;
        // An idle startup helper on silence must not wipe a source the user picked before this poll.
        if (appliedSourceRef.current === null && observedSourceKey === SILENCE_KEY) {
          appliedSourceRef.current = observedSourceKey;
          return;
        }
        // The helper's source is not the one this panel applied: it started outside this panel, or
        // another session changed it. Show it instead of switching it to ours. A source that the
        // user picked but did not enable is kept, because the helper's source did not change.
        const hadBrowser = browserSessionRef.current !== null;
        if (hadBrowser) stopBrowserMic();
        const shown = showHelperSource(reply);
        if (hadBrowser) {
          setWarning(CHANGED_ELSEWHERE);
        } else if (shown === "browser") {
          setWarning(TAB_NOT_SENDING);
        } else {
          const failure = restoredFailureRef.current;
          if (failure !== null) {
            restoredFailureRef.current = null;
            setError((current) => (current === failure ? null : current));
          }
        }
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, MIC_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [clearExternalCliFile, fetchMicStatus, showHelperSource, stopBrowserMic, udid]);

  const sourceKey = micSourceKey(source, filePath, loop);

  const applySource = useCallback(
    async (enable: boolean) => {
      if (enable && source === "silence") {
        // Enabling silence would change nothing for apps, so ask for a source.
        setError(null);
        setWarning(PICK_SOURCE);
        setSourceMenuOpen(true);
        return;
      }
      if (source === "file" && !filePath.trim()) {
        setError("Drop an audio file into the panel or pick another source.");
        return;
      }
      if (source === "file" && !filePath.startsWith("/")) {
        setError(
          "This audio file was enabled from the CLI. Re-enable it from the CLI or drop an audio file here.",
        );
        return;
      }
      const generation = ++operationRef.current;
      busyRef.current = true;
      enablingRef.current = enable;
      if (enable) setPendingPrimary("enable");
      else setPendingSwitch(true);
      const previousSourceKey = appliedSourceRef.current;
      const leavingBrowser = !enable && previousSourceKey === BROWSER_KEY && source !== "browser";
      // Closing the stream first would leave apps with no audio until the switch lands, so pause it
      // until then. It is no longer held, so closing the panel meanwhile stops it.
      const leaving = leavingBrowser ? browserSessionRef.current : null;
      if (leaving) {
        releaseBrowserMic(udid);
        leaving.pause();
      } else {
        stopBrowserMic();
      }
      setError(null);
      setWarning(null);
      const current = () => mountedRef.current && generation === operationRef.current;
      try {
        if (source === "browser") {
          const controller = new AbortController();
          browserAbortRef.current = controller;
          setAwaitingPermission(true);
          const session = await startBrowserMic({
            udid,
            signal: controller.signal,
            onError(message) {
              reportBrowserMicFailure(udid, controller, message);
            },
          });
          if (!current()) {
            session.stop();
            return;
          }
          setAwaitingPermission(false);
          browserSessionRef.current = session;
          setBrowserLabel(session.label);
        }
        appliedSourceRef.current = sourceKey;
        browserOwnsHelperRef.current = source === "browser";
        // Enable also starts a helper that is not running. Switch needs a running helper.
        const res = await micAction(
          enable ? "mic.enable" : "mic.switch",
          micActionParams(source, filePath, loop),
        );
        if (!current()) return;
        if (res.exitCode !== 0)
          throw new Error(
            res.stderr.trim() ||
              res.stdout.trim() ||
              `Could not update microphone (${res.exitCode})`,
          );
        if (leaving) stopBrowserMic();
        const nextPlayback: MicPlaybackState =
          source === "file" ? parsePlaybackState(res.stdout, "armed") : "idle";
        setEnabled(source !== "silence");
        setPlaybackState(nextPlayback);
        // File sources arm until an app records (or stay Active if one is already recording).
        // The next status poll reports Active for the browser once its audio arrives.
        setPillState((previous) => {
          if (previous === "error") return "error";
          if (source === "file") return nextPlayback === "playing" ? "active" : "armed";
          return "ready";
        });
        // The server accepts audio only from the socket whose stream action succeeded.
        browserSessionRef.current?.start();
        if (browserSessionRef.current && browserAbortRef.current) {
          holdBrowserMic({
            udid,
            session: browserSessionRef.current,
            abort: browserAbortRef.current,
          });
        }
      } catch (error) {
        if (!current()) return;
        setError(browserMicErrorMessage(error));
        if (enable) {
          stopBrowserMic();
          // Nothing was enabled, so the helper keeps its source and the user keeps the selection.
          appliedSourceRef.current = previousSourceKey;
          return;
        }
        const applyActualStatus = (actual: MicStatusResponse | null) => {
          if (actual) {
            setPillState((previous) => nextMicPillState(previous, actual));
          }
          if (!actual || !micStatusLanded(actual)) return;
          setEnabled(micStatusEnabled(actual));
          setPlaybackState(playbackStateFromStatus(actual));
          if (!actual.alive) {
            clearExternalCliFile();
            appliedSourceRef.current = null;
          } else if (!showHelperSource(actual)) {
            appliedSourceRef.current = null;
          } else if (actual.source === "stream") {
            setWarning(TAB_NOT_SENDING);
          }
        };
        if (leavingBrowser) {
          let helper: MicStatusResponse | null = null;
          // A failed read is not a source: retry it, and keep the paused stream until a read lands.
          for (let attempt = 1; ; attempt++) {
            helper = await fetchMicStatus();
            if (!current()) return;
            if (micStatusLanded(helper) || attempt >= LEAVING_BROWSER_STATUS_ATTEMPTS) break;
            await new Promise((resolve) => setTimeout(resolve, LEAVING_BROWSER_STATUS_RETRY_MS));
            if (!current()) return;
          }
          // The host can reject a file before it reaches the helper, so the stream and its claim stay.
          if (
            leaving &&
            helper?.alive === true &&
            helper.source === "stream" &&
            browserSessionRef.current === leaving
          ) {
            leaving.resume();
            browserOwnsHelperRef.current = true;
            if (browserAbortRef.current) {
              holdBrowserMic({ udid, session: leaving, abort: browserAbortRef.current });
            }
            appliedSourceRef.current = BROWSER_KEY;
            setSource("browser");
            setFilePath("");
            setDroppedFileName(null);
            setEnabled(true);
            setPlaybackState("idle");
            return;
          }
          stopBrowserMic();
          applyActualStatus(helper);
          return;
        }
        stopBrowserMic();
        // A failed switch leaves the helper on its previous source. Without a readback, the next
        // poll shows it.
        const actual = await fetchMicStatus();
        if (!current()) return;
        applyActualStatus(actual);
      } finally {
        if (current()) {
          enablingRef.current = false;
          busyRef.current = false;
          setAwaitingPermission(false);
          setPendingPrimary(null);
          setPendingSwitch(false);
        }
      }
    },
    [
      clearExternalCliFile,
      fetchMicStatus,
      filePath,
      loop,
      micAction,
      showHelperSource,
      source,
      sourceKey,
      stopBrowserMic,
      udid,
    ],
  );

  const enableMic = useCallback(() => applySource(true), [applySource]);
  // A new source, or a new loop setting on a playing file, replaces the feed without a restart.
  useEffect(() => {
    if (!enabled || appliedSourceRef.current === sourceKey) return;
    void applySource(false);
  }, [enabled, sourceKey, applySource]);

  useEffect(() => {
    if (enabled) setOpen(true);
  }, [enabled]);

  const disableMic = useCallback(async () => {
    const generation = ++operationRef.current;
    busyRef.current = true;
    stopBrowserMic();
    setPendingPrimary("disable");
    setPendingSwitch(false);
    setPendingPlay(false);
    setError(null);
    setWarning(null);
    try {
      const res = await micAction("mic.disable");
      if (!mountedRef.current || generation !== operationRef.current) return;
      if (res.exitCode !== 0)
        throw new Error(res.stderr.trim() || `Could not disable microphone (${res.exitCode})`);
      // The helper stopped: the next Enable starts it again with the shown source.
      appliedSourceRef.current = null;
      clearExternalCliFile();
      setHookError(null);
      setEnabled(false);
      setPlaybackState("idle");
      setPillState("ready");
    } catch (error) {
      if (mountedRef.current && generation === operationRef.current)
        setError(browserMicErrorMessage(error));
    } finally {
      if (mountedRef.current && generation === operationRef.current) {
        busyRef.current = false;
        setPendingPrimary(null);
      }
    }
  }, [clearExternalCliFile, micAction, stopBrowserMic]);

  const playMicFile = useCallback(async () => {
    if (source !== "file" || !filePath.trim()) return;
    const generation = ++operationRef.current;
    busyRef.current = true;
    setPendingPlay(true);
    setError(null);
    setWarning(null);
    try {
      const res = await micAction("mic.play");
      if (!mountedRef.current || generation !== operationRef.current) return;
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `Could not play audio file (${res.exitCode})`,
        );
      }
      setEnabled(true);
      setPlaybackState("playing");
      setPillState((previous) => (previous === "error" ? "error" : "active"));
    } catch (error) {
      if (mountedRef.current && generation === operationRef.current) {
        setError(browserMicErrorMessage(error));
      }
    } finally {
      if (mountedRef.current && generation === operationRef.current) {
        busyRef.current = false;
        setPendingPlay(false);
      }
    }
  }, [filePath, micAction, source]);

  // A running feed is left to applySource, which replaces it without a gap for apps.
  const cancelBrowserRequest = useCallback(() => {
    if (!browserAbortRef.current || (browserSessionRef.current && !busyRef.current)) return;
    operationRef.current++;
    const stopPendingEnable = enablingRef.current && browserOwnsHelperRef.current;
    stopBrowserMic();
    enablingRef.current = false;
    busyRef.current = false;
    setAwaitingPermission(false);
    setPendingPrimary(null);
    setPendingSwitch(false);
    if (stopPendingEnable) {
      appliedSourceRef.current = SILENCE_KEY;
      void commandsRef.current.then(() => stopMicAudio(udid));
      void micAction("mic.switch", { source: "silence" }).catch(() => {});
    }
  }, [micAction, stopBrowserMic, udid]);

  const handleSourceFile = useCallback(
    async (file: File) => {
      if (!isAudioFile({ type: file.type, name: file.name })) {
        setError(`Unsupported file type: ${file.type || file.name}`);
        return;
      }
      if (file.size === 0) {
        setError("Audio file is empty.");
        return;
      }
      const seq = ++uploadSeqRef.current;
      setUploading(true);
      setError(null);
      setWarning(isOversizedMicAudio(file) ? MIC_LARGE_AUDIO_WARNING : null);
      try {
        const tmpPath = await uploadFileToTmp(file, "serve-sim-micsrc", audioFileExtension(file));
        if (!mountedRef.current || seq !== uploadSeqRef.current) return;
        cancelBrowserRequest();
        setDroppedFileName(file.name);
        setSource("file");
        setFilePath(tmpPath);
      } catch (error) {
        if (mountedRef.current && seq === uploadSeqRef.current) {
          setError(error instanceof Error ? error.message : "Upload failed");
        }
      } finally {
        if (mountedRef.current && seq === uploadSeqRef.current) {
          setUploading(false);
        }
      }
    },
    [cancelBrowserRequest],
  );

  const onDrop = useCallback(
    async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCountRef.current = 0;
      setIsDragOver(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) await handleSourceFile(file);
    },
    [handleSourceFile],
  );

  // While a source is enabled, the effect above switches the helper to silence.
  // An ended one-shot file has enabled=false while still loaded on the helper, so clear it there too.
  const clearSource = useCallback(() => {
    uploadSeqRef.current++;
    setUploading(false);
    cancelBrowserRequest();
    const clearHelperFile =
      !enabled && appliedSourceRef.current !== null && appliedSourceRef.current !== SILENCE_KEY;
    setSource("silence");
    setFilePath("");
    setDroppedFileName(null);
    setError(null);
    setWarning(null);
    if (!clearHelperFile) return;
    const generation = ++operationRef.current;
    busyRef.current = true;
    setPendingSwitch(true);
    setPlaybackState("idle");
    appliedSourceRef.current = SILENCE_KEY;
    void (async () => {
      try {
        const res = await micAction("mic.switch", { source: "silence" });
        if (!mountedRef.current || generation !== operationRef.current) return;
        if (res.exitCode !== 0) {
          throw new Error(
            res.stderr.trim() ||
              res.stdout.trim() ||
              `Could not clear microphone (${res.exitCode})`,
          );
        }
        setPillState((previous) => (previous === "error" ? "error" : "ready"));
      } catch (error) {
        if (!mountedRef.current || generation !== operationRef.current) return;
        setError(browserMicErrorMessage(error));
        const actual = await fetchMicStatus();
        if (!mountedRef.current || generation !== operationRef.current) return;
        if (actual) {
          setPillState((previous) => nextMicPillState(previous, actual));
        }
        if (actual && micStatusLanded(actual)) {
          setEnabled(micStatusEnabled(actual));
          setPlaybackState(playbackStateFromStatus(actual));
          if (!actual.alive) {
            clearExternalCliFile();
            appliedSourceRef.current = null;
          } else if (!showHelperSource(actual)) {
            appliedSourceRef.current = null;
          }
        }
      } finally {
        if (mountedRef.current && generation === operationRef.current) {
          busyRef.current = false;
          setPendingSwitch(false);
        }
      }
    })();
  }, [
    cancelBrowserRequest,
    clearExternalCliFile,
    enabled,
    fetchMicStatus,
    micAction,
    showHelperSource,
  ]);

  const openFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const onFilePicked = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const input = e.currentTarget;
      const file = input.files?.[0];
      input.value = "";
      if (file) await handleSourceFile(file);
    },
    [handleSourceFile],
  );

  useEffect(() => {
    if (!sourceMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      const t = e.target;
      if (t instanceof Element && t.closest("[data-mic-source-menu]")) return;
      setSourceMenuOpen(false);
    };
    window.addEventListener("mousedown", onDocDown);
    return () => window.removeEventListener("mousedown", onDocDown);
  }, [sourceMenuOpen]);

  const selectBrowserMic = useCallback(() => {
    setSourceMenuOpen(false);
    if (!browserMicSupported()) {
      setError(BROWSER_MIC_UNSUPPORTED);
      return;
    }
    if (framePolicyBlocks("microphone")) {
      requestFramePermission("microphone");
      setError(BROWSER_MIC_FRAME_BLOCKED);
      return;
    }
    uploadSeqRef.current++;
    setUploading(false);
    setDroppedFileName(null);
    setSource("browser");
    // Picking it again connects this tab: the source did not change, so no effect runs.
    if (source === "browser") void applySource(!enabled);
  }, [source, enabled, applySource]);

  const onDragEnter = useCallback((e: DragEvent) => {
    e.preventDefault();
    dragCountRef.current++;
    if (dragCountRef.current === 1) setIsDragOver(true);
  }, []);
  const onDragOver = useCallback((e: DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }, []);
  const onDragLeave = useCallback((e: DragEvent) => {
    e.preventDefault();
    dragCountRef.current--;
    if (dragCountRef.current <= 0) {
      dragCountRef.current = 0;
      setIsDragOver(false);
    }
  }, []);

  const canCancelEnable = pendingPrimary === "enable" && source === "browser" && awaitingPermission;
  const primaryDisabled =
    uploading ||
    pendingPlay ||
    pendingPrimary === "disable" ||
    (pendingPrimary === "enable" && !canCancelEnable);

  const isSilence = source === "silence";
  const showBrowser = source === "browser";
  const showFile = source === "file" && !!droppedFileName;
  const hasConfinedFile = source === "file" && filePath.startsWith("/");
  const showPlayButton =
    source === "file" &&
    !!filePath.trim() &&
    (enabled || (playbackState === "ended" && appliedSourceRef.current === sourceKey));
  const playLabel = playbackState === "armed" ? "Play now" : "Replay";
  const tileMode: MicSourcePreviewProps["mode"] = uploading
    ? "uploading"
    : showFile
      ? "file"
      : showBrowser
        ? "browser"
        : "silence";
  const loopDisabled = !hasConfinedFile || uploading || isBusy;
  const loopLabel = loop ? "on" : "off";

  return (
    <CollapsibleSection
      open={open}
      onOpenChange={setOpen}
      bodyClassName="pt-2.5"
      summaryClassName="grid [grid-template-columns:auto_1fr_auto] items-center gap-2 text-left"
      summary={
        <>
          <span className="text-[11px] font-semibold text-white/50 uppercase tracking-[0.08em] leading-none inline-flex items-center">
            Microphone
          </span>
          <MicStatusPill state={pillState} />
        </>
      }
    >
      <div
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className="flex flex-col gap-2.5"
      >
        <p className="m-0 text-[10px] leading-[1.5] text-white/45">
          Choose an audio file or this browser’s microphone, then enable it for all apps.
        </p>

        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,.wav,.mp3,.m4a,.aac,.caf,.aiff,.aif,.flac,.opus,.mp4"
          className="hidden"
          onChange={onFilePicked}
        />

        <div
          onClick={(e) => {
            if (!isSilence || uploading) return;
            if ((e.target as HTMLElement).closest?.("[data-clear-source]")) return;
            openFilePicker();
          }}
          title={
            isSilence
              ? "No source selected. Click to pick an audio file, or drop one here."
              : showBrowser
                ? `Source: ${browserLabel ?? "this browser’s microphone"}`
                : `Source: ${droppedFileName ?? source}`
          }
          className={[
            "relative min-h-[44px] flex flex-row items-center justify-center gap-2.5 px-3.5 py-2.5 rounded-[7px] text-center transition-[border-color,background] duration-150",
            isSilence
              ? "bg-white/[0.04] border border-dashed border-white/12"
              : "bg-white/[0.04] border border-white/8",
            isDragOver ? "!bg-[rgba(10,132,255,0.08)] !border-[rgba(10,132,255,0.6)]" : "",
            uploading ? "cursor-progress" : isSilence ? "cursor-pointer" : "cursor-default",
          ].join(" ")}
        >
          <MicSourcePreview
            mode={tileMode}
            fileName={droppedFileName}
            micName={showBrowser ? (browserLabel ?? "This browser’s microphone") : null}
          />

          {!isSilence && !uploading && (
            <button
              data-clear-source
              disabled={isBusy && !awaitingPermission}
              onClick={(e) => {
                e.stopPropagation();
                clearSource();
              }}
              className="shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none text-white/55 hover:text-white/90 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed p-0"
              aria-label="Clear source"
              title="Clear the source. Apps record silence."
            >
              <X size={14} strokeWidth={2} />
            </button>
          )}
        </div>

        <div className="flex flex-col gap-1.5" data-mic-source-menu>
          <div className="flex items-stretch gap-1.5">
            <div>
              <button
                onClick={() => setSourceMenuOpen((value) => !value)}
                disabled={isBusy || uploading}
                className="h-full min-h-[36px] px-2 flex items-center justify-center gap-1.5 bg-transparent border border-white/12 text-white/85 rounded-[7px] cursor-pointer hover:bg-white/[0.06] hover:border-white/20 hover:text-white"
                aria-haspopup="menu"
                aria-expanded={sourceMenuOpen}
                title={`Source: ${source}. Click to pick an audio file or the browser microphone.`}
                aria-label="Choose microphone source"
              >
                <AudioLines size={18} strokeWidth={2} />
                <span className="text-[12px]">Source</span>
              </button>
            </div>

            <button
              onClick={
                canCancelEnable
                  ? cancelBrowserRequest
                  : enabled
                    ? disableMic
                    : source === "file" &&
                        !hasConfinedFile &&
                        appliedSourceRef.current === sourceKey
                      ? playMicFile
                      : enableMic
              }
              disabled={primaryDisabled}
              className={[
                "flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 border-none rounded-[7px] text-[12px] font-semibold cursor-pointer disabled:opacity-50 min-h-[36px]",
                enabled
                  ? "bg-white/[0.16] text-white enabled:hover:bg-white/[0.22]"
                  : "bg-success-emerald text-[#062018] enabled:hover:brightness-[1.08]",
              ].join(" ")}
              title={
                enabled
                  ? "Stop the microphone feed in all apps"
                  : "Enable the selected microphone feed for all apps"
              }
              aria-pressed={enabled}
              aria-label={canCancelEnable ? "Cancel" : enabled ? "Disable" : "Enable"}
            >
              {enabled ? <StopGlyph /> : <PlayGlyph />}
              <span>
                {canCancelEnable
                  ? "Cancel"
                  : pendingPrimary === "enable"
                    ? "Enabling…"
                    : pendingPrimary === "disable"
                      ? "Disabling…"
                      : enabled
                        ? "Disable"
                        : "Enable"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setLoop((value) => !value)}
              disabled={loopDisabled}
              className={`flex items-center justify-center w-10 min-h-[36px] border rounded-[7px] font-[inherit] disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.97] ${
                loop
                  ? "bg-white border-white text-[#0a0a0c] cursor-pointer enabled:hover:bg-white/[0.88] enabled:hover:border-white/[0.88] enabled:hover:text-[#0a0a0c]"
                  : "bg-white/[0.04] border-white/8 text-white/85 cursor-pointer enabled:hover:bg-white/[0.09] enabled:hover:border-[rgba(255,255,255,0.18)] enabled:hover:text-white"
              }`}
              aria-label={`Loop: ${loopLabel} — tap to toggle`}
              title={
                hasConfinedFile
                  ? `Loop: ${loopLabel}. Click to toggle. With loop off, the file plays one time.`
                  : source === "file"
                    ? "Loop can be changed from the CLI or by uploading the audio file here"
                    : "Loop is available when the source is an audio file"
              }
              aria-pressed={loop}
            >
              <Repeat size={20} strokeWidth={2} />
            </button>
          </div>

          {showPlayButton && (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                data-mic-play-button
                onClick={playMicFile}
                disabled={uploading || isBusy}
                className="w-full min-h-[32px] px-2.5 py-1.5 flex items-center justify-center gap-1.5 bg-white/[0.06] border border-white/12 text-white/90 rounded-[7px] text-[12px] font-medium cursor-pointer enabled:hover:bg-white/[0.11] enabled:hover:border-white/20 disabled:opacity-50 disabled:cursor-not-allowed"
                aria-label={playLabel}
                title={
                  playbackState === "armed"
                    ? "Start playing this audio file from the beginning immediately"
                    : "Restart this audio file from the beginning"
                }
              >
                <PlayGlyph />
                <span>{pendingPlay ? "Playing…" : playLabel}</span>
              </button>
              {playbackState === "armed" && enabled && (
                <p className="m-0 text-[10px] leading-[1.4] text-white/45">
                  Armed — starts from the beginning when an app records, or click Play now.
                </p>
              )}
            </div>
          )}

          {sourceMenuOpen && (
            <div
              role="menu"
              className="w-full flex flex-col gap-px p-1 bg-panel border border-white/8 rounded-[7px] shadow-[0_8px_24px_rgba(0,0,0,0.4)]"
            >
              <button
                role="menuitem"
                className="text-left bg-transparent border-none text-white/85 text-[12px] px-2.5 py-[7px] rounded-md cursor-pointer hover:bg-white/[0.06]"
                onClick={() => {
                  setSourceMenuOpen(false);
                  openFilePicker();
                }}
                title="Pick an audio file from disk"
              >
                Browse audio…
              </button>
              <button
                role="menuitem"
                data-mic-browser-source
                className={[
                  "text-left bg-transparent border-none text-[12px] px-2.5 py-[7px] rounded-md cursor-pointer hover:bg-white/[0.06]",
                  showBrowser ? "!bg-white/[0.12] !text-white" : "text-white/85",
                ].join(" ")}
                onClick={selectBrowserMic}
                title="Use the microphone of the device that shows this preview"
              >
                Browser microphone
              </button>
            </div>
          )}
        </div>

        {hookError && <MicInlineBanner kind="error" message={hookError} />}
        {warning && <MicInlineBanner kind="warning" message={warning} />}
        {error && <MicInlineBanner kind="error" message={error} />}
      </div>
    </CollapsibleSection>
  );
}
