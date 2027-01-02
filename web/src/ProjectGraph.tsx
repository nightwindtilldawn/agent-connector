import { useEffectEvent, type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Actions, Button, IconButton, MinusIcon, PlusIcon, Select, Notice, EmptyState, BranchIcon } from "./ui/index.ts";
import { useGraphView } from "./use-graph-view.ts";
import { brief } from "./memory-model.ts";
import { captions, graphLayout, type Point } from "./memory-layout.ts";
import type { GraphNode, Network } from "./memory-network.ts";

type Props = {
  network: Network;
  rows: GraphNode[];
  active?: GraphNode;
  select: (r: GraphNode) => void;
  topics: string[];
  topic: string;
  focused?: GraphNode;
  filter: (name: string, key?: string) => void;
};

export function ProjectGraph({ network, rows, active, select, topics, topic, focused, filter }: Props) {
  const linked = !!active && network.edges.some((e) => e.from === active || e.to === active);
  return (
    <section className="mx-work mx-view-map mx-network" aria-label="Project knowledge graph">
      {network.limited && <Notice tone="warning">Showing up to 500 newest records per source. Older records remain in the individual views.</Notice>}
      <div className="mx-line">
        <Actions>
          <Select aria-label="Filter by topic" value={topic} onChange={(e) => filter(e.target.value)}>
            <option value="">All topics</option>
            {topics.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
          <Button icon={<BranchIcon />} disabled={!focused && !linked} aria-pressed={!!focused} onClick={() => filter("", focused ? "" : active?.key)}>
            {focused ? "Show all" : "Neighbors"}
          </Button>
        </Actions>
        <span className="mx-meta" role="status">
          {rows.length} of {network.nodes.length} records
        </span>
      </div>
      {focused && <span className="mx-meta">Direct links to {brief(focused.text.split("\n")[0], 60)}</span>}
      {rows.length === 0 ? (
        <EmptyState>No records match these filters. Clear the search or choose another topic.</EmptyState>
      ) : (
        <Canvas rows={rows} network={network} active={active} select={select} topics={topics} />
      )}
    </section>
  );
}

type Drag = { id: number; key?: string; x: number; y: number; start: Point; moved: boolean };

function Canvas({ rows, network, active, select, topics }: Pick<Props, "rows" | "network" | "active" | "select" | "topics">) {
  const port = useRef<HTMLDivElement>(null);
  const [size, resize] = useState({ w: 0, h: 0 });
  const [hover, highlight] = useState("");
  const drag = useRef<Drag | null>(null);
  const [offsets, move] = useState(new Map<string, Point>());
  useLayoutEffect(() => {
    const el = port.current!;
    const measure = () => resize({ w: el.clientWidth, h: el.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => graphLayout(rows, network.edges, size.w || 600, size.h || 500), [rows, network, size.w, size.h]);
  const { points, boxes, w, h } = layout;
  const camera = useGraphView(port, size, layout);
  const overview = camera.zoom < 1;
  const zoom = Math.max(1, camera.zoom);
  const edges = useMemo(() => network.edges.filter((e) => points.has(e.from.key) && points.has(e.to.key)), [points, network]);
  const at = (key: string) => offsets.get(key) ?? points.get(key)!;
  const center = active && points.get(active.key);
  const previous = useRef<typeof layout | null>(null);
  const follow = useEffectEvent((next: typeof layout, selected?: Point & { key: string }) => {
    const changed = next !== previous.current;
    if (changed) {
      previous.current = next;
      drag.current = null;
      move(new Map());
      highlight("");
      camera.reset();
    }
    if (selected) camera.reveal(changed ? selected : at(selected.key));
  });
  useLayoutEffect(() => follow(layout, center), [layout, center]);

  const current = hover || active?.key;
  const near = new Set<string>();
  for (const { from, to } of edges) {
    if (from.key === current) near.add(to.key);
    if (to.key === current) near.add(from.key);
  }
  const tint = (name: string) => topics.indexOf(name) % 7;
  const labels = useMemo(() => captions(layout, zoom, offsets), [layout, zoom, offsets]);
  const preview = rows.find((r) => r.key === current);
  const start = useEffectEvent((e: PointerEvent) => {
    if (!e.isPrimary || e.button !== 0) return;
    const button = (e.target as HTMLElement).closest("button");
    const key = button?.dataset.node;
    const current = camera.view.current;
    camera.place(current);
    drag.current = { id: e.pointerId, key, x: e.clientX, y: e.clientY, start: key ? at(key) : current, moved: false };
    (button ?? port.current!).setPointerCapture(e.pointerId);
  });
  useLayoutEffect(() => {
    const el = port.current!;
    el.addEventListener("pointerdown", start);
    return () => el.removeEventListener("pointerdown", start);
  }, []);
  function panByKey(e: KeyboardEvent) {
    if (!e.shiftKey || !e.key.startsWith("Arrow")) return;
    e.preventDefault();
    const { x, y } = camera.view.current;
    camera.pan({
      x: x + (e.key === "ArrowRight" ? -60 : e.key === "ArrowLeft" ? 60 : 0),
      y: y + (e.key === "ArrowDown" ? -60 : e.key === "ArrowUp" ? 60 : 0),
    });
  }
  function update(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id || !e.buttons) return;
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    if (!d.key) {
      camera.pan({ x: d.start.x + dx, y: d.start.y + dy });
      return;
    }
    const key = d.key;
    const x = Math.min(w - 14, Math.max(14, d.start.x + dx / zoom));
    const y = Math.min(h - 14, Math.max(14, d.start.y + dy / zoom));
    move((old) => new Map(old).set(key, { x, y }));
  }
  return (
    <>
      <div
        className="mx-universe"
        ref={port}
        onPointerMove={update}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onPointerUp={() => {
          if (drag.current) drag.current.id = -1;
        }}
      >
        <div className="mx-sky" ref={camera.sky} inert={overview} style={{ width: w * zoom, height: h * zoom }}>
          <svg aria-hidden="true" viewBox={"0 0 " + w + " " + h}>
            {edges.map((e) => {
              const a = at(e.from.key),
                b = at(e.to.key);
              return (
                <line
                  key={e.from.key + "/" + e.to.key}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  data-current={e.from.key === current || e.to.key === current}
                  data-palette={tint(e.from.topic)}
                  data-tone={e.detail ? "suggested" : e.relation === "Reported correction to" ? "correction" : "recorded"}
                />
              );
            })}
          </svg>
          {[...boxes].map(([name, b]) => (
            <div
              key={name}
              className="mx-topic"
              data-palette={tint(name)}
              style={{ left: (b.x + b.w / 2) * zoom, top: b.y * zoom, width: b.w * zoom - 8, height: b.h * zoom }}
              aria-hidden="true"
            >
              <strong>{name}</strong>
            </div>
          ))}
          {rows.map((r, i) => {
            const p = at(r.key);
            const degree = points.get(r.key)!.degree;
            const title = brief(r.text.split("\n")[0], 58);
            const label = r.kind + " · " + r.visibility + " · " + r.topic + " · " + brief(r.text, 120);
            const chosen = r.key === active?.key;
            const caption = labels.get(r.key);
            const marked = r.key === current;
            const diameter = Math.min(20, 8 + Math.sqrt(degree) * 3);
            const position = p.x * zoom;

            return (
              <div
                key={r.key}
                className="mx-star"
                data-palette={tint(r.topic)}
                data-linked={near.has(r.key)}
                data-marked={marked}
                data-dim={!!hover && !marked && !near.has(r.key)}
                style={{ left: position, top: p.y * zoom }}
              >
                <Button
                  variant="quiet"
                  size="sm"
                  subject={r.key}
                  data-node={r.key}
                  aria-label={label}
                  aria-pressed={chosen}
                  tabIndex={chosen ? 0 : -1}
                  onPointerEnter={() => highlight(r.key)}
                  onPointerLeave={() => highlight("")}
                  onFocus={(e) => {
                    highlight(r.key);
                    if (e.currentTarget.matches(":focus-visible")) camera.reveal(p);
                  }}
                  onBlur={() => highlight("")}
                  onKeyDown={(e) => {
                    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
                    if (e.shiftKey) return panByKey(e);
                    if (!step) return;
                    e.preventDefault();
                    const next = port.current?.querySelectorAll<HTMLButtonElement>(".mx-star button")[(i + step + rows.length) % rows.length];
                    next?.focus();
                  }}
                  onClick={(e) => {
                    if (!e.detail || !drag.current?.moved) select(r);
                  }}
                >
                  <span className="mx-dot" data-kind={r.kind} style={{ width: diameter, height: diameter }} />
                </Button>
                {caption && (
                  <span aria-hidden="true" className="mx-caption" data-dense={rows.length > 12} style={{ left: caption.x, top: caption.y }}>
                    {title}
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {overview && (
          <Button
            variant="quiet"
            className="mx-overview"
            aria-label="Zoom into graph overview"
            onKeyDown={panByKey}
            onClick={(e) => {
              if (e.detail && drag.current?.moved) return;
              const rect = port.current!.getBoundingClientRect();
              camera.change(1, e.detail ? { x: e.clientX - rect.left, y: e.clientY - rect.top } : undefined);
              if (!e.detail) requestAnimationFrame(() => port.current?.querySelector<HTMLButtonElement>("button[aria-pressed=true]")?.focus());
            }}
          />
        )}
      </div>
      {overview ? (
        <span className="mx-preview mx-meta">Overview · Click anywhere to zoom in</span>
      ) : (
        preview && (
          <span className="mx-preview mx-meta">
            <strong>{preview.topic}</strong> · {brief(preview.text.split("\n")[0], 96)}
          </span>
        )
      )}
      <div className="mx-line mx-tools">
        <div className="mx-key">
          <span>Recorded</span>
          <span>Suggested</span>
          <span>Reported correction</span>
        </div>
        <Actions>
          <Button
            variant="quiet"
            onClick={() => {
              camera.place(camera.fit);
              port.current?.scrollIntoView({ block: "nearest" });
            }}
          >
            Fit graph
          </Button>
          <IconButton label="Zoom out" icon={<MinusIcon />} disabled={camera.zoom <= camera.fit.zoom} onClick={() => camera.change(camera.zoom - 0.25)} />
          <Button
            variant="quiet"
            title="Reset zoom and positions"
            aria-label="Reset graph zoom"
            onClick={() => {
              camera.reset();
              move(new Map());
              if (center) camera.reveal(center);
            }}
          >
            {Math.round(camera.zoom * 100)}%
          </Button>
          <IconButton
            label="Zoom in"
            icon={<PlusIcon />}
            disabled={camera.zoom >= camera.maxZoom}
            onClick={() => camera.change(Math.max(1, camera.zoom + 0.25))}
          />
        </Actions>
      </div>
    </>
  );
}
