// Whether another session was at work beside a turn (src/team-beside.ts), by the turn records and the model calls alone:
// what the change assessment and the looks at a folder ask. The engine as a whole is in test/team-baselines.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { type BesideKnows, type BesideWhen, othersBeside, workedBeside } from "../src/team-beside.ts";

const MIN = 60_000;
const HERE = "C:\\work\\here";
const AWAY = "C:\\work\\away";
/** The worker's turn lasts from minute 100 to minute 110. */
const [FROM, TO] = [100 * MIN, 110 * MIN];

function world() {
  const db = openDb(":memory:");
  const session = (key: string, cwd: string | null, updated: number | null = null) =>
    db.prepare("INSERT INTO sessions(key, agent, session_id, cwd, updated_at) VALUES (?, 'claude', ?, ?, ?)").run(key, key.split(":")[1], cwd, updated);
  const turn = (key: string, from: number, to: number | null, by: string | null, folder: string | null, idle: number | null = null) =>
    Number(
      db
        .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, folder, idle_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(key, from, to, to === null ? null : "unknown", by, folder, idle).lastInsertRowid,
    );
  const call = (key: string, at: number) =>
    db
      .prepare(
        "INSERT INTO events(key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, 'claude', 'm', ?, 1, 1, 0, 0, 0)",
      )
      .run(`${key}:${at}`, key, at);
  session("claude:worker", HERE);
  const its = turn("claude:worker", FROM, TO, "log", HERE);
  return { db, session, turn, call, its };
}

test("a turn is work until the end its log tells; one that no log ended is work for half an hour after its last sign of life, open or closed since", () => {
  type Case = [name: string, there: boolean, from: number, to: number | null, by: string | null, more?: { idle?: number; call?: number; updated?: number }];
  const cases: Case[] = [
    ["ended by its log right as this one began", false, 0, FROM, "log"],
    ["ended by its log in it", true, 0, FROM + 1, "log"],
    ["quiet for hours, and ended by its log after it", true, 0, 500 * MIN, "log"],
    ["began right as this one ended", false, TO, null, null],
    ["began right before its end", true, TO - 1, null, null],
    ["open, with nothing of it for half an hour before", false, 70 * MIN, null, null],
    ["open, with its last sign less than half an hour before", true, 70 * MIN + 1, null, null],
    ["open, with a model call less than half an hour before", true, 0, null, null, { call: 80 * MIN }],
    ["open, and its log went on later", true, 0, null, null, { updated: 200 * MIN }],
    ["open, and found idle before it", false, 90 * MIN, null, null, { idle: 95 * MIN }],
    ["open, and found idle in it", true, 0, null, null, { idle: 105 * MIN }],
    ["closed by the session's next turn, hours after its last sign", false, 0, 500 * MIN, "next-start"],
    ["closed by the session's next turn, a sign less than half an hour before", true, 0, 500 * MIN, "next-start", { call: 80 * MIN }],
    ["closed because its process was gone, hours after its last sign", false, 0, 500 * MIN, "evidence"],
    ["closed because its process was gone, before this one began", false, 90 * MIN, 95 * MIN, "evidence"],
  ];
  for (const [name, there, from, to, by, more = {}] of cases)
    for (const when of ["end", "decision", "later"] as const) {
      const w = world();
      w.session("claude:other", HERE, more.updated ?? null);
      w.turn("claude:other", from, to, by, HERE, more.idle ?? null);
      if (more.call) w.call("claude:other", more.call);
      assert.equal(othersBeside(w.db, w.its, {}, when).folder, there, `${name}, asked as of ${when}`);
      w.db.close();
    }
});

test("where a turn began counts, and where its session is by now only as long as that says where it was then; one of which no folder is known counts as being there", () => {
  const by: BesideKnows = { foldersOf: () => [HERE] };
  const cases: Array<[folder: string | null, to: number | null, there: Record<BesideWhen, boolean>]> = [
    [HERE.toUpperCase().replaceAll("\\", "/"), 105 * MIN, { end: true, decision: true, later: true }],
    // It went to the worker's folder since: during the turn, as far as anyone can tell while its own goes on.
    [AWAY, 105 * MIN, { end: true, decision: false, later: false }],
    [AWAY, null, { end: true, decision: true, later: false }],
    [null, 105 * MIN, { end: true, decision: true, later: true }],
  ];
  for (const [folder, to, there] of cases)
    for (const when of ["end", "decision", "later"] as const) {
      const w = world();
      w.session("claude:other", HERE);
      w.turn("claude:other", 95 * MIN, to, to === null ? null : "log", folder);
      assert.equal(othersBeside(w.db, w.its, by, when).folder, there[when], `${folder}, ${to === null ? "open" : "ended"}, asked as of ${when}`);
      w.db.close();
    }
  // Nor is it known that the two were apart where the turn's own folder isn't.
  const w = world();
  const its = w.turn("claude:late", 300 * MIN, 310 * MIN, "log", null);
  w.turn("claude:other", 295 * MIN, 305 * MIN, "log", AWAY);
  assert.equal(othersBeside(w.db, its).folder, true);
  w.db.close();
});

test("a model call during the turn is work too, where no record holds it: in the folder its log named last, or anywhere when it named none", () => {
  for (const [cwd, folders] of [
    [HERE, [HERE]],
    [AWAY, [AWAY]],
    [null, null],
  ] as const) {
    const w = world();
    w.session("claude:other", cwd);
    for (const at of [FROM - 1, TO + 1]) w.call("claude:other", at);
    assert.deepEqual(workedBeside(w.db, w.its), []);
    w.call("claude:other", 105 * MIN);
    assert.deepEqual(workedBeside(w.db, w.its), [{ session: "claude:other", folders }]);
    // After a completion only a turn's own record says where it was.
    assert.deepEqual(workedBeside(w.db, w.its, {}, "later"), []);
    // The last line of a turn that ended a moment before this one began: where that turn was.
    w.turn("claude:other", 90 * MIN, FROM - 1_000, "log", AWAY);
    w.db.prepare("UPDATE events SET at = ? WHERE at = ?").run(FROM, 105 * MIN);
    assert.deepEqual(workedBeside(w.db, w.its), [{ session: "claude:other", folders: [AWAY] }]);
    w.db.close();
  }
});

test("who may have changed a file: a session in the same folder anything, one elsewhere what its checkout shares with the turn's", () => {
  const w = world();
  w.turn("claude:other", 95 * MIN, 105 * MIN, "log", AWAY);
  const said = (reaches: BesideKnows["reaches"]) => {
    const others = othersBeside(w.db, w.its, { reaches });
    return [others.folder, others.may("web/page.ts"), others.may("api/route.ts")];
  };
  assert.deepEqual(said(undefined), [false, false, false]);
  assert.deepEqual(
    said(() => () => false),
    [false, false, false],
  );
  assert.deepEqual(
    said(() => () => true),
    [false, true, true],
    "in the same checkout",
  );
  assert.deepEqual(
    said(() => (path) => path?.startsWith("web/") === true),
    [false, true, false],
    "in a checkout inside it",
  );
  // What a look noted when the turn ended stands, whatever the records say by now.
  w.db.prepare("INSERT INTO team_turn_checks(turn, state, alone) VALUES (?, 'none', 0)").run(w.its);
  assert.deepEqual(said(undefined), [false, true, true]);
  w.db.close();
});
