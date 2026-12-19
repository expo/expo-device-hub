/**
 * The video's current frame as a JPEG data URL, or null when it has no frame or the capture
 * fails. Capture is best effort.
 *
 * The preview shows the result in an <img> rather than the video's `poster`: Chrome paints a
 * video that has no source and a poster black once another layer, such as a scrim, sits on
 * top of it.
 */
export function captureVideoFrame(video: HTMLVideoElement): string | null {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;
  try {
    const snapshot = document.createElement("canvas");
    snapshot.width = video.videoWidth;
    snapshot.height = video.videoHeight;
    const context = snapshot.getContext("2d");
    if (!context) return null;
    context.drawImage(video, 0, 0);
    // Chrome refuses URLs over 2 MB, which a full-resolution PNG of a busy screen exceeds.
    const frame = snapshot.toDataURL("image/jpeg", 0.9);
    // Empty canvas serialization returns data:, rather than an image.
    return frame !== "data:," ? frame : null;
  } catch {
    return null;
  }
}
