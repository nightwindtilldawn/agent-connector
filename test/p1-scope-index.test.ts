import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { EvidenceManifest } from "../experiments/shared-memory-p0/evidence.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { corpus, request, row, task } from "../experiments/shared-memory-p1/projection.ts";
import { measureWrites, withScopeIndex } from "../experiments/shared-memory-p1/scope-index.ts";

const paths = ["full", "indexed"] as const;
const overlap = () => ["a", "b"];
const accepted = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM accepted").get()?.n;

test("P1 scope union keeps ordered, distinct revisions with equal bodies and no grant for hidden rows", () => {
  const fixture = {
    rows: [
      row("z", "Polling"),
      { ...row("secret", "Polling"), visible: false },
      row("m", "Polling"),
      { ...row("absent", "Polling"), visible: false },
      row("a", "Polling"),
    ],
  };
  const tags = new Map([
    ["z", ["b"]],
    ["m", overlap()],
    ["a", ["a"]],
    ["secret", ["other"]],
  ]);
  const oracle = assemble(fixture, task, request);
  assert.equal(oracle.seedCount, 3);
  withScopeIndex(
    fixture,
    (_, id) => tags.get(id) ?? [],
    (attempt) => {
      for (const path of paths) {
        const run = attempt(path);
        assert.deepEqual(run.result, oracle);
        assert.deepEqual(run.records, path === "full" ? [5, 5] : [3, 3]);
      }
    },
  );
});

test("P1 scope index keeps correction history and a b-only opponent beyond the seed window", () => {
  const fixture = corpus(2001, 100);
  const oracle = assemble(fixture, task, request);
  assert.equal(oracle.seedCount, 1);
  assert.deepEqual(oracle.packet.unresolved, [["off", "on"]]);
  withScopeIndex(
    fixture,
    (_, id) => (id.startsWith("hidden") ? ["other"] : id === "off" ? ["b"] : id === "old" ? overlap() : ["a"]),
    (attempt) => {
      for (const path of paths) {
        const run = attempt(path);
        assert.deepEqual(run.result, oracle);
        assert.deepEqual(run.records, path === "full" ? [2102, 2102] : [2002, 2002]);
      }
    },
  );
  const fork = { ...row("fork", "Polling"), source: "old", predecessor: "old" };
  withScopeIndex({ rows: [fork, ...corpus(2, 0).rows] }, overlap, (attempt, writer) => {
    for (const path of paths) assert.throws(() => attempt(path), /Invalid visible successor/);
    assert.equal(accepted(writer), 0);
  });
});

