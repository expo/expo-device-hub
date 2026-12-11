export const EXEC_WS_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
// A binary camera frame starts with an opcode, a length byte, and a 36-byte UDID. A frame that
// fills the message past the limit closes the whole control socket, not just the camera feed.
export const MAX_CAMERA_WS_FRAME_BYTES = EXEC_WS_MAX_MESSAGE_BYTES - 2 - 36;
export const MAX_MIC_PCM_BYTES = 256 * 1024;
export const MIN_MIC_SAMPLE_RATE = 8_000;
export const MAX_MIC_SAMPLE_RATE = 96_000;

export type SseRequestHandler = (
  path: string,
  websocketRequest: Request,
) => Response | undefined | Promise<Response | undefined>;

export function messageToString(data: unknown): string {
  const textDecoder = new TextDecoder();
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return textDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return String(data);
}

export function requestHost(req: Request): string {
  return req.headers.get("host") ?? new URL(req.url).host;
}
