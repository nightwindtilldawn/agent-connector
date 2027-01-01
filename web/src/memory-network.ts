import type { ProjectMemoryGraph } from "../../src/api-types.ts";
import { memoryRows, type MemoryRow } from "./memory-model.ts";

export type GraphNode = MemoryRow & { visibility: string; group: string };
export type GraphEdge = { from: GraphNode; to: GraphNode; relation: "Cites" | "Earlier version of" | "Same reporter" };
export type Network = ReturnType<typeof networkOf>;

/** Merge only an identical pinned owner revision. An observation can cite a shared
 * text without being shared itself. Never infer agreement from matching words. */
export function networkOf(data: ProjectMemoryGraph) {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const revisions = new Map<string, GraphNode>();
  const current = new Map<string, GraphNode>();
  const reporters = new Map<string, GraphNode>();
  for (const r of memoryRows({ scope: "records", rows: data.records.rows })) {
    const node = { ...r, group: "item:" + r.key, key: "revision:" + r.id, visibility: r.shared ? "Shared" : r.collection ? "Task collection" : "Owner only" };
    revisions.set(r.id, node);
    current.set(r.key, node);
    nodes.push(node);
  }
  const shared = memoryRows({ scope: "shared", rows: data.shared.rows });
  for (const [i, r] of shared.entries()) {
    const item = data.shared.rows[i].item;
    if (r.kind === "Shared copy" && revisions.has(r.id)) continue;
    const group = item ? "item:" + item : "reporter:" + (r.author || r.id);
    const node = { ...r, key: "shared:" + r.id, group, visibility: "Shared" };
    nodes.push(node);
    if (r.kind === "Shared copy") {
      revisions.set(r.id, node);
      const latest = item && current.get(item);
      if (latest) edges.push({ from: node, to: latest, relation: "Earlier version of" });
    } else if (r.author) {
      // Consecutive reports form a linear chain even for a prolific reporter.
      const prior = reporters.get(r.author);
      if (prior) edges.push({ from: prior, to: node, relation: "Same reporter" });
      reporters.set(r.author, node);
    }
  }
  for (const [i, r] of memoryRows({ scope: "observations", rows: data.observations.rows }).entries()) {
    const c = data.observations.rows[i];
    const source = c.excerpt === null ? undefined : revisions.get(c.revision);
    const group = "item:" + c.item;
    const node = { ...r, key: "observation:" + r.id, group, visibility: "Owner only" };
    nodes.push(node);
    if (source?.group === group) edges.push({ from: node, to: source, relation: "Cites" });
  }
  return { nodes, edges, limited: !!(data.records.next || data.observations.next || data.shared.next) };
}

export function related(edges: GraphEdge[], node: GraphNode) {
  return edges.flatMap((e) => {
    if (e.from === node) return [{ row: e.to, name: e.relation, text: e.to.text }];
    if (e.to === node)
      return [
        {
          row: e.from,
          name: e.relation === "Cites" ? "Cited by" : e.relation === "Earlier version of" ? "Later version of" : "Same reporter",
          text: e.from.text,
        },
      ];
    return [];
  });
}

/** Deterministic concentric layout. Reserve a readable footprint on each
 * orbit and put records from the same item or reporter next to one another. */
export function graphLayout(nodes: GraphNode[], diameter = 600) {
  const ordered = [...nodes].sort((a, b) => a.group.localeCompare(b.group) || a.at - b.at || a.key.localeCompare(b.key));
  const available = Math.floor(diameter / 2);
  const textRadius = Math.max(145, Math.ceil(143 / (2 * Math.sin(Math.PI / Math.max(nodes.length, 3)))));
  const labelled = textRadius + 82 <= available;
  const gap = labelled ? 143 : 36;
  const points = new Map<string, { x: number; y: number }>();
  const ring = Math.max(76, available - 22);
  let i = 0,
    radius = labelled ? available - 82 : nodes.length * gap <= 2 * Math.PI * ring ? ring : 76;
  while (i < ordered.length) {
    const n = Math.min(ordered.length - i, Math.floor((2 * Math.PI * radius) / gap));
    for (let j = 0; j < n; j++) {
      const a = (j * 2 * Math.PI) / n - Math.PI / 2 + (n % 2 ? 0 : Math.PI / n);
      points.set(ordered[i++].key, { x: Math.cos(a) * radius, y: Math.sin(a) * radius });
    }
    if (i < ordered.length) radius += gap;
  }
  return { points, size: 2 * (radius + (labelled ? 82 : 22)), labelled };
}
