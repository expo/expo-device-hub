import { ControlInputQueue, SocketControlWriter } from "./control-input-queue.ts";
import { compileGesture, type Gesture, type Screen } from "./input.ts";
import type { ScrcpyControlSession } from "./scrcpy.ts";

type UnitPoint = { x: number; y: number };

// @ref LLP 0008#touch-coordinates-in-grpc-mode -- frame, panel and display can each be turned
// Turn 1 shows the panel's top on the left, for the frame and for Android's display alike.
function turnPanelPoint(turns: number, point: UnitPoint): UnitPoint {
  switch (((turns % 4) + 4) % 4) {
    case 1:
      return { x: point.y, y: 1 - point.x };
    case 2:
      return { x: 1 - point.x, y: 1 - point.y };
    case 3:
      return { x: 1 - point.y, y: point.x };
    default:
      return point;
  }
}

/** The point on the unrotated panel under a point on a frame turned `turns` quarter turns. */
export function framePointToPanel(turns: number, point: UnitPoint): UnitPoint {
  return turnPanelPoint(-turns, point);
}

/** A size measured on a frame or display turned `turns` quarter turns from the panel, or back. */
export function turnSize(
  size: { width: number; height: number },
  turns: number,
): { width: number; height: number } {
  return turns % 2 === 0 ? size : { width: size.height, height: size.width };
}

/**
 * The gesture in a display's coordinates, for a gesture on a frame. Each point is turned back
 * to the panel by the frame's rotation, then on by the display's.
 */
function gestureOnDisplay(
  gesture: Gesture,
  frameTurns: number,
  displayTurns: number,
  screen: { width: number; height: number },
): Gesture {
  if (frameTurns === displayTurns) return gesture;
  // A turn maps a frame's 0 edge to the display's 1 edge, one pixel past the last.
  const last = (unit: number, size: number) => Math.min(unit, (size - 1) / size);
  const map = (x: number, y: number) => {
    const point = turnPanelPoint(displayTurns, framePointToPanel(frameTurns, { x, y }));
    return { x: last(point.x, screen.width), y: last(point.y, screen.height) };
  };
  switch (gesture.type) {
    case "tap":
    case "touch":
      // @ref LLP 0008#aim-compositor-video — Accessibility bounds already follow Android's rotation.
      if (gesture.coordinateSpace === "display") return gesture;
      return { ...gesture, ...map(gesture.x, gesture.y) };
    case "swipe": {
      const from = map(gesture.x1, gesture.y1);
      const to = map(gesture.x2, gesture.y2);
      return { ...gesture, x1: from.x, y1: from.y, x2: to.x, y2: to.y };
    }
    default:
      return gesture;
  }
}

/** Control-only scrcpy injects into the Android display independently of the video source. */
export function createScrcpyDisplayControls(
  session: Pick<ScrcpyControlSession, "controlSocket">,
  options: {
    panelSize(): Screen;
    frameRotation(): number;
    displayRotation(signal: AbortSignal): Promise<number>;
    sleep(ms: number, signal: AbortSignal): Promise<void>;
    resetVideo(signal: AbortSignal): Promise<void>;
  },
): ControlInputQueue {
  const writer = new SocketControlWriter(session.controlSocket);
  // One reading of both rotations serves a whole touch sequence, so its points stay together.
  let sequenceTurns: { frame: number; display: number } | null = null;
  const downPointers = new Set<number>();
  const readTurns = async (signal: AbortSignal) => {
    const frame = options.frameRotation();
    // scrcpy injects into Android's rotated display, whose rotation the frames do not carry.
    // A failed read keeps the old assumption that the display follows the frame.
    const display = await options.displayRotation(signal).catch(() => frame);
    signal.throwIfAborted();
    return { frame, display };
  };
  return new ControlInputQueue({
    dispatcher: {
      async dispatchGesture(gesture, _screen, signal) {
        let turns = { frame: 0, display: 0 };
        if (gesture.type === "tap" || gesture.type === "swipe") {
          turns = await readTurns(signal);
        } else if (gesture.type === "touch") {
          const pointerId = gesture.pointerId ?? 0;
          // A pointer that goes down again lost its `up`, so its sequence is over too.
          if (
            !sequenceTurns ||
            (gesture.action === "down" && (downPointers.size === 0 || downPointers.has(pointerId)))
          ) {
            downPointers.clear();
            sequenceTurns = await readTurns(signal);
          }
          turns = sequenceTurns;
          if (gesture.action === "down") downPointers.add(pointerId);
          if (gesture.action === "up") downPointers.delete(pointerId);
          if (downPointers.size === 0) sequenceTurns = null;
        }
        // With scrcpy video disabled, touch coordinates must target the native
        // display directly rather than the downscaled encoder output.
        const screen = turnSize(options.panelSize(), turns.display);
        const compiled = compileGesture(
          gestureOnDisplay(gesture, turns.frame, turns.display, screen),
          screen,
        );
        for (const step of compiled.steps) {
          if (step.delayMs > 0) {
            await options.sleep(step.delayMs, signal);
          }
          await writer.write(step.packet, signal);
        }
      },
      resetVideo: options.resetVideo,
      close(reason) {
        writer.close(reason);
      },
    },
  });
}
