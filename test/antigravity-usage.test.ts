// Antigravity's token usage: read from a conversation file shaped like the
// ones Antigravity 2.x writes (SQLite, with protobuf records), into the ledger.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { importAntigravityUsage, readResponse, stepTime } from "../src/agents/antigravity-usage.ts";

const root = mkdtempSync(join(tmpdir(), "ac-antigravity-usage-"));
after(() => rmSync(root, { recursive: true, force: true }));

// A minimal protobuf writer: varints and length-delimited fields.
const varint = (n: number) => {
  const out: number[] = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
};
const int = (field: number, n: number) => [...varint(field << 3), ...varint(n)];
const bytes = (field: number, body: number[] | string) => {
  const b = typeof body === "string" ? [...Buffer.from(body)] : body;
  return [...varint((field << 3) | 2), ...varint(b.length), ...b];
};
const response = (o: { input: number; output: number; thinking: number; cacheRead?: number; id: string; model: string; lastStep: number }) =>
  Uint8Array.from(
    bytes(1, [
      ...int(3, 1525),
      ...bytes(4, [
        ...int(1, 1525),
        ...int(2, o.input),
        ...int(3, o.output),
        ...(o.cacheRead ? int(5, o.cacheRead) : []),
        ...int(9, o.thinking),
        ...int(10, o.output - o.thinking),
        ...bytes(11, o.id),
      ]),
      ...bytes(19, o.model),
      ...bytes(20, [...bytes(1, "used_claude"), ...bytes(2, "false")]),
      ...bytes(20, [...bytes(1, "last_step_index"), ...bytes(2, String(o.lastStep))]),
    ]),
  );
const created = (seconds: number, nanos = 0) => Uint8Array.from(bytes(1, [...int(1, seconds), ...int(2, nanos)]));

function conversation(id: string) {
  const path = join(root, `${id}.db`);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, metadata blob)");
  db.exec("CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer)");
  const step = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
  step.run(0, 14, created(1_796_098_697));
  step.run(1, 15, created(1_796_098_698, 250_000_000));
  step.run(2, 132, created(1_796_098_701));
  step.run(3, 15, created(1_796_098_703));
  const gen = db.prepare("INSERT INTO gen_metadata VALUES (?, ?, 0)");
  gen.run(0, response({ input: 2188, output: 159, thinking: 116, cacheRead: 25464, id: "r1", model: "gemini-4-hydrogen", lastStep: 0 }));
  gen.run(1, response({ input: 27513, output: 39, thinking: 18, id: "r2", model: "gemini-4-hydrogen", lastStep: 2 }));
  gen.run(2, Uint8Array.from([0xff, 0xff])); // not a record: skipped
  db.close();
  return path;
}

test("a response record: usage, model and the step it follows; a broken one is null", () => {
  const r = readResponse(response({ input: 10, output: 7, thinking: 5, cacheRead: 3, id: "x", model: "m", lastStep: 4 }));
  assert.deepEqual(r, { responseId: "x", model: "m", lastStep: 4, input: 10, output: 7, thinking: 5, cacheRead: 3, cacheWrite: 0 });
  assert.equal(readResponse(Uint8Array.from([0x0a, 0x05, 0x01])), null);
  assert.equal(stepTime(created(1_796_098_698, 250_000_000)), 1_796_098_698_250);
  assert.equal(stepTime(null), null);
});

test("Antigravity usage goes into the ledger once, timed by the response's step", () => {
  conversation("conv-1");
  writeFileSync(join(root, "old.pb"), "encrypted"); // the older format: ignored
  const ledger = openDb(":memory:");
  const seen = new Map<string, string>();
  assert.equal(importAntigravityUsage(ledger, seen, root), 2);
  const rows = ledger.prepare("SELECT * FROM events ORDER BY at").all() as any[];
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      {
        key: "antigravity:conv-1:r1",
        session: "antigravity:conv-1",
        agent: "antigravity",
        model: "gemini-4-hydrogen",
        at: 1_796_098_698_250,
        input: 2188,
        output: 159,
        reasoning: 116,
        cache_read: 25464,
        cache_write: 0,
      },
      {
        key: "antigravity:conv-1:r2",
        session: "antigravity:conv-1",
        agent: "antigravity",
        model: "gemini-4-hydrogen",
        at: 1_796_098_703_000,
        input: 27513,
        output: 39,
        reasoning: 18,
        cache_read: 0,
        cache_write: 0,
      },
    ],
  );
  // Unchanged: not read again. Read again: the same rows, not doubled.
  assert.equal(importAntigravityUsage(ledger, seen, root), 0);
  assert.equal(importAntigravityUsage(ledger, new Map(), root), 2);
  assert.equal((ledger.prepare("SELECT COUNT(*) AS n FROM events").get() as any).n, 2);
  // No folder: nothing, no error.
  assert.equal(importAntigravityUsage(ledger, new Map(), join(root, "missing")), 0);
});
