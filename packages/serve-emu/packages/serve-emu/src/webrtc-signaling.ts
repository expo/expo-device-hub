import { HttpBodyError } from "./request-body.ts";

export const MAX_WEBRTC_SIGNALING_BODY_BYTES = 256 * 1024;
export const MAX_WEBRTC_ICE_BODY_BYTES = 4 * 1024;
export const MAX_WEBRTC_CLOSE_BODY_BYTES = 4 * 1024;
const MAX_ICE_CANDIDATE_LENGTH = 2_048;

export type WebRtcOffer = {
  type: "offer";
  sdp: string;
  sessionId: string;
  codec?: "h264";
};

export type WebRtcAnswer = {
  type: string;
  sdp: string;
};

export type WebRtcCloseRequest = {
  sessionId: string;
};

export class WebRtcSignalingError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "WebRtcSignalingError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireSessionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new WebRtcSignalingError("Invalid WebRTC session ID", 400, "invalid_session_id");
  }
  return value;
}

export function parseWebRtcOffer(value: unknown): WebRtcOffer {
  if (!isRecord(value) || value.type !== "offer") {
    throw new WebRtcSignalingError("Expected a WebRTC offer", 400, "invalid_offer");
  }
  if (typeof value.sdp !== "string" || value.sdp.length === 0 || value.sdp.length > 240 * 1024) {
    throw new WebRtcSignalingError("Invalid WebRTC offer SDP", 400, "invalid_offer");
  }
  if (value.codec !== undefined && value.codec !== "h264") {
    throw new WebRtcSignalingError(
      "serve-emu WebRTC currently supports only H.264",
      400,
      "invalid_offer",
    );
  }
  if (value.iceServers !== undefined) {
    throw new WebRtcSignalingError(
      "ICE servers must be configured by the serve-emu host",
      400,
      "client_ice_servers_unsupported",
    );
  }
  return {
    type: "offer",
    sdp: value.sdp,
    sessionId: requireSessionId(value.sessionId),
    ...(value.codec !== undefined ? { codec: "h264" as const } : {}),
  };
}

export function webRtcIceFailure(error: unknown): WebRtcSignalingError | HttpBodyError {
  return error instanceof WebRtcSignalingError || error instanceof HttpBodyError
    ? error
    : new WebRtcSignalingError("Failed to apply ICE candidate", 500, "webrtc_ice_failed");
}

function isIceNumber(value: string | undefined, max: number): boolean {
  if (!value || !/^\d+$/.test(value)) return false;
  const number = Number(value);
  return number > 0 && number <= max;
}

function isIceCandidate(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > MAX_ICE_CANDIDATE_LENGTH ||
    !/^candidate:[a-zA-Z0-9+/]{1,32}(?: [!-~]+)+$/.test(value)
  ) {
    return false;
  }

  // RFC 8839 §5.1 defines the first eight fields. Leave extensions to the native ICE agent.
  const [, component, transport, priority, , port, marker, type] = value.split(" ", 8);
  return (
    isIceNumber(component, 256) &&
    /^(udp|tcp)$/i.test(transport ?? "") &&
    isIceNumber(priority, 0x7fff_ffff) &&
    isIceNumber(port, 65535) &&
    marker === "typ" &&
    /^(host|srflx|prflx|relay)$/.test(type ?? "")
  );
}

export function parseWebRtcIceCandidate(value: unknown) {
  if (!isRecord(value) || !isIceCandidate(value.candidate)) {
    throw new WebRtcSignalingError("Invalid ICE candidate", 400, "invalid_candidate");
  }
  return { sessionId: requireSessionId(value.sessionId), candidate: value.candidate };
}

export function parseWebRtcCloseRequest(value: unknown): WebRtcCloseRequest {
  if (!isRecord(value)) {
    throw new WebRtcSignalingError("Invalid WebRTC close request", 400, "invalid_close_request");
  }
  return { sessionId: requireSessionId(value.sessionId) };
}

export function parseWebRtcStatsSessionId(value: string | null): string {
  if (value === null || value === "") {
    throw new WebRtcSignalingError("WebRTC session ID is required", 400, "missing_session_id");
  }
  return requireSessionId(value);
}
