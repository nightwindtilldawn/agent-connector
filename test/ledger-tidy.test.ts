// The ledger's upkeep (src/db.ts tidyLedger): old file-change records go, everything else stays, and the write-ahead log is emptied.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, tidyLedger, TURN_CHANGES_KEEP_MS } from "../src/db.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-tidy-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("drops file changes older than 30 days, keeps newer ones, sessions and tokens, and empties the log", () => {
  const file = join(root, "ledger.db");
  const db = openDb(file);
  const now = Date.UTC(2026, 10, 30);
  const day = 24 * 60 * 60 * 1000;
  const add = db.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES (?, ?, ?, 'complete', ?)");
  const big = JSON.stringify([{ path: "a.ts", patch: "x".repeat(20_000) }]);
  for (let n = 0; n < 50; n++) add.run("claude:old", now - 40 * day, now - 40 * day + 1000, big);
  add.run("claude:edge", now - TURN_CHANGES_KEEP_MS - 1, now - TURN_CHANGES_KEEP_MS + 1, "[]"); // ended inside the window: kept
  add.run("claude:new", now - 2 * day, now - 2 * day + 1000, "[]");
  db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES ('claude:old', 'claude', 'old', ?)").run(now - 40 * day);
  db.prepare(
    "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES ('e1', 'claude:old', 'claude', 'm', ?, 10, 5, 0, 0, 0)",
  ).run(now - 40 * day);
  assert.ok(statSync(`${file}-wal`).size > 500_000, "the writes sit in the log");

  const { removed, logPages } = tidyLedger(db, now);
  assert.equal(removed, 50);
  assert.equal(logPages, 0);
  assert.equal(statSync(`${file}-wal`).size, 0, "the log is emptied");
  assert.deepEqual(
    (db.prepare("SELECT session FROM turn_changes ORDER BY session").all() as any[]).map((r) => r.session),
    ["claude:edge", "claude:new"],
  );
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any).n, 1, "the session stays");
  assert.equal((db.prepare("SELECT SUM(input + output) AS t FROM events").get() as any).t, 15, "its tokens stay");
  // Nothing left to drop: a second run changes nothing.
  assert.equal(tidyLedger(db, now).removed, 0);
  db.close();
});

test("between tidies, the log stays near 1 MB however much is written", () => {
  const file = join(root, "busy.db");
  const db = openDb(file);
  const add = db.prepare("INSERT INTO turn_changes (session, turn_at, end_at, status, files) VALUES ('claude:s', 0, 0, 'complete', ?)");
  const row = "x".repeat(3000);
  let largest = 0;
  // Keep the first and final bursts at the original sync setting. During the middle bursts
  // sync at checkpoints. All 1,800 writes still commit individually to the real on-disk WAL.
  const original = db.prepare("PRAGMA synchronous").get()!.synchronous;
  for (let burst = 0; burst < 6; burst++) {
    if (burst === 1) db.exec("PRAGMA synchronous = NORMAL");
    if (burst === 5) db.exec(`PRAGMA synchronous = ${original}`);
    for (let n = 0; n < 300; n++) add.run(row); // about 1 MB each burst, 6 MB in all
    largest = Math.max(largest, statSync(`${file}-wal`).size);
  }
  assert.equal(db.prepare("PRAGMA synchronous").get()!.synchronous, original);
  assert.equal(db.prepare("SELECT count(*) AS n FROM turn_changes").get()?.n, 1800);
  assert.ok(largest > 0);
  assert.ok(largest <= 1.1 * 1024 * 1024, `the log reached ${largest} bytes`);
  db.close();
});
