// The top bar as the window's title bar. In the app, Windows draws its own
// minimize, maximize and close over the page (Window Controls Overlay; see
// app/titlebar.mjs), and the browser says where: the top bar leaves that room
// (CSS env(titlebar-area-*)), and its empty space moves the window. In a plain
// browser there's no overlay, and the top bar stays as it was. Asked of the
// browser, not of a flag, so it holds for any window that has the overlay.
//
// And when the bar is narrow: the usage rings that don't fit go under a "+N"
// button, so nothing wraps or hides under the window's controls. Plain
// functions and a hook; fitCount is tested with plain Node.
import { useEffect, useState } from "react";

interface Overlay extends EventTarget {
  visible: boolean;
}
const overlay = (): Overlay | undefined =>
  typeof navigator === "undefined" ? undefined : (navigator as { windowControlsOverlay?: Overlay }).windowControlsOverlay;

/** Whether the window's controls are drawn over the page (the app), kept up to date. */
export function useTitleBar(): boolean {
  const [on, setOn] = useState(() => !!overlay()?.visible);
  useEffect(() => {
    const o = overlay();
    if (!o) return;
    const update = () => setOn(o.visible);
    o.addEventListener("geometrychange", update);
    update();
    return () => o.removeEventListener("geometrychange", update);
  }, []);
  return on;
}

/**
 * How many items, in order, fit in `room` px: their widths, `gap` between
 * them, and when not all fit, room for a "+N" button of `more` px after them.
 * At least none, at most all.
 */
export function fitCount(widths: number[], room: number, gap: number, more: number): number {
  const total = widths.reduce((s, w) => s + w, 0) + gap * Math.max(0, widths.length - 1);
  if (total <= room) return widths.length;
  let used = more;
  for (let i = 0; i < widths.length; i++) {
    used += widths[i] + gap;
    if (used > room) return i;
  }
  return widths.length;
}
