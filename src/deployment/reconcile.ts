// What an earlier ledger must not bring back (ADR 0010, decision 12). A checkpoint knows nothing of what happened after
// it: a permission that was taken back, an approval that was used, a message that was sent. Were it put in place as it
// is, all of that would be so again. So before anything can open it, those records are made what they are now:
//
//   stays     Spent, taken away, paid, or on record. The present rows, all of them and no others. Where the earlier
//             version has no place for them, they wait beside the ledger for one that has (src/deployment/kept.ts). A bar
//             that was there then is there again: lifting it was a permission, given since.
//   as now    Grants, and what waits to be sent or done. Only what was there then and is still there now, in its present
//             state. What was given since isn't added, and what was taken back since is gone. A standing permission allows
//             no more than it did then (src/deployment/allowed.ts).
//   as then   Everything else is content, and comes from the checkpoint.
//
// Every table of the ledger has to be in one of the lists, and named in test/deployment-records.test.ts: the rules go by how
// a name begins, so a new table can fall under one that nobody chose for it.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Lost, Upgraded } from "./types.ts";
import { NARROWER, type Row, spending } from "./allowed.ts";
import { quote, reading, tablesOf } from "./checkpoint.ts";
import { type Add, decidedThen, keepForOwner, leaveToOwner, opened, revise, setsAside, whose } from "./tasks.ts";

export type Rule = "stays" | "as now" | "as then";
const RULES: ReadonlyArray<readonly [RegExp, Rule]> = [
  [/^(operation_|billing_|audit_log$)/, "stays"],
  [/^agent_(access_revocations|pair_manual|projects_unregistered)$/, "stays"],
  [/^(owner_reply_receipts|codex_question_receipts|message_purge_cleanup|initiative_suppression)$/, "stays"],
  // Branches, checks and retries are outside, and none of it goes back with the ledger. What was tried and told stays so.
  [/^development_(targets|branches|runs|reruns|failures|integrations|checks|notices)$/, "stays"],
  [/^knowledge_(access_epochs|trust_exclusions|trust_events|read_debits|context_)/, "stays"],
  // An id that was given once is never given again, and a history has no gaps.
  [/^work_((designation|offer|review)_ids|scope_endings|scope_serial|events|task_history|policy_decisions|delegations|agent_requests)$/, "stays"],
  // What the engine did under a run's policy counts against what the owner allowed. A session's access is the most it was
  // ever given, a run's end is told by the events, and a claim has a fixed number of waits.
  [/^(team_(autonomy|autonomy_acts|run_ends|waits)|session_access|desktop_only_agents)$/, "stays"],
  // What became of a run and who had a part in it, and the generations by which a reading of that is known to be old.
  [/^team_(run_events|target_events|membership)$/, "stays"],
  // What a project coordinator was allowed, did, approved, asked for, was asked and had a part in, and the version of a
  // project's turn limits. The order it gave the workstreams is content, and goes back with them.
  [/^team_(coordination(_acts|_approvals|_parts|_requests)?|escalations|turn_revisions)$/, "stays"],
  // What a leader had started under the owner's worker delegation, and every request it made: a session that was
  // started outside is there whatever the ledger says, a start counts against the run's bounds for good, and the same
  // request sent again is answered by its receipt and starts nothing. The delegations stay with them, and end (endPolicies).
  [/^team_worker_(grants|requests|history)$/, "stays"],
  // A task held after review rounds without progress stays held: that was a refusal, and an earlier ledger doesn't lift
  // it. What an arbiter was asked and ruled is on record, and its part in the workstream with it. That a change request
  // was the leader's to manage was decided with the verdict, under the policy as it stood then, and is kept by the
  // verdict's id, which is never given again: for a verdict the earlier ledger doesn't have, it says nothing.
  [/^team_(review_rounds|review_holds|arbitrations)$/, "stays"],
  // A handoff a run's leader made ended a claim and named another session: it counts against what the owner allowed
  // that revision of the policy, which stays, and it is the receipt the same request sent again is answered by.
  [/^team_handoffs$/, "stays"],
  [/^team_priorities$/, "as then"],
  // How often somebody called in the last minute.
  [/^(work_agent_writes|team_plan_calls|organize_calls)$/, "stays"],
  // That tasks waited for each other goes with what their workers said they were blocked on, and with what their leader
  // was told of that: all of it is about claims and reports, and those since are gone.
  // So does that a turn was quiet: no turn since is in an earlier ledger, and the event that listed it is gone.
  [/^team_(blockers(_facts|_written|_written_as)?|circles|quiet_turns)$/, "as now"],
  // What a workstream is for. Whether it is hidden from agents is a bar, and is taken over (HIDDEN).
  [/^team_workstream_notes$/, "as then"],
  // The reset that a session's last stop is waited for goes with the turn it names. The numbers of turns since are given
  // again, and a reset kept beside them would be another stop's.
  [/^team_provider_resets$/, "as then"],
  [/^(agent_|work_|team_|knowledge_|initiative_|development_|native_startup$)/, "as now"],
  [/^(files|sessions|events)$|^(session_|turn_|plan_reports$|workstream|organize|registry_)/, "as then"],
];
/** Bars: what was taken away from somebody until the owner gives it back. */
export const BARS: ReadonlySet<string> = new Set([
  "agent_access_revocations",
  "agent_pair_manual",
  "agent_projects_unregistered",
  "knowledge_trust_exclusions",
]);
const SPENDING = "billing_policy";
/** Whether a restoration leaves all of a table's present rows as they are. Of the others something can be lost, or come back. */
const untouched = (table: string) => ruleOf(table) === "stays" && !BARS.has(table) && table !== SPENDING;
const PAUSE = "team_pause";
/** A workstream that the owner hid from agents, then or now, is hidden. One without a note isn't, so there is a note then. */
const HIDDEN = `INSERT INTO main.team_workstream_notes (workstream, hidden, updated_at)
  SELECT n.workstream, 1, n.updated_at FROM present.team_workstream_notes n JOIN main.workstreams w ON w.id = n.workstream WHERE n.hidden = 1
  ON CONFLICT (workstream) DO UPDATE SET hidden = 1 WHERE hidden = 0`;
