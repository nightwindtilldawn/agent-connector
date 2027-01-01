import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Actions, Button, IconButton, MinusIcon, PlusIcon, TeamIcon, PinIcon, ListIcon, FolderIcon, Notice, EmptyState } from "./ui/index.ts";
import { brief } from "./memory-model.ts";
import { graphLayout, type GraphNode, type Network } from "./memory-network.ts";

export function ProjectGraph({ network, rows, active, select }: { network: Network; rows: GraphNode[]; active?: GraphNode; select: (r: GraphNode) => void }) {
  const [zoom, setZoom] = useState(1);
  const port = useRef<HTMLDivElement>(null);
  const [diameter, measure] = useState(0);
  const empty = rows.length === 0;
  useLayoutEffect(() => {
    const el = port.current;
    if (!el || empty) return;
    const resize = () => measure(Math.min(el.clientWidth, el.clientHeight));
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, [empty]);
  const { points, size, labelled } = useMemo(() => graphLayout(rows, diameter), [rows, diameter]);
  const edges = network.edges.filter((e) => points.has(e.from.key) && points.has(e.to.key));
  const dense = rows.length > 24;
  const side = size * zoom;
  const center = side / 2;
  const p = active && points.get(active.key);
  const x = (p?.x ?? 0) * zoom,
    y = (p?.y ?? 0) * zoom;
  useLayoutEffect(() => {
    const el = port.current;
    if (!el) return;
    el.scrollLeft = center - el.clientWidth / 2 + (side > el.clientWidth ? x : 0);
    el.scrollTop = center - el.clientHeight / 2 + (side > el.clientHeight ? y : 0);
  }, [center, side, x, y]);
  const tone = (r: GraphNode) => (r.shared ? "shared" : r.kind === "Observation" ? "observation" : "record");
  return (
    <section className="mx-work mx-view-map" aria-label="Project knowledge graph">
      {network.limited && <Notice tone="warning">Showing up to 500 newest records per source. Older records remain in the individual views.</Notice>}
      <div className="mx-line">
        <div className="mx-legend">
          <span data-tone="shared">Shared</span>
          <span data-tone="record">Owner record</span>
          <span data-tone="observation">Observation</span>
        </div>
        <span className="mx-meta" role="status">
          {rows.length} of {network.nodes.length} records
        </span>
      </div>
      {rows.length === 0 ? (
        <EmptyState>No records match this search.</EmptyState>
      ) : (
        <div className="mx-universe" ref={port}>
          <div className="mx-sky" data-dense={dense} style={{ width: side, height: side }}>
            <svg aria-hidden="true" viewBox={[-center, -center, side, side].join(" ")}>
              {[...new Set(Array.from(points.values(), (p) => Math.round(Math.hypot(p.x, p.y))))].map((r) => (
                <circle key={r} r={r * zoom} />
              ))}
              {!dense &&
                rows.map((r) => {
                  const p = points.get(r.key)!;
                  return <line key={r.key} className="mx-spoke" x2={p.x * zoom} y2={p.y * zoom} />;
                })}
              {edges.map((e) => {
                const a = points.get(e.from.key)!,
                  b = points.get(e.to.key)!;
                return (
                  <line
                    key={e.from.key + "-" + e.to.key}
                    data-current={e.from === active || e.to === active}
                    data-tone={tone(e.from)}
                    x1={a.x * zoom}
                    y1={a.y * zoom}
                    x2={b.x * zoom}
                    y2={b.y * zoom}
                  />
                );
              })}
            </svg>
            <div className="mx-core">
              <span className="mx-symbol">
                <FolderIcon />
              </span>
              Project
            </div>
            {rows.map((r) => {
              const p = points.get(r.key)!;
              const label = r.kind + " · " + r.visibility + " · " + brief(r.text, 120);
              return (
                <div key={r.key} className="mx-star" data-tone={tone(r)} style={{ left: center + p.x * zoom, top: center + p.y * zoom }}>
                  <Button
                    variant="quiet"
                    subject={r.key}
                    size="sm"
                    aria-label={label}
                    title={label}
                    aria-pressed={active?.key === r.key}
                    onClick={() => select(r)}
                  >
                    {r.shared ? <TeamIcon /> : r.kind === "Observation" ? <PinIcon /> : <ListIcon />}
                  </Button>
                  {labelled && zoom >= 1 && (
                    <span>
                      <strong>{r.visibility}</strong>
                      {brief(r.text, 30)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="mx-line mx-tools">
        <span className="mx-meta">
          {dense ? "Select a record to highlight its links." : "Dotted lines · project membership"}
          {edges.length ? "　 Solid lines · recorded links" : ""}
        </span>
        <Actions>
          <IconButton label="Zoom out" icon={<MinusIcon />} disabled={zoom <= 0.75} onClick={() => setZoom(zoom - 0.25)} />
          <Button variant="quiet" size="sm" aria-label="Reset graph zoom" onClick={() => setZoom(1)}>
            {zoom * 100}%
          </Button>
          <IconButton label="Zoom in" icon={<PlusIcon />} disabled={zoom >= 2} onClick={() => setZoom(zoom + 0.25)} />
        </Actions>
      </div>
    </section>
  );
}
