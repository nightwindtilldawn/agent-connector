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
      frame.current = 0;
      target.current = next.zoom;
      paint(next);
      setZoom(next.zoom);
    },
    [paint],
  );
  function pan(point: Point) {
    place(panView(view.current, point, layout, size));
  }
  function reveal(p: Point) {
    const v = view.current;
    const x = p.x * v.zoom + v.x,
      y = p.y * v.zoom + v.y;
    if (x < 16 || x > size.w - 16 || y < 16 || y > size.h - 16) pan({ x: middle.x - p.x * v.zoom, y: middle.y - p.y * v.zoom });
  }
  function change(value: number, anchor = middle) {
    place(zoomAt(view.current, anchor, value, layout, size));
  }
  useLayoutEffect(() => {
    paint(view.current);
    const el = port.current!;
    let anchor: Point;
    let last = 0;
    function toward(z: number) {
      return zoomAt(view.current, anchor, z, layout, size);
    }
    function tick(time: number) {
      const step = 1 - Math.exp(-Math.max(1, time - last) / 32);
      last = time;
      const remaining = target.current - view.current.zoom;
      if (Math.abs(remaining) < 0.001) return place(toward(target.current));
      paint(toward(view.current.zoom + remaining * step));
      frame.current = requestAnimationFrame(tick);
    }
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !e.deltaY || e.buttons || e.defaultPrevented) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const units = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.h : 1;
      const delta = Math.max(-240, Math.min(240, e.deltaY * units));
      const next = toward(target.current * Math.exp(-delta * 0.002));
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return place(next);
      // Keep a single clock even if input arrives before every paint.
      target.current = next.zoom;
      if (!frame.current) {
        last = performance.now();
        frame.current = requestAnimationFrame(tick);
      }
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      el.removeEventListener("wheel", wheel);
    };
  }, [port, paint, place, size, layout]);

  function reset() {
    place({ x: 0, y: 0, zoom: 1 });
  }
  return { sky, view, zoom, fit, maxZoom, place, pan, reveal, change, reset };
}
