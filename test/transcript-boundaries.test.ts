import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { claude } from "../src/agents/claude.ts";
import { deepseek } from "../src/agents/deepseek.ts";
import type { TurnMark } from "../src/agents/types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";

const call = (turn: number, outputTokens: number) => ({ turn, step: 1, usage: { inputTokens: 1, outputTokens } });
const lines = (marker: number) =>
  [
    { type: "session", version: 4, id: "fork", createdAt: 1100, isSeeded: true },
    { type: "turn/start", seq: 1, time: 1010, data: { turn: 1 } },
    { type: "session/title", seq: 2, time: 1020, data: { title: "Parent" } },
    { type: "assistant/message", seq: 3, time: 1030, data: call(1, 50) },
    { type: "session/end-seed", seq: 4, time: marker, data: { inherited: true } },
    { type: "turn/start", seq: 5, time: 1200, data: { turn: 2 } },
    { type: "user/message", seq: 6, time: 1210, data: { content: "Fork", source: { kind: "user" } } },
    { type: "assistant/message", seq: 7, time: 1220, data: call(2, 7) },
  ].map((row) => JSON.stringify(row) + "\n");

for (const mode of ["whole", "split", "reopen", "legacy", "compressed"]) {
  test(`fork usage, title and turn agree across reads and archive replay (${mode})`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ac-fork-"));
    const ledger = join(dir, "ledger.db");
    let db = openDb(ledger);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const plain = join(dir, "session.v4.jsonl");
    const archive = plain + ".zstd";
    let file = mode === "compressed" ? archive : plain;
    const turns: number[] = [];
    const read = () => {
      const engine = new Engine(db, [{ ...deepseek, discover: () => [file] }]);
      engine.on("turn", (mark) => turns.push(mark.turn));
      engine.discover();
      engine.poll();
    };
    const rows = lines(mode === "reopen" || mode === "compressed" ? 1050 : 1100);
    for (const [index, part] of (mode === "whole" ? [rows.join("")] : rows).entries()) {
      appendFileSync(file, file === archive ? zstdCompressSync(Buffer.from(part)) : part);
      read();
      if (index === 0 && mode === "legacy") db.exec("UPDATE files SET state = json_set(state, '$.seed', NULL, '$.turnsFrom', 'not reached')");
      if (mode === "reopen" || mode === "legacy") {
        db.close();
        db = openDb(ledger);
      }
    }
    const assertFork = () => {
      const usage = db.prepare("SELECT COUNT(*) AS calls, SUM(output) AS total FROM events WHERE session='deepseek:fork'").get();
      assert.deepEqual([usage?.calls, usage?.total], [1, 7]);
      assert.equal(db.prepare("SELECT title FROM sessions WHERE key='deepseek:fork'").get()?.title, "Fork");
    };
    assert.deepEqual(turns, [2]);
    assertFork();
    if (file === plain) {
      file = archive;
      writeFileSync(file, zstdCompressSync(Buffer.from(rows.join(""))));
      read();
      assertFork();
      assert.deepEqual(turns, [2, 2]);
    }
  });
}

test("older null fork offsets without a turn marker use creation time. A numeric seed length is authoritative", () => {
  for (const state of [
    { id: "fork", seed: null, createdAt: 1100 },
    { id: "fork", seed: 5, createdAt: 0 },
  ]) {
    const tokens: number[] = [];
    const rows = lines(1100).map((row) => JSON.parse(row));
    // With the marker missing, a legacy reader may have already passed it.
    for (const v of [rows[3], rows[7]]) {
      deepseek.parseLine(v, { state, path: "fixture", offset: v.seq }, { session: () => {}, event: (e) => tokens.push(e.output) });
    }
    assert.deepEqual(tokens, [7]);
  }
});

test("sourced Claude interruption quotes remain prompts in turn marks, history and run plans", () => {
  const text = "[Request interrupted by user] is what the log showed, what does it mean?";
  const row = { type: "user", sessionId: "s", message: { role: "user", content: [{ type: "text", text }] } };
  for (const source of [{ promptSource: "typed" }, { origin: { kind: "human" } }, { origin: { kind: "plugin" } }, { origin: { kind: "peer" }, isMeta: true }]) {
    const v = { ...row, ...source };
    const turns: TurnMark[] = [];
    claude.parseLine(v, { path: "fixture", state: {}, offset: 1 }, { session: () => {}, event: () => {}, turn: (mark) => turns.push(mark) });
    assert.equal(turns[0].phase, "start");
    assert.equal(claude.items!(v, 1)[0].text, text);
    const { plan, read } = claude.planReader!("s");
    read(v, 1);
    assert.equal(plan.run?.objective, text);
    assert.equal(plan.run?.state, "running");
    const stop = { ...row, interruptedMessageId: "mid" };
    read(stop, 2);
    assert.equal(plan.run?.state, "interrupted");
    assert.equal(claude.items!(stop, 2)[0].text, "(interrupted)");
  }
});
