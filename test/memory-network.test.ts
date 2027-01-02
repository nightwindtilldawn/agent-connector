import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ProjectMemoryGraph, SessionRecord } from "../src/api-types.ts";
import { networkOf, related } from "../web/src/memory-network.ts";
import { graphLayout, captions, fitView, panView, zoomAt, maxZoom } from "../web/src/memory-layout.ts";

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

test("unavailable excerpts never generate suggestions, even on dismissed observations", () => {
  const data = snapshot();
  for (const status of ["dismissed", "dismissed", "candidate"] as const) {
    data.observations.rows.push({
      id: randomUUID(),
      revision: randomUUID(),
      item: randomUUID(),
      kind: "observation",
      author: "Task",
      proposedAt: 1,
      status,
      excerpt: null,
      digest: null,
      start: 0,
      end: 2,
      current: false,
    });
  }
  const { nodes, edges } = networkOf(data);
  assert.equal(nodes.length, 3);
  assert.equal(edges.length, 0);
  assert.ok(nodes.every((n) => n.topic === "Other"));
  assert.equal(nodes[0].status, "Dismissed");
});
test("a lone topic retains both heading and target beside a large cluster", () => {
  for (const length of [164, 500]) {
    const { nodes, edges } = networkOf(
      snapshot(...Array.from({ length }, (_, i) => report("Item " + i + "\nSupported at 12abcdef · " + (i ? "Billing" : "Providers")))),
    );
    for (const [w, h] of [
      [290, 355],
      [800, 620],
    ]) {
      const layout = graphLayout(nodes, edges, w, h);
      const b = layout.boxes.get("Providers")!;
      assert.ok(b.w >= 128 && b.h >= 96);
      const p = layout.points.get(nodes[0].key)!;
      assert.ok(p.y >= b.y + 40 && p.y <= b.y + b.h - 12);
      for (const target of layout.points.values()) {
        for (const box of layout.boxes.values()) {
          if (target.x < box.x || target.x > box.x + box.w) continue;
          assert.ok(target.y <= box.y - 12 || target.y >= box.y + 39);
        }
      }
    }
  }
});

test("zoom preserves the cursor's world point through fractional and clamped steps", () => {
  const anchor = { x: 85.625, y: 241.75 };
  let view = { x: -182.3, y: 20.02, zoom: 1.5 };
  const x = (anchor.x - view.x) / view.zoom,
    y = (anchor.y - view.y) / view.zoom;
  for (const z of [1.625, 1.01, 2.2, 100, 0, 0.85, 1.5]) {
    view = zoomAt(view, anchor, z, { w: 1000, h: 600 }, { w: 600, h: 500 });
    assert.equal(view.zoom, Math.min(maxZoom, Math.max(0.6, z)));
    assert.ok(Math.abs(view.x + x * view.zoom - anchor.x) < 1e-9);
    assert.ok(Math.abs(view.y + y * view.zoom - anchor.y) < 1e-9);
  }
});

test("fit centers the whole layout even on a portrait viewport, pan works without overflow", () => {
  for (const port of [
    { w: 292, h: 300 },
    { w: 1000, h: 355 },
    { w: 800, h: 600 },
  ]) {
    for (const graph of [port, { w: 2400, h: 1380 }, { w: 384, h: 300 }]) {
      const v = fitView(graph, port);
      assert.ok(v.x >= -1e-9 && v.y >= -1e-9 && v.zoom <= 1);
      assert.equal(v.x * 2 + graph.w * v.zoom, port.w);
      assert.equal(v.y * 2 + graph.h * v.zoom, port.h);
      const moved = panView(v, { x: 10000, y: -10000 }, graph, port);
      assert.ok(moved.x < port.w && moved.y + graph.h * moved.zoom > 0);
    }
    const p = { x: 47, y: -25, zoom: 1 };
    assert.deepEqual(panView(fitView(port, port), p, port, port), p);
  }
});

test("zoom at a margin cannot lose the graph and a subsequent drag never snaps", () => {
  const size = { w: 800, h: 500 };
  const start = panView(fitView(size, size), { x: 400, y: 250 }, size, size);
  const edge = zoomAt(start, { x: 100, y: 50 }, 3, size, size);
  assert.deepEqual(edge, { x: 400, y: 250, zoom: 3 });
  assert.deepEqual(panView(edge, { x: 404, y: 254 }, size, size), edge);
  const anchored = zoomAt(edge, { x: 760, y: 460 }, 1, size, size);
  assert.deepEqual(anchored, { x: 640, y: 390, zoom: 1 });
  assert.deepEqual(panView(anchored, { x: 644, y: 394 }, size, size), anchored);
  assert.deepEqual(panView(anchored, { x: 636, y: 386 }, size, size), { x: 636, y: 386, zoom: 1 });
  const opposite = zoomAt({ x: -400, y: -250, zoom: 1 }, { x: 700, y: 450 }, 3, size, size);
  assert.equal(opposite.x + size.w * 3, 400);
  assert.equal(opposite.y + size.h * 3, 250);
});
