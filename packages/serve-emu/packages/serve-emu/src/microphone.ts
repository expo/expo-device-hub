import { isEmulatorSerial } from "./device-capabilities.ts";
import { decodeMicAudio, MicAudioError, type MicPcm } from "./mic-audio.ts";
import { type MicInjector, type MicInjectors, NoAudioClipError } from "./mic-injector.ts";
import { HttpBodyError, readBodyLimited } from "./request-body.ts";
import type { MicrophoneStatus } from "./shared/api-contracts.ts";

/** The largest audio upload: about 50 MB, which holds about 5 minutes of 44.1 kHz stereo WAV. */
export const MAX_MIC_AUDIO_UPLOAD_BYTES = 50 * 1024 * 1024;
/** The longest label that the status shows for the playing audio. */
const MAX_LABEL_LENGTH = 200;

/** A request the caller must fix. */
export class MicrophoneInputError extends Error {
  readonly status: 400 | 409;

  constructor(message: string, status: 400 | 409 = 400) {
    super(message);
    this.name = "MicrophoneInputError";
    this.status = status;
  }
}

/** Reads an optional `loop=true|false` flag. */
function parseLoopFlag(params: URLSearchParams): boolean | undefined {
  const loop = params.get("loop");
  if (loop === null) return undefined;
  if (loop !== "true" && loop !== "false") {
    throw new MicrophoneInputError("loop must be true or false");
  }
  return loop === "true";
}

export function parseMicrophonePlayOptions(params: URLSearchParams): {
  loop: boolean;
  label: string;
} {
  const loop = parseLoopFlag(params) ?? false;
  const label = params.get("label")?.trim() || "audio";
  if (label.length > MAX_LABEL_LENGTH) {
    throw new MicrophoneInputError(`label must be at most ${MAX_LABEL_LENGTH} characters`);
  }
  return { loop, label };
}

/** `POST /api/microphone/replay`: an optional `loop`. Without it, the loop flag stays. */
export function parseMicrophoneReplayOptions(params: URLSearchParams): { loop?: boolean } {
  const loop = parseLoopFlag(params);
  return loop === undefined ? {} : { loop };
}

/** `PATCH /api/microphone/audio`: a required `loop`. */
export function parseMicrophoneLoopOption(params: URLSearchParams): { loop: boolean } {
  const loop = parseLoopFlag(params);
  if (loop === undefined) throw new MicrophoneInputError("loop must be true or false");
  return { loop };
}

/** Throws when the device cannot take injected audio. */
export function assertMicrophoneSupported(serial: string): void {
  if (!isEmulatorSerial(serial)) {
    throw new MicrophoneInputError(
      `microphone injection needs an Android emulator; ${serial} is not one`,
      409,
    );
  }
}

/** Plays decoded audio into a serial's microphone and returns the new status. */
function playMicrophoneAudio(
  injectors: MicInjectors,
  serial: string,
  pcm: MicPcm,
  options: { loop: boolean; label: string },
): MicrophoneStatus {
  assertMicrophoneSupported(serial);
  return injectors.get(serial).play(pcm, options);
}

const NO_AUDIO_CLIP = "no audio clip loaded";

/**
 * Runs a change to the loaded audio file. A serial with no file gets a 409, and a serial with no
 * injector does not get one.
 */
function changeMicrophoneClip(
  injectors: MicInjectors,
  serial: string,
  change: (injector: MicInjector) => MicrophoneStatus,
): MicrophoneStatus {
  assertMicrophoneSupported(serial);
  if (injectors.status(serial).source.kind !== "audio") {
    throw new MicrophoneInputError(NO_AUDIO_CLIP, 409);
  }
  try {
    return change(injectors.get(serial));
  } catch (error) {
    if (error instanceof NoAudioClipError) throw new MicrophoneInputError(error.message, 409);
    throw error;
  }
}

/** Plays the loaded audio file again from its start. */
export function replayMicrophoneAudio(
  injectors: MicInjectors,
  serial: string,
  options: { loop?: boolean } = {},
): MicrophoneStatus {
  return changeMicrophoneClip(injectors, serial, (injector) => injector.replay(options));
}

/** Changes the loop flag of the loaded audio file, without a new upload. */
export function setMicrophoneLoop(
  injectors: MicInjectors,
  serial: string,
  loop: boolean,
): MicrophoneStatus {
  return changeMicrophoneClip(injectors, serial, (injector) => injector.setLoop(loop));
}

/** Sends silence. The open call stays open, so the app keeps recording silence, not an error. */
function stopMicrophoneAudio(injectors: MicInjectors, serial: string): MicrophoneStatus {
  // An untouched idle injector plays nothing and holds no error. Do not create one, for example
  // for a physical device.
  const status = injectors.status(serial);
  if (status.stream === "idle" && status.source.kind === "silence" && status.lastError === null) {
    return status;
  }
  return injectors.get(serial).stop();
}

