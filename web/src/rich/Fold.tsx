// Something long, shown to a height with "Show more". All of it stays in the page: a screen reader reads it
// whole, and the Tab key reaches a link or a button in the hidden part, which opens it.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../ui/index.ts";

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
          size="sm"
          variant="quiet"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            // Folding what is taller than the view would leave the reader far below it.
            if (open) requestAnimationFrame(() => box.current?.scrollIntoView({ block: "nearest" }));
          }}
        >
          {open ? less : more}
        </Button>
      )}
    </div>
  );
}
