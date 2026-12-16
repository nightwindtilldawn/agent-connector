// Offline P1 only. One generated enrollment and unit, two overlapping fixture scopes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvidenceManifest } from "../shared-memory-p0/evidence.ts";
import { assemble } from "../shared-memory-p0/packet.ts";
import { corpus, request, row, task } from "./projection.ts";

type Kind = keyof EvidenceManifest;
type Membership = (kind: Kind, item: string) => readonly string[];
type Path = "full" | "indexed";

const binding = [request.unit, request.enrollment];
const full = `
  SELECT kind, payload, EXISTS (
    SELECT 1 FROM fixture_grant g JOIN membership m USING(scope)
    WHERE g.unit=? AND g.enrollment=? AND m.kind=l.kind AND m.item=l.item
  ) AS visible FROM ledger l ORDER BY position DESC`;

// Deduplicate by ledger position before fetching bodies. Distinct equal-body revisions must survive.
const indexed = `
  SELECT kind, payload, 1 AS visible FROM ledger WHERE position IN (
    SELECT l.position FROM fixture_grant g
    JOIN membership m USING(scope)
    JOIN ledger l ON l.kind=m.kind AND l.item=m.item
    WHERE g.unit=? AND g.enrollment=?
  ) ORDER BY position DESC`;

function seed(db: DatabaseSync, fixture: EvidenceManifest, scopes: Membership, byItem: boolean) {
  db.exec(`PRAGMA journal_mode=WAL;
    BEGIN;
    CREATE TABLE fixture_grant(unit TEXT, enrollment TEXT, scope TEXT, PRIMARY KEY(unit,enrollment,scope)) WITHOUT ROWID;
    CREATE TABLE generation(unit TEXT, enrollment TEXT, n INTEGER NOT NULL, PRIMARY KEY(unit,enrollment)) WITHOUT ROWID;
    CREATE TABLE membership(scope TEXT, kind TEXT, item TEXT, PRIMARY KEY(scope,kind,item)) WITHOUT ROWID;
    CREATE TABLE ledger(position INTEGER PRIMARY KEY, kind TEXT NOT NULL, item TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE accepted(generation INTEGER NOT NULL, proof TEXT NOT NULL);`);
  if (byItem) db.exec("CREATE INDEX by_item ON ledger(kind,item)");
  db.prepare("INSERT INTO generation VALUES (?,?,1)").run(...binding);
  const grant = db.prepare("INSERT INTO fixture_grant VALUES (?,?,?)");
  for (const scope of ["a", "b"]) grant.run(...binding, scope);
  const insert = db.prepare("INSERT INTO ledger(kind,item,payload) VALUES (?,?,?)");
  const classify = db.prepare("INSERT OR IGNORE INTO membership VALUES (?,?,?)");
  for (const kind of ["rows", "links", "checks", "resolutions"] as const) {
    for (const { visible: _visible, ...data } of (fixture[kind] ?? []).toReversed()) {
      // Every correction shares its source's membership. Annotation IDs are local to their kind.
      const item = "source" in data ? data.source : data.id;
      insert.run(kind, item, JSON.stringify(data));
      for (const scope of scopes(kind, item)) classify.run(scope, kind, item);
    }
  }

  // One fixture grant. Track churn even if a writer restores the identical final state.
  for (const event of ["INSERT", "DELETE", "UPDATE"]) {
    const sides = event === "INSERT" ? ["NEW"] : event === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
    const subjects = sides.map((s) => `(unit=${s}.unit AND enrollment=${s}.enrollment)`).join(" OR ");
    const tags = sides.map((s) => `${s}.scope`).join(",");
    db.exec(`CREATE TRIGGER grant_${event} AFTER ${event} ON fixture_grant
        BEGIN UPDATE generation SET n=n+1 WHERE ${subjects}; END;
      CREATE TRIGGER member_${event} AFTER ${event} ON membership
        BEGIN UPDATE generation SET n=n+1 WHERE EXISTS (
          SELECT 1 FROM fixture_grant g WHERE g.unit=generation.unit AND g.enrollment=generation.enrollment AND g.scope IN (${tags})
        ); END;`);
  }
  db.exec("COMMIT");
}

