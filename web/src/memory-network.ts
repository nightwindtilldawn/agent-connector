import type { ProjectMemoryGraph } from "../../src/api-types.ts";
import { memoryRows, type MemoryRow } from "./memory-model.ts";

export type GraphNode = MemoryRow & { visibility: string; topic: string };
export type GraphEdge = {
  from: GraphNode;
  to: GraphNode;
  relation: "Cites" | "Earlier version of" | "Reported correction to" | "Common source" | "Similar wording";
  detail?: string;
};
export type Network = ReturnType<typeof networkOf>;

export function related(edges: GraphEdge[], node: GraphNode) {
  return edges
    .filter((e) => e.from === node || e.to === node)
    .map((e) => {
      const reverse = e.to === node;
      const row = reverse ? e.from : e.to;
      let name: string = e.relation;
      if (reverse) {
        if (name === "Cites") name = "Cited by";
        if (name === "Earlier version of") name = "Later version of";
        if (name === "Reported correction to") name = "Reported correction from";
      }
      return { row, name, text: row.text, detail: e.detail };
    });
}

const stop = new Set(
  "a an and are before after as at be been by can could each even first for from had has have here how into its just new not now once one only other out over same should still than that the their then there they this those through two under until use used using was when where which while will with without would supported qualified historical audit recheck later revisions".split(
    " ",
  ),
);

