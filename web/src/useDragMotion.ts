import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { WorkstreamsSnapshot } from "../../src/api-types.ts";

// Opening a branch during a drag never changes the owner's saved disclosure state.
export function useDragMotion(snapshot: WorkstreamsSnapshot | null) {
  const [revealed, reveal] = useState<string[]>([]);
  const dwell = useRef<{ id: string; timer: number } | null>(null);
  const frame = useRef(0);
  const speed = useRef(0);
  const positions = useRef<{ at: number; project: string; order: string[]; rows: Map<HTMLElement, number> } | null>(null);

  function cancelDwell() {
    if (dwell.current) window.clearTimeout(dwell.current.timer);
    dwell.current = null;
  }
  function leave() {
    cancelDwell();
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    speed.current = 0;
  }
  function finish() {
    leave();
    reveal((old) => (old.length ? [] : old));
  }
  useEffect(
    () => () => {
      if (dwell.current) window.clearTimeout(dwell.current.timer);
      cancelAnimationFrame(frame.current);
    },
    [],
  );

  function over(rail: HTMLElement, y: number, branch?: string) {
    const { top, bottom, height } = rail.getBoundingClientRect();
    const edge = Math.min(40, height / 4);
    const depth = Math.max(0, y - bottom + edge) - Math.max(0, top + edge - y);
    speed.current = edge ? Math.max(-1, Math.min(1, depth / edge)) : 0;
    if (speed.current && !frame.current) {
      let last = performance.now();
      function scroll(now: number) {
        frame.current = 0;
        if (!rail.isConnected || !speed.current) return;
        const before = rail.scrollTop;
        rail.scrollTop += Math.sign(speed.current) * Math.max(1, Math.abs(speed.current) * Math.min(32, now - last) * 0.55);
        last = now;
        if (rail.scrollTop !== before) {
          cancelDwell();
          frame.current = requestAnimationFrame(scroll);
        }
      }
      frame.current = requestAnimationFrame(scroll);
    }
    if (branch === dwell.current?.id) return;
    cancelDwell();
    if (branch && !revealed.includes(branch)) {
      dwell.current = { id: branch, timer: window.setTimeout(() => reveal((ids) => [...ids, branch]), 650) };
    }
  }

  // Move only after the engine has accepted an order. Never move hit targets under the pointer.
  function measure(rail: HTMLElement, project: string, order: string[]) {
    if (!snapshot || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    positions.current = {
      at: snapshot.revision,
      project,
      order,
      rows: new Map(Array.from(rail.querySelectorAll<HTMLElement>("[data-stream-row]"), (row) => [row, row.getBoundingClientRect().top])),
    };
  }
  useLayoutEffect(() => {
    const before = positions.current;
    if (!before || before.at === snapshot?.revision) return;
    positions.current = null;
    const visible = snapshot?.workstreams.filter((w) => w.project === before.project && w.state === "active");
    if (!visible || visible.length !== before.order.length || visible.some((w, i) => w.id !== before.order[i])) return;
    for (const [row, top] of before.rows) {
      if (!row.isConnected) continue;
      const dy = top - row.getBoundingClientRect().top;
      if (dy) row.animate([{ transform: "translateY(" + dy + "px)" }, { transform: "none" }], { duration: 160, easing: "ease-out" });
    }
  }, [snapshot]);
  return {
    revealed,
    over,
    leave,
    finish,
    measure,
    cancelMove: () => {
      positions.current = null;
    },
  };
}
