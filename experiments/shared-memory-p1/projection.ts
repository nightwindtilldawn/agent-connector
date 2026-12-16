/** Offline P1 probe. Only opens its own disposable SQLite fixture. No product grant, meter or delivery. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvidenceManifest, EvidenceRevision, Link, Resolution, Check } from "../shared-memory-p0/evidence.ts";
import { assemble, type PacketRequest } from "../shared-memory-p0/packet.ts";

type Path = "full" | "indexed";
export const task = { at: 100 };
export const request: PacketRequest = {
  unit: "00000000-0000-4000-8000-000000000001",
  enrollment: "00000000-0000-4000-8000-000000000002",
  taskRevision: "fixture/1",
  query: "polling",
  delivery: "push",
  selector: "fts5-bm25-v1",
  budget: 2048,
};

function probe(db: DatabaseSync) {
  const grant = db.prepare("SELECT 1 FROM fixture_grant WHERE unit=? AND scope=?");
  const full = db.prepare("SELECT scope,kind,payload FROM ledger ORDER BY position DESC");
  const indexed = db.prepare("SELECT scope,kind,payload FROM ledger INDEXED BY by_scope WHERE scope=? ORDER BY position DESC");
  const record = db.prepare("INSERT INTO accepted VALUES (?)");

  function read(path: Path) {
    const start = performance.now();
    if (!grant.get(request.unit, request.enrollment)) throw new Error("Synthetic scope revoked");
    const records = path === "full" ? full.all() : indexed.all(request.enrollment);
    const manifest: { rows: EvidenceRevision[]; links: Link[]; resolutions: Resolution[]; checks: Check[] } = {
      rows: [], links: [], resolutions: [], checks: [],
    };
    // Preserve all visible history for P0's chain validation, and all annotations for its proof.
    for (const { scope, kind, payload } of records) {
      manifest[kind as keyof EvidenceManifest].push({ ...JSON.parse(String(payload)), visible: scope === request.enrollment });
    }
    const loaded = performance.now();
    const result = assemble(manifest, task, request);
    return { result, count: records.length, loadMs: loaded - start, assembleMs: performance.now() - loaded };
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
      const second = read(path);
      if (first.result.proof !== second.result.proof || first.result.text !== second.result.text) throw new Error("Synthetic decision changed");
      record.run(second.result.proof);
      db.exec("COMMIT");
      const end = performance.now();
      return {
        result: second.result,
        records: [first.count, second.count],
        loadMs: first.loadMs + second.loadMs,
        assembleMs: first.assembleMs + second.assembleMs,
        recheckMs: end - recheck,
        totalMs: end - start,
      };
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  };
}

export function withProjection(manifest: EvidenceManifest, exercise: (attempt: ReturnType<typeof probe>, writer: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), "p1-projection-"));
  const file = join(dir, "fixture.db");
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE fixture_grant(unit TEXT PRIMARY KEY, scope TEXT NOT NULL);
        CREATE TABLE ledger(position INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX by_scope ON ledger(scope,position);
        CREATE TABLE accepted(proof TEXT NOT NULL);
        BEGIN;`);
      db.prepare("INSERT INTO fixture_grant VALUES (?,?)").run(request.unit, request.enrollment);
      const insert = db.prepare("INSERT INTO ledger(scope,kind,payload) VALUES (?,?,?)");
      for (const kind of ["rows", "links", "resolutions", "checks"] as const) {
        for (const { visible, ...data } of (manifest[kind] ?? []).toReversed()) {
          insert.run(visible ? request.enrollment : "other", kind, JSON.stringify(data));
        }
      }
      db.exec("COMMIT");
      const writer = new DatabaseSync(file);
      try {
        exercise(probe(db), writer);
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

export function row(id: string, body: string, value?: string): EvidenceRevision {
  const revision: EvidenceRevision = {
    source: id, revision: id, body, observedAt: task.at, visible: true, digest: createHash("sha256").update(body).digest("hex"),
  };
  if (value) {
    revision.claims = [{ id, key: "limit", value, scope: { environment: "*", versions: "*", time: "*" }, required: [[0, [...body].length]] }];
  }
  return revision;
}

export function corpus(current: number, hidden: number): EvidenceManifest {
  const on = row("on", "Polling enabled.", "enabled");
  const off = row("off", "Refresh disabled.", "disabled");
  const old = row("old", "Polling superseded.");
  return {
    rows: [
      ...Array.from({ length: hidden }, (_, i) => ({ ...row("hidden" + i, "Polling hidden."), visible: false })),
      { ...on, source: old.source, predecessor: old.revision },
      ...Array.from({ length: current - 2 }, (_, i) => row("f" + i, "Calendar " + i)),
      old,
      off,
    ],
  };
}

if (import.meta.main) {
  const samples = 30;
  for (const current of [10, 2001]) {
    const fixture = corpus(current, 10000 - current - 1);
    const oracle = assemble(fixture, task, request);
    withProjection(fixture, (attempt) => {
      const paths = ["full", "indexed"] as const;
      const timings = { full: [] as ReturnType<typeof attempt>[], indexed: [] as ReturnType<typeof attempt>[] };
      for (let i = -1; i < samples; i++) {
        for (const path of i % 2 ? paths : paths.toReversed()) {
          const sample = attempt(path);
          assert.deepEqual(sample.result, oracle);
          if (i >= 0) timings[path].push(sample);
        }
      }
      for (const path of paths) {
        const runs = timings[path];
        const stats = (key: "loadMs" | "assembleMs" | "recheckMs" | "totalMs") => {
          const values = runs.map((r) => r[key]).sort((a, b) => a - b);
          const percentile = (p: number) => Number(values[Math.ceil(p * samples) - 1].toFixed(2));
          return { p50: percentile(0.5), p95: percentile(0.95) };
        };
        console.log(JSON.stringify({
          node: process.version, current, samples, path, records: runs[0].records,
          loadMs: stats("loadMs"), assembleMs: stats("assembleMs"), recheckMs: stats("recheckMs"), totalMs: stats("totalMs"),
        }));
      }
    });
  }
}