/** Sessions are placed for one folder. Where another one was found at that path since, what was placed for the first ended. */
const PLACES = `UPDATE main.session_places SET state = 'ended', reason = 'folder', ended_at = max(at, coalesce(placed_at, 0), ?) WHERE state <> 'ended' AND (
  id IN (SELECT id FROM present.session_places WHERE reason = 'folder') OR project IN (SELECT a.project FROM main.work_project_settings a
    JOIN present.work_project_settings b ON b.project = a.project WHERE a.organize_identity IS NOT b.organize_identity))`;
/** Every change of a rule or a bar gives a project's trust another number, and the owner's forms go by it. Where a restoration changed one, too. */
const TRUST = `UPDATE main.knowledge_trust AS t SET revision = revision + 1 WHERE mode IS NOT (SELECT mode FROM present.knowledge_trust p WHERE p.enrollment = t.enrollment)
  OR EXISTS (SELECT agent, session_id FROM main.knowledge_trust_exclusions WHERE enrollment = t.enrollment
    EXCEPT SELECT agent, session_id FROM present.knowledge_trust_exclusions WHERE enrollment = t.enrollment)
  OR EXISTS (SELECT agent, profile, can_read, contribute FROM present.knowledge_trust_rules WHERE enrollment = t.enrollment
    EXCEPT SELECT agent, profile, can_read, contribute FROM main.knowledge_trust_rules WHERE enrollment = t.enrollment)`;
/**
 * Ends what a run or a project coordinator was allowed without asking, with whatever was given for as long as that (the
 * ledger's own trigger). It stays on record, and isn't in force after a restoration until the owner allows it again.
 *
 * So does a delegation to create workers. An engine that only starts again takes one that still stands up again
 * (src/team-workers.ts). After going back it was given for a ledger that isn't there any more: it ends here, by the
 * ledger's own rule for a revoked one, which cancels what never reached a client and holds the place of every start
 * that may have. The owner delegates again.
 *
 * A place is held for the owner to look at in the run's own view. Where the run began after the checkpoint it isn't
 * there any more, and nobody could look: such a start would take one of the installation's working-session places
 * for good, and its session could be given nothing else. So what is still held for a run that is gone is released
 * here, after the delegations ended. The request stays as its receipt, and its history gets the line.
 */
export function endPolicies(db: DatabaseSync, tables: ReadonlySet<string>, clock: number, add: Add): void {
  for (const table of ["team_autonomy", "team_coordination"])
    if (tables.has(table)) add(table, db.prepare(`UPDATE main.${table} SET withdrawn_at = max(?, written_at) WHERE withdrawn_at IS NULL`).run(clock).changes);
  if (tables.has("team_worker_grants"))
    add("team_worker_grants", db.prepare("UPDATE main.team_worker_grants SET revoked = max(?, created) WHERE revoked IS NULL").run(clock).changes);
  if (tables.has("team_worker_requests"))
    add(
      "team_worker_requests",
      db
        .prepare(
          `UPDATE main.team_worker_requests SET state = 'released', updated = max(?, updated)
            WHERE state IN ('requested', 'waiting', 'assigned', 'quarantined') AND run NOT IN (SELECT id FROM main.team_runs)`,
        )
        .run(clock).changes,
    );
}
/**
 * What a record that stays needs of rows that go, written down with it before they are gone. `with`: the table of that
 * record. Where the earlier version has no place for that one, these wait beside the ledger with it.
 */
