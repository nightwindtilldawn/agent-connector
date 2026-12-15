import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  type Check,
  type Claim,
  type EvidenceManifest,
  type EvidenceRevision,
  type EvidenceTask,
  type Link,
  prepareEvidence,
  type Resolution,
  type Scope,
} from "../experiments/shared-memory-p0/evidence.ts";

const task: EvidenceTask = { environment: "LOCAL", version: 2, at: 100 };
const all: Scope = { environment: "*", versions: "*", time: "*" };
const local: Scope = { ...all, environment: "LOCAL" };
function row(id: string, value: string, scope: Scope = all, key = "weather.poll"): EvidenceRevision {
  const body = id + " " + key + " " + value;
  return {
    revision: id,
    source: id,
    visible: true,
    observedAt: 100,
    body,
    digest: createHash("sha256").update(body).digest("hex"),
    claims: [{ id, key, value, scope, required: [[0, [...body].length]] }],
  };
}
const endpoint = (id: string) => ({ revision: id, claim: id });
function link(left: string, right: string): Link {
  return { id: left + "-" + right, left: endpoint(left), right: endpoint(right), visible: true, basis: [left, right] };
}
const yes = row("a", "enabled", local);
const no = row("b", "disabled", local);
const unrelated = row("c", "keep", all, "weather.cache");
const dispute: [string, string][] = [["a", "b"]];
const check: Check = {
  id: "run-1",
  visible: true,
  basis: ["a"],
  target: endpoint("a"),
  scope: local,
  reviewer: "reviewer",
  method: "simulated",
  at: 80,
  result: "supported",
};
function evaluate(manifest: EvidenceManifest, revision = "a", at: EvidenceTask = task) {
  return prepareEvidence(manifest, at).group(revision);
}
function ids(manifest: EvidenceManifest, revision = "a", at: EvidenceTask = task) {
  return evaluate(manifest, revision, at).members.map((m) => m.row.revision);
}

test("P0 V01 V02 V05 — checks apply to exact revisions and conditions, never settle a conflict by voting", () => {
  const manifest = { rows: [yes], checks: [check] };
  const status = (checks: Check[]) => evaluate({ rows: [yes], checks }).members[0].claims[0].verification;
  assert.equal(status([check]), "supported");
  assert.equal(status([]), "unverified");
  assert.equal(status([{ ...check, target: { ...check.target, revision: "old" } }]), "unverified");
  assert.equal(status([{ ...check, scope: { ...local, versions: [0, 2] } }]), "recheck");
  assert.equal(status([{ ...check, at: 101 }]), "recheck");
  assert.equal(status([{ ...check, result: "refuted" }]), "refuted");
  assert.equal(status([check, { ...check, id: "run-2", result: "refuted" }]), "recheck");
  assert.deepEqual(evaluate({ ...manifest, rows: [no, yes] }).conflicts, dispute);
  assert.deepEqual(prepareEvidence({ rows: [] }, task).visible, []);
  const changed = { ...manifest, checks: [{ ...check, id: "run-3" }] };
  assert.deepEqual(evaluate(manifest), evaluate(changed));
  assert.notEqual(prepareEvidence(manifest, task).proof, prepareEvidence(changed, task).proof);
});

test("P0 V03 V04 — applicability is task-local and time and version intervals are half open", () => {
  const items = { rows: [yes, no, unrelated] };
  assert.deepEqual(ids(items), ["a", "b"]);
  assert.deepEqual(evaluate(items).conflicts, dispute);
  assert.deepEqual(ids(items, "c"), ["c"]);
  for (const scope of [
    { ...all, environment: "HOSTED" },
    { ...local, versions: [0, 2] as const },
    { ...local, time: [0, 100] as const },
  ]) {
    const split = { rows: [yes, row("b", "disabled", scope)] };
    assert.deepEqual(ids(split), ["a"]);
    assert.deepEqual(evaluate(split).conflicts, []);
    assert.equal(evaluate(split, "b").state, "inapplicable");
  }
  const old = row("a", "enabled", { ...local, time: [1, 100] });
  const fresh = row("b", "disabled", { ...local, time: [100, 200] });
  const timed = prepareEvidence({ rows: [old, fresh] }, task);
  assert.equal(timed.group("a").state, "inapplicable");
  for (const at of [99, 100, 101]) {
    const active = at < 100 ? "a" : "b";
    assert.deepEqual(ids({ rows: [old, fresh] }, active, { ...task, at }), [active]);
  }
});

