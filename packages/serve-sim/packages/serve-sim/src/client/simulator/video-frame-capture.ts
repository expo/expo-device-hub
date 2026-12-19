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
export function createFrameKeeper() {
  let snapshot: HTMLCanvasElement | null = null;
  let kept = false;
  return {
    /** Copies the current frame. Drawing is cheap; encoding waits for `toDataUrl`. */
    keep(video: HTMLVideoElement) {
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;
      try {
        snapshot ??= document.createElement("canvas");
        if (snapshot.width !== video.videoWidth) snapshot.width = video.videoWidth;
        if (snapshot.height !== video.videoHeight) snapshot.height = video.videoHeight;
        const context = snapshot.getContext("2d");
        if (!context) return;
        context.drawImage(video, 0, 0);
        kept = true;
      } catch {
        // Best effort: an older copy, or none, is still correct.
      }
    },
    /** The last copied frame as a JPEG data URL, or null when none was copied. */
    toDataUrl(): string | null {
      if (!snapshot || !kept) return null;
      try {
        // Chrome refuses URLs over 2 MB, which a full-resolution PNG of a busy screen exceeds.
        const frame = snapshot.toDataURL("image/jpeg", 0.9);
        // Empty canvas serialization returns data:, rather than an image.
        return frame !== "data:," ? frame : null;
      } catch {
        return null;
      }
    },
  };
}