export const NOTED: ReadonlyArray<{ into: string; with: string; rows(from: string, columns: readonly string[], clock: number): string }> = [
  {
    // An authority names the role it was given to. That role comes along for the record only: it is over.
    into: "work_designations",
    with: "team_coordination",
    rows: (from, columns, clock) => {
      const over: Record<string, string> = {
        state: "'ended'",
        reason: "coalesce(b.reason, 'removed')",
        ended_at: `coalesce(b.ended_at, max(b.created_at, ${Math.trunc(clock)}))`,
      };
      return `SELECT ${columns.map((c) => `${over[c] ?? `b.${quote(c)}`} AS ${quote(c)}`).join(", ")} FROM ${from}.work_designations b
        WHERE b.id IN (SELECT designation FROM ${from}.team_coordination)`;
    },
  },
  {
    // Who had a part in a workstream approves no plan there. The ledger reads that from the claims, the reviews and the
    // names on its tasks too, and those made since are gone. Whose name was taken off again is told by the run's history,
    // and that is read by the run, which is gone if it was started since.
    into: "team_coordination_parts",
    with: "team_coordination_parts",
    rows: (from, _, clock) => `SELECT r.project, r.leader_scope AS workstream, x.session, min(x.at) AS at FROM (
        SELECT t.run, c.session, c.acquired_at AS at FROM ${from}.team_run_tasks t JOIN ${from}.work_claims c ON c.task = t.task
        UNION ALL SELECT t.run, v.session, v.taken_at FROM ${from}.team_run_tasks t JOIN ${from}.work_reviews v ON v.task = t.task
        UNION ALL SELECT run, agent, ${Math.trunc(clock)} FROM ${from}.team_run_tasks
        UNION ALL SELECT run, reviewer, ${Math.trunc(clock)} FROM ${from}.team_run_tasks
        UNION ALL SELECT e.run, n.value, e.at FROM ${from}.team_run_events e, json_each(json_array(json_extract(e.detail, '$.from'),
            json_extract(e.detail, '$.to'), json_extract(e.detail, '$.agent'), json_extract(e.detail, '$.reviewer'))) n
          WHERE e.action IN ('set-agent', 'set-reviewer', 'adopt-task')
      ) x JOIN ${from}.team_runs r ON r.id = x.run AND r.leader_scope <> ''
      WHERE x.session IS NOT NULL GROUP BY r.project, r.leader_scope, x.session`,
  },
  {
    // A project whose runs are older than this table has no number in it, and is read as 0. It has one from now on, so that
    // it can go up.
    into: "team_turn_revisions",
    with: "team_turn_revisions",
    rows: (from) => `SELECT DISTINCT r.project, 1 AS revision FROM ${from}.team_runs r
      WHERE r.project NOT IN (SELECT project FROM ${from}.team_turn_revisions)`,
  },
];
/**
 * Who approved a workstream's plan takes no part there. An earlier version doesn't know that, so on it the owner can have
 * given such sessions a part. When the approvals are back, that ends as if the owner ended it: here with the ledger's own
 * rules on, which take the lead from a run whose leader's role ends. They look at both names of a task whenever one of
 * them changes, so who approved is taken off all tasks at once. Says how many sessions it concerned.
 */
