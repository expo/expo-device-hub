import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { AudioLines, Repeat, X } from "lucide-react";
import { PlayGlyph, StopGlyph } from "../icons";
import { resetExecSocket, runHostAction, stopMicAudio } from "../../socket/client-control";
import { uploadFileToTmp } from "../utils/drop";
import {
  BROWSER_MIC_FRAME_BLOCKED,
  BROWSER_MIC_UNSUPPORTED,
  type BrowserMicFailureReason,
  type BrowserMicSession,
  browserMicErrorMessage,
  browserMicSupported,
  heldBrowserMic,
  holdBrowserMic,
  onBrowserMicFailure,
  queueMicCommand,
  releaseBrowserMic,
  reportBrowserMicFailure,
  startBrowserMic,
  stopBrowserMicExcept,
  takeBrowserMicFailure,
} from "../utils/browser-mic";
import { framePolicyBlocks, requestFramePermission } from "../utils/frame-permission";
import { sameSimulator } from "../utils/sim-endpoint";
import {
  MIC_COMMAND_TIMED_OUT,
  MIC_COMMAND_TIMEOUT_MS,
  MIC_LARGE_AUDIO_WARNING,
  MIC_POLL_INTERVAL_MS,
  type MicPillState,
  type MicPlaybackState,
  type MicSource,
  type MicStatusResponse,
  audioFileExtension,
  isAudioFile,
  isMicFileSourceKey,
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

// The panel has one operation in flight at most. `enable` and `switch` apply the shown source,
// `clear` takes an ended file from the helper, `disable` and `play` send their action. While
// `prompt` is true, the operation waits for the browser's microphone prompt and has sent nothing.
// After the prompt, its action can still wait for its turn in the queue of the page: `sent` is
// false until the action goes out on the socket.
// @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: one operation at a time, and the states of the panel
type OperationKind = "enable" | "switch" | "disable" | "play" | "clear";
type Operation = {
  id: number;
  kind: OperationKind;
  prompt: boolean;
  /** True from the moment that the action of this operation goes out on the socket. */
  sent: boolean;
  /** The source that an `enable` or a `switch` applies. */
  key: string | null;
};
// A change that the user made while an operation was in flight. `connectKey` is the shown source
// at an Enable, or at a second pick of Browser microphone: that source is applied also when no
// feed is enabled.
type QueuedChange = { connectKey: string | null };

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
  const uploadingRef = useRef(uploading);
  uploadingRef.current = uploading;
  const uploadSeqRef = useRef(0);
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // One-shot from frame 0 by default (matching CLI and Android); toggle Loop to repeat.
  const [loop, setLoop] = useState(false);
  const loopRef = useRef(loop);
  loopRef.current = loop;
  // The operation in flight. The state is for the buttons and the ref is for the handlers. Only
  // `beginOperation`, `endOperation` and `dropOperation` change them, and they change both.
  const [operation, setOperation] = useState<Pick<Operation, "kind" | "prompt"> | null>(null);
  const operationRef = useRef<Operation | null>(null);
  // Counts each start and each drop of an operation. A status poll that began before one of them
  // is out of date.
  const epochRef = useRef(0);
  const queuedRef = useRef<QueuedChange | null>(null);
  // True while a change waits. The state is for the text of the panel.
  const [changeWaits, setChangeWaits] = useState(false);
  // Counts each event that takes back the changes of the feed that the panel has not sent: a hard
  // stop, and an Enable or a replay from here that enabled nothing.
  const takeBacksRef = useRef(0);
  const isBusy = operation !== null;
  const awaitingPermission = operation?.prompt === true;
  const pendingPlay = operation?.kind === "play";
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // Comes from every status poll, so an action that clears `error` does not hide it.
  const [hookError, setHookError] = useState<string | null>(null);
  // True while a file or the browser microphone is the helper's source. Silence is the idle state.
  const [enabled, setEnabled] = useState(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const [playbackState, setPlaybackState] = useState<MicPlaybackState>("idle");
  const [pillState, setPillState] = useState<MicPillState>("ready");

  const [browserLabel, setBrowserLabel] = useState<string | null>(null);
  // The capture of this tab. Between two operations it is set only while it feeds the helper.
  const browserSessionRef = useRef<BrowserMicSession | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const browserOwnsHelperRef = useRef(false);
  // The browser session that a switch to another source keeps sending until that source commits.
  // A failure of that session, other than a closed connection, waits here for the switch result.
  const leavingRef = useRef<{
    abort: AbortController;
    failure: { message: string; reason: BrowserMicFailureReason } | null;
  } | null>(null);
  const mountedRef = useRef(true);
  // The source that the helper last confirmed to this panel: the reply to an action from here, or a
  // status read. An action that is in flight does not change it. Null when the helper is not
  // running or its source is not known: after Disable, and after an operation that ended before
  // its reply.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 10: a source is applied only after the helper's reply
  const confirmedRef = useRef<string | null>(null);
  // The file that this panel applied, while each status read still shows it.
  const ownFileRef = useRef<string | null>(null);
  // The file of `ownFileRef` when the latest status read shows it at its end. Only a status read
  // sets it, and each start of an operation clears it. It is the one condition of a Clear that
  // changes the helper while no source is enabled.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 10: Clear takes from the helper only an ended file that this panel applied
  const clearableRef = useRef<string | null>(null);
  const restoredFailureRef = useRef<string | null>(null);
  const runQueuedRef = useRef<(queued: QueuedChange) => void>(() => {});
  // Reads the status now, when no operation is in flight.
  const readStatusRef = useRef<() => void>(() => {});
  // True when the panel must read the status as soon as no operation is in flight: after a
  // command with no reply, and after a failed upload.
  const reconcileRef = useRef(false);

  const forgetHelper = useCallback(() => {
    confirmedRef.current = null;
    ownFileRef.current = null;
    clearableRef.current = null;
  }, []);
  const reconcile = useCallback(() => {
    if (!reconcileRef.current || !mountedRef.current || operationRef.current) return;
    reconcileRef.current = false;
    readStatusRef.current();
  }, []);

  // The commands go to the helper one at a time, in the order of the clicks. The queue is the
  // page's, not this tool's: a command of this tool also waits for the commands that the tool had
  // in flight when the viewer closed the Tools panel. A command that still waits when the panel
  // gives up its operation is not sent. `mic.disable` is always sent: the user asked for it, also
  // when the page hides or the panel closes before its turn.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a hard stop gives up the operation
  //
  // A command has a time limit, which starts when the command has its turn. Without one, a reply that
  // never comes (a connection that is open on this side only reports no close) held each later
  // command of the page for this simulator, also those of a tool that started later. At the limit
  // the page does not know if the server still runs the command. So it ends the socket: the
  // server then gives the socket no claim for that command, and a later stop of the audio or a
  // later command cannot arrive on the same socket before that command is done. The helper's
  // source is not known then, and the panel reads the status.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a command with no reply ends the socket
  const micAction = useCallback(
    (id: number, action: string, params: Record<string, string | boolean | undefined> = {}) =>
      queueMicCommand(udid, async () => {
        const current = () => {
          const operation = operationRef.current;
          if (action !== "mic.disable" && operation?.id !== id) {
            throw new Error("The microphone operation ended before this command.");
          }
          return operation;
        };
        current();
        // The check runs again in the task that sends the command: while the page waits for the
        // socket, a dropped file can still end the operation.
        let wentOut = false;
        const goOut = () => {
          const operation = current();
          // From here the helper can have the action, so a file no longer takes its place.
          if (operation?.id === id) operation.sent = true;
          wentOut = true;
        };
        const limit = AbortSignal.timeout(MIC_COMMAND_TIMEOUT_MS);
        try {
          return await runHostAction(
            action,
            { ...params, udid },
            { signal: limit, beforeSend: goOut },
          );
        } catch (error) {
          // A command that did not go out has nothing on the socket to end. The limit includes the
          // wait for the socket (at most CONNECT_TIMEOUT_MS of client-control.ts).
          if (!limit.aborted || !wentOut) throw error;
          // This can end the capture of this tab, and with it the operation of this panel.
          resetExecSocket();
          if (mountedRef.current) {
            forgetHelper();
            reconcileRef.current = true;
            reconcile();
          }
          throw new Error(MIC_COMMAND_TIMED_OUT, { cause: error });
        }
      }),
    [forgetHelper, reconcile, udid],
  );
  // A selection of the stream that this tool gave up can still land, and it gives this socket a
  // claim with no capture. The stop of the audio ends that claim. It goes out in its turn: after
  // the selection in flight, and before each later command of this page. A stop that came after a
  // later selection of the stream would end the claim of that one.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: the commands go out in the order of the events (I6)
  const stopAudioInTurn = useCallback(() => {
    void queueMicCommand(udid, () => stopMicAudio(udid));
  }, [udid]);

  // The refs change with the state, so a status poll or a handler that runs before the next render
  // reads what the panel shows.
  const showSource = useCallback((next: MicSource, path = "") => {
    sourceRef.current = next;
    filePathRef.current = path;
    setSource(next);
    setFilePath(path);
  }, []);
  const showLoop = useCallback((next: boolean) => {
    loopRef.current = next;
    setLoop(next);
  }, []);
  const showEnabled = useCallback((next: boolean) => {
    enabledRef.current = next;
    setEnabled(next);
  }, []);
  const showUploading = useCallback((next: boolean) => {
    uploadingRef.current = next;
    setUploading(next);
  }, []);
  const shownKey = useCallback(
    () => micSourceKey(sourceRef.current, filePathRef.current, loopRef.current),
    [],
  );

  const confirmApplied = useCallback((key: string) => {
    confirmedRef.current = key;
    ownFileRef.current = isMicFileSourceKey(key) ? key : null;
    clearableRef.current = null;
  }, []);
  // Records the source of a status read from a running helper. Null when the read has no source.
  const observeHelper = useCallback((reply: MicStatusResponse): string | null => {
    const key = reply.alive === true ? micStatusSourceKey(reply) : null;
    if (!key) return null;
    confirmedRef.current = key;
    if (ownFileRef.current !== key) ownFileRef.current = null;
    clearableRef.current =
      ownFileRef.current !== null && reply.playbackState === "ended" ? key : null;
    return key;
  }, []);

  const beginOperation = useCallback(
    (kind: OperationKind, prompt = false, key: string | null = null) => {
      const id = ++epochRef.current;
      operationRef.current = { id, kind, prompt, sent: false, key };
      clearableRef.current = null;
      setOperation({ kind, prompt });
      return id;
    },
    [],
  );
  const isCurrent = useCallback(
    (id: number) => mountedRef.current && operationRef.current?.id === id,
    [],
  );
  const setQueued = useCallback((next: QueuedChange | null) => {
    queuedRef.current = next;
    if (mountedRef.current) setChangeWaits(next !== null);
  }, []);
  // The operation has its result. A change that the user made meanwhile runs now.
  const endOperation = useCallback(
    (id: number) => {
      if (operationRef.current?.id !== id) return;
      operationRef.current = null;
      const queued = queuedRef.current;
      setQueued(null);
      if (!mountedRef.current) return;
      setOperation(null);
      if (queued) runQueuedRef.current(queued);
      reconcile();
    },
    [reconcile, setQueued],
  );
  // Gives up the operation in flight and the change that waits for it. The reply to its action, if
  // one comes, changes nothing.
  const dropOperation = useCallback(() => {
    epochRef.current++;
    operationRef.current = null;
    setQueued(null);
    if (mountedRef.current) setOperation(null);
  }, [setQueued]);

  const stopBrowserMic = useCallback(() => {
    leavingRef.current = null;
    releaseBrowserMic(udid);
    browserAbortRef.current?.abort();
    browserAbortRef.current = null;
    browserSessionRef.current?.stop();
    browserSessionRef.current = null;
    browserOwnsHelperRef.current = false;
    if (mountedRef.current) setBrowserLabel(null);
  }, [udid]);

  // A hard stop: Disable, a failure of this tab's feed, a page hide. It gives up the operation in
  // flight and each change that the panel has not sent, and it stops this tab's capture. An action
  // in flight can still land, so the helper's source is not known until the next status read.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a hard stop gives up the operation
  const hardStop = useCallback(() => {
    takeBacksRef.current++;
    dropOperation();
    forgetHelper();
    stopBrowserMic();
  }, [dropOperation, forgetHelper, stopBrowserMic]);

  useEffect(() => {
    mountedRef.current = true;
    stopBrowserMicExcept(udid);
    const adopted = heldBrowserMic(udid);
    if (adopted) {
      browserSessionRef.current = adopted.session;
      browserAbortRef.current = adopted.abort;
      browserOwnsHelperRef.current = true;
      confirmedRef.current = BROWSER_KEY;
      setBrowserLabel(adopted.session.label);
      showSource("browser");
      showEnabled(true);
      setPillState("ready");
    } else {
      const failure = takeBrowserMicFailure(udid);
      restoredFailureRef.current = failure;
      if (failure) {
        setError(failure);
        setPillState("disconnected");
      }
    }
    const release = () => {
      const ownedBrowser = browserOwnsHelperRef.current;
      hardStop();
      if (mountedRef.current && ownedBrowser) {
        showEnabled(false);
        setPlaybackState("idle");
        setPillState("ready");
      }
      if (ownedBrowser) stopAudioInTurn();
    };
    window.addEventListener("pagehide", release);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", release);
      if (heldBrowserMic(udid)) dropOperation();
      else release();
    };
  }, [dropOperation, hardStop, showEnabled, showSource, stopAudioInTurn, udid]);

  useEffect(
    () =>
      onBrowserMicFailure((failedUdid, abort, message, reason) => {
        if (!sameSimulator(failedUdid, udid) || browserAbortRef.current !== abort) return;
        // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 4: the outgoing session of a switch does not fail the switch
        const leaving = leavingRef.current;
        if (leaving?.abort === abort && reason !== "disconnected") {
          leaving.failure = { message, reason };
          return;
        }
        // The feed of this tab ended.
        const ownedHelper = browserOwnsHelperRef.current;
        hardStop();
        showEnabled(false);
        setPlaybackState("idle");
        setPillState("disconnected");
        setError(message);
        if (ownedHelper) stopAudioInTurn();
      }),
    [hardStop, showEnabled, stopAudioInTurn, udid],
  );

  const fetchMicStatus = useCallback(async () => {
    const endpoint = window.__SIM_PREVIEW__?.micStatusEndpoint;
    return endpoint ? requestMicStatus(endpoint) : null;
  }, []);

  const clearExternalCliFile = useCallback(() => {
    if (sourceRef.current === "file" && !filePathRef.current.startsWith("/")) {
      showSource("silence");
      setDroppedFileName(null);
      showLoop(false);
    }
  }, [showLoop, showSource]);

  const showHelperSource = useCallback(
    (reply: MicStatusResponse): MicSource | null => {
      if (!observeHelper(reply)) return null;
      uploadSeqRef.current++;
      showUploading(false);
      const shown: MicSource =
        reply.source === "stream" ? "browser" : reply.source === "file" ? "file" : "silence";
      const path = shown === "file" ? (reply.arg ?? "") : "";
      // The name that the user dropped stays with its path. The helper knows only the path.
      const keepsName =
        shown === "file" && sourceRef.current === "file" && filePathRef.current === path;
      showSource(shown, path);
      if (!keepsName) setDroppedFileName(path ? (path.split("/").pop() ?? null) : null);
      if (shown === "file") showLoop(reply.loop === true);
      return shown;
    },
    [observeHelper, showLoop, showSource, showUploading],
  );

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      // An operation has the helper's state until its result: a poll changes nothing meanwhile.
      if (cancelled || inFlight || operationRef.current || document.visibilityState === "hidden") {
        return;
      }
      const epoch = epochRef.current;
      inFlight = true;
      try {
        const reply = await fetchMicStatus();
        if (cancelled || epoch !== epochRef.current || operationRef.current || !reply) return;
        if (typeof reply.hookHealthError === "string" && reply.hookHealthError) {
          setHookError(reply.hookHealthError);
        } else if (reply.alive !== true || typeof reply.source === "string") {
          setHookError(null);
        }
        setPillState((previous) => nextMicPillState(previous, reply));
        if (reply.alive !== true) {
          showEnabled(false);
          setPlaybackState("idle");
          forgetHelper();
          clearExternalCliFile();
          stopBrowserMic();
          return;
        }
        const previousSourceKey = confirmedRef.current;
        const observedSourceKey = observeHelper(reply);
        // The helper is running but did not answer: keep the source and the microphone.
        if (!observedSourceKey) return;
        const observedEnabled = micStatusEnabled(reply);
        showEnabled(observedEnabled);
        setPlaybackState(playbackStateFromStatus(reply));
        // A poll never applies the shown source. When the helper has an enabled source that is not
        // the shown one, the panel shows the helper's source: another session started the feed
        // again after the user picked a source without Enable, or a switch from here failed and
        // its status read failed too.
        // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 2: the panel shows the source of an enabled helper
        const shownIsNotTheFeed = observedEnabled && observedSourceKey !== shownKey();
        if (observedSourceKey === previousSourceKey && !shownIsNotTheFeed) return;
        // An idle startup helper on silence must not wipe a source the user picked before this poll.
        if (previousSourceKey === null && observedSourceKey === SILENCE_KEY) return;
        // The helper's source is not the one this panel applied: it started outside this panel, or
        // another session changed it. Show it instead of switching it to ours. A source that the
        // user picked but did not enable is kept while the helper has no enabled source.
        const leftStream = browserSessionRef.current !== null && observedSourceKey !== BROWSER_KEY;
        if (leftStream) stopBrowserMic();
        // A file in upload is the last change of the user, and the panel shows it when the upload
        // ends. The helper's source in its place would take the file back.
        // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a file in upload stays
        const shown = uploadingRef.current ? null : showHelperSource(reply);
        if (leftStream) {
          setWarning(CHANGED_ELSEWHERE);
        } else if (uploadingRef.current) {
          // Nothing more: the panel keeps what it shows until the upload ends.
        } else if (shown === "browser") {
          if (browserSessionRef.current === null) setWarning(TAB_NOT_SENDING);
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
    readStatusRef.current = () => void tick();
    const timer = setInterval(() => {
      void tick();
    }, MIC_POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      readStatusRef.current = () => {};
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    clearExternalCliFile,
    fetchMicStatus,
    forgetHelper,
    observeHelper,
    showEnabled,
    showHelperSource,
    shownKey,
    stopBrowserMic,
    udid,
  ]);

  const sourceKey = micSourceKey(source, filePath, loop);

  // After a refused action: the panel shows what a status read says the helper has now.
  const showActualStatus = useCallback(
    (actual: MicStatusResponse | null) => {
      if (actual) setPillState((previous) => nextMicPillState(previous, actual));
      if (!actual || !micStatusLanded(actual)) return;
      showEnabled(micStatusEnabled(actual));
      setPlaybackState(playbackStateFromStatus(actual));
      if (!actual.alive) {
        clearExternalCliFile();
        forgetHelper();
        return;
      }
      // A change that the user made meanwhile is next: the panel keeps the source of that change.
      // A file in upload is such a change.
      if (queuedRef.current || uploadingRef.current) {
        observeHelper(actual);
        return;
      }
      if (showHelperSource(actual) === "browser") setWarning(TAB_NOT_SENDING);
    },
    [clearExternalCliFile, forgetHelper, observeHelper, showEnabled, showHelperSource],
  );

  // Enabling silence would change nothing for apps, so ask for a source.
  const askForSource = useCallback(() => {
    setError(null);
    setWarning(PICK_SOURCE);
    setSourceMenuOpen(true);
  }, []);

  // Applies the shown source. Only `requestChange` and the end of an operation call this, so no
  // other operation is in flight here. `afterOperation` is true for a change that waited.
  const applySource = useCallback(
    async (enable: boolean, afterOperation = false) => {
      const source = sourceRef.current;
      const filePath = filePathRef.current;
      const loop = loopRef.current;
      if (enable && source === "silence") {
        askForSource();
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
      const sourceKey = micSourceKey(source, filePath, loop);
      const id = beginOperation(enable ? "enable" : "switch", source === "browser", sourceKey);
      const current = () => isCurrent(id);
      // The helper can take 2 s to prepare a file, and it plays the stream until the file commits.
      // So the browser sends its audio until the switch lands: apps get no silence in between, and
      // a refused switch leaves the stream as it was. The session is no longer held, so closing the
      // panel meanwhile stops it.
      // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 3: browser audio goes on until the next source commits
      const leaving = !enable && source !== "browser" ? browserSessionRef.current : null;
      const leavingAbort = leaving ? browserAbortRef.current : null;
      if (leaving && leavingAbort) {
        releaseBrowserMic(udid);
        leavingRef.current = { abort: leavingAbort, failure: null };
      } else {
        stopBrowserMic();
      }
      // The error of the operation that a waiting change followed stays until this operation has
      // its result. Otherwise the viewer would not see why the earlier change did not land.
      if (!afterOperation) setError(null);
      setWarning(null);
      try {
        if (source === "browser") {
          const controller = new AbortController();
          browserAbortRef.current = controller;
          const session = await startBrowserMic({
            udid,
            signal: controller.signal,
            onError(message, reason) {
              reportBrowserMicFailure(udid, controller, message, reason);
            },
          });
          if (!current()) {
            session.stop();
            return;
          }
          operationRef.current = { ...operationRef.current!, prompt: false };
          setOperation({ kind: enable ? "enable" : "switch", prompt: false });
          browserSessionRef.current = session;
          setBrowserLabel(session.label);
        }
        browserOwnsHelperRef.current = source === "browser";
        // Enable also starts a helper that is not running. Switch needs a running helper.
        const res = await micAction(
          id,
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
        // Only now is the source applied. When this operation ends before the reply (a closed
        // connection, Disable, a page hide), the helper's source is not known.
        confirmApplied(sourceKey);
        if (afterOperation) setError(null);
        // The outgoing capture stops here, one time: the next source has the feed.
        if (leaving) stopBrowserMic();
        const nextPlayback: MicPlaybackState =
          source === "file" ? parsePlaybackState(res.stdout, "armed") : "idle";
        showEnabled(source !== "silence");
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
          // A file whose upload is in progress no longer has an Enable to end on.
          takeBacksRef.current++;
          return;
        }
        if (leaving && leavingAbort) {
          let helper: MicStatusResponse | null = null;
          // A failed read is not a source: retry it, and keep the stream until a read lands.
          for (let attempt = 1; ; attempt++) {
            helper = await fetchMicStatus();
            if (!current()) return;
            if (micStatusLanded(helper) || attempt >= LEAVING_BROWSER_STATUS_ATTEMPTS) break;
            await new Promise((resolve) => setTimeout(resolve, LEAVING_BROWSER_STATUS_RETRY_MS));
            if (!current()) return;
          }
          const landed = micStatusLanded(helper);
          // The host can reject a file before it reaches the helper, so the stream and its claim stay.
          const keptStream =
            helper?.alive === true &&
            helper.source === "stream" &&
            browserSessionRef.current === leaving;
          const lost = leavingRef.current?.failure ?? null;
          if (lost && (keptStream || !landed)) {
            // No read shows another source than the stream, and this tab's capture stopped during
            // the switch. Without the switch, that failure is no longer one to ignore. It ends the
            // feed here, and a change that waits in the queue stays in the panel only.
            leavingRef.current = null;
            if (keptStream && !queuedRef.current) {
              showSource("browser");
              setDroppedFileName(null);
            }
            reportBrowserMicFailure(udid, leavingAbort, lost.message, lost.reason);
            return;
          }
          if (helper && keptStream) {
            // The capture feeds the helper again, as before the switch.
            leavingRef.current = null;
            observeHelper(helper);
            if (!queuedRef.current) {
              showSource("browser");
              setDroppedFileName(null);
            }
            browserOwnsHelperRef.current = true;
            holdBrowserMic({ udid, session: leaving, abort: leavingAbort });
            showEnabled(true);
            setPlaybackState("idle");
            return;
          }
          // The outgoing capture stops here, one time: the helper has another source, or no read
          // landed. With no read, the stream is no longer a source that this panel knows, so a
          // pick of Browser microphone connects the tab again.
          stopBrowserMic();
          if (!landed) forgetHelper();
          showActualStatus(helper);
          return;
        }
        stopBrowserMic();
        // A failed switch leaves the helper on its previous source. Without a readback, the
        // helper's source is not known, and the next poll shows it.
        const actual = await fetchMicStatus();
        if (!current()) return;
        if (!micStatusLanded(actual)) forgetHelper();
        showActualStatus(actual);
      } finally {
        endOperation(id);
      }
    },
    [
      askForSource,
      beginOperation,
      confirmApplied,
      endOperation,
      fetchMicStatus,
      forgetHelper,
      isCurrent,
      micAction,
      observeHelper,
      showActualStatus,
      showEnabled,
      showSource,
      stopBrowserMic,
      udid,
    ],
  );

  // True when a feed is enabled here, or when an action of this panel that enables one is in
  // flight: an Enable, or a replay of a file at its end (Replay, and Enable for a file of the CLI).
  // A change of the user during that action waits for it, and replaces the feed when it lands.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a change during an action that enables a feed waits for it
  const feedWanted = useCallback(() => {
    const operation = operationRef.current;
    if (!operation || operation.prompt) return enabledRef.current;
    if (operation.kind === "enable" || operation.kind === "play") return true;
    return enabledRef.current && operation.kind !== "disable";
  }, []);

  // Runs a change of the user with no operation in flight. A new source, or a new loop setting on
  // a playing file, replaces the feed without a restart. A source that the user picked while no
  // feed is enabled waits for Enable.
  const runQueued = useCallback(
    (queued: QueuedChange, afterOperation = false) => {
      const key = shownKey();
      if (queued.connectKey === key) {
        void applySource(!enabledRef.current, afterOperation);
        return;
      }
      if (!enabledRef.current) return;
      // The stream is applied only while this tab's capture feeds it.
      const applied =
        confirmedRef.current === key &&
        (sourceRef.current !== "browser" || browserSessionRef.current !== null);
      if (!applied) void applySource(false, afterOperation);
    },
    [applySource, shownKey],
  );
  runQueuedRef.current = (queued) => runQueued(queued, true);

  // Ends a request for the browser microphone that still waits for the user's answer. It sent
  // nothing to the helper, so the helper's source is what it was.
  const cancelPrompt = useCallback(() => {
    if (!operationRef.current?.prompt) return;
    dropOperation();
    stopBrowserMic();
  }, [dropOperation, stopBrowserMic]);
  // Ends a change to the browser microphone that has sent nothing: its prompt is still open, or
  // the viewer answered it and the selection of the stream still waits for its turn behind an
  // earlier command of the page. The capture stops, and the selection is not sent when its turn
  // comes. An action that went out is not taken back here: the helper can have it.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a file takes the place of a change to the browser microphone that has sent nothing
  const cancelUnsentBrowserChange = useCallback(() => {
    const operation = operationRef.current;
    if (!operation || operation.sent || operation.key !== BROWSER_KEY) return;
    dropOperation();
    stopBrowserMic();
  }, [dropOperation, stopBrowserMic]);

  // Every change that the user makes to the source, to Loop or with Enable comes here. Only this
  // starts or replaces a feed: a status poll never calls it. While an action is in flight, the
  // change waits for its result, and the last change wins. A microphone prompt ends at once.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 1: only a change that the user makes here replaces a running feed
  const requestChange = useCallback(
    (change: "switch" | "connect") => {
      // Enable with no source asks for one. It is no change of the feed, so it does not wait: a
      // waiting Enable for silence would become a switch to silence, with no Clear, when another
      // session enabled a source before its turn.
      if (change === "connect" && sourceRef.current === "silence") {
        askForSource();
        return;
      }
      const operation = operationRef.current;
      if (operation && !operation.prompt) {
        if (change === "switch" && !feedWanted()) return;
        const applies = operation.kind === "enable" || operation.kind === "switch";
        // A second pick of the source that is on its way to the helper asks for nothing new.
        if (change === "connect" && applies && operation.key === shownKey()) return;
        setQueued({
          connectKey: change === "connect" ? shownKey() : (queuedRef.current?.connectKey ?? null),
        });
        return;
      }
      cancelPrompt();
      runQueued({ connectKey: change === "connect" ? shownKey() : null });
    },
    [askForSource, cancelPrompt, feedWanted, runQueued, setQueued, shownKey],
  );

  const enableMic = useCallback(() => requestChange("connect"), [requestChange]);

  useEffect(() => {
    if (enabled) setOpen(true);
  }, [enabled]);

  const disableMic = useCallback(async () => {
    // Disable ends the feed at once: `mic.disable` goes to the helper after the action in flight.
    hardStop();
    const id = beginOperation("disable");
    setError(null);
    setWarning(null);
    try {
      const res = await micAction(id, "mic.disable");
      if (!isCurrent(id)) return;
      if (res.exitCode !== 0)
        throw new Error(res.stderr.trim() || `Could not disable microphone (${res.exitCode})`);
      // The helper stopped: the next Enable starts it again with the shown source.
      clearExternalCliFile();
      setHookError(null);
      showEnabled(false);
      setPlaybackState("idle");
      setPillState("ready");
    } catch (error) {
      if (isCurrent(id)) setError(browserMicErrorMessage(error));
    } finally {
      endOperation(id);
    }
  }, [
    beginOperation,
    clearExternalCliFile,
    endOperation,
    hardStop,
    isCurrent,
    micAction,
    showEnabled,
  ]);

  const playMicFile = useCallback(async () => {
    if (operationRef.current) return;
    if (sourceRef.current !== "file" || !filePathRef.current.trim()) return;
    const id = beginOperation("play");
    setError(null);
    setWarning(null);
    try {
      const res = await micAction(id, "mic.play");
      if (!isCurrent(id)) return;
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `Could not play audio file (${res.exitCode})`,
        );
      }
      showEnabled(true);
      setPlaybackState("playing");
      setPillState((previous) => (previous === "error" ? "error" : "active"));
    } catch (error) {
      if (isCurrent(id)) {
        setError(browserMicErrorMessage(error));
        // The replay enabled nothing: a file whose upload is in progress waits for Enable.
        if (!enabledRef.current) takeBacksRef.current++;
      }
    } finally {
      endOperation(id);
    }
  }, [beginOperation, endOperation, isCurrent, micAction, showEnabled]);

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
      // The file is the last change of the user, so a change that has sent nothing takes no
      // effect: a change to the browser microphone ends now, at its prompt or while its selection
      // of the stream waits for its turn in the queue of the page, and a change that waits for an
      // operation is dropped. Otherwise that change could run during the upload with the source
      // that the user left: an Enable for it, a request for the browser microphone, or a
      // selection of the stream that sends the audio of this tab.
      // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 12: a file takes the place of a change that waits
      cancelUnsentBrowserChange();
      if (queuedRef.current) setQueued(null);
      // A file that the user picked while nothing was enabled waits for Enable, also when another
      // session enables a source before the upload ends. An Enable or a replay of this panel that
      // is in flight counts as enabled: the file is the source that it must end on. When that
      // action enables nothing, the file waits for Enable too. An Enable of the browser
      // microphone that ended above sent nothing, so it does not count.
      const wasFeed = feedWanted();
      const takeBacks = takeBacksRef.current;
      showUploading(true);
      setError(null);
      setWarning(isOversizedMicAudio(file) ? MIC_LARGE_AUDIO_WARNING : null);
      try {
        const tmpPath = await uploadFileToTmp(file, "serve-sim-micsrc", audioFileExtension(file));
        if (!mountedRef.current || seq !== uploadSeqRef.current) return;
        showUploading(false);
        setDroppedFileName(file.name);
        showSource("file", tmpPath);
        // A hard stop during the upload, or an Enable that failed during it, took the feed change
        // back. The file stays in the panel.
        if (wasFeed && takeBacks === takeBacksRef.current) requestChange("switch");
      } catch (error) {
        if (mountedRef.current && seq === uploadSeqRef.current) {
          showUploading(false);
          setError(error instanceof Error ? error.message : "Upload failed");
          // The file took back a change that had sent nothing, and that change does not come
          // back. The panel can show the source of that change beside a feed of another source,
          // so it reads the status as soon as no operation is in flight.
          reconcileRef.current = true;
          reconcile();
        }
      }
    },
    [
      cancelUnsentBrowserChange,
      feedWanted,
      reconcile,
      requestChange,
      setQueued,
      showSource,
      showUploading,
    ],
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

  // While a source is enabled, Clear is a change of the user: a hot switch to silence.
  // With no source enabled, Clear takes a file from the helper in one case only: no operation is
  // in flight, and the latest status read shows a file that this panel applied, at its end. Such a
  // file is still loaded on the helper. In every other case Clear changes only the panel: after
  // this tab's feed stopped, or after an operation that ended before its reply, the helper's
  // source can be the one that another session set.
  // @ref LLP 0026#ios-browser-microphone-capture-and-microphone-tool — rule 10: Clear takes from the helper only an ended file that this panel applied
  const clearSource = useCallback(() => {
    uploadSeqRef.current++;
    showUploading(false);
    cancelPrompt();
    const clearHelperFile =
      operationRef.current === null && !enabledRef.current && clearableRef.current !== null;
    showSource("silence");
    setDroppedFileName(null);
    setError(null);
    setWarning(null);
    if (!clearHelperFile) {
      requestChange("switch");
      return;
    }
    const id = beginOperation("clear");
    setPlaybackState("idle");
    void (async () => {
      try {
        const res = await micAction(id, "mic.switch", { source: "silence" });
        if (!isCurrent(id)) return;
        if (res.exitCode !== 0) {
          throw new Error(
            res.stderr.trim() ||
              res.stdout.trim() ||
              `Could not clear microphone (${res.exitCode})`,
          );
        }
        confirmApplied(SILENCE_KEY);
        setPillState((previous) => (previous === "error" ? "error" : "ready"));
      } catch (error) {
        if (!isCurrent(id)) return;
        setError(browserMicErrorMessage(error));
        const actual = await fetchMicStatus();
        if (!isCurrent(id)) return;
        // With no read, the next poll shows what the helper has.
        if (!micStatusLanded(actual)) forgetHelper();
        showActualStatus(actual);
      } finally {
        endOperation(id);
      }
    })();
  }, [
    beginOperation,
    cancelPrompt,
    confirmApplied,
    endOperation,
    fetchMicStatus,
    forgetHelper,
    isCurrent,
    micAction,
    requestChange,
    showActualStatus,
    showSource,
    showUploading,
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
    showUploading(false);
    setDroppedFileName(null);
    const again = sourceRef.current === "browser";
    if (!again) {
      // The file, and a message about it, do not belong to the new source.
      setError(null);
      setWarning(null);
    }
    showSource("browser");
    // Picking it again connects this tab: the source did not change, so no hot switch runs.
    requestChange(again ? "connect" : "switch");
  }, [requestChange, showSource, showUploading]);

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

  const pendingEnable = operation?.kind === "enable";
  const pendingDisable = operation?.kind === "disable";
  const canCancelEnable = pendingEnable && awaitingPermission;
  const primaryDisabled =
    (uploading && !enabled) || pendingPlay || pendingDisable || (pendingEnable && !canCancelEnable);

  const isSilence = source === "silence";
  const showBrowser = source === "browser";
  const showFile = source === "file" && !!droppedFileName;
  const hasConfinedFile = source === "file" && filePath.startsWith("/");
  // The panel cannot apply a file of the CLI: it has only the name. Enable for such a file at
  // its end plays it again.
  const enableReplays =
    !enabled && source === "file" && !hasConfinedFile && confirmedRef.current === sourceKey;
  const showPlayButton =
    source === "file" &&
    !!filePath.trim() &&
    (enabled || (playbackState === "ended" && confirmedRef.current === sourceKey));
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
          Choose an audio file or this browser’s microphone, then enable it for user apps.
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
              className="shrink-0 w-5 h-5 flex items-center justify-center bg-transparent border-none text-white/80 enabled:hover:text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed p-0"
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
                className="h-full min-h-[36px] px-2 flex items-center justify-center gap-1.5 bg-transparent border border-white/12 text-white/85 rounded-[7px] cursor-pointer enabled:hover:bg-white/[0.06] enabled:hover:border-white/20 enabled:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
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
                  ? cancelPrompt
                  : enabled
                    ? disableMic
                    : enableReplays
                      ? playMicFile
                      : enableMic
              }
              disabled={primaryDisabled}
              className={[
                "flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 border-none rounded-[7px] text-[12px] font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-h-[36px]",
                enabled
                  ? "bg-white/[0.16] text-white enabled:hover:bg-white/[0.22]"
                  : "bg-success-emerald text-[#062018] enabled:hover:brightness-[1.08]",
              ].join(" ")}
              title={
                enabled
                  ? "Stop the microphone feed in user apps"
                  : "Enable the selected microphone feed for user apps"
              }
              aria-pressed={enabled}
              aria-label={canCancelEnable ? "Cancel" : enabled ? "Disable" : "Enable"}
            >
              {enabled ? <StopGlyph /> : <PlayGlyph />}
              <span>
                {canCancelEnable
                  ? "Cancel"
                  : pendingEnable || (pendingPlay && !enabled)
                    ? "Enabling…"
                    : pendingDisable
                      ? "Disabling…"
                      : enabled
                        ? "Disable"
                        : "Enable"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                showLoop(!loopRef.current);
                requestChange("switch");
              }}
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
                  Plays when an app records. Play now restarts from the beginning.
                </p>
              )}
            </div>
          )}

          {changeWaits && (
            <p className="m-0 text-[10px] leading-[1.4] text-white/45" data-mic-change-waits>
              This change starts when the change in progress is done.
            </p>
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
