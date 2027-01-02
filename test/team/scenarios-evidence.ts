// What a test measured, for the record of the owner's 36 scenarios (test/team/scenarios.ts). `npm run team:scenarios`
// names a folder in AC_SCENARIO_EVIDENCE, and each test's facts go there as lines of JSON. Without that variable, as in
// every ordinary run of the tests, nothing here does anything. A note is never a check: what a scenario must show is
// asserted by its tests, and a note only says what they saw.
import "./homes.ts";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach } from "node:test";

/** One fact: the top-level test it was measured in, what it is, and its value. */
export interface Measured {
  test: string;
  what: string;
  value: unknown;
}

const folder = process.env.AC_SCENARIO_EVIDENCE;
let running = "";
if (folder) {
  mkdirSync(folder, { recursive: true });
  // At the root of the test file's own process, so it runs before each of its tests. A subtest keeps its parent's name.
  beforeEach((t) => {
    if ("fullName" in t && t.fullName === t.name) running = t.name;
  });
}

export function measured(what: string, value: unknown) {
  if (!folder) return;
  const line: Measured = { test: running, what, value };
  appendFileSync(join(folder, `${process.pid}.jsonl`), `${JSON.stringify(line)}\n`);
}

const ENDED = "How the rehearsal ended";

/** How a rehearsal stood as its harness closed (test/team/harness.ts), read from the ledger itself. It never keeps the harness from closing. */
export function measuredEnd(db: DatabaseSync | null, engineStarts: number, ownerActionsInTheRun: readonly string[]) {
  if (!folder) return;
  const said = { engineStarts, ownerActionsInTheRun };
  // A test may close its rehearsal with the engine stopped: then there is nothing to read, and that is what is said.
  if (!db) return measured(ENDED, { ...said, ledger: "not read: the engine was stopped" });
  const rows = (sql: string, ...args: string[]) => db.prepare(sql).all(...args) as Array<Record<string, string | number | null>>;
  try {
    measured(ENDED, {
      ...said,
      runs: rows("SELECT id, goal, state, reason, turns_used, turn_limit FROM team_runs ORDER BY started_at, id").map((r) => ({
        goal: r.goal,
        state: r.reason ? `${r.state} (${r.reason})` : r.state,
        turns: `${r.turns_used} of ${r.turn_limit}`,
        wakeUps: Object.fromEntries(rows("SELECT state, count(*) AS n FROM team_wakes WHERE run = ? GROUP BY state", String(r.id)).map((w) => [w.state, w.n])),
        doneUnderThePolicy: rows("SELECT kind FROM team_autonomy_acts WHERE run = ? ORDER BY seq", String(r.id)).map((a) => a.kind),
      })),
      tasks: rows("SELECT id, json_extract(body, '$.status') AS status FROM work_tasks ORDER BY id").map((t) => `${t.id}: ${t.status}`),
    });
  } catch (error) {
    measured(ENDED, { ...said, ledger: `not read: ${error instanceof Error ? error.message : String(error)}` });
  }
}
