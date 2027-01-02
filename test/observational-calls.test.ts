// What the calls that only report write, measured: every row of the ledger before and after a call, on the engine as
// src/compose.ts composes it, with a test agent's sessions. It is the evidence of docs/adr/0013-observational-calls.md,
// which nothing uses yet: each of these calls still needs the owner's card in a managed session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { engine, LEAD, OTHER, PLAN, REVIEWER, type Setup, WORKER, WORKER2, task } from "./team-engine.ts";

type Row = Record<string, unknown>;
interface Written {
  table: string;
  row: Row;
  /** The columns that changed. Undefined: the row is new, or is gone. */
  columns?: string[];
}

function rows(s: Setup) {
  const tables = s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  const found = new Map<string, Written>();
  for (const { name: table } of tables) {
    const keys = (s.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[]).filter((c) => c.pk).map((c) => c.name);
    const all = s.db.prepare(`SELECT ${keys.length ? "" : "rowid AS rowid_, "}* FROM "${table}"`).all() as Row[];
    for (const row of all) found.set(JSON.stringify([table, ...(keys.length ? keys : ["rowid_"]).map((k) => row[k])]), { table, row });
  }
  return found;
}

/** What is written while `does` runs. A call may send nothing. */
async function written(s: Setup, does: () => unknown): Promise<Written[]> {
  const before = rows(s);
  const sent = s.dispatched.length;
  await does();
  await s.workClaims.teamSettled();
  assert.equal(s.dispatched.length, sent, "no message leaves");
  const after = rows(s);
  const changes: Written[] = [...before].flatMap(([key, { table, row }]) => (after.has(key) ? [] : [{ table, row }]));
  for (const [key, { table, row }] of after) {
    const was = before.get(key)?.row;
    const columns = was && Object.keys(row).filter((c) => !isDeepStrictEqual(row[c], was[c]));
    if (!columns || columns.length) changes.push({ table, row, columns });
  }
  return changes;
}
const tables = (changes: Written[]) => [...new Set(changes.map((c) => c.table))].sort();
const call = (s: Setup, session: string, name: string) => written(s, () => s.call(session, name));

function measured(name: string, does: (s: Setup) => Promise<void>) {
  test(name, async () => {
    const s = await engine({ quickLooks: true });
    try {
      await does(s);
    } finally {
      await s.close();
    }
  });
}

/** The marks a session leaves about itself, by table: whose row it is, and what of it may change. */
const OWN: Record<string, { whose: string; columns: string[] }> = {
  team_sightings: { whose: "session", columns: ["trust", "seen_at"] },
  work_designations: { whose: "session", columns: ["seen_at", "seen_trust"] },
  session_reminders: { whose: "session", columns: ["evidence", "count"] },
  team_wake_causes: { whose: "recipient", columns: ["state", "settled_at", "upto"] },
  team_wakes: { whose: "recipient", columns: ["state", "settled_at"] },
};
function onlyOwn(changes: Written[], session: string) {
  for (const { table, row, columns } of changes) {
    const own = OWN[table];
    assert.ok(own, `${table} isn't a mark of a session's own`);
    assert.equal(row[own.whose], session, `${table} is about another session`);
    assert.deepEqual(columns?.filter((c) => !own.columns.includes(c)) ?? [], [], table);
  }
}

measured("whoami, list_sessions and team_overview write nothing", async (s) => {
  s.workClaims.setSettings(s.project, { organize: "auto" });
  await s.planned();
  for (const session of [LEAD, WORKER, OTHER])
    for (const name of ["whoami", "list_sessions"]) assert.deepEqual(await call(s, session, name), [], `${name} by ${session}`);
  assert.deepEqual(await call(s, LEAD, "team_overview"), []);
});

measured("get_guidelines notes that a version was served, to the minute and not to whom", async (s) => {
  s.workGuidelines.save(s.project, "Run the tests.", 0);
  const first = await call(s, WORKER, "get_guidelines");
  assert.deepEqual(
    first.map(({ table, columns }) => [table, columns]),
    [["work_guidelines", ["first_served_at", "last_served_at"]]],
  );
  assert(!JSON.stringify(first).includes("worker"));
  assert.deepEqual(await call(s, OTHER, "get_guidelines"), []);
});

measured("list_tasks notes that its own session looked, and settles the wake-ups it answers", async (s) => {
  const looked = await call(s, LEAD, "list_tasks");
  onlyOwn(looked, LEAD);
  assert.deepEqual(tables(looked), ["team_sightings", "work_designations"]);
  assert.deepEqual(tables(await call(s, OTHER, "list_tasks")), ["team_sightings"]);

  const { ids } = await s.planned();
  await s.tick();
  assert.equal(s.causes("task-offered")[0].state, "sent");
  // Another session's look settles nothing of the worker's.
  onlyOwn(await call(s, WORKER2, "list_tasks"), WORKER2);
  assert.equal(s.causes("task-offered")[0].state, "sent");
  const answered = await call(s, WORKER, "list_tasks");
  onlyOwn(answered, WORKER);
  assert.deepEqual(tables(answered), ["team_sightings", "team_wake_causes", "team_wakes"]);
  assert.equal(s.causes("task-offered")[0].state, "seen");
  // Seen isn't done: the offer still waits for the worker.
  assert.ok(s.offerOf(ids.one));
  onlyOwn(await call(s, WORKER, "list_tasks"), WORKER);

  s.workClaims.setSettings(s.project, { organize: "auto" });
  const reminded = await call(s, OTHER, "list_tasks");
  onlyOwn(reminded, OTHER);
  assert.ok(tables(reminded).includes("session_reminders"));
});

measured("list_tasks settles a leader's wake-ups under its own role, and nobody else's look does", async (s) => {
  s.start();
  await s.tick();
  onlyOwn(await call(s, OTHER, "list_tasks"), OTHER);
  assert.equal(s.causes("plan-requested")[0].state, "sent");
  const answered = await call(s, LEAD, "list_tasks");
  const [cause] = answered.filter((c) => c.table === "team_wake_causes");
  assert.deepEqual([cause.row.recipient, cause.row.leader, cause.row.state], [null, s.leader, "seen"]);
  onlyOwn(
    answered.filter((c) => c !== cause),
    LEAD,
  );
});

/** A claim, its proposal and its review, and another offer, all of which lapsed while the engine's pass didn't run. */
async function overdue(s: Setup) {
  const { ids } = await s.planned([...PLAN, task("three", { agent: WORKER2 })]);
  await s.tick();
  await s.take(await s.complete(ids.one, await s.accept(ids.one)), REVIEWER);
  await s.quiet();
  s.pass(3 * 24 * 60 * 60_000);
}
measured("the engine's own pass leaves list_tasks nothing of others to settle", async (s) => {
  await overdue(s);
  assert.ok(tables(await written(s, () => s.workClaims.sweep())).includes("work_claims"));
  onlyOwn(await call(s, OTHER, "list_tasks"), OTHER);
});
measured("list_tasks settles what is overdue as the engine's own pass would, which then has nothing left to do", async (s) => {
  await overdue(s);
  const settled = await call(s, OTHER, "list_tasks");
  assert.ok(tables(settled).includes("work_claims"));
  assert.deepEqual(await written(s, () => s.workClaims.sweep()), []);
});
