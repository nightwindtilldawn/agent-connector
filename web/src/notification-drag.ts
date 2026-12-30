import { useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

const threshold = 6;

/** One gesture for either presentation. Capture on the pressed action until
 * this becomes a drag, so an ordinary click still targets the native button.
 * The outer panel survives a reflow, even when the original row goes away. */
export function useNotificationDrag(ref: RefObject<HTMLDivElement | null>, visible: boolean, style: string) {
  const [movingCard, setMovingCard] = useState(false);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || !visible) return;
    let press: { id: number; x: number; y: number } | null = null;
    let moved = false;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const finish = (phase: "end" | "cancel") => {
      if (!press) return;
      const { id } = press;
      press = null;
      if (moved) setMovingCard(false);
      delete panel.dataset.dragging;
      if (panel.hasPointerCapture(id)) panel.releasePointerCapture(id);
      window.strip?.drag(phase);
    };
    panel.addEventListener("dragstart", (e) => e.preventDefault(), options);
    panel.addEventListener(
      "pointerdown",
      (e) => {
        if (!e.isPrimary || e.button !== 0 || press || !(e.target instanceof Element)) return;
        moved = false;
        if (style === "hud" && e.target.closest(".hud-detail")) return;
        // Native scrollbars remain available in long lists.
        const bounds = panel.getBoundingClientRect();
        if (panel.offsetWidth && e.clientX >= bounds.left + ((panel.clientLeft + panel.clientWidth) * bounds.width) / panel.offsetWidth) return;
        const action = e.target.closest("button") ?? panel;
        action.setPointerCapture(e.pointerId);
        press = { id: e.pointerId, x: e.screenX, y: e.screenY };
        window.strip?.drag("start");
      },
      options,
    );
    panel.addEventListener(
      "pointermove",
      (e) => {
        if (!press || e.pointerId !== press.id) return;
        if (!(e.buttons & 1)) return finish("cancel");
        if (!moved) {
          if (Math.hypot(e.screenX - press.x, e.screenY - press.y) < threshold) return;
          moved = true;
          panel.dataset.dragging = "true";
          panel.setPointerCapture(e.pointerId);
          // A tall card can force a jump when it flips around the rail.
          // Report the bare rail before the first move reaches main.
          if (panel.querySelector(".hud-detail")) flushSync(() => setMovingCard(true));
        }
        window.strip?.drag("move");
      },
      options,
    );
    panel.addEventListener(
      "pointerup",
      (e) => {
        if (press?.id === e.pointerId) finish("end");
      },
      options,
    );
    panel.addEventListener(
      "pointercancel",
      (e) => {
        if (press?.id === e.pointerId) finish("cancel");
      },
      options,
    );
    window.addEventListener(
      "lostpointercapture",
      (e) => {
        if (press?.id === e.pointerId && !panel.hasPointerCapture(e.pointerId)) finish("cancel");
      },
      options,
    );
    // Moving focus from a session to the grip also blurs the old button.
    // Only loss of window focus should interrupt the gesture.
    window.addEventListener("blur", () => finish("cancel"), { signal: listeners.signal });
    panel.addEventListener(
      "click",
      (e) => {
        // Keyboard and accessibility activation have no physical click count.
        if (!moved || e.detail === 0) return;
        e.preventDefault();
        e.stopPropagation();
      },
      options,
    );
    return () => {
      listeners.abort();
      finish("cancel");
    };
  }, [ref, visible, style]);
  return movingCard;
}
