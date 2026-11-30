// Drag to reorder, by pointer, the way sortable lists in Linear, Notion or
// dnd-kit behave:
// - a press becomes a drag only after the pointer moves 5px, so a click
//   still clicks;
// - the item lifts and follows the pointer; the others slide apart to open
//   the gap where it will land (no insertion line to aim at);
// - near the top or bottom of the scrolling list, the list scrolls;
// - on release the item settles into the gap, then the new order is kept;
// - Escape (or a cancelled pointer) puts everything back;
// - a screen reader hears what was picked up, each new position, and the drop.
// Moves happen on the DOM with transforms while dragging; React only sees the
// final order. Reduced motion: no slides, the moves just happen.
import type { PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";

export interface SortOptions {
  /** The list: its items are the elements matching `items`, each with data-sort-id. */
  container: HTMLElement | null;
  items: string;
  /** The scrolling element the list sits in, for scrolling near its edges. */
  scroller: HTMLElement | null;
  label: (id: string) => string;
  /** Moves `id` next to `target`. */
  onMove: (id: string, target: string, before: boolean) => void;
  announce: (text: string) => void;
}

const ACTIVATE_PX = 5;
const EDGE_PX = 40;
const SETTLE_MS = 160;
const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Starts watching a press on item `id`; it becomes a drag if the pointer moves. */
export function sortGesture(e: ReactPointerEvent, id: string, o: SortOptions) {
  if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !o.container) return;
  // Never from a text field, a menu or the resize handle.
  if ((e.target as HTMLElement).closest("input, textarea, select, .item-menu, [role=separator], [data-no-drag]")) return;
  e.stopPropagation(); // a row's press is not its bar's

  const list = [...o.container.querySelectorAll<HTMLElement>(o.items)];
  const from = list.findIndex((el) => el.dataset.sortId === id);
  if (from < 0) return;
  const el = list[from];
  const n = list.length;
  const startX = e.clientX;
  const startY = e.clientY;
  const scroller = o.scroller;
  const startScroll = scroller?.scrollTop ?? 0;
  let lastY = startY;
  let active = false;
  let rects: DOMRect[] = [];
  let moveBy = 0;
  let target = from;
  let frame = 0;

  const mid = (i: number) => rects[i].top + rects[i].height / 2;
  const name = o.label(id);

  const activate = () => {
    active = true;
    rects = list.map((x) => x.getBoundingClientRect());
    const gap = from > 0 ? rects[from].top - rects[from - 1].bottom : n > 1 ? rects[1].top - rects[0].bottom : 0;
    moveBy = rects[from].height + Math.max(0, gap);
    const slide = reduced() ? "none" : "transform 160ms ease";
    for (const x of list) if (x !== el) x.style.transition = slide;
    el.style.transition = "none";
    el.classList.add("sort-lifted");
    document.documentElement.classList.add("sorting");
    o.container!.classList.add("sorting-list");
    o.announce(`Picked up ${name}. Position ${from + 1} of ${n}. Move with the pointer; Escape cancels.`);
    window.addEventListener("keydown", onKey, true);
    frame = requestAnimationFrame(tick);
  };

  const layout = () => {
    const scrolled = (scroller?.scrollTop ?? 0) - startScroll;
    const dy = lastY - startY + scrolled;
    const center = mid(from) + dy;
    let to = from;
    for (let i = 0; i < from; i++)
      if (center < mid(i)) {
        to = i;
        break;
      }
    if (to === from)
      for (let i = n - 1; i > from; i--)
        if (center > mid(i)) {
          to = i;
          break;
        }
    el.style.transform = `translateY(${dy}px)`;
    list.forEach((x, i) => {
      if (x === el) return;
      const shift = to < from && i >= to && i < from ? moveBy : to > from && i > from && i <= to ? -moveBy : 0;
      x.style.transform = shift ? `translateY(${shift}px)` : "";
    });
    if (to !== target) {
      target = to;
      o.announce(`Position ${to + 1} of ${n}.`);
    }
  };

  // Scrolls the list while the pointer is near its edges, and keeps the layout current.
  const tick = () => {
    if (!active) return;
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const speed =
        lastY < r.top + EDGE_PX ? -Math.ceil((r.top + EDGE_PX - lastY) / 4) : lastY > r.bottom - EDGE_PX ? Math.ceil((lastY - (r.bottom - EDGE_PX)) / 4) : 0;
      if (speed) scroller.scrollTop += speed;
    }
    layout();
    frame = requestAnimationFrame(tick);
  };

  const onPointerMove = (ev: PointerEvent) => {
    lastY = ev.clientY;
    if (!active) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < ACTIVATE_PX) return;
      activate();
    }
    ev.preventDefault();
    layout(); // now, not next frame: a quick flick can end before a frame runs
  };

  const swallowClick = (ev: MouseEvent) => {
    ev.stopPropagation();
    ev.preventDefault();
  };

  const stopListening = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    cancelAnimationFrame(frame);
  };

  const clear = () => {
    for (const x of list) {
      x.style.transition = "none";
      x.style.transform = "";
    }
    el.classList.remove("sort-lifted");
    document.documentElement.classList.remove("sorting");
    o.container?.classList.remove("sorting-list");
    // Let later transitions (hover, theme) work again next frame.
    requestAnimationFrame(() => {
      for (const x of list) x.style.transition = "";
    });
  };

  /** Settles the item into `to`'s slot (or back home), then keeps the order. */
  const finish = (to: number) => {
    active = false;
    stopListening();
    const offset = to === from ? 0 : to > from ? rects[to].bottom - rects[from].bottom : rects[to].top - rects[from].top;
    const done = () => {
      flushSync(() => {
        if (to !== from) o.onMove(id, list[to].dataset.sortId!, to < from);
      });
      clear();
    };
    if (reduced()) return done();
    el.style.transition = `transform ${SETTLE_MS}ms ease`;
    el.style.transform = `translateY(${offset}px)`;
    if (to === from) for (const x of list) if (x !== el) x.style.transform = "";
    window.setTimeout(done, SETTLE_MS);
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (!active) return stopListening();
    lastY = ev.clientY;
    layout();
    // The release ends a drag, not a click on whatever is under it.
    window.addEventListener("click", swallowClick, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallowClick, { capture: true }), 0);
    o.announce(target === from ? `${name} dropped back in place.` : `${name} moved to position ${target + 1} of ${n}.`);
    finish(target);
  };
  const onCancel = () => {
    if (!active) return stopListening();
    o.announce(`Move cancelled. ${name} is back at position ${from + 1}.`);
    finish(from);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    onCancel();
  };

  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onCancel);
}