for (const path of paths) {
  test(`P1 ${path} filters annotations separately and invalidates checks when their basis is corrected`, () => {
    const left = { claim: "on", revision: "on" };
    const right = { claim: "same", revision: "same" };
    const scope = { environment: "*", time: "*", versions: "*" } as const;
    const link = { id: "shared", left, right, basis: ["on", "same"], visible: true };
    const resolution = { ...link, scope, winner: "on" };
    const fixture: EvidenceManifest = {
      rows: [row("on", "Polling enabled.", "enabled"), row("same", "Refresh enabled.", "enabled"), row("basis", "Calendar")],
      links: [link],
      resolutions: [{ ...resolution, visible: false }],
      checks: [{ id: "shared", visible: true, basis: ["basis"], target: left, scope, reviewer: "fixture", at: 1, method: "example", result: "supported" }],
    };
    const oracle = assemble(fixture, task, request);
    assert.deepEqual(oracle.packet.unresolved, [["on", "same"]]);
    assert.deepEqual(oracle.packet.entries[0].assessment, [{ id: "on", verification: "supported" }]);
    withScopeIndex(
      fixture,
      (kind) => (kind === "resolutions" ? ["other"] : overlap()),
      (attempt, writer) => {
        assert.deepEqual(attempt(path).result, oracle);
        const correction = { ...row("new", "Calendar updated"), source: "basis", predecessor: "basis" };
        const insert = writer.prepare("INSERT INTO ledger(kind,item,payload) VALUES ('rows','basis',?)");
        assert.throws(() => attempt(path, () => insert.run(JSON.stringify(correction))), /decision changed/);
        assert.equal(accepted(writer), 1);
        const corrected = { ...fixture, rows: [correction, ...fixture.rows] };
        const result = attempt(path).result;
        assert.deepEqual(result, assemble(corrected, task, request));
        assert.deepEqual(result.packet.entries[0].assessment, [{ id: "on", verification: "unverified" }]);
        assert.throws(() => attempt(path, () => writer.exec("UPDATE membership SET scope='b' WHERE kind='resolutions'")), /generation changed/);
        assert.equal(accepted(writer), 2);
        const resolved = attempt(path).result;
        assert.deepEqual(resolved, assemble({ ...corrected, resolutions: [resolution] }, task, request));
        assert.deepEqual(resolved.packet.unresolved, []);
      },
    );
  });

  test(`P1 ${path} ignores hidden membership and history changes, then projects the entire source when exposed`, () => {
    const fixture = corpus(2, 0);
    const hidden = { rows: fixture.rows.map((r) => ({ ...r, visible: r.source !== "old" })) };
    withScopeIndex(
      hidden,
      (_, item) => (item === "old" ? ["other"] : overlap()),
      (attempt, writer) => {
        const correction = { ...row("next", "Polling active.", "enabled"), source: "old", predecessor: "on" };
        const run = attempt(path, () => {
          writer.prepare("INSERT INTO fixture_grant VALUES (?,?,'hidden')").run("other-unit", request.enrollment);
          writer.exec("UPDATE membership SET scope='hidden' WHERE scope='other'");
          writer.prepare("INSERT INTO ledger(kind,item,payload) VALUES ('rows','old',?)").run(JSON.stringify(correction));
        });
        assert.deepEqual(run.result, assemble(hidden, task, request));
        assert.deepEqual(run.records, path === "full" ? [3, 4] : [1, 1]);
        assert.throws(() => attempt(path, () => writer.exec("UPDATE membership SET scope='a' WHERE scope='hidden'")), /generation changed/);
        assert.equal(accepted(writer), 1);
        const visible = attempt(path);
        assert.deepEqual(visible.result, assemble({ rows: [correction, ...fixture.rows] }, task, request));
        assert.deepEqual(visible.result.packet.unresolved, [["next", "off"]]);
        assert.deepEqual(visible.records, [4, 4]);
      },
    );
  });

  test(`P1 ${path} refuses a changed grant or membership generation even with an identical union`, () => {
    const fixture = corpus(2, 0);
    const oracle = assemble(fixture, task, request);
    withScopeIndex(fixture, overlap, (attempt, writer) => {
      const restore = writer.prepare("INSERT INTO fixture_grant VALUES (?,?,'a'),(?,?,'b')");
      assert.throws(
        () =>
          attempt(path, () => {
            writer.exec("DELETE FROM fixture_grant");
            restore.run(request.unit, request.enrollment, request.unit, request.enrollment);
          }),
        /generation changed/,
      );
      assert.throws(() => attempt(path, () => writer.exec("DELETE FROM membership WHERE scope='a'")), /generation changed/);
      assert.throws(() => attempt(path, () => writer.exec("DELETE FROM fixture_grant WHERE scope='a'")), /generation changed/);
      assert.equal(accepted(writer), 0);
      assert.deepEqual(attempt(path).result, oracle);
      assert.throws(() => attempt(path, () => writer.exec("UPDATE fixture_grant SET enrollment='other'")), /grant unavailable/);
      assert.throws(() => attempt(path), /grant unavailable/);
      assert.equal(accepted(writer), 1);
    });
  });

  test(`P1 ${path} rechecks unquoted changes, rolls back contention and refuses revocation`, () => {
    const fixture = corpus(4, 0);
    const changed = { rows: fixture.rows.map((r) => (r.source === "f0" ? row("f0", "Unquoted.") : r)) };
    const oracle = assemble(changed, task, request);
    assert.equal(assemble(fixture, task, request).text, oracle.text);
    withScopeIndex(fixture, overlap, (attempt, writer) => {
      const update = writer.prepare("UPDATE ledger SET payload=? WHERE item='f0'");
      assert.throws(() => attempt(path, () => update.run(JSON.stringify(row("f0", "Unquoted.")))), /decision changed/);
      assert.throws(() => attempt(path, () => writer.exec("BEGIN IMMEDIATE")), /database is locked/);
      writer.exec("ROLLBACK");
      assert.equal(accepted(writer), 0);
      assert.deepEqual(attempt(path).result, oracle);
      assert.throws(() => attempt(path, () => writer.exec("DELETE FROM fixture_grant")), /grant unavailable/);
      assert.equal(accepted(writer), 1);
    });
  });
}

test("P1 write comparison preserves revision counts, final decision and grant generation across schemas", () => {
  const { plain, indexed, conflict } = measureWrites(2);
  assert.deepEqual(conflict, [["off", "old-2"]]);
  assert.equal(plain.generation, 301);
  assert.equal(indexed.generation, plain.generation);
  assert.ok(indexed.initialPages > plain.initialPages);
  assert.ok(indexed.finalPages > plain.finalPages);
});
