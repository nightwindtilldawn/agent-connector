import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvidenceManifest } from "../experiments/shared-memory-p0/evidence.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { corpus, request, row, task, withProjection } from "../experiments/shared-memory-p1/projection.ts";

const paths = ["full", "indexed"] as const;
const scope = { environment: "*", versions: "*", time: "*" } as const;

test("P1 indexed projection preserves full P0 proof and text with history and a nonmatching opponent past 2,000", () => {
  const fixture = corpus(2001, 7998);
  const oracle = assemble(fixture, task, request);
  assert.equal(oracle.seedCount, 1);
  assert.deepEqual(oracle.packet.unresolved, [["off", "on"]]);
  assert.deepEqual(
    oracle.packet.entries.map((entry) => entry.revision),
    ["off", "on"],
  );
  withProjection(fixture, (attempt) => {
    for (const path of paths) {
      const run = attempt(path);
      assert.deepEqual(run.result, oracle);
      assert.deepEqual(run.records, path === "indexed" ? [2002, 2002] : [10000, 10000]);
    }
  });
});

test("P1 hidden revisions and decisions leave visible checks, links and history unchanged", () => {
  const left = { claim: "on", revision: "on" };
  const right = { claim: "same", revision: "same" };
  const link = { id: "link", left, right, visible: true, basis: ["on", "same"] };
  const decision = { ...link, id: "decision", winner: "on", scope };
  const base: EvidenceManifest = {
    rows: [row("on", "Polling enabled.", "enabled"), row("same", "Refresh enabled.", "enabled")],
    links: [link],
    checks: [{ id: "check", visible: true, basis: ["same"], target: left, scope, reviewer: "fixture", at: 1, method: "example", result: "supported" }],
  };
  const fixture = {
    ...base,
    rows: [{ ...row("hidden", "Polling hidden."), source: "on", predecessor: "on", visible: false }, ...base.rows],
    resolutions: [{ ...decision, visible: false }],
  };
  const oracle = assemble(base, task, request);
  assert.deepEqual(oracle.packet.unresolved, [["on", "same"]]);
  assert.deepEqual(oracle.packet.entries[0].assessment, [{ id: "on", verification: "supported" }]);
  assert.deepEqual(assemble(fixture, task, request), oracle);
  for (const path of paths) {
    withProjection(fixture, (attempt, writer) => {
      const run = attempt(path, () => writer.exec("DELETE FROM ledger WHERE scope='other'"));
      assert.deepEqual(run.result, oracle);
      assert.deepEqual(run.records, path === "indexed" ? [4, 4] : [6, 4]);
    });
  }
  const resolved = { ...base, resolutions: [decision] };
  withProjection(resolved, (attempt) => {
    const run = attempt("indexed");
    assert.deepEqual(run.result, assemble(resolved, task, request));
    assert.deepEqual(run.result.packet.unresolved, []);
  });
});

test("P1 fails closed on invalid visible history", () => {
  const fixture = corpus(2, 0);
  const fork = { ...row("fork", "Polling alternate."), source: "old", predecessor: "old" };
  withProjection({ rows: [fork, ...fixture.rows] }, (attempt, writer) => {
    for (const path of paths) assert.throws(() => attempt(path), /Invalid visible successor/);
    assert.equal(writer.prepare("SELECT * FROM accepted").get(), undefined);
  });
});

test("P1 a newly visible opponent cancels the earlier one-sided packet", () => {
  const enabled = row("on", "Polling enabled.", "enabled");
  const disabled = row("off", "Refresh disabled.", "disabled");
  const fixture = { rows: [enabled, { ...disabled, visible: false }] };
  const before = assemble(fixture, task, request);
  const after = assemble({ rows: [enabled, disabled] }, task, request);
  assert.equal(before.packet.entries.length, 1);
  assert.deepEqual(after.packet.unresolved, [["off", "on"]]);
  for (const path of paths) {
    withProjection(fixture, (attempt, writer) => {
      const reveal = writer.prepare("UPDATE ledger SET scope=? WHERE scope='other'");
      assert.throws(() => attempt(path, () => reveal.run(request.enrollment)), /Synthetic decision changed/);
      assert.equal(writer.prepare("SELECT * FROM accepted").get(), undefined);
      assert.deepEqual(attempt(path).result, after);
    });
  }
});

for (const path of paths) {
  test(`P1 ${path} rechecks revocation even when the evidence is identical`, () => {
    withProjection(corpus(2, 100), (attempt, writer) => {
      assert.throws(() => attempt(path, () => writer.exec("DELETE FROM fixture_grant")), /Synthetic scope revoked/);
      assert.throws(() => attempt(path), /Synthetic scope revoked/);
      assert.equal(writer.prepare("SELECT * FROM accepted").get(), undefined);
    });
  });

  test(`P1 ${path} rejects a visible change with identical bytes, then recomputes on retry`, () => {
    const fixture = corpus(2, 100);
    const unseen = row("extra", "Calendar.");
    const before = assemble(fixture, task, request);
    const after = assemble({ rows: [unseen, ...fixture.rows] }, task, request);
    assert.equal(before.text, after.text);
    assert.notEqual(before.proof, after.proof);
    withProjection(fixture, (attempt, writer) => {
      const add = writer.prepare("INSERT INTO ledger(scope,kind,payload) VALUES (?,'rows',?)");
      assert.throws(() => attempt(path, () => add.run(request.enrollment, JSON.stringify(unseen))), /Synthetic decision changed/);
      assert.equal(writer.prepare("SELECT * FROM accepted").get(), undefined);
      assert.deepEqual(attempt(path).result, after);
      assert.equal(writer.prepare("SELECT proof FROM accepted").get()?.proof, after.proof);
    });
  });

  test(`P1 ${path} respects concurrent WAL snapshots and refuses a contended recheck`, () => {
    withProjection(corpus(2, 100), (attempt, writer) => {
      const accepted = () => writer.prepare("SELECT count(*) AS n FROM accepted").get()?.n;
      writer.exec("BEGIN");
      assert.equal(accepted(), 0);
      attempt(path);
      assert.equal(accepted(), 0);
      writer.exec("COMMIT");
      assert.equal(accepted(), 1);
      assert.throws(() => attempt(path, () => writer.exec("BEGIN IMMEDIATE")), /database is locked/);
      writer.exec("ROLLBACK");
      assert.equal(accepted(), 1);
      attempt(path);
      assert.equal(accepted(), 2);
    });
  });
}
