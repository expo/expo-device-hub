import { type RefObject, useLayoutEffect, useState } from "react";

/**
 * The distance in px from the bottom edge of `container` up to the top edge of
 * `target`, kept current as the container, the target, or the element the
 * target is positioned in resizes. It is `initial` until measured. While
 * `enabled` is false, it keeps its last value.
 *
 * A layout change can move the target without resizing an observed element,
 * such as new padding on an ancestor. Pass a `layoutKey` that changes with
 * that layout, and each change measures again.
 */
export function useDistanceFromBottom(
  containerRef: RefObject<HTMLElement | null>,
  targetRef: RefObject<HTMLElement | null>,
  initial: number,
  enabled = true,
  layoutKey?: unknown,
): number {
  const [distance, setDistance] = useState(initial);
  useLayoutEffect(() => {
    const container = containerRef.current;
    const target = targetRef.current;
    if (!enabled || !container || !target || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setDistance(
        Math.max(0, container.getBoundingClientRect().bottom - target.getBoundingClientRect().top),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(target);
    // A target placed against its offset parent's edge moves when that parent resizes.
    if (target.offsetParent) observer.observe(target.offsetParent);
    return () => observer.disconnect();
  }, [containerRef, targetRef, enabled, layoutKey]);
  return distance;
}
