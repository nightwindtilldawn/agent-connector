// What an earlier ledger must not bring back (ADR 0010, decision 12). A checkpoint knows nothing of what happened after
// it: a permission that was taken back, an approval that was used, a message that was sent. Were it put in place as it
// is, all of that would be so again. So before anything can open it, those records are made what they are now:
//
//   stays     Spent, taken away, paid, or on record. The present rows, with those added since.
//   as now    Grants, and what waits to be sent or done. Only what was there then and is still there now, in its present
//             state. What was given since isn't added, and what was taken back since is gone.
//   as then   Everything else is content, and comes from the checkpoint.
//
// Every table of the ledger has to be in one of the lists: test/deployment-records.test.ts fails for one that isn't.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { quote, tablesOf } from "./checkpoint.ts";

export type Rule = "stays" | "as now" | "as then";
const RULES: ReadonlyArray<readonly [RegExp, Rule]> = [
  [/^(operation_|billing_|audit_log$)/, "stays"],
  [/^agent_(access_revocations|pair_manual|projects_unregistered)$/, "stays"],
  [/^(owner_reply_receipts|codex_question_receipts|message_purge_cleanup|development_reruns|initiative_suppression)$/, "stays"],
  [/^knowledge_(access_epochs|trust_exclusions|trust_events|read_debits|context_)/, "stays"],
  // An id that was given once is never given again, and a history has no gaps.
  [/^work_((designation|offer|review)_ids|scope_endings|scope_serial|events|task_history|policy_decisions|delegations|agent_requests)$/, "stays"],
  [/^(agent_|work_|team_|knowledge_|initiative_|development_|native_startup$)/, "as now"],
  [/^(files|sessions|events)$|^(session_|turn_|plan_reports$|workstream|organize|registry_)/, "as then"],
];
const PAUSE = "team_pause";
/** What becomes of a table in a restoration, or null for one nobody has thought about. */
export const ruleOf = (table: string): Rule | null => RULES.find(([names]) => names.test(table))?.[1] ?? null;

/** The owner's words for the ledger's tables, by how they begin, and whether the engine reads them again by itself. */
const KINDS: ReadonlyArray<readonly [RegExp, string, boolean]> = [
  [/^(files$|sessions$|events$|turn_|session_files$)/, "Sessions, turns and usage", true],
  [/^development_/, "Branches and checks", true],
  [/^(agent_(messages|exchange)|message_|owner_reply_|codex_question_)/, "Messages between agents", false],
  [/^agent_/, "Permissions of agents", false],
  [/^work_/, "Tasks, claims and reviews", false],
  [/^team_/, "Team runs", false],
  [/^knowledge_/, "Shared Memory", false],
  [/^(workstream|organize|session_|initiative_)/, "Workstreams", false],
  [/^billing_/, "Billing records", false],
  [/^operation_/, "Approvals of operations", false],
  [/^audit_log$/, "Audit record", false],
];
export const kindOf = (table: string): { what: string; again: boolean } => {
  const [, what, again] = KINDS.find(([begins]) => begins.test(table)) ?? [null, "Settings and other records", false];
  return { what, again };
};

/** How a table's rows are told apart, and the columns two ledgers have of it in common. */
function shape(db: DatabaseSync, table: string, other: string) {
  const columns = (schema: string) =>
    db.prepare("SELECT name, pk FROM pragma_table_info(?, ?) ORDER BY pk").all(table, schema) as Array<{ name: string; pk: number }>;
  const [mine, theirs] = [columns("main"), columns(other)];
  const keys = mine.filter((c) => Number(c.pk)).map((c) => quote(c.name));
  const rowid = !/WITHOUT\s+ROWID/i.test(String(db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table)?.sql));
  const key = keys.length ? keys : ["rowid"];
  const both = mine.filter((c) => theirs.some((x) => x.name === c.name)).map((c) => quote(c.name));
  return { rowid, both, rest: both.filter((c) => !keys.includes(c)), same: key.map((k) => `a.${k} IS b.${k}`).join(" AND ") };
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
    const there = new Set(tablesOf(db, "present"));
    for (const table of tablesOf(db)) {
      const rule = ruleOf(table);
      if (rule === "as then") continue;
      // One this version knows nothing of, or that is gone now: whether it still holds can't be told, so it doesn't.
      if (!there.has(table) || rule === null) add(table, db.prepare(`DELETE FROM main.${quote(table)}`).run().changes);
      else add(table, settle(db, table, rule));
    }
    references(db, add);
    if (tablesOf(db).includes(PAUSE)) add(PAUSE, db.prepare("UPDATE main.team_pause SET paused = 1, at = ? WHERE paused = 0").run(clock).changes);
    for (const { sql } of triggers) db.exec(sql);
    db.exec("COMMIT");
    db.exec("DETACH DATABASE present; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
    return changed;
  } finally {
    db.close();
  }
}