export type MicrophoneRequestContext = {
  serial: string;
  injectors: MicInjectors;
  /** Optional operation id captured before async serial resolution, for strict ordering. */
  operationId?: number;
  /** Runs before a change, so a host can refuse a request for a device session that ended. */
  beforeMutation?: () => void | Promise<void>;
  errorResponse?: (error: unknown) => Response;
  decode?: (bytes: Uint8Array, signal: AbortSignal) => Promise<MicPcm>;
};

/** Input errors are the caller's fault. Anything else failed on this host. */
function defaultMicrophoneErrorResponse(error: unknown): Response {
  if (error instanceof HttpBodyError) {
    return Response.json(
      { ok: false, code: error.code, error: error.message },
      { status: error.status },
    );
  }
  const status =
    error instanceof MicrophoneInputError || error instanceof MicAudioError ? error.status : 500;
  return Response.json(
    { ok: false, error: error instanceof Error ? error.message : String(error) },
    { status },
  );
}

const methodNotAllowed = () => new Response("method not allowed", { status: 405 });

/**
 * A host that must resolve a device serial before it can build the context asks this first,
 * so a request for another path never pays for that resolve.
 */
export function isMicrophonePath(pathname: string): boolean {
  return (
    pathname === "/api/microphone" ||
    pathname === "/api/microphone/audio" ||
    pathname === "/api/microphone/replay"
  );
}

/**
 * The one microphone HTTP handler. Both the standalone server and the middleware router mount
 * it, so the routes cannot drift apart.
 */
export async function handleMicrophoneRequest(
  request: Request,
  url: URL,
  context: MicrophoneRequestContext,
): Promise<Response | null> {
  if (!isMicrophonePath(url.pathname)) return null;
  const { serial, injectors } = context;
  const errorResponse = context.errorResponse ?? defaultMicrophoneErrorResponse;
  const respond = (microphone: MicrophoneStatus) => Response.json({ ok: true, microphone });

  if (url.pathname === "/api/microphone") {
    if (request.method !== "GET") return methodNotAllowed();
    await injectors.syncBoot(serial);
    return respond(injectors.status(serial));
  }
  if (url.pathname === "/api/microphone/replay") {
    if (request.method !== "POST") return methodNotAllowed();
    const operationId = context.operationId ?? injectors.beginOperation();
    try {
      const options = parseMicrophoneReplayOptions(url.searchParams);
      await injectors.syncBoot(serial, { beforeOperationId: operationId });
      await context.beforeMutation?.();
      if (!injectors.isOperationCurrent(serial, operationId)) {
        throw new MicrophoneInputError("microphone request was superseded", 409);
      }
      const status = replayMicrophoneAudio(injectors, serial, options);
      injectors.commitOperation(serial, operationId);
      return respond(status);
    } catch (error) {
      return errorResponse(error);
    }
  }
  if (request.method !== "POST" && request.method !== "PATCH" && request.method !== "DELETE") {
    return methodNotAllowed();
  }

  const operationId = context.operationId ?? injectors.beginOperation();
  try {
    if (request.method === "DELETE") {
      await injectors.syncBoot(serial, {
        beforeOperationId: operationId,
        preserveOnBootLoss: true,
      });
      await context.beforeMutation?.();
      if (!injectors.commitOperation(serial, operationId)) {
        throw new MicrophoneInputError("microphone request was superseded", 409);
      }
      return respond(stopMicrophoneAudio(injectors, serial));
    }
    if (request.method === "PATCH") {
      const { loop } = parseMicrophoneLoopOption(url.searchParams);
      await injectors.syncBoot(serial, { beforeOperationId: operationId });
      await context.beforeMutation?.();
      if (!injectors.isOperationCurrent(serial, operationId)) {
        throw new MicrophoneInputError("microphone request was superseded", 409);
      }
      const status = setMicrophoneLoop(injectors, serial, loop);
      injectors.commitOperation(serial, operationId);
      return respond(status);
    }
    const options = parseMicrophonePlayOptions(url.searchParams);
    assertMicrophoneSupported(serial);
    const initialBootId = await injectors.syncBoot(serial, { beforeOperationId: operationId });
    if (!injectors.isOperationCurrent(serial, operationId)) {
      throw new MicrophoneInputError("microphone request was superseded", 409);
    }
    const bytes = await readBodyLimited(request, MAX_MIC_AUDIO_UPLOAD_BYTES);
    const decode = context.decode ?? ((audio, signal) => decodeMicAudio(audio, signal));
    const pcm = await decode(bytes, request.signal);
    const currentBootId = await injectors.syncBoot(serial);
    if (currentBootId !== initialBootId) {
      throw new MicrophoneInputError("emulator restarted during audio upload", 409);
    }
    await context.beforeMutation?.();
    if (!injectors.commitOperation(serial, operationId)) {
      throw new MicrophoneInputError("microphone request was superseded", 409);
    }
    return respond(playMicrophoneAudio(injectors, serial, pcm, options));
  } catch (error) {
    return errorResponse(error);
  }
}
