import { useLayoutEffect, useRef, useState } from "react";

const RIGHT_WIDTH_KEY = "agent-connector.details-width";
const DEFAULT_WIDTH = 300;
const MAX_WIDTH = 560;

const CENTER_MIN = 320;
const DETAILS_MIN = 220;

/** Do not write these temporary sizes back to either saved preference. */
export function paneLayout(viewport: number, preferred: number, minimum: number) {
  const maxSidebar = Math.max(0, viewport - CENTER_MIN);
  const sideDrawer = maxSidebar < minimum;
  const sidebar = sideDrawer ? 0 : Math.min(preferred, maxSidebar);
  const available = viewport - sidebar;
  return { sidebar, maxSidebar, available, sideDrawer, detailsDrawer: available < CENTER_MIN + DETAILS_MIN };
}

export function rightPanelBounds(available: number) {
  // Keep 320px for the center when possible. In a tight window split the remaining space.
  const room = Math.max(0, available);
  const max = Math.min(MAX_WIDTH, Math.max(room - CENTER_MIN, Math.min(DETAILS_MIN, Math.floor(room / 2))));
  return { min: Math.min(DETAILS_MIN, Math.floor(room * 0.4)), max, reset: DEFAULT_WIDTH, step: 16 };
}

export function RightPanelDivider({ available, defaultWidth = DEFAULT_WIDTH }: { available: number; defaultWidth?: number }) {
  const [preferred, setPreferred] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(RIGHT_WIDTH_KEY));
      if (Number.isInteger(saved) && saved > 0 && saved <= MAX_WIDTH) return saved;
    } catch {} // Storage can be unavailable in a browser.
    return defaultWidth;
  });
  const bounds = rightPanelBounds(available);
  const clamp = (value: number) => Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
  const width = clamp(preferred);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--details-w", width + "px");
  }, [width]);
  const save = (value: number) => {
    setPreferred(value);
    try {
      localStorage.setItem(RIGHT_WIDTH_KEY, String(value));
    } catch {} // Keep the chosen width for this visit.
  };
  return (
    <ResizeHandle
      rightPanel
      width={width}
      bounds={bounds}
      onReset={() => save(defaultWidth)}
      onWidth={(value) => {
        const next = clamp(value);
        if (next !== width) save(next);
      }}
    />
  );
}

export function ResizeHandle({
  width,
  bounds,
  onWidth,
  onReset = () => onWidth(bounds.reset),
  rightPanel = false,
}: {
  width: number;
  bounds: { min: number; max: number; step: number; reset: number };
  onWidth: (w: number) => void;
  onReset?: () => void;
  rightPanel?: boolean;
}) {
  const direction = rightPanel ? -1 : 1;
  const dragClass = rightPanel ? "resizing-right" : "resizing";
  const start = useRef<{ x: number; w: number } | null>(null);
  useLayoutEffect(
    () => () => {
      if (start.current) document.documentElement.classList.remove(dragClass);
    },
    [dragClass],
  );
  const stop = () => {
    start.current = null;
    document.documentElement.classList.remove(dragClass);
  };
  return (
    <div
      className={rightPanel ? "details-resize" : "side-resize"}
      role="separator"
      aria-orientation="vertical"
      aria-label={rightPanel ? "Resize right panel" : "Resize sidebar"}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: width };
        document.documentElement.classList.add(dragClass);
      }}
      onPointerMove={(e) => {
        if (start.current) onWidth(start.current.w + direction * (e.clientX - start.current.x));
      }}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture(e.pointerId);
        stop();
      }}
      onLostPointerCapture={stop}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const to =
          e.key === "ArrowLeft"
            ? width - direction * bounds.step
            : e.key === "ArrowRight"
              ? width + direction * bounds.step
              : e.key === "Home"
                ? bounds.min
                : e.key === "End"
                  ? bounds.max
                  : null;
        if (to === null) return;
        e.preventDefault();
        onWidth(to);
      }}
    />
  );
}
