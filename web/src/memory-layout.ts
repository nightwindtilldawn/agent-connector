import type { GraphNode, GraphEdge } from "./memory-network.ts";

export type Point = { x: number; y: number };
type Box = Point & { w: number; h: number };
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// Split the available area in proportion to topic populations. The centres
// attract nodes, but edges and local repulsion determine individual positions.
function anchors(entries: [string, number][], box: Box, out: Map<string, Box>) {
  if (entries.length === 1) {
    out.set(entries[0][0], box);
    return;
  }
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  const { x, y, w, h } = box;
  // Respect minimum dimensions recursively. On a skewed import, a minority
  // topic still needs a readable heading and a button below it.
  const wide = w >= 128 * 2 && (h < 96 * 2 || w > h * 1.12);
  const length = wide ? w : h,
    unit = wide ? 128 : 96,
    across = wide ? Math.floor(h / 96) : Math.floor(w / 128);
  const reserve = (n: number) => Math.ceil(n / across) * unit;
  let weight = 0,
    split = 0,
    cut = 0,
    best = Infinity;
  for (let i = 1; i < entries.length; i++) {
    weight += entries[i - 1][1];
    const min = reserve(i),
      max = length - reserve(entries.length - i);
    if (min > max) continue;
    const ideal = (length * weight) / total;
    const actual = clamp(Math.round(ideal), min, max);
    const cost = Math.abs(ideal - length / 2) + Math.abs(ideal - actual);
    if (cost < best) {
      split = i;
      cut = actual;
      best = cost;
    }
  }
  anchors(entries.slice(0, split), wide ? { x, y, w: cut, h } : { x, y, w, h: cut }, out);
  anchors(entries.slice(split), wide ? { x: x + cut, y, w: w - cut, h } : { x, y: y + cut, w, h: h - cut }, out);
}

export function graphLayout(nodes: GraphNode[], edges: GraphEdge[] = [], width = 700, height = 560) {
  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(n.topic, (counts.get(n.topic) ?? 0) + 1);
  const groups = Array.from(counts, ([name, n]): [string, number] => [name, Math.max(7, n + 2)]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const area = groups.reduce((sum, [, n]) => sum + n, 0) * 1920;
  const w = Math.round(Math.max(width, Math.sqrt(area * clamp(width / height, 0.85, 1.6)), Math.max(1, Math.min(groups.length, 3)) * 128));
  const h = Math.round(Math.max(height, area / w, 300, Math.ceil(groups.length / Math.floor(w / 128)) * 96));
  const boxes = new Map<string, Box>();
  if (groups.length) anchors(groups, { x: 0, y: 0, w, h }, boxes);
  // Reproducible initial conditions keep refreshes still. No animation loop,
  // layout worker, saved positions or network access.
  let seed = 71;
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (const box of boxes.values()) {
    const padding = Math.max(0, box.h - 120) * random() * 0.15;
    box.y += padding;
    box.h -= padding;
  }
  const particles = nodes.map(({ key, topic }) => {
    const box = boxes.get(topic)!;
    const cx = box.x + box.w / 2 + (random() - 0.5) * box.w * 0.35,
      cy = box.y + box.h / 2 + 13 + (random() - 0.5) * box.h * 0.35;
    return { key, box, cx, cy, x: cx + (random() - 0.5) * box.w * 0.72, y: cy + (random() - 0.5) * box.h * 0.62, vx: 0, vy: 0, degree: 0 };
  });
  const points = new Map(particles.map((p) => [p.key, p]));
  const springs = edges.flatMap((e) => {
    const a = points.get(e.from.key),
      b = points.get(e.to.key);
    if (!a || !b) return [];
    a.degree++;
    b.degree++;
    return [{ a, b, k: (a.box === b.box ? 0.14 : 0.001) * (e.detail?.length ? 0.55 : 1) }];
  });
  // Spatial buckets bound repulsion work even at the 1,500-row limit.
  const reach = clamp(Math.sqrt((w * h) / Math.max(nodes.length, 1)) * 1.8, 55, 150);
  const stride = Math.ceil(w / reach) + 3;
  type Particle = (typeof particles)[number];
  const buckets = new Map<number, Particle[]>();
  for (let pass = 0; pass < 72; pass++) {
    const cool = Math.min(1, (71 - pass) / 24);
    for (const { a, b, k } of springs) {
      const dx = b.x - a.x,
        dy = b.y - a.y;
      const pull = k * cool * (1 - 39 / Math.max(1, Math.sqrt(dx * dx + dy * dy)));
      a.vx += dx * pull;
      a.vy += dy * pull;
      b.vx -= dx * pull;
      b.vy -= dy * pull;
    }
    buckets.clear();
    for (const p of particles) {
      const cell = Math.floor(p.x / reach) + stride * Math.floor(p.y / reach);
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++) {
          const bucket = buckets.get(cell + i + j * stride);
          if (!bucket) continue;
          for (const q of bucket) {
            const dx = p.x - q.x,
              dy = p.y - q.y,
              d2 = dx * dx + dy * dy;
            if (d2 >= reach * reach) continue;
            if (!d2) {
              p.vx += 3;
              q.vx -= 3;
              continue;
            }
            const dist = Math.sqrt(d2);
            const push = (0.036 * cool * (reach - dist) + 0.52 * Math.max(0, 30 - dist)) / dist;
            p.vx += dx * push;
            p.vy += dy * push;
            q.vx -= dx * push;
            q.vy -= dy * push;
          }
        }
      const bucket = buckets.get(cell);
      if (bucket) bucket.push(p);
      else buckets.set(cell, [p]);
    }
    for (const p of particles) {
      const b = p.box;
      p.vx = (p.vx + (p.cx - p.x) * 0.095 * cool) * 0.58;
      p.vy = (p.vy + (p.cy - p.y) * 0.095 * cool) * 0.58;
      p.x = clamp(p.x + p.vx, b.x + 15, b.x + b.w - 15);
      p.y = clamp(p.y + p.vy, b.y + 41, b.y + b.h - 15);
    }
  }
  // A hot spot may not have settled within the simulation budget. Reserve
  // a complete button target even for a high-degree hub or a narrow topic.
  const used = new Map<number, Particle[]>();
  const pitch = Math.ceil(w / 26) + 2;
  function place(p: Particle, x: number, y: number) {
    const cell = Math.floor(x / 26) + pitch * Math.floor(y / 26);
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        if (used.get(cell + i + j * pitch)?.some((q) => Math.abs(q.x - x) < 25 && Math.abs(q.y - y) < 25)) return false;
      }
    p.x = x;
    p.y = y;
    used.set(cell, [...(used.get(cell) ?? []), p]);
    return true;
  }
  const allBoxes = [...boxes.values()];
  for (const p of particles) {
    if (p.y >= p.box.y + 41 && place(p, p.x, p.y)) continue;
    const b = p.box;
    // Try nearest positions first. Keep the last resort clear of topic headings.
    const fits = (x: number, y: number) =>
      x >= 14 &&
      x <= w - 14 &&
      y >= 14 &&
      y <= h - 14 &&
      !allBoxes.some((box) => y >= box.y - 13 && y < box.y + 40 && x >= box.x - 13 && x < box.x + box.w + 13);
    outer: for (let r = 5; r <= Math.max(b.w, b.h); r += 6) {
      for (let j = 0; j < r; j += 2) {
        const a = (j * 2 * Math.PI) / r;
        const x = p.x + Math.cos(a) * r,
          y = p.y + Math.sin(a) * r;
        if (fits(x, y) && place(p, x, y)) break outer;
      }
    }
  }
  return { points, boxes, w, h };
}

