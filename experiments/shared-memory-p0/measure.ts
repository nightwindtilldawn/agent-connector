// Optional offline benchmark. An in-memory staging table stands in for materialized,
// already authorized fixture rows. No enrollment, disk, provider or production DB.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { EvidenceRevision } from "./evidence.ts";
import { assemble, type PacketRequest } from "./packet.ts";
import { rehearse } from "./rehearsal.ts";

function percentile(samples: number[], fraction: number) {
  const sorted = samples.toSorted((a, b) => a - b);
  return Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(2));
}

export function measure(count: number, samples: number) {
  if (!Number.isInteger(samples) || samples <= 0 || !Number.isInteger(count) || count < 2) throw new Error("Expected at least two rows and one sample");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE fixture (position INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO fixture VALUES (?, ?)");
    const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
    const at = 1760000000000;
    for (let i = 0; i < count; i++) {
      const value = i === 0 ? "on" : i === count - 1 ? "off" : null;
      const body = value === "on" ? "Polling limit on." : value === "off" ? "Refresh limit off." : "Calendar " + i;
      const record: EvidenceRevision = {
        source: uuid(i),
        revision: uuid(i),
        observedAt: at - i,
        visible: true,
        body,
        digest: createHash("sha256").update(body).digest("hex"),
        claims: value ? [{ id: value, key: "limit", value, scope: { environment: "*", time: "*", versions: "*" }, required: [[0, body.length]] }] : [],
      };
      insert.run(i, JSON.stringify(record));
    }
    const read = db.prepare("SELECT record FROM fixture ORDER BY position");
    const request: PacketRequest = {
      unit: uuid(count),
      enrollment: uuid(count + 1),
      taskRevision: "fixture/1",
      delivery: "push",
      budget: 2048,
      selector: "fts5-bm25-v1",
      query: "polling",
    };
    function load() {
      const rows = read.all().map((r) => JSON.parse(String(r.record)) as EvidenceRevision);
      return assemble({ rows }, { at }, request);
    }
    const transaction: number[] = [],
      total: number[] = [];
    for (let i = -1; i < samples; i++) {
      const start = performance.now();
      const a = load();
      const check = performance.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const b = load();
        assert.equal(a.proof, b.proof);
        assert.deepEqual(b.packet.unresolved, [["off", "on"]]);
        assert.equal(b.seedCount, 1);
        assert.equal(b.packet.entries.length, 2);
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
      const end = performance.now();
      if (i >= 0) {
        total.push(end - start);
        transaction.push(end - check);
      }
    }
    const stats = (times: number[]) => ({ p50: percentile(times, 0.5), p95: percentile(times, 0.95) });
    return { count, samples, fullViewDoubleReadMs: stats(total), transactionRecheckMs: stats(transaction) };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const routes = (["tool", "push"] as const).map(rehearse);
  const timing = process.argv.includes("--timing") ? [measure(2001, 30), measure(10000, 30)] : [];
  console.log(JSON.stringify({ mode: "synthetic-no-model", node: process.version, routes, timing }, null, 2));
}