function probe(db: DatabaseSync) {
  const grant = db.prepare("SELECT n FROM generation JOIN fixture_grant USING(unit,enrollment) WHERE unit=? AND enrollment=? LIMIT 1");
  const queries = { full: db.prepare(full), indexed: db.prepare(indexed) };
  const record = db.prepare("INSERT INTO accepted VALUES (?,?)");

  function read(path: Path, expected?: number) {
    const start = performance.now();
    const generation = grant.get(...binding)?.n;
    if (typeof generation !== "number") throw new Error("Fixture grant unavailable");
    if (expected !== undefined && generation !== expected) throw new Error("Fixture generation changed");
    const records = queries[path].all(...binding);
    const manifest: { [K in Kind]-?: NonNullable<EvidenceManifest[K]>[number][] } = { rows: [], links: [], resolutions: [], checks: [] };
    for (const { kind, payload, visible } of records) {
      manifest[kind as Kind].push({ ...JSON.parse(String(payload)), visible: visible === 1 });
    }
    const loadMs = performance.now() - start;
    return { result: assemble(manifest, task, request), generation, count: records.length, loadMs };
  }

  return function attempt(path: Path, between?: () => void) {
    const start = performance.now();
    try {
      db.exec("BEGIN");
      const first = read(path);
      db.exec("COMMIT");
      between?.();
      const recheck = performance.now();
      db.exec("BEGIN IMMEDIATE");
      const second = read(path, first.generation);
      if (first.result.proof !== second.result.proof || first.result.text !== second.result.text) throw new Error("Fixture decision changed");
      record.run(second.generation, second.result.proof);
      db.exec("COMMIT");
      const end = performance.now();
      return {
        result: second.result,
        records: [first.count, second.count],
        loadMs: first.loadMs + second.loadMs,
        recheckMs: end - recheck,
        totalMs: end - start,
      };
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  };
}

export function withScopeIndex<T>(
  fixture: EvidenceManifest,
  scopes: Membership,
  exercise: (attempt: ReturnType<typeof probe>, writer: DatabaseSync, plan: string[]) => T,
  byItem = true,
) {
  const dir = mkdtempSync(join(tmpdir(), "p1-scope-"));
  const file = join(dir, "fixture.db");
  try {
    const db = new DatabaseSync(file);
    try {
      seed(db, fixture, scopes, byItem);
      const plan = db
        .prepare("EXPLAIN QUERY PLAN " + indexed)
        .all(...binding)
        .map(({ detail }) => String(detail));
      const writer = new DatabaseSync(file);
      try {
        return exercise(probe(db), writer, plan);
      } finally {
        writer.close();
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function percentiles(times: number[]) {
  const sorted = times.toSorted((a, b) => a - b);
  return [0.5, 0.95].map((p) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2)));
}

function writeArm(writer: DatabaseSync) {
  const append = writer.prepare("INSERT INTO ledger(kind,item,payload) VALUES ('rows',?,?)");
  const move = writer.prepare("UPDATE membership SET scope=? WHERE scope=? AND kind='rows' AND item=?");
  const pages = () => Number(writer.prepare("PRAGMA page_count").get()?.page_count);
  const initialPages = pages();
  const timings: number[] = [];
  return {
    batch(n: number, changes: { source: string; payload: string }[]) {
      const [from, to] = n % 2 ? ["b", "a"] : ["a", "b"];
      const start = performance.now();
      writer.exec("BEGIN IMMEDIATE");
      try {
        for (const { source, payload } of changes) {
          append.run(source, payload);
          move.run(to, from, source);
        }
        writer.exec("COMMIT");
      } finally {
        if (writer.isTransaction) writer.exec("ROLLBACK");
      }
      if (n > 0) timings.push(performance.now() - start);
    },
    report() {
      const generation = Number(writer.prepare("SELECT n FROM generation").get()?.n);
      return { initialPages, finalPages: pages(), generation, batchMs: percentiles(timings) };
    },
  };
}

// Both arms keep the membership primary key, grant and triggers. Only the secondary ledger index varies.
export function measureWrites(samples: number) {
  const fixture = corpus(2001, 7998);
  const scopes: Membership = (_, item) => (item.startsWith("hidden") ? ["other"] : ["a"]);
  return withScopeIndex(fixture, scopes, (withIndex, indexedWriter) =>
    withScopeIndex(
      fixture,
      scopes,
      (withoutIndex, plainWriter) => {
        const plain = writeArm(plainWriter);
        const indexed = writeArm(indexedWriter);
        const rows = [...fixture.rows];
        for (let n = 0; n <= samples; n++) {
          const corrections = Array.from({ length: 100 }, (_, i) => {
            const source = i ? "f" + i : "old";
            const id = source + "-" + n;
            const predecessor = n ? source + "-" + (n - 1) : i ? source : "on";
            const current = i ? row(id, "Calendar " + n) : row(id, "Polling enabled.", "enabled");
            return { ...current, source, predecessor };
          });
          rows.unshift(...corrections.toReversed());
          const changes = corrections.map(({ visible: _visible, ...revision }) => ({ source: revision.source, payload: JSON.stringify(revision) }));
          for (const arm of n % 2 ? [indexed, plain] : [plain, indexed]) arm.batch(n, changes);
        }
        const summary = {
          samples,
          pageBytes: Number(plainWriter.prepare("PRAGMA page_size").get()?.page_size),
          plain: plain.report(),
          indexed: indexed.report(),
        };
        assert.equal(summary.plain.generation, 1 + 100 * (samples + 1));
        assert.equal(summary.indexed.generation, summary.plain.generation);
        const oracle = assemble({ rows }, task, request);
        const fullRead = withoutIndex("full");
        const indexedRead = withIndex("indexed");
        const visible = rows.filter((item) => item.visible).length;
        assert.deepEqual(fullRead.records, [rows.length, rows.length]);
        assert.deepEqual(indexedRead.records, [visible, visible]);
        assert.deepEqual(fullRead.result, oracle);
        assert.deepEqual(indexedRead.result, oracle);
        return { ...summary, conflict: oracle.packet.unresolved };
      },
      false,
    ),
  );
}

if (import.meta.main) {
  const samples = 30;
  for (const current of [10, 2001, 9000]) {
    const fixture = corpus(current, 10000 - current - 1);
    const oracle = assemble(fixture, task, request);
    // Every allowed item is in a. Half the fillers and both sides of the dispute are also in b.
    const scopes: Membership = (_, item) => (item.startsWith("hidden") ? ["other"] : /^f\d*[13579]$/.test(item) ? ["a"] : ["a", "b"]);
    withScopeIndex(fixture, scopes, (attempt, _, plan) => {
      if (current === 10) console.log(JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, plan }));
      const paths = ["full", "indexed"] as const;
      const timings = { full: [] as ReturnType<typeof attempt>[], indexed: [] as ReturnType<typeof attempt>[] };
      for (let i = -1; i < samples; i++) {
        for (const path of i % 2 ? paths : paths.toReversed()) {
          const run = attempt(path);
          assert.deepEqual(run.result, oracle);
          assert.deepEqual(run.records, Array(2).fill(path === "full" ? 10000 : current + 1));
          if (i >= 0) timings[path].push(run);
        }
      }
      for (const path of paths) {
        const stats = (key: "loadMs" | "recheckMs" | "totalMs") => {
          return percentiles(timings[path].map((r) => r[key]));
        };
        console.log(
          JSON.stringify({
            current,
            samples,
            path,
            records: timings[path][0].records,
            loadMs: stats("loadMs"),
            recheckMs: stats("recheckMs"),
            totalMs: stats("totalMs"),
          }),
        );
      }
    });
  }
  console.log(JSON.stringify(measureWrites(samples)));
}