export function endForbidden(db: DatabaseSync, clock: number): number {
  const approvals = db.prepare("SELECT DISTINCT project, workstream, session FROM main.team_coordination_approvals ORDER BY 1, 2, 3").all() as Array<
    Record<"project" | "workstream" | "session", string>
  >;
  const tasks = "SELECT t.task FROM main.team_run_tasks t JOIN main.team_runs r ON r.id = t.run WHERE r.project = :project AND r.leader_scope = :workstream";
  if (!approvals.length) return 0;
  const before = whose(db, "main");
  const concerned = new Set<(typeof approvals)[number]>();
  const each = (sql: string) => {
    const asked = db.prepare(`${sql} RETURNING 1`);
    asked.setAllowUnknownNamedParameters(true);
    for (const a of approvals) if (asked.all({ ...a, at: clock }).length) concerned.add(a);
  };
  const over = (since: string) => `ended_at = max(${since}, :at) WHERE session = :session`;
  each(
    `UPDATE main.work_offers SET state = 'ended', reason = 'designation-ended', ${over("created_at")} AND state IN ('held', 'pending') AND task IN (${tasks})`,
  );
  each(`UPDATE main.work_reviews SET state = 'ended', reason = 'designation-ended', ${over("taken_at")} AND state = 'active' AND task IN (${tasks})`);
  each(`UPDATE main.work_claims SET state = 'revoked', reason = 'apart', ${over("renewed_at")} AND state = 'active' AND task IN (${tasks})`);
  // Nor does it rule on a dispute there (src/team-review-rounds.ts). The hold it was asked about stays as it is.
  if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'team_arbitrations'").get())
    each(`UPDATE main.team_arbitrations SET state = 'ended', reason = 'apart', ${over("asked_at")} AND state = 'open' AND task IN (${tasks})`);
  const named = db.prepare(`SELECT 1 FROM main.team_run_tasks WHERE :session IN (agent, reviewer) AND task IN (${tasks} AND r.state <> 'ended')`);
  for (const a of approvals) if (named.get(a)) concerned.add(a);
  const apart = `(SELECT a.session FROM main.team_runs r JOIN main.team_coordination_approvals a ON a.project = r.project AND a.workstream = r.leader_scope
    WHERE r.id = t.run AND r.state <> 'ended')`;
  const reviewed = db
    .prepare(`SELECT t.task FROM main.team_run_tasks t JOIN main.work_tasks w ON w.id = t.task AND json_extract(w.body, '$.status') NOT IN ('done', 'cancelled')
      WHERE t.reviewer IN ${apart}`)
    .all();
  db.exec(`UPDATE main.team_run_tasks AS t SET agent = CASE WHEN agent IN ${apart} THEN NULL ELSE agent END,
    reviewer = CASE WHEN reviewer IN ${apart} THEN NULL ELSE reviewer END WHERE agent IN ${apart} OR reviewer IN ${apart}`);
  each(
    `UPDATE main.work_designations SET state = 'ended', reason = 'removed', ${over("created_at")} AND state = 'live' AND project = :project AND scope = :workstream`,
  );
  // Nobody else may do more because of it: neither begin the task without asking, nor complete it by their review.
  for (const { task } of reviewed) keepForOwner(db, String(task));
  const aside = setsAside(db, "Whoever had this on an earlier version had approved a plan of its workstream, and has no part in it.");
  const again = new Map<string, string>();
  for (const [task, after] of whose(db, "main"))
    if (opened(before.get(task), after) && aside(task)) again.set(task, "After an earlier version: who had it approved a plan of its workstream.");
  revise(db, again, clock, () => {});
  const noted = db.prepare("INSERT INTO main.audit_log (at, actor, action, subject, outcome, reason) VALUES (?, ?, 'team-approval-apart', ?, 'ended', ?)");
  const actor = JSON.stringify({ kind: "system", component: "deployment" });
  for (const a of approvals)
    if (concerned.has(a))
      noted.run(
        clock,
        actor,
        a.session,
        `It approved a plan of workstream ${a.workstream} in ${a.project}, and had been given a part there on an earlier version.`,
      );
  return concerned.size;
}
/**
 * What rows say of others that went. Each is put right as the ledger's own rules would have when that role ended: they are
 * off meanwhile. By the table it is about.
 */
const RIGHTED: ReadonlyArray<readonly [table: string, sql: string]> = [
  // A run is led by who holds the role now, or by nobody.
  [
    "team_runs",
    "UPDATE main.team_runs SET leader = NULL WHERE state <> 'ended' AND leader NOT IN (SELECT id FROM main.work_designations WHERE state = 'live')",
  ],
  // A session is in a run while it has a part in it. One that is held for a run it left can take no part in another.
  [
    "team_membership",
    `UPDATE main.team_membership AS m SET previous = run, run = NULL, epoch = epoch + 1
      WHERE run IS NOT NULL AND NOT EXISTS (SELECT 1 FROM main.team_participants p WHERE p.session = m.session AND p.run = m.run)`,
  ],
  // What somebody read of a project's runs before this is old, also where the same leader is there again.
  ["team_target_events", "INSERT INTO main.team_target_events (project, scope, cause) SELECT project, NULL, 'restoration' FROM main.team_parallel"],
  // And so is a limit that was read then: other runs are there now.
  ["team_turn_revisions", "UPDATE main.team_turn_revisions SET revision = revision + 1"],
  // A rotation begins at a position of the journal. Past its end nobody would count as served, and the first in the order
  // would be served every time.
  [
    "team_priorities",
    `UPDATE main.team_priorities SET rotation_from = (SELECT coalesce(max(rowid), 0) FROM main.agent_messages)
      WHERE rotation_from > (SELECT coalesce(max(rowid), 0) FROM main.agent_messages)`,
  ],
  // Nothing waits to be placed in a project whose sessions aren't organized.
  [
    "session_places",
    `UPDATE main.session_places SET state = 'ended', reason = 'off', ended_at = max(at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE state = 'waiting' AND project NOT IN (SELECT project FROM main.work_project_settings WHERE organize <> 'off')`,
  ],
  // What was chosen for one audience isn't for the next one: with the collection the choice goes.
  ["knowledge_read_items", "DELETE FROM main.knowledge_read_items WHERE enrollment NOT IN (SELECT enrollment FROM main.knowledge_read_collections)"],
];
export function putRight(db: DatabaseSync, tables: ReadonlySet<string>, add: Add): void {
  for (const [table, sql] of RIGHTED) if (tables.has(table)) add(table, db.prepare(sql).run().changes);
}
/** What becomes of a table in a restoration, or null for one nobody has thought about. */
export const ruleOf = (table: string): Rule | null => RULES.find(([names]) => names.test(table))?.[1] ?? null;

