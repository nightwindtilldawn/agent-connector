// Shared acceptance inputs. The caller fixes format, byte allowance, selector and the query "polling".
// Short synthetic source names let three full entries fit even in a 2 KiB pushed packet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { contextSelector } from "../../src/knowledge/context-selectors.ts";
import type { Check, EvidenceManifest, EvidenceRevision, EvidenceTask, Link, Resolution, Scope } from "./evidence.ts";
import type { assemble } from "./packet.ts";

type Result = ReturnType<typeof assemble>;
const task: EvidenceTask = { environment: "LOCAL", version: 2, at: 100 };
const all: Scope = { environment: "*", versions: "*", time: "*" };
const local: Scope = { ...all, environment: "LOCAL" };
const hosted: Scope = { ...all, environment: "HOSTED" };
const ab: [string, string][] = [["a", "b"]];

function text(revision: string, body: string): EvidenceRevision {
  return { source: revision, revision, body, visible: true, observedAt: 42, digest: createHash("sha256").update(body).digest("hex") };
}
function fact(id: string, body: string, value: string, scope = all, key = "weather.polling", padding = ""): EvidenceRevision {
  return { ...text(id, body + padding), claims: [{ id, key, value, scope, required: [[0, [...body].length]] }] };
}
function link(left: string, right: string): Link {
  return { id: left + "-" + right, visible: true, basis: [left, right], left: { revision: left, claim: left }, right: { revision: right, claim: right } };
}

// Verify both the packet data and what actually survived serialization, including qualifiers and warning.
function expect(result: Result, rows: EvidenceRevision[], conflicts: [string, string][] = []) {
  const { packet } = result;
  assert.equal(result.bytes, Buffer.byteLength(result.text));
  assert.deepEqual(JSON.parse(result.text.slice(result.text.indexOf("{"))), packet);
  assert.deepEqual(packet.unresolved, conflicts);
  if (conflicts.length) assert.match(packet.caution ?? "", /verify before acting/i);
  else assert.equal(packet.caution, undefined);
  assert.deepEqual(packet.entries.map((e) => e.revision).sort(), rows.map((r) => r.revision).sort());
  assert.equal(new Set(packet.entries.map((e) => e.ref)).size, rows.length);
  for (const row of rows) {
    const item = packet.entries.find((e) => e.revision === row.revision)!;
    assert.equal(item.source, row.source);
    assert.equal(item.digest, row.digest);
    assert.equal(item.status, "current");
    assert.match(item.ref, /^ctx-[a-z2-7]{26}\.\d+$/);
    const start = item.start ?? 0,
      end = item.end ?? [...row.body].length;
    assert.equal(item.quote, [...row.body].slice(start, end).join(""));
    if (!row.claims) {
      assert.equal(item.assessment, "unverified");
      assert.equal(item.truncated, false);
      assert.equal(item.quote, row.body);
    } else {
      assert.ok(Array.isArray(item.assessment));
      assert.deepEqual(
        item.assessment.map((c) => c.id),
        row.claims.map((c) => c.id),
      );
      for (const claim of row.claims) for (const [from, to] of claim.required) assert.ok(from >= start && to <= end);
    }
  }
}

