import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ProjectMemoryGraph, SessionRecord } from "../src/api-types.ts";
import { networkOf, related } from "../web/src/memory-network.ts";
import { graphLayout, captions } from "../web/src/memory-layout.ts";

function report(body: string, grounds = ""): SessionRecord {
  return {
    source: "test",
    revision: randomUUID(),
    digest: "f".repeat(64),
    kind: "contribution",
    author: "One author",
    observedAt: 1,
    verification: "unverified",
    body,
    grounds,
  };
}
function snapshot(...rows: SessionRecord[]): ProjectMemoryGraph {
  return { scope: "graph", records: { rows: [], next: null }, observations: { rows: [], next: null }, shared: { rows, next: null } };
}
test("the graph suggests relationships with reasons, never a chain by author, heading or boilerplate", () => {
  const graph = networkOf(
    snapshot(
      report("Budget limits\nSupported at 123abcde · Billing and balances\nPrepay credits", "src/monthly.ts#L4"),
      report("Account receipt\nSupported at 123abcde · Billing and balances\nRefund charges", "src/monthly.ts#L99"),
      report("Budget transfer\nSupported at 123abcde · Billing and balances\nHistoric archive"),
      report("Retry failed delivery"),
      report("Repeat failed delivery"),
    ),
  );
  assert.equal(graph.nodes[0].topic, "Billing");
  assert.deepEqual(graph.edges.map((e) => e.detail).sort(), ["failed, delivery", "src/monthly.ts"]);
  assert.equal(related(graph.edges, graph.nodes[2]).length, 0);
  assert.ok(graph.edges.every((e) => e.relation === "Common source" || e.relation === "Similar wording"));
});
test("a reported correction points to its exact shared contribution in either load order, never a missing or mismatched target", () => {
  const base = report("First receipt · M2000\nSupported at 1a234567 · Accounting");
  const correction = report(
    "Correction to M2000 · Payment",
    "Supersedes earlier guidance, original revision " + base.revision + ", digest " + base.digest + ".",
  );
  for (const rows of [
    [base, correction],
    [correction, base],
  ]) {
    const { edges } = networkOf(snapshot(...rows));
    assert.equal(edges.length, 1);
    const e = edges[0];
    assert.equal(e.relation, "Reported correction to");
    assert.equal(e.from.topic, "Accounting");
    assert.equal(e.to.id, base.revision);
    assert.equal(related(edges, e.to)[0].name, "Reported correction from");
  }
  for (const rows of [[correction], [correction, { ...base, digest: "a".repeat(64) }], [correction, { ...base, revision: randomUUID() }]]) {
    assert.equal(networkOf(snapshot(...rows)).edges.length, 0);
  }
});
test("repeated words alone cannot turn an unrelated project into a clique", () => {
  const { nodes, edges } = networkOf(snapshot(...Array.from({ length: 60 }, () => report("Compare original verified results"))));
  assert.equal(edges.length, 0);
  assert.ok(nodes.every((n) => n.topic === "Other"));
});
test("topic force layout is stable, separates targets, responds to edges and bounds suggestions at import scale", () => {
  const groups = ["Billing", "Providers", "Memory", "Workstreams", "Messages", "Reviews", "Plans", "Statistics", "Recovery", "Interface"];
  const input = snapshot(
    ...Array.from({ length: 164 }, (_, i) =>
      report("Finding " + i + "\nSupported at 12abcdef · " + groups[i % groups.length], "src/group-" + (i % groups.length) + ".ts"),
    ),
  );
  const { nodes, edges } = networkOf(input);
  assert.ok(edges.length > 100);
  for (const node of nodes) assert.ok(related(edges, node).length <= 3);
  const layout = graphLayout(nodes, edges);
  assert.deepEqual(graphLayout(nodes, edges), layout);
  assert.notDeepEqual(
    [...graphLayout(nodes).points.values()].map((p) => p.x),
    [...layout.points.values()].map((p) => p.x),
  );
  for (const result of [layout, graphLayout(nodes, edges, 290, 300)]) {
    const ps = [...result.points.values()];
    assert.equal(ps.length, 164);
    assert.equal(result.boxes.size, 10);
    for (const [i, p] of ps.entries()) {
      assert.ok(p.x >= 12 && p.x <= result.w - 12 && p.y >= 12 && p.y <= result.h - 12);
      assert.ok(ps.slice(i + 1).every((q) => Math.abs(p.x - q.x) >= 24 || Math.abs(p.y - q.y) >= 24));
    }
  }
  const labels = captions(layout, 1, new Map());
  for (const [key, label] of labels) {
    const point = layout.points.get(key)!;
    for (const other of layout.points.values()) {
      const top = point.y + label.y;
      assert.ok(Math.abs(point.x + label.x - other.x) >= 72 || other.y <= top - 12 || other.y >= top + 35);
    }
  }
});
