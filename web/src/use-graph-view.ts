import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { fitView, maxZoom, panView, zoomAt, type GraphView, type Point } from "./memory-layout.ts";

type Size = { w: number; h: number };

// Move one layer while navigating. Only place captions and buttons once the
// wheel settles, so each frame doesn't run layout for up to 1,500 records.
export function useGraphView(port: RefObject<HTMLDivElement | null>, size: Size, layout: Size) {
  const sky = useRef<HTMLDivElement>(null);
  const view = useRef<GraphView>({ x: 0, y: 0, zoom: 1 });
  const [zoom, setZoom] = useState(1);
  const frame = useRef(0);
  const target = useRef(1);
  const fit = fitView(layout, size);
  const middle = { x: size.w / 2, y: size.h / 2 };

  const paint = useCallback(
    (next: GraphView) => {
      view.current = next;
      sky.current!.style.transform = `translate(${next.x}px,${next.y}px) scale(${next.zoom / Math.max(1, zoom)})`;
    },
    [zoom],
  );
  const place = useCallback(
    (next: GraphView) => {
      cancelAnimationFrame(frame.current);
      target.current = next.zoom;
      paint(next);
      setZoom(next.zoom);
    },
    [paint],
  );
  function pan(point: Point) {
    place(panView({ x: point.x, y: point.y, zoom: view.current.zoom }, layout, size));
  }
  function reveal(p: Point) {
    const v = view.current;
    const x = p.x * v.zoom + v.x,
      y = p.y * v.zoom + v.y;
    if (x < 16 || x > size.w - 16 || y < 16 || y > size.h - 16) pan({ x: middle.x - p.x * v.zoom, y: middle.y - p.y * v.zoom });
  }
  function change(value: number, anchor = middle) {
    place(zoomAt(view.current, anchor, value, fit.zoom));
  }
  useLayoutEffect(() => {
    paint(view.current);
    const el = port.current!;
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !e.deltaY || e.buttons || e.defaultPrevented) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const units = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.h : 1;
      const delta = Math.max(-240, Math.min(240, e.deltaY * units));
      const next = zoomAt(view.current, anchor, target.current * Math.exp(-delta * 0.002), fit.zoom);
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return place(next);
      cancelAnimationFrame(frame.current);
      target.current = next.zoom;
      const from = view.current;
      const start = performance.now();
      function tick(time: number) {
        const t = Math.max(0, (time - start) / 115);
        if (t >= 1) return place(next);
        const z = next.zoom + (from.zoom - next.zoom) * (1 - t) ** 3;
        paint(zoomAt(from, anchor, z, fit.zoom));
        frame.current = requestAnimationFrame(tick);
      }
      frame.current = requestAnimationFrame(tick);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      cancelAnimationFrame(frame.current);
      el.removeEventListener("wheel", wheel);
    };
  }, [port, paint, place, size.h, fit.zoom]);

  function reset() {
    place({ x: 0, y: 0, zoom: 1 });
  }
  return { sky, view, zoom, fit, maxZoom, place, pan, reveal, change, reset };
}
