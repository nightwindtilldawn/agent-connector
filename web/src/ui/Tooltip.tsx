// A tooltip: a short hint shown on hover or keyboard focus, dismissed with Escape, and readable by moving the
// pointer onto it (WCAG 1.4.13). It is a `popover="hint"` opened by the trigger's `interestfor`, so the browser
// handles the delays, light dismiss and Escape, and it sits in the top layer where no dialog clips it; CSS
// anchor positioning keeps it next to its trigger (ui.css). A browser without interest invokers gets the same
// behaviour from a few handlers here, with a manual popover placed by script.
//
// Use it for a short clarification that costs little to miss: an icon button's name, what an action does.
// Anything the user needs belongs in the page (help text, a Notice) or behind a Disclosure.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, type CSSProperties, type FocusEvent, type ReactNode } from "react";

const OPEN_MS = 500;
const CLOSE_MS = 120;

const interestSupported = () => typeof HTMLButtonElement !== "undefined" && "interestForElement" in HTMLButtonElement.prototype;
const anchorSupported = () => typeof CSS !== "undefined" && CSS.supports?.("position-area: block-end");

export interface TooltipOptions {
  /**
   * Whether the hint adds to the trigger's name. An icon button's tooltip repeats its accessible name, so it
   * describes nothing (false, the default); a hint that says more is linked with aria-describedby.
   */
  describes?: boolean;
}

/** Props for the trigger (spread on a <button> or <a>) and the tooltip element to render beside it. */
export function useTooltip(text: ReactNode, { describes = false }: TooltipOptions = {}) {
  const id = useId();
  const anchor = `--ui-tip-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  const tip = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const native = useRef(interestSupported());

  const place = useCallback(() => {
    const el = tip.current;
    const at = trigger.current;
    if (!el || !at || anchorSupported()) return;
    // No anchor positioning: below the trigger, flipped above when there's no room, kept inside the window.
    const r = at.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const top = r.bottom + 6 + h > window.innerHeight && r.top - 6 - h > 0 ? r.top - 6 - h : r.bottom + 6;
    const left = Math.min(Math.max(4, r.left + r.width / 2 - w / 2), window.innerWidth - w - 4);
    Object.assign(el.style, { inset: "auto", margin: "0", top: `${top}px`, left: `${left}px` });
  }, []);

  const show = useCallback(() => {
    const el = tip.current;
    if (!el || el.matches(":popover-open")) return;
    try {
      el.showPopover();
      place();
    } catch {} // not connected, or no Popover API: the trigger's name still says it
  }, [place]);
  const hide = useCallback(() => {
    try {
      tip.current?.hidePopover();
    } catch {}
  }, []);
  const later = useCallback((fn: () => void, ms: number) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Natively the hint popover reacts to Escape; the fallback's manual popover is closed here, before a dialog
  // that also listens for Escape sees the key (the first Escape dismisses only the tooltip).
  useEffect(() => {
    if (native.current) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && tip.current?.matches(":popover-open")) {
        e.preventDefault();
        e.stopPropagation();
        hide();
      }
    };
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, [hide]);

  // The trigger is the tooltip's anchor (named, so it works without the implicit anchor of interestfor).
  useLayoutEffect(() => {
    tip.current?.style.setProperty("position-anchor", anchor);
  }, [anchor]);

  const ref = useCallback(
    (el: HTMLElement | null) => {
      trigger.current = el;
      el?.style.setProperty("anchor-name", anchor);
    },
    [anchor],
  );
  const triggerProps = {
    ref,
    ...(describes ? { "aria-describedby": id } : {}),
    ...(native.current
      ? { interestfor: id }
      : {
          onPointerEnter: () => later(show, OPEN_MS),
          onPointerLeave: () => later(hide, CLOSE_MS),
          onFocus: () => later(show, OPEN_MS),
          onBlur: (_: FocusEvent) => later(hide, 0),
        }),
  };

  const tooltip = (
    <div
      ref={tip}
      id={id}
      className="ui-tooltip"
      role={describes ? "tooltip" : undefined}
      {...({ popover: native.current ? "hint" : "manual" } as Record<string, string>)}
      onPointerEnter={native.current ? undefined : () => clearTimeout(timer.current)}
      onPointerLeave={native.current ? undefined : () => later(hide, CLOSE_MS)}
      style={{ positionAnchor: anchor } as CSSProperties}
    >
      {text}
    </div>
  );
  return { triggerProps, tooltip };
}

/** Whether a tooltip is showing now: a dialog's Escape handler leaves the key to it. */
export const tooltipOpen = () => !!document.querySelector(".ui-tooltip:popover-open");
