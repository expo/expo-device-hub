import { useCallback, useEffect, useRef, useState } from "react";
import {
  SCREEN_LOAD_TIMEOUT_MS,
  useScreenPresentation,
  useSessionStatus,
} from "./screen-presentation";
import { RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS } from "./stream-reconnect";
import { sessionTokenFetch } from "./session-token";
import type { DeviceClient, DeviceConnectionOptions, ScreenSize, TouchSample } from "./types";
import { NOOP_DEVICE_CLIENT } from "./useNoopDeviceClient";

class PhysicalStreamInterrupted extends Error {}

type Sample = { phase: number; x: number; y: number; width: number; height: number };
const bytes = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

/** Physical iOS has a different transport and capabilities from CoreSimulator. */
export function usePhysicalIosDeviceClient({
  enabled,
  baseUrl,
  device,
  token,
}: DeviceConnectionOptions): DeviceClient {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const input = useRef<((sample: TouchSample) => void) | null>(null);
  const screenSessionKey =
    enabled && baseUrl && device ? JSON.stringify([baseUrl, device, token]) : null;
  const { status, setStatus, error, setError } = useSessionStatus(screenSessionKey);
  const presentation = useScreenPresentation(screenSessionKey, status, error, {
    dropTimeoutMs: SCREEN_LOAD_TIMEOUT_MS,
  });
  const [attempt, setAttempt] = useState(0);
  const retryDelay = useRef(RECONNECT_BASE_DELAY_MS);
  const [inputError, setInputError] = useState<string | null>(null);
  const [screen, setScreen] = useState<ScreenSize | null>(null);
  const attachVideo = useCallback(
    (element: HTMLCanvasElement | HTMLImageElement | HTMLVideoElement | null) => {
      canvas.current = element as HTMLCanvasElement | null;
    },
    [],
  );
  const sendTouch = useCallback((sample: TouchSample) => input.current?.(sample), []);

  useEffect(() => {
    retryDelay.current = RECONNECT_BASE_DELAY_MS;
    setScreen(null);
    setInputError(null);
    const target = canvas.current;
    target?.getContext("2d")?.clearRect(0, 0, target.width, target.height);
  }, [screenSessionKey]);

  useEffect(() => {
    if (!enabled || !baseUrl || !device) return;
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let session: string | null = null;
    let decoder: VideoDecoder | null = null;
    let generation: number | undefined;
    let touchGeneration: number | undefined;
    let configuration: VideoDecoderConfig | null = null;
    let awaitingKey = true;
    let width = 0;
    let height = 0;
    let inputting = false;
    let pending: Sample[] = [];
    const controller = new AbortController();
    const fetchImpl = sessionTokenFetch(token);
    const request = async (operation: string, body: object, cleanup = false) => {
      const needsCapture = operation === "read" || operation === "reset";
      const transportFailure = (cause: unknown): never => {
        if (needsCapture || operation === "open")
          throw new PhysicalStreamInterrupted(String(cause));
        throw cause;
      };
      const response = await fetchImpl(`${baseUrl}/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session, ...body }),
        signal:
          operation === "open"
            ? AbortSignal.timeout(35_000)
            : cleanup
              ? AbortSignal.timeout(5_000)
              : controller.signal,
        keepalive: cleanup && operation !== "open",
      }).catch(transportFailure);
      if (needsCapture && (response.status === 410 || response.status >= 500)) {
        throw new PhysicalStreamInterrupted();
      }
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.error ?? `Device request failed (${response.status})`);
      }
      // Fetch may resolve at the headers and lose the connection while downloading a batch.
      // Parse only after the body arrives so a malformed payload keeps its own error.
      return JSON.parse(await response.text().catch(transportFailure));
    };
    const closeSession = () => {
      if (!session) return;
      const id = session;
      session = null;
      void request("close", { session: id }, true).catch(() => {});
    };
    const flushInput = async () => {
      if (inputting || stopped || !session || generation === undefined || !pending.length) return;
      inputting = true;
      try {
        while (!stopped && pending.length) {
          const samples = pending.splice(0, 64);
          await request("input", { samples, generation });
        }
        if (!stopped) setInputError(null);
      } catch (error) {
        pending = [];
        touchGeneration = undefined;
        if (!stopped) setInputError(String(error));
      } finally {
        inputting = false;
      }
    };
    const handleInput = (sample: TouchSample) => {
      if (
        stopped ||
        controller.signal.aborted ||
        awaitingKey ||
        generation === undefined ||
        !width ||
        !height
      )
        return;
      // Native recovery releases its contact. Do not send a move/up from the old
      // gesture, or an up whose down was ignored while waiting for a keyframe.
      if (sample.phase === "begin") touchGeneration = generation;
      else if (touchGeneration !== generation) return;
      if (sample.phase === "end") touchGeneration = undefined;
      const next = {
        phase: sample.phase === "begin" ? 0 : sample.phase === "move" ? 1 : 2,
        x: sample.x,
        y: sample.y,
        width,
        height,
      };
      // Coalesce only unsent moves; never drop down/up transitions.
      if (next.phase === 1 && pending.at(-1)?.phase === 1) pending[pending.length - 1] = next;
      else if (pending.length < 64) pending.push(next);
      else {
        pending = [];
        setInputError("Touch queue full. Reconnect the device.");
        setStatus("error");
        // Closing the capture releases any contact whose end could not be queued.
        controller.abort();
        return;
      }
      void flushInput();
    };
    input.current = handleInput;
    void (async () => {
      try {
        if (typeof VideoDecoder === "undefined")
          throw new Error(
            "This browser cannot decode physical iOS video. Use a browser with HEVC WebCodecs support.",
          );
        // Do not abort the open response: cleanup must learn its ID to close the capture.
        const opened = await request("open", { device }, true);
        session = opened.session;
        if (stopped) return;
        decoder = new VideoDecoder({
          output(frame) {
            try {
              if (stopped || !canvas.current) return;
              const target = canvas.current;
              if (target.width !== width || target.height !== height) {
                target.width = width;
                target.height = height;
              }
              const context = target.getContext("2d");
              if (!context) return;
              context.drawImage(frame, 0, 0, width, height, 0, 0, width, height);
              retryDelay.current = RECONNECT_BASE_DELAY_MS;
              setStatus("streaming");
            } finally {
              frame.close();
            }
          },
          error(error) {
            if (!stopped) {
              setError(error.message);
              setStatus("error");
              controller.abort();
            }
          },
        });
        while (!stopped) {
          const batch = await request("read", {});
          if (stopped) break;
          if (batch.configuration) {
            const config = batch.configuration;
            width = config.displayWidth ?? config.width;
            height = config.displayHeight ?? config.height;
            configuration = {
              codec: config.codec,
              codedWidth: config.width,
              codedHeight: config.height,
              description: bytes(config.description),
              optimizeForLatency: true,
              hardwareAcceleration: "prefer-hardware",
            };
            const supported = await VideoDecoder.isConfigSupported(configuration);
            if (stopped || controller.signal.aborted) break;
            if (!supported.supported)
              throw new Error(
                "HEVC decoding is unavailable in this browser. Open Hub in Chrome or Safari on your Mac.",
              );
            setScreen({ width, height });
            awaitingKey = true;
          }
          if (generation !== batch.generation) {
            generation = batch.generation;
            touchGeneration = undefined;
            awaitingKey = true;
            pending = [];
          }
          if (!configuration) continue;
          if (decoder.decodeQueueSize > 8) {
            decoder.reset();
            awaitingKey = true;
            touchGeneration = undefined;
            pending = [];
            await request("reset", {});
            continue;
          }
          for (const frame of batch.frames) {
            if (awaitingKey) {
              if (!frame.key) continue;
              decoder.reset();
              decoder.configure(configuration);
              awaitingKey = false;
            }
            decoder.decode(
              new EncodedVideoChunk({
                type: frame.key ? "key" : "delta",
                timestamp: frame.timestamp,
                data: bytes(frame.data),
              }),
            );
          }
        }
      } catch (error) {
        if (!stopped && !controller.signal.aborted) {
          if (error instanceof PhysicalStreamInterrupted) {
            setStatus("reconnecting");
            retryTimer = setTimeout(
              () => setAttempt((previous) => previous + 1),
              retryDelay.current,
            );
            retryDelay.current = Math.min(retryDelay.current * 2, RECONNECT_MAX_DELAY_MS);
          } else {
            setError(error instanceof Error ? error.message : String(error));
            setStatus("error");
          }
        }
      } finally {
        if (input.current === handleInput) input.current = null;
        if (decoder && decoder.state !== "closed") decoder.close();
        closeSession();
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      controller.abort();
      input.current = null;
      pending = [];
      if (decoder && decoder.state !== "closed") decoder.close();
      closeSession();
    };
  }, [enabled, baseUrl, device, token, attempt, setStatus, setError]);

  return {
    ...NOOP_DEVICE_CLIENT,
    ...presentation,
    inputError,
    screen,
    videoKind: "canvas",
    attachVideo,
    sendTouch,
    screenshot: async () => {
      const target = canvas.current;
      if (!target || status !== "streaming") return null;
      const blob = await new Promise<Blob | null>((resolve) => target.toBlob(resolve, "image/png"));
      return blob ? { blob, artifact: null } : null;
    },
  };
}
