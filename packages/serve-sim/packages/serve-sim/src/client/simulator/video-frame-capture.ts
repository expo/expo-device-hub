/**
 * Keeps a copy of a playing video's frame, so the frame can still be shown once the stream is
 * gone. Copy while the video plays: after its peer connection closes, Chrome paints the video
 * black by the next animation frame, before React runs the effect cleanup that would read it.
 * Capture is best effort.
 *
 * The preview shows the result in an <img> rather than the video's `poster`: Chrome paints a
 * video that has no source and a poster black once another layer, such as a scrim, sits on
 * top of it.
 */
/// The held frame is only shown blurred at the preview's size, so a full-resolution copy would
/// cost memory (12.6 MB for a 1206×2622 screen) for nothing.
const FRAME_COPY_MAX_EDGE = 1280;

/** The size to copy a frame at: the video's own, scaled down so neither edge exceeds `maxEdge`. */
export function frameCopySize(width: number, height: number, maxEdge = FRAME_COPY_MAX_EDGE) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export function createFrameKeeper() {
  let snapshot: HTMLCanvasElement | null = null;
  let kept = false;
  return {
    /** Copies the current frame. Drawing is cheap; encoding waits for `toDataUrl`. */
    keep(video: HTMLVideoElement) {
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;
      try {
        snapshot ??= document.createElement("canvas");
        const size = frameCopySize(video.videoWidth, video.videoHeight);
        if (snapshot.width !== size.width || snapshot.height !== size.height) {
          // Resizing clears the canvas, so nothing is kept until the draw below succeeds.
          kept = false;
          snapshot.width = size.width;
          snapshot.height = size.height;
        }
        const context = snapshot.getContext("2d");
        if (!context) return;
        context.drawImage(video, 0, 0, size.width, size.height);
        kept = true;
      } catch {
        // Best effort: an older copy, or none, is still correct.
      }
    },
    /** The last copied frame as a JPEG data URL, or null when none was copied. Call it once:
     *  it frees the copy. */
    toDataUrl(): string | null {
      if (!snapshot || !kept) return null;
      try {
        // Chrome refuses URLs over 2 MB, which a PNG of a busy screen can exceed.
        const frame = snapshot.toDataURL("image/jpeg", 0.9);
        // Empty canvas serialization returns data:, rather than an image.
        return frame !== "data:," ? frame : null;
      } catch {
        return null;
      } finally {
        snapshot.width = 0;
        snapshot.height = 0;
        kept = false;
      }
    },
  };
}
