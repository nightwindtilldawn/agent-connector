// Something long, shown to a height with "Show more". All of it stays in the page: a screen reader reads it
// whole, and the Tab key reaches a link or a button in the hidden part, which opens it.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../ui/index.ts";
import { folded as wasFolded } from "./grew.ts";

/** What scrolls around an element: the nearest part of the page that does, or the page. */
function viewOf(el: Element): Element {
  for (let at = el.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return document.scrollingElement ?? document.documentElement;
}

export function Fold({
  max,
  spare = 96,
  more = "Show more",
  less = "Show less",
  className,
  children,
}: {
  /** The height shown, in pixels. */
  max: number;
  /** What is this little longer is shown whole: a button that reveals two lines helps nobody. */
  spare?: number;
  more?: string;
  less?: string;
  className?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** Where this stood in the window when its button was pressed. */
  const stood = useRef<number | null>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => setLong(el.offsetHeight > max + spare);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [max, spare]);
  // The reader's place: opening or folding leaves this where it stood, so what they were reading doesn't move. Folding
  // what is taller than the view can leave nothing of it in sight, and the button that has the keyboard above it. Then,
  // and only then, the view goes back by the least that shows that button again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `open` is what was just drawn; the rest is read from the page
  useLayoutEffect(() => {
    const el = box.current;
    const was = stood.current;
    stood.current = null;
    if (!el || was === null) return;
    const view = viewOf(el);
    const settle = () => {
      const top = view === document.scrollingElement ? 0 : view.getBoundingClientRect().top;
      view.scrollTop += el.getBoundingClientRect().top - was;
      const above = button.current ? button.current.getBoundingClientRect().top - top : 0;
      if (!open && above < 0) view.scrollTop += above;
    };
    settle();
    wasFolded(el);
    // The browser may still move a scrolled view by what changed in it, to hold another line still. This one is held.
    const frame = requestAnimationFrame(() => {
      if (open) settle();
      wasFolded(el);
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const folded = long && !open;
  return (
    <div className={className ? `rich-fold ${className}` : "rich-fold"} data-folded={folded || undefined}>
      <div
        ref={box}
        className="rich-fold-box"
        style={folded ? { maxHeight: max } : undefined}
        onScroll={() => {
          // Nobody scrolls a folded box by hand: the focus went to something in its hidden part.
          if (!folded || !box.current?.scrollTop) return;
          box.current.scrollTop = 0;
          setOpen(true);
        }}
      >
        <div ref={inner} className="rich-fold-inner">
          {children}
        </div>
      </div>
      {long && (
        <Button
          ref={button}
          size="sm"
          variant="quiet"
          aria-expanded={open}
          onClick={() => {
            stood.current = box.current?.getBoundingClientRect().top ?? null;
            setOpen(!open);
          }}
        >
          {open ? less : more}
        </Button>
      )}
    </div>
  );
}