// Keep readable captions only where they fit. The inspector and a keyboard /
// pointer preview remain available even when all candidate positions are busy.
export function captions(layout: ReturnType<typeof graphLayout>, zoom: number, offsets: Map<string, Point>) {
  const { points, boxes, w, h } = layout;
  const labels = new Map<string, Point>();
  const occupied: Box[] = [];
  for (const box of boxes.values()) occupied.push({ x: box.x * zoom, y: box.y * zoom, w: box.w * zoom, h: 26 });
  for (const [key, p] of points) {
    const { x, y } = offsets.get(key) ?? p;
    occupied.push({ x: x * zoom - 14, y: y * zoom - 14, w: 28, h: 28 });
  }
  const dense = points.size > 12;
  const quota = dense ? Math.floor((points.size / 20) * zoom) : points.size;
  const ranked = [...points].sort((a, b) => b[1].degree - a[1].degree);
  for (const [key, p] of ranked) {
    if (labels.size >= quota) break;
    const { x, y } = offsets.get(key) ?? p;
    const width = dense ? 120 : 152,
      height = dense ? 23 : 42;
    for (const [dx, dy] of [
      [0, 16],
      [0, -height - 16],
      [width / 2 + 16, -height / 2],
      [-width / 2 - 16, -height / 2],
    ]) {
      const left = x * zoom + dx - width / 2,
        top = y * zoom + dy;
      if (left < 1 || top < 1 || left + width > w * zoom || top + height > h * zoom) continue;
      if (occupied.some((b) => b.x < left + width && b.x + b.w > left && b.y < top + height && b.y + b.h > top)) continue;
      occupied.push({ x: left, y: top, w: width, h: height });
      labels.set(key, { x: dx, y: dy });
      break;
    }
  }
  return labels;
}

// A view maps a layout point p to a viewport pixel via translation + p * zoom.
// Keep fractional offsets through successive wheel events, even at page zoom.
export type GraphView = Point & { zoom: number };
type Size = { w: number; h: number };
export const maxZoom = 3;

export function fitView(graph: Size, port: Size): GraphView {
  const zoom = port.w && port.h ? Math.min(1, port.w / graph.w, port.h / graph.h) : 1;
  return { zoom, x: (port.w - graph.w * zoom) / 2, y: (port.h - graph.h * zoom) / 2 };
}

export function zoomAt(view: GraphView, anchor: Point, requested: number, graph: Size, port: Size): GraphView {
  const zoom = clamp(requested, fitView(graph, port).zoom, maxZoom);
  const ratio = zoom / view.zoom;
  const scale = (cursor: number, offset: number, length: number) => {
    // In the margin, anchor the nearest edge. Magnifying empty space could
    // otherwise push even the last visible corner completely out of reach.
    const fixed = clamp(cursor, offset, offset + length * view.zoom);
    return fixed + (offset - fixed) * ratio;
  };
  return { zoom, x: scale(anchor.x, view.x, graph.w), y: scale(anchor.y, view.y, graph.h) };
}

export function panView(view: GraphView, point: Point, graph: Size, port: Size): GraphView {
  // A drag normally stops with the edge at the middle of the viewport.
  // Zooming out about a visible point can expose a wider margin. Allow a
  // smooth drag back from there, without increasing that margin or snapping.
  const bound = (offset: number, start: number, extent: number, span: number) => {
    const length = extent * view.zoom;
    const inset = Math.min(span, length) / 2;
    return clamp(offset, Math.min(start, inset - length), Math.max(start, span - inset));
  };
  return { zoom: view.zoom, x: bound(point.x, view.x, graph.w, port.w), y: bound(point.y, view.y, graph.h, port.h) };
}