function settle(db: DatabaseSync, table: string, rule: Rule): number {
  const t = quote(table);
  const { rowid, both, rest, same } = shape(db, table, "present");
  let n = 0;
  if (rule === "as now") n += Number(db.prepare(`DELETE FROM main.${t} AS a WHERE NOT EXISTS (SELECT 1 FROM present.${t} b WHERE ${same})`).run().changes);
  if (rest.length) {
    const differs = rest.map((c) => `a.${c} IS NOT b.${c}`).join(" OR ");
    const theirs = both.map((c) => `b.${c}`).join(", ");
    const read = db.prepare(`SELECT ${rowid ? 'a.rowid AS "@rowid", ' : ""}a.*, ${theirs} FROM main.${t} a JOIN present.${t} b ON ${same} WHERE ${differs}`);
    read.setReadBigInts(true);
    // Where a name comes twice, the later one counts: the present value.
    const rows = read.all() as Array<Record<string, null | number | bigint | string | Uint8Array>>;
    db.exec(`DELETE FROM main.${t} AS a WHERE EXISTS (SELECT 1 FROM present.${t} b WHERE ${same} AND (${differs}))`);
    for (const { "@rowid": id, ...row } of rows) {
      const names = Object.keys(row);
      const into = [...(rowid && id !== undefined && !names.includes("rowid") ? ["rowid"] : []), ...names.map(quote)];
      const values = [...(into[0] === "rowid" ? [id!] : []), ...Object.values(row)];
      try {
        db.prepare(`INSERT INTO main.${t} (${into.join(", ")}) VALUES (${into.map(() => "?").join(", ")})`).run(...values);
      } catch (error) {
        // A state the earlier version has no word for. A grant without a state it knows isn't given.
        if (rule !== "as now" || (error as { errcode?: number }).errcode! % 256 !== 19) throw error;
      }
      n++;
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

/** A row that refers to one made since brings it along. One whose other end is gone now goes too. */
function references(db: DatabaseSync, add: (table: string, n: number | bigint) => void): void {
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
      if (tablesOf(db, "present").includes(parent)) {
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

/** What the ledger has now that the restored one won't, for one kind of record. */
export interface Lost {
  what: string;
  /** Rows made since, rows changed since (which would be as they were), and rows deleted since (which would be back). */
  added: number;
  changed: number;
  removed: number;
  /** Whether the engine reads it again by itself, from the agents' own files or from Git. */
  again: boolean;
}

/** What one ledger has that another doesn't, counted by primary key. Both are only read. */
export function lostBetween(now: string, other: string): Lost[] {
  const db = new DatabaseSync(now, { readOnly: true });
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
      const { what, again } = kindOf(table);
      const l = by.get(what) ?? { what, added: 0, changed: 0, removed: 0, again };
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
    return [...by.values()]
      .filter((l) => l.added || l.changed || l.removed)
      .sort((a, b) => Number(a.again) - Number(b.again) || b.added + b.changed - a.added - a.changed);
  } finally {
    db.close();
  }
}

/**
 * A digest of everything a restoration could lose, by kind. Two that are the same mean that nothing was added, changed
 * or deleted in between. What stays anyway isn't in it, nor what is read again.
 */
export function fingerprint(file: string): Record<string, string> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const by = new Map<string, ReturnType<typeof createHash>>();
    for (const table of tablesOf(db)) {
      const { what, again } = kindOf(table);
      if (again || ruleOf(table) === "stays") continue;
      if (!by.has(what)) by.set(what, createHash("sha256"));
      const hash = by.get(what)!;
      const columns = (db.prepare("SELECT name, pk FROM pragma_table_info(?)").all(table) as Array<{ name: string; pk: number }>).map((c) => c);
      const key = columns.filter((c) => Number(c.pk)).map((c) => quote(c.name));
      hash.update(`\n${table}\n`);
      const rows = db.prepare(
        `SELECT ${columns.map((c) => `quote(${quote(c.name)})`).join(" || ',' || ")} AS r FROM ${quote(table)} ORDER BY ${key.join(", ") || "rowid"}`,
      );
      for (const row of rows.iterate()) hash.update(`${row.r}\n`);
    }
    return Object.fromEntries([...by].map(([what, hash]) => [what, hash.digest("hex")]));
  } finally {
    db.close();
  }
}