test("P0 V05 — unknown opposing preconditions block the entire affected component in either direction", () => {
  for (const scope of [{}, { ...local, dependency: "changed" }, { ...local, versions: undefined }]) {
    const manifest = { rows: [yes, row("b", "disabled", scope), unrelated] };
    for (const id of ["a", "b"]) assert.deepEqual(evaluate(manifest, id), { state: "unknown", members: [], conflicts: [] });
    assert.deepEqual(ids(manifest, "c"), ["c"]);
  }
  assert.equal(evaluate({ rows: [yes] }, "a", { at: task.at }).state, "unknown");
  assert.equal(evaluate({ rows: [row("a", "enabled", all)] }, "a", { at: task.at }).state, "ready");
});

test("P0 V06 — a correction excludes only its predecessor and never redirects old links or checks", () => {
  const updated = { ...row("x", "revised"), source: yes.source, predecessor: yes.revision };
  const manifest = { rows: [updated, no, unrelated, yes], checks: [check], links: [link("a", "c")] };
  const projected = prepareEvidence(manifest, task);
  assert.deepEqual(
    projected.visible.map((r) => r.revision),
    ["x", "b", "c"],
  );
  assert.equal(projected.group("a").state, "inapplicable");
  assert.deepEqual(projected.group("x").conflicts, [["b", "x"]]);
  assert.deepEqual(projected.group("x").members[1].claims, [{ id: "x", verification: "unverified" }]);
  assert.deepEqual(ids({ ...manifest, rows: [updated, unrelated, yes] }, "x"), ["x"]);
  assert.throws(() => prepareEvidence({ rows: [{ ...updated, source: no.source }, yes] }, task), /successor/);
});

test("P0 V07 R02 — explicit disputes are undirected, cyclic and deduplicated, never transitive", () => {
  const rows = [unrelated, row("b", "check", all, "cache.status"), yes];
  const links = [link("a", "b"), link("b", "a"), link("b", "c")];
  const result = evaluate({ rows, links });
  assert.deepEqual(result.conflicts, [
    ["a", "b"],
    ["b", "c"],
  ]);
  assert.deepEqual(
    result.members.map((m) => m.row.revision),
    ["a", "b", "c"],
  );
  assert.deepEqual(evaluate({ rows: [...rows].reverse(), links: [...links].reverse() }, "c"), result);
  const cycle = evaluate({ rows, links: [...links, link("c", "a")] });
  assert.deepEqual(cycle.conflicts, [
    ["a", "b"],
    ["a", "c"],
    ["b", "c"],
  ]);
});

test("P0 V08 — a decision needs current support, matching scope and no competing decision", () => {
  const d: Resolution = { ...link("a", "b"), basis: ["c"], winner: "a", scope: { ...local, versions: [2, 3] } };
  const manifest = { rows: [yes, no, unrelated], resolutions: [d] };
  assert.deepEqual(ids(manifest, "b"), ["a"]);
  assert.deepEqual(evaluate(manifest).conflicts, []);
  assert.deepEqual(evaluate(manifest, "a", { ...task, version: 3 }).conflicts, dispute);
  assert.deepEqual(evaluate({ ...manifest, rows: [yes, no] }).conflicts, dispute);
  assert.deepEqual(evaluate({ ...manifest, resolutions: [d, { ...d, id: "other", winner: "b" }] }).conflicts, dispute);
  assert.deepEqual(evaluate({ ...manifest, links: [link("b", "c")] }).conflicts, [
    ["a", "b"],
    ["b", "c"],
  ]);
  const changed = { ...manifest, resolutions: [{ ...d, id: "replacement" }] };
  assert.deepEqual(ids(changed), ids(manifest));
  assert.notEqual(prepareEvidence(changed, task).proof, prepareEvidence(manifest, task).proof);
});