export function validityCases(selector: string, run: (id: string, variant: string, manifest: EvidenceManifest, task: EvidenceTask) => Result): void {
  const a = fact("a", "polling on", "on"),
    b = fact("b", "polling off", "off");
  const c = fact("c", "polling cache: keep", "keep", all, "cache");
  const check: Check = {
    id: "v",
    target: { revision: "a", claim: "a" },
    visible: true,
    basis: ["a"],
    scope: local,
    at: 99,
    reviewer: "fixture",
    method: "simulation",
    result: "supported",
  };
  const single = run("V01", "supported", { rows: [a], checks: [check] }, task);
  expect(single, [a]);
  assert.deepEqual(single.packet.entries[0].assessment, [{ id: "a", verification: "supported" }]);
  expect(run("V02", "no-records", { rows: [] }, task), []);
  expect(run("V02", "no-matches", { rows: [text("d", "calendar")] }, task), []);

  expect(run("V03", "pair-plus-independent", { rows: [a, b, c] }, task), [a, b, c], ab);
  const large = fact("b", "polling off " + "测".repeat(1000), "off");
  const overflow = run("V03", "skip-pair-keep-independent", { rows: [a, large, c] }, task);
  expect(overflow, [c]);
  assert.ok(overflow.skipped.capacity > 0);

  const here = fact("a", "polling on LOCAL", "on", local);
  const there = fact("b", "polling off HOSTED", "off", hosted);
  expect(run("V04", "local", { rows: [here, there] }, task), [here]);
  expect(run("V04", "hosted", { rows: [here, there] }, { ...task, environment: "HOSTED" }), [there]);
  const v1 = fact("a", "polling on v1", "on", { ...all, versions: [1, 2] });
  const v2 = fact("b", "polling off v2", "off", { ...all, versions: [2, 3] });
  expect(run("V04", "versions", { rows: [v1, v2] }, task), [v2]);
  const before = fact("a", "polling on before 100", "on", { ...all, time: [0, 100] });
  const after = fact("b", "polling off from 100", "off", { ...all, time: [100, 200] });
  for (const at of [99, 100, 101]) expect(run("V04", "at-" + at, { rows: [before, after] }, { ...task, at }), [at < 100 ? before : after]);

  for (const [variant, other, context] of [
    ["missing-environment", there, { at: task.at }],
    ["changed-dependency", fact("b", "polling off needs dep1", "off", { ...all, dependency: "dep1" }), { ...task, dependency: "dep2" }],
  ] as const) {
    const blocked = run("V05", variant, { rows: [a, other, c] }, context);
    expect(blocked, [c]);
    assert.ok(blocked.skipped.unknown > 0);
  }
  const stale = run("V05", "old-check", { rows: [a], checks: [{ ...check, scope: { ...local, versions: [1, 2] } }] }, task);
  expect(stale, [a]);
  assert.deepEqual(stale.packet.entries[0].assessment, [{ id: "a", verification: "recheck" }]);

  const revised = { ...fact("x", "polling on corrected", "on"), source: "b", predecessor: "b" };
  const independent = fact("d", "polling off independently", "off");
  expect(run("V06", "independent-opponent", { rows: [revised, b, independent] }, task), [revised, independent], [["d", "x"]]);
  expect(run("V06", "only-successor", { rows: [revised, b] }, task), [revised]);

  const distinct = fact("b", "polling veto", "veto", all, "policy");
  const chain = { rows: [a, distinct, c], links: [link("a", "b"), link("b", "a"), link("b", "c")] };
  expect(run("V07", "nontransitive-duplicate", chain, task), chain.rows, [
    ["a", "b"],
    ["b", "c"],
  ]);
  expect(run("V07", "cycle", { ...chain, links: [...chain.links, link("c", "a")] }, task), chain.rows, [
    ["a", "b"],
    ["a", "c"],
    ["b", "c"],
  ]);

  const basis = text("z", "decision for v2");
  const decision: Resolution = { ...link("a", "b"), basis: ["z"], winner: "a", scope: { ...all, versions: [2, 3] } };
  const resolved = { rows: [a, b, basis], resolutions: [decision] };
  expect(run("V08", "applies", resolved, task), [a]);
  expect(run("V08", "outside-version", resolved, { ...task, version: 3 }), [a, b], ab);
  expect(run("V08", "support-withdrawn", { ...resolved, rows: [a, b] }, task), [a, b], ab);
  const unmarked = [text("a", "polling on"), text("b", "polling off")];
  expect(run("V09", "whole-unverified", { rows: unmarked }, task), unmarked);
  expect(run("V09", "cannot-cut", { rows: [text("u", "polling " + "测".repeat(1600))] }, task), []);

  const fillers = Array.from({ length: 2000 }, (_, i) => text("f" + i, "calendar"));
  for (const n of [2000, 2001]) {
    const edge = run("R01", "rank-" + n, { rows: [a, ...fillers.slice(0, n - 2), b] }, task);
    expect(edge, [a, b], ab);
    assert.equal(edge.seedCount, n === 2000 ? 2 : 1);
  }
  // Ineligible distractions still rank. The second party is below even a ten-row shortlist.
  const noise = Array.from({ length: 12 }, (_, i) => ({ ...fact("n" + i, "polling HOSTED only", "other", hosted, "other"), observedAt: 41 }));
  const low = { ...fact("b", "polling off " + "detail ".repeat(10), "off"), observedAt: 40 };
  const ordered = [a, ...noise, low];
  const ranked = contextSelector(selector)!.rank(ordered, ["polling"]);
  assert.equal(ranked[0].revision.revision, a.revision);
  assert.ok(ranked.findIndex((r) => r.revision.revision === low.revision) >= 10);
  expect(run("R01", "low-ranked", { rows: ordered }, task), [a, low], ab);
  for (const explicit of [false, true]) {
    const opposite = fact("b", "disabled", "off", all, explicit ? "other" : "weather.polling");
    const outside = run("R02", explicit ? "link" : "key", { rows: [a, opposite], links: explicit ? [link("a", "b")] : [] }, task);
    expect(outside, [a, opposite], ab);
    assert.equal(outside.seedCount, 1);
  }
  const unbounded = Array.from({ length: 257 }, (_, i) => fact("n" + i, "disabled", "off"));
  const interrupted = run("R02", "lookup-limit", { rows: [a, c, ...unbounded] }, task);
  expect(interrupted, [c]);
  assert.equal(interrupted.skipped.incomplete, 1);
  for (const [variant, rows] of [
    ["outside-window", [...fillers, a, b]],
    ["no-seeds", [fact("a", "activated", "on"), fact("b", "disabled", "off")]],
  ] as const) {
    const absent = run("R03", variant, { rows }, task);
    expect(absent, []);
    assert.equal(absent.seedCount, 0);
  }
  for (const swap of [false, true])
    for (const reverse of [false, true]) {
      const pair = [
        fact(swap ? "b" : "a", "polling yes", "yes", all, "key", " detail".repeat(300)),
        fact(swap ? "a" : "b", "polling off", "off", all, "key", " detail".repeat(300)),
      ];
      if (reverse) pair.reverse();
      expect(run("R04", "id-" + Number(swap) + "-order-" + Number(reverse), { rows: pair }, task), pair, ab);
    }
  const padded = fact("a", "polling on", "on", all, "weather.polling", " detail".repeat(300));
  expect(run("R04", "unequal-lengths", { rows: [padded, b] }, task), [padded, b], ab);

  // Same synthetic grant, request and visible view. Even diagnostics and the proof must be unchanged.
  const clean = run("A01", "visible-only", { rows: [a, c] }, task);
  expect(clean, [a, c]);
  const hidden = fillers.map((row) => ({ ...row, visible: false }));
  assert.deepEqual(run("A01", "hidden-opponent-and-volume", { rows: [...hidden, { ...b, visible: false }, a, c] }, task), clean);
  assert.deepEqual(run("A01", "hidden-link", { rows: [a, c], links: [{ ...link("a", "c"), visible: false }] }, task), clean);
  assert.deepEqual(run("A01", "hidden-basis", { rows: [a, c, { ...basis, visible: false }], links: [{ ...link("a", "c"), basis: ["z"] }] }, task), clean);
  const open = run("A01", "visible-dispute", { rows: [a, b, basis] }, task);
  expect(open, [a, b], ab);
  assert.deepEqual(run("A01", "hidden-resolution", { rows: [a, b, basis], resolutions: [{ ...decision, visible: false }] }, task), open);
}