function words(text: string) {
  return [...new Set((text.toLowerCase().match(/[\p{L}][\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => w.length <= 28 && !stop.has(w) && !/\d/.test(w)))].slice(
    0,
    48,
  );
}

function features(node: GraphNode) {
  // Historical imports carry a category in the snapshot line. Keep it out of
  // the similarity score so a common category doesn't imply a relationship.
  const lines = node.text.slice(0, 1600).split("\n");
  const category = lines[1]?.match(/^[\w -]{1,32} at [a-f0-9]{7,64} · ([^\n]{1,90})$/i)?.[1];
  if (category) lines.splice(1, 1);
  const title = words(lines[0].split(" · M")[0]);
  const paths = node.reason?.match(/(?:[\w.-]+\/)+[\w.-]+\.[a-z]{1,8}\b/gi) ?? [];
  return { node, category: category?.match(/^[\p{L}-]{3,18}\b/u)?.[0], title, terms: words(lines.join(" ")), paths: [...new Set(paths)].slice(0, 10) };
}

/** Suggestions exist only in the owner view. No author chains, no automatic
 * trust changes and no pairwise comparison of complete record bodies. */
function suggest(nodes: GraphNode[], edges: GraphEdge[]) {
  const docs = nodes.map(features);
  const index = new Map<string, number[]>();
  const labels = new Map<string, number>();
  for (const [i, d] of docs.entries()) {
    if (d.node.status === "Source unavailable") continue;
    for (const word of [...d.terms, ...d.paths]) {
      const entries = index.get(word) ?? [];
      entries.push(i);
      index.set(word, entries);
    }
    if (d.category) labels.set(d.category, (labels.get(d.category) ?? 0) + 1);
  }
  const topics = [...labels]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([name]) => name);
  // For untagged projects prefer recurring, distinctive title terms.
  const untagged = docs.filter((d) => !d.category && d.node.status !== "Source unavailable");
  const count = new Map<string, number>();
  for (const d of untagged) for (const word of d.title) count.set(word, (count.get(word) ?? 0) + 1);
  for (const [word, n] of [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    if (topics.length >= Math.min(12, labels.size + Math.ceil(Math.sqrt(untagged.length)))) break;
    if (n < (labels.size ? 3 : 2) || word.length > 16 || n > untagged.length * 0.7) continue;
    const name = word[0].toUpperCase() + word.slice(1);
    if (!topics.includes(name)) topics.push(name);
  }
  for (const d of docs) {
    if (d.node.status === "Source unavailable") continue;
    d.node.topic =
      d.category && topics.includes(d.category)
        ? d.category
        : (topics.find((t) => d.title.includes(t.toLowerCase())) ?? topics.find((t) => d.terms.includes(t.toLowerCase())) ?? "Other");
  }
  const connected = new Map<GraphNode, Set<GraphNode>>();
  function link(a: GraphNode, b: GraphNode) {
    const set = connected.get(a) ?? new Set();
    set.add(b);
    connected.set(a, set);
  }
  for (const e of edges) {
    link(e.from, e.to);
    link(e.to, e.from);
    if (e.relation === "Reported correction to" || e.relation === "Cites" || e.relation === "Earlier version of") e.from.topic = e.to.topic;
  }
  const candidates: { i: number; j: number; score: number; path?: string; terms: string[] }[] = [];
  for (const [i, d] of docs.entries()) {
    if (d.node.status === "Source unavailable") continue;
    const pairs = new Map<number, (typeof candidates)[number]>();
    for (const word of [...d.paths, ...d.terms]) {
      const postings = index.get(word);
      // Ubiquitous boilerplate (including a common audit template) isn't evidence.
      if (!postings || postings.length > Math.min(48, Math.max(3, docs.length * 0.3))) continue;
      for (const j of postings) {
        if (j <= i || connected.get(d.node)?.has(docs[j].node)) continue;
        let pair = pairs.get(j);
        if (!pair) {
          pair = { i, j, score: 0, terms: [] };
          pairs.set(j, pair);
        }
        const weight = 1 + Math.log(docs.length / postings.length);
        if (word.includes("/")) {
          pair.path ??= word;
          pair.score += weight * 3;
        } else {
          pair.terms.push(word);
          pair.score += weight * (d.title.includes(word) && docs[j].title.includes(word) ? 2 : 1);
        }
      }
    }
    for (const pair of pairs.values()) {
      if (!pair.path && pair.terms.length < 2) continue;
      if (d.node.topic === nodes[pair.j].topic && d.node.topic !== "Other") pair.score *= 2;
      candidates.push(pair);
    }
  }
  const degree = new Map<GraphNode, number>();
  const bridges = new Set<GraphNode>();
  for (const { i, j, path, terms } of candidates.sort((a, b) => b.score - a.score)) {
    const from = nodes[i],
      to = nodes[j];
    if ((degree.get(from) ?? 0) >= 3 || (degree.get(to) ?? 0) >= 3) continue;
    if (from.topic !== to.topic) {
      if (bridges.has(from) || bridges.has(to) || (!path && terms.length < 3)) continue;
      bridges.add(from);
      bridges.add(to);
    }
    for (const node of [from, to]) degree.set(node, (degree.get(node) ?? 0) + 1);
    edges.push({ from, to, relation: path ? "Common source" : "Similar wording", detail: path ?? terms.slice(0, 3).join(", ") });
  }
}

/** Merge only an identical pinned owner revision. An observation can cite a shared
 * text without being shared itself. Never infer agreement from matching words. */
export function networkOf(data: ProjectMemoryGraph) {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const revisions = new Map<string, { node: GraphNode; item?: string }>();
  const current = new Map<string, GraphNode>();
  const reports = new Map<string, GraphNode>();
  for (const r of memoryRows({ scope: "records", rows: data.records.rows })) {
    const node = { ...r, topic: "Other", key: "revision:" + r.id, visibility: r.shared ? "Shared" : r.collection ? "Task collection" : "Owner only" };
    revisions.set(r.id, { node, item: r.key });
    current.set(r.key, node);
    nodes.push(node);
  }
  const shared = memoryRows({ scope: "shared", rows: data.shared.rows });
  for (const [i, r] of shared.entries()) {
    const item = data.shared.rows[i].item;
    if (r.kind === "Shared copy" && revisions.has(r.id)) continue;
    const node = { ...r, key: "shared:" + r.id, topic: "Other", visibility: "Shared" };
    nodes.push(node);
    if (r.kind === "Shared copy") {
      revisions.set(r.id, { node, item });
      const latest = item && current.get(item);
      if (latest) edges.push({ from: node, to: latest, relation: "Earlier version of" });
    } else {
      reports.set(r.id + " " + data.shared.rows[i].digest, node);
    }
  }
  for (const [i, r] of memoryRows({ scope: "observations", rows: data.observations.rows }).entries()) {
    const c = data.observations.rows[i];
    const source = c.excerpt === null ? undefined : revisions.get(c.revision);

    const node = { ...r, key: "observation:" + r.id, topic: "Other", visibility: "Owner only" };
    nodes.push(node);
    if (source?.item === c.item) edges.push({ from: node, to: source.node, relation: "Cites" });
  }
  for (const node of reports.values()) {
    const ref = node.reason?.match(/\boriginal revision ([\da-f-]{36}), digest ([\da-f]{64})\b/i);
    const original = ref && reports.get(ref[1] + " " + ref[2]);
    if (original && original !== node && /^Correction to\b/i.test(node.text)) edges.push({ from: node, to: original, relation: "Reported correction to" });
  }
  suggest(nodes, edges);
  return { nodes, edges, limited: !!(data.records.next || data.observations.next || data.shared.next) };
}