test("P0 V05 V08 — missing task parameters cannot hide an opposing verification or decision", () => {
  const rows = [row("a", "on"), row("b", "off")];
  for (const scope of [local, { ...all, versions: [1, 4] as const }]) {
    const manifest: EvidenceManifest = {
      rows,
      checks: [
        { ...check, scope: all },
        { ...check, id: "special", scope, result: "refuted" },
      ],
      resolutions: [
        { ...link("a", "b"), winner: "a", scope: all },
        { ...link("b", "a"), winner: "b", scope },
      ],
    };
    for (const context of [{ at: task.at }, task]) {
      const group = evaluate(manifest, "a", context);
      assert.deepEqual(group.conflicts, dispute);
      assert.equal(group.members[0].claims[0].verification, "recheck");
    }
    // With the exception demonstrably out of scope, the broad decision applies.
    const distinct = evaluate(manifest, "b", { ...task, version: 4, environment: "HOSTED" });
    assert.deepEqual(distinct.conflicts, []);
    assert.deepEqual(distinct.members[0].claims, [{ id: "a", verification: "supported" }]);
  }
});

test("P0 V09 R01 R02 — both links and keys reach beyond the candidate window, including unmatched text", () => {
  const filler = Array.from({ length: 1999 }, (_, i) => ({ ...row("f" + i, "calendar"), claims: undefined }));
  const linked = row("b", "alternate", all, "external.counter");
  assert.ok(!linked.body.includes("weather"));
  const view = prepareEvidence({ rows: [yes, ...filler, linked], links: [link("b", "a")] }, task);
  assert.deepEqual(view.group("f0").members[0].required, []);
  assert.deepEqual(view.group("f0").members[0].claims, []);
  assert.deepEqual(view.group("a").conflicts, dispute);
  for (const count of [1998, 1999]) {
    const projected = prepareEvidence({ rows: [yes, ...filler.slice(0, count), no] }, task);
    assert.equal(projected.visible[count + 1].revision, "b");
    assert.deepEqual(projected.group("a").conflicts, dispute);
  }
});

test("P0 P04 P05 — whole revisions are atomic for closure, invalid spans and interrupted lookups", () => {
  const attached: Claim = { id: "d", key: "weather.cache", value: "remove", required: [[0, 1]], scope: all };
  const a = { ...yes, claims: [...yes.claims!, attached] };
  const rows = [a, no, unrelated];
  assert.deepEqual(evaluate({ rows }).conflicts, [
    ["a", "b"],
    ["c", "d"],
  ]);
  assert.deepEqual(ids({ rows }, "c"), ["a", "b", "c"]);
  assert.equal(prepareEvidence({ rows }, task, 1).group("a").state, "incomplete");
  for (const required of [[], [[0, 0] as const], [[0, 200] as const]]) {
    const invalid = { ...a, claims: [...yes.claims!, { ...attached, required }] };
    assert.equal(evaluate({ rows: [invalid, no, unrelated] }, "b").state, "incomplete");
  }
  const mixed = { ...a, claims: [...yes.claims!, { ...attached, scope: { ...all, environment: "HOSTED" } }] };
  assert.equal(evaluate({ rows: [mixed, no, unrelated] }, "b").state, "unknown");
  assert.throws(() => prepareEvidence({ rows: [{ ...yes, digest: "wrong" }] }, task), /visible evidence/);
});

test("P0 A01 — visible projection precedes validation, hashing, bounds, link lookup and verification", () => {
  const rows = [yes, no, unrelated];
  const clean = prepareEvidence({ rows }, task, 2);
  const hidden = { ...row("d", "contrary"), visible: false, digest: "invalid" };
  const dirty = prepareEvidence(
    {
      rows: [hidden, ...rows, { ...hidden, revision: "a" }],
      links: [{ ...link("a", "c"), visible: false }, { ...link("a", "c"), basis: ["d"] }, link("a", "d")],
      checks: [
        { ...check, visible: false },
        { ...check, basis: ["d"] },
      ],
      resolutions: [{ ...link("a", "b"), scope: local, winner: "a", visible: false }],
    },
    task,
    2,
  );
  assert.deepEqual(dirty.visible, clean.visible);
  assert.equal(dirty.proof, clean.proof);
  for (const id of ["a", "b", "c"]) assert.deepEqual(dirty.group(id), clean.group(id));
  assert.equal(dirty.group("c").state, "ready");
});