/**
 * The owner's words for the ledger's tables, by how they begin. `again`: the engine reads all of it again by itself, from
 * the agents' own files or from Git. `ongoing`: agents at work add to it all the time, so what comes until the stop is
 * said to go too, and is no reason to ask again.
 */
const KINDS: ReadonlyArray<readonly [RegExp, string, ("again" | "ongoing")?]> = [
  [/^(files|sessions|events|session_access)$/, "Sessions and usage", "again"],
  [/^(turn_|session_files$)/, "Turns and what they changed", "ongoing"],
  [/^development_(merges|overlaps)$/, "Comparisons of branches", "again"],
  [/^development_/, "Development coordination", undefined],
  [/^(agent_(messages|exchange)|message_|owner_reply_|codex_question_)/, "Messages between agents"],
  [/^agent_/, "Permissions of agents"],
  [/^work_/, "Tasks, claims and reviews"],
  [/^team_/, "Team runs"],
  [/^knowledge_/, "Shared Memory"],
  [/^(workstream|organize|session_|initiative_)/, "Workstreams"],
  [/^billing_/, "Billing records"],
  [/^operation_/, "Approvals of operations"],
  [/^audit_log$/, "Audit record"],
];
export const kindOf = (table: string): Pick<Lost, "what" | "again" | "ongoing"> => {
  const [, what, how] = KINDS.find(([begins]) => begins.test(table)) ?? [null, "Settings and other records"];
  return { what, again: how === "again", ongoing: how === "ongoing" };
};

export const columnsOf = (db: DatabaseSync, schema: string, table: string): string[] =>
  (db.prepare("SELECT name FROM pragma_table_info(?, ?)").all(table, schema) as Array<{ name: string }>).map((c) => c.name);

/** How a table's rows are told apart, and the columns two ledgers have of it in common. `as`: its name in the other one. */
export function shape(db: DatabaseSync, table: string, other: string, as = table) {
  const columns = (schema: string, name: string) =>
    db.prepare("SELECT name, pk FROM pragma_table_info(?, ?) ORDER BY pk").all(name, schema) as Array<{ name: string; pk: number }>;
  const [mine, theirs] = [columns("main", table), columns(other, as)];
  const keys = mine.filter((c) => Number(c.pk)).map((c) => quote(c.name));
  const rowid = !/WITHOUT\s+ROWID/i.test(String(db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table)?.sql));
  const key = keys.length ? keys : ["rowid"];
  const both = mine.filter((c) => theirs.some((x) => x.name === c.name)).map((c) => quote(c.name));
  const only = mine.filter((c) => !theirs.some((x) => x.name === c.name)).map((c) => quote(c.name));
  const same = key.map((k) => `a.${k} IS b.${k}`).join(" AND ");
  return { rowid, keyed: keys.length > 0, both, only, rest: both.filter((c) => !keys.includes(c)), same };
}

/**
 * Makes the records in `file`, a copy of an earlier ledger, what they are in `now`. Says for each table how many rows
 * it changed. All of it in one transaction, and checked: a ledger with a reference that leads nowhere is refused.
 */
export function reconcile(file: string, now: string, clock = Date.now()): Record<string, number> {
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  const changed: Record<string, number> = {};
  const add = (table: string, n: number | bigint) => {
    if (Number(n)) changed[table] = (changed[table] ?? 0) + Number(n);
  };
  try {
    db.prepare("ATTACH DATABASE ? AS present").run(now);
    db.exec("BEGIN IMMEDIATE");
    // The ledger's own rules are about one change after another as things happen. This is what became of all of them.
    const triggers = db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
    for (const { name } of triggers) db.exec(`DROP TRIGGER main.${quote(name)}`);
    const [here, there] = [new Set(tablesOf(db)), new Set(tablesOf(db, "present"))];
    const inBoth = (...tables: string[]) => tables.every((t) => here.has(t) && there.has(t));
    const policies = (schema: string) =>
      db.prepare(`SELECT provider, revision, settings FROM ${schema}.${SPENDING} ORDER BY provider`).all() as unknown as Parameters<typeof spending>[0];
    const spends = inBoth(SPENDING) ? spending(policies("main"), policies("present")) : [];
    const then = inBoth("work_tasks", "work_project_settings") ? decidedThen(db) : null; // before those, no session began anything
    if (inBoth("session_places")) add("session_places", db.prepare(PLACES).run(clock).changes);
    for (const table of here) {
      const rule = ruleOf(table);
      if (rule === "as then") continue;
      // One this version knows nothing of, or that is gone now: whether it still holds can't be told, so it doesn't.
      if (!there.has(table) || rule === null) add(table, db.prepare(`DELETE FROM main.${quote(table)}`).run().changes);
      else add(table, settle(db, table, rule));
    }
    for (const n of NOTED)
      if (here.has(n.with) && there.has(n.with)) {
        const { both, same } = shape(db, n.into, "present");
        const names = columnsOf(db, "main", n.into).filter((c) => both.includes(quote(c)));
        const into = `INSERT INTO main.${quote(n.into)} (${names.map(quote).join(", ")})`;
        const missing = `WHERE NOT EXISTS (SELECT 1 FROM main.${quote(n.into)} a WHERE ${same})`;
        add(n.into, db.prepare(`${into} SELECT ${names.map(quote).join(", ")} FROM (${n.rows("present", names, clock)}) b ${missing}`).run().changes);
      }
    for (const { provider, revision, settings } of spends) {
      const put = `INSERT INTO main.${SPENDING} (provider, revision, settings) VALUES (?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET revision = excluded.revision, settings = excluded.settings`;
      add(SPENDING, db.prepare(put).run(provider, revision, settings).changes);
      // The page goes by the general rule's number, and work under a rule that changed is withdrawn, as when the owner edits it.
      db.prepare(`UPDATE main.${SPENDING} SET revision = ? WHERE provider = ''`).run(revision);
      db.prepare(
        `UPDATE main.billing_tasks SET stopping = 1 WHERE charged IS NULL AND (provider = ?1 OR (?1 = '' AND provider NOT IN (SELECT provider FROM main.${SPENDING})))`,
      ).run(provider);
    }
    references(db, add);
    if (inBoth("team_workstream_notes")) add("team_workstream_notes", db.prepare(HIDDEN).run().changes);
    if (inBoth("knowledge_trust", "knowledge_trust_rules", "knowledge_trust_exclusions")) add("knowledge_trust", db.prepare(TRUST).run().changes);
    putRight(db, here, add);
    if (here.has(PAUSE)) add(PAUSE, db.prepare("UPDATE main.team_pause SET paused = 1, at = ? WHERE paused = 0").run(clock).changes);
    for (const { sql } of triggers) db.exec(sql);
    endPolicies(db, here, clock, add);
    if (then) leaveToOwner(db, then, clock, add);
    db.exec("COMMIT");
    db.exec("DETACH DATABASE present; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
    return changed;
  } finally {
    db.close();
  }
}

function settle(db: DatabaseSync, table: string, rule: Rule): number {
  const t = quote(table);
  const { rowid, both, only, rest, same } = shape(db, table, "present");
  const own = new Set([...both, ...only]);
  let n = BARS.has(table) ? 0 : Number(db.prepare(`DELETE FROM main.${t} AS a WHERE NOT EXISTS (SELECT 1 FROM present.${t} b WHERE ${same})`).run().changes);
  if (rest.length) {
    const differs = rest.map((c) => `a.${c} IS NOT b.${c}`).join(" OR ");
    const theirs = both.map((c) => `b.${c} AS "@${c.slice(1)}`).join(", ");
    const read = db.prepare(`SELECT ${rowid ? "a.rowid AS rowid_, " : ""}a.*, ${theirs} FROM main.${t} a JOIN present.${t} b ON ${same} WHERE ${differs}`);
    read.setReadBigInts(true);
    const rows = read.all() as Row[];
    db.exec(`DELETE FROM main.${t} AS a WHERE EXISTS (SELECT 1 FROM present.${t} b WHERE ${same} AND (${differs}))`);
    for (const { rowid_: id, ...read } of rows) {
      const [then, present]: [Row, Row] = [{}, {}];
      for (const [name, value] of Object.entries(read)) (name.startsWith("@") ? present : then)[name.replace(/^@/, "")] = value;
      // The present values, and what only this version has as it was. Of a permission no more than both allow.
      const row = NARROWER[table] ? NARROWER[table](then, { ...then, ...present }) : { ...then, ...present };
      n++;
      if (!row) continue;
      const names = Object.keys(row).filter((name) => own.has(quote(name))); // what an earlier version has no word for is left out
      const into = [...(rowid && id !== undefined && !names.includes("rowid") ? ["rowid"] : []), ...names.map(quote)];
      const values = [...(into[0] === "rowid" ? [id!] : []), ...names.map((name) => row[name]!)];
      try {
        db.prepare(`INSERT INTO main.${t} (${into.join(", ")}) VALUES (${into.map(() => "?").join(", ")})`).run(...values);
      } catch (error) {
        // A state the earlier version has no word for. A grant without a state it knows isn't given.
        if (rule !== "as now" || (error as { errcode?: number }).errcode! % 256 !== 19) throw error;
      }
    }
  }
  if (rule === "stays") {
    const columns = both.join(", ");
    const order = rowid ? " ORDER BY b.rowid" : "";
    n += Number(
      db
        .prepare(`INSERT INTO main.${t} (${columns}) SELECT ${columns} FROM present.${t} b WHERE NOT EXISTS (SELECT 1 FROM main.${t} a WHERE ${same})${order}`)
        .run().changes,
    );
  }
  return n;
}

/**
 * A row that refers to content made since brings it along. A grant isn't brought along by anything: what refers to one that
 * was given since goes with it, and so does a row whose other end is gone now.
 */
export function references(db: DatabaseSync, add: Add): void {
  for (let round = 0; ; round++) {
    const broken = db.prepare('SELECT DISTINCT "table" AS child, parent, fkid FROM pragma_foreign_key_check').all() as Array<{
      child: string;
      parent: string;
      fkid: number;
    }>;
    if (!broken.length) return;
    if (round >= 20) throw new Error(`The records of ${broken[0]!.child} can't be brought together.`);
    for (const { child, parent, fkid } of broken) {
      const [c, p] = [quote(child), quote(parent)];
      const columns = db.prepare('SELECT "from" AS f, "to" AS t FROM pragma_foreign_key_list(?) WHERE id = ? ORDER BY seq').all(child, fkid) as Array<{
        f: string;
        t: string | null;
      }>;
      const keys = (db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(parent) as Array<{ name: string }>).map((k) => k.name);
      const on = (one: string, other: string) => columns.map((k, i) => `${one}.${quote(k.f)} = ${other}.${quote(k.t ?? keys[i]!)}`).join(" AND ");
      if (ruleOf(parent) !== "as now" && tablesOf(db, "present").includes(parent)) {
        const both = shape(db, parent, "present").both.join(", ");
        const missing = `NOT EXISTS (SELECT 1 FROM main.${p} q WHERE ${columns.map((k, i) => `q.${quote(k.t ?? keys[i]!)} = b.${quote(k.t ?? keys[i]!)}`).join(" AND ")})`;
        add(
          parent,
          db
            .prepare(
              `INSERT OR IGNORE INTO main.${p} (${both}) SELECT ${both} FROM present.${p} b WHERE EXISTS (SELECT 1 FROM main.${c} a WHERE ${on("a", "b")}) AND ${missing}`,
            )
            .run().changes,
        );
      }
      const set = columns.map((k) => `a.${quote(k.f)} IS NOT NULL`).join(" AND ");
      add(child, db.prepare(`DELETE FROM main.${c} AS a WHERE ${set} AND NOT EXISTS (SELECT 1 FROM main.${p} q WHERE ${on("a", "q")})`).run().changes);
    }
  }
}

/**
 * What one ledger has that another doesn't, counted by primary key. Both are only read. What stays is never lost: where
 * the other has no place for it, it is put aside. Named of it are the bars that come back, and rules for spending.
 */
export function lostBetween(now: string, other: string): Lost[] {
  const db = reading(now);
  try {
    db.prepare("ATTACH DATABASE ? AS was").run(other);
    db.exec("BEGIN");
    const before = new Set(tablesOf(db, "was"));
    const after = tablesOf(db);
    const count = (sql: string) => Number(db.prepare(sql).get()?.n);
    const by = new Map<string, Lost>();
    for (const table of new Set([...after, ...before])) {
      if (table === PAUSE) continue; // paused on purpose, and nothing of it is lost
      const t = quote(table);
      if (untouched(table) || (ruleOf(table) === "stays" && !before.has(table))) continue;
      const { what, again, ongoing } = kindOf(table);
      const l = by.get(what) ?? { what, added: 0, changed: 0, removed: 0, again, ongoing };
      by.set(what, l);
      if (!before.has(table)) l.added += count(`SELECT count(*) AS n FROM main.${t}`);
      else if (!after.includes(table)) l.removed += count(`SELECT count(*) AS n FROM was.${t}`);
      else {
        const { rest, same } = shape(db, table, "was");
        const missing = (one: string, two: string) =>
          count(`SELECT count(*) AS n FROM ${one}.${t} a WHERE NOT EXISTS (SELECT 1 FROM ${two}.${t} b WHERE ${same})`);
        l.added += missing("main", "was");
        l.removed += missing("was", "main");
        if (rest.length)
          l.changed += count(`SELECT count(*) AS n FROM main.${t} a JOIN was.${t} b ON ${same} WHERE ${rest.map((c) => `a.${c} IS NOT b.${c}`).join(" OR ")}`);
      }
    }
    // One that agents add to is named also where nothing has come yet: what comes until the stop goes without another question.
    return [...by.values()]
      .filter((l) => l.added || l.changed || l.removed || l.ongoing)
      .sort((a, b) => Number(a.again) - Number(b.again) || b.added + b.changed - a.added - a.changed);
  } finally {
    db.close();
  }
}

/**
 * What a new version's upgrade takes out of a ledger or rewrites in it, by kind: rows whose key isn't there any more under
 * the same name, and rows that say something else, or lose a column that said something. Both files are only read.
 */
export function rewritten(before: string, after: string): Upgraded[] {
  const db = reading(before);
  try {
    db.prepare("ATTACH DATABASE ? AS next").run(after);
    db.exec("BEGIN");
    const there = new Set(tablesOf(db, "next"));
    const by = new Map<string, Omit<Upgraded, "rows"> & { hash: ReturnType<typeof createHash> }>();
    for (const table of tablesOf(db)) {
      const t = quote(table);
      const { what, again, ongoing } = kindOf(table);
      const u = by.get(what) ?? { what, gone: 0, changed: 0, ongoing: again || ongoing, hash: createHash("sha256") };
      by.set(what, u);
      const { text, order } = rowsOf(db, table);
      const each = (how: "gone" | "changed", which: string) => {
        u.hash.update(`\n${how} ${table}\n`);
        for (const { r } of db.prepare(`SELECT ${text} AS r FROM main.${t} a ${which} ORDER BY ${order}`).iterate()) {
          u.hash.update(`${r}\n`);
          u[how]++;
        }
      };
      if (!there.has(table)) {
        each("gone", "");
        continue;
      }
      const { rest, only, same } = shape(db, table, "next");
      each("gone", `WHERE NOT EXISTS (SELECT 1 FROM next.${t} b WHERE ${same})`);
      const differs = [...rest.map((c) => `a.${c} IS NOT b.${c}`), ...only.map((c) => `a.${c} IS NOT NULL`)];
      if (differs.length) each("changed", `JOIN next.${t} b ON ${same} WHERE ${differs.join(" OR ")}`);
    }
    return [...by.values()]
      .filter((u) => u.gone || u.changed)
      .map(({ hash, ...u }) => ({ ...u, rows: hash.digest("hex") }))
      .sort((a, b) => b.gone - a.gone || b.changed - a.changed);
  } finally {
    db.close();
  }
}

/** A table's rows as text, whatever is in them, and the order in which two ledgers list the same ones. */
function rowsOf(db: DatabaseSync, table: string) {
  const columns = db.prepare("SELECT name, pk FROM pragma_table_info(?)").all(table) as Array<{ name: string; pk: number }>;
  const key = columns.filter((c) => Number(c.pk)).map((c) => `a.${quote(c.name)}`);
  return { text: columns.map((c) => `quote(a.${quote(c.name)})`).join(" || ',' || "), order: key.join(", ") || "a.rowid" };
}

/**
 * A digest of everything a restoration could lose, by kind. Two that are the same mean that nothing was added, changed
 * or deleted in between. What stays anyway isn't in it, nor what is read again, nor what the owner was told goes up to
 * the stop.
 */
export function fingerprint(file: string): Record<string, string> {
  const db = reading(file);
  try {
    db.exec("BEGIN");
    const by = new Map<string, ReturnType<typeof createHash>>();
    for (const table of tablesOf(db)) {
      const { what, again, ongoing } = kindOf(table);
      if (again || ongoing || untouched(table)) continue;
      if (!by.has(what)) by.set(what, createHash("sha256"));
      const hash = by.get(what)!;
      const { text, order } = rowsOf(db, table);
      hash.update(`\n${table}\n`);
      for (const { r } of db.prepare(`SELECT ${text} AS r FROM ${quote(table)} a ORDER BY ${order}`).iterate()) hash.update(`${r}\n`);
    }
    return Object.fromEntries([...by].map(([what, hash]) => [what, hash.digest("hex")]));
  } finally {
    db.close();
  }
}
