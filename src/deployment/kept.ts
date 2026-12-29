// What stays, and an earlier version has no place for (ADR 0010, decision 12). A restoration leaves such a ledger without
// the table, or without some of its columns: used approvals, withdrawn permissions, retries that were made. They mustn't
// be forgotten when a version that knows them runs again. So they are put aside in a file of their own beside the ledger,
// and the first start of such a version brings them back, before it does anything else.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEPT, quote, tablesOf } from "./checkpoint.ts";
import { columnsOf, endForbidden, endPolicies, NOTED, putRight, references, ruleOf, shape } from "./reconcile.ts";

interface Entry {
  id: number;
  /** The table, or "<table> of <another>": rows that belong to a record of the other one, and come back with it. */
  name: string;
  /** The columns the earlier version has no place for. Null: it has none for the whole table. */
  columns: string | null;
}
const entries = (db: DatabaseSync, schema: string) => db.prepare(`SELECT id, name, columns FROM ${schema}.kept ORDER BY id`).all() as unknown as Entry[];
const keyed = (db: DatabaseSync, schema: string, table: string) =>
  db.prepare("SELECT 1 FROM pragma_table_info(?, ?) WHERE pk > 0").get(table, schema) !== undefined;

/**
 * Writes to the file `to` what the ledger `now` has of what stays and the restored one, `ledger`, has no place for. What an
 * earlier restoration put aside (`before`) and no version has brought back yet goes with it. Says how many rows of each table.
 */
export function putAside(ledger: string, now: string, before: string, to: string, clock = Date.now()): Record<string, number> {
  rmSync(to, { force: true });
  const db = new DatabaseSync(to);
  const rows: Record<string, number> = {};
  try {
    db.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY, name TEXT NOT NULL, columns TEXT)");
    db.prepare("ATTACH DATABASE ? AS restored").run(ledger);
    db.prepare("ATTACH DATABASE ? AS present").run(now);
    const earlier = existsSync(before);
    if (earlier) db.prepare("ATTACH DATABASE ? AS earlier").run(before);
    db.exec("BEGIN");
    const add = db.prepare("INSERT INTO kept (name, columns) VALUES (?, ?)");
    const [has, there] = [new Set(tablesOf(db, "restored")), new Set(tablesOf(db, "present"))];
    for (const table of there) {
      if (ruleOf(table) !== "stays") continue;
      const known = has.has(table) ? new Set(columnsOf(db, "restored", table)) : null;
      const more = columnsOf(db, "present", table).filter((c) => !known?.has(c));
      if (!more.length) continue;
      const some = known ? ` WHERE ${more.map((c) => `${quote(c)} IS NOT NULL`).join(" OR ")}` : "";
      const n = Number(db.prepare(`SELECT count(*) AS n FROM present.${quote(table)}${some}`).get()!.n);
      if (!n) continue;
      const id = Number(add.run(table, known ? JSON.stringify(more) : null).lastInsertRowid);
      // Where a table has no key of its own, its rows are told apart by the number SQLite gave them.
      const number = keyed(db, "present", table) ? "" : 'rowid AS "rowid", ';
      db.exec(`CREATE TABLE main.rows_${id} AS SELECT ${number}* FROM present.${quote(table)}${some}`);
      rows[table] = n;
    }
    for (const n of NOTED) {
      if (!there.has(n.with) || has.has(n.with)) continue;
      const noted = n.rows("present", columnsOf(db, "present", n.into), clock);
      const more = Number(db.prepare(`SELECT count(*) AS n FROM (${noted})`).get()!.n);
      if (!more) continue;
      const own = n.into === n.with;
      const id = Number(add.run(own ? n.into : `${n.into} of ${n.with}`, null).lastInsertRowid);
      db.exec(`CREATE TABLE main.rows_${id} AS ${noted}`);
      if (own) rows[n.into] = (rows[n.into] ?? 0) + more;
    }
    if (earlier)
      for (const e of entries(db, "earlier")) {
        const id = Number(add.run(e.name, e.columns).lastInsertRowid);
        db.exec(`CREATE TABLE main.rows_${id} AS SELECT * FROM earlier.rows_${e.id}`);
        rows[e.name] = Math.max(rows[e.name] ?? 0, Number(db.prepare(`SELECT count(*) AS n FROM main.rows_${id}`).get()!.n));
      }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  if (!Object.keys(rows).length) rmSync(to, { force: true });
  return rows;
}

/**
 * Brings back what was put aside and this ledger has a place for again, in one transaction. What it has none for stays
 * aside, also a column of a table that is there again. Done twice before anything else is written, it changes nothing more. It throws where a row can't come back: an
 * engine that went on without it would allow again what was used or taken away.
 */
export function bringBack(db: DatabaseSync, dataDir: string): Record<string, number> {
  const file = join(dataDir, KEPT);
  const back: Record<string, number> = {};
  if (!existsSync(file)) return back;
  try {
    // By the name that the rules of a restoration use for where rows come from.
    db.prepare("ATTACH DATABASE ? AS present").run(file);
    try {
      const all = entries(db, "present");
      /** What still waits of each that was brought back: the columns this version has no place for either. */
      const left = new Map<number, string[]>();
      if (!all.length) return back;
      db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON");
      try {
        const triggers = db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
        for (const { name } of triggers) db.exec(`DROP TRIGGER main.${quote(name)}`);
        const there = new Set(tablesOf(db));
        for (const e of all) {
          const [table, of = table] = e.name.split(" of ") as [string, string?];
          if (!there.has(table) || !there.has(of)) continue;
          const [t, rows] = [quote(table), `present.rows_${e.id}`];
          const mine = new Set(columnsOf(db, "main", table));
          const { both, same, rowid, keyed } = shape(db, table, "present", `rows_${e.id}`);
          const names = e.columns === null ? columnsOf(db, "present", `rows_${e.id}`) : (JSON.parse(e.columns) as string[]);
          let n: number | bigint;
          if (e.columns === null) {
            const number = rowid && !keyed ? "rowid, " : "";
            const list = `${number}${both.join(", ")}`;
            n = db
              .prepare(`INSERT INTO main.${t} (${list}) SELECT ${list} FROM ${rows} b WHERE NOT EXISTS (SELECT 1 FROM main.${t} a WHERE ${same})`)
              .run().changes;
          } else {
            const more = names.filter((c) => mine.has(c)).map(quote);
            if (!more.length) continue;
            const set = more.map((c) => `${c} = (SELECT b.${c} FROM ${rows} b WHERE ${same})`).join(", ");
            n = db.prepare(`UPDATE main.${t} AS a SET ${set} WHERE EXISTS (SELECT 1 FROM ${rows} b WHERE ${same})`).run().changes;
          }
          if (Number(n)) back[table] = (back[table] ?? 0) + Number(n);
          const waits = names.filter((c) => !mine.has(c) && c !== "rowid");
          const some = waits.length && db.prepare(`SELECT 1 FROM ${rows} WHERE ${waits.map((c) => `${quote(c)} IS NOT NULL`).join(" OR ")} LIMIT 1`).get();
          left.set(e.id, some ? waits : []);
        }
        // Only of what was content, and went back: a row that says something of one that isn't there any more.
        references(db, () => {});
        const came = new Set(Object.keys(back));
        putRight(db, came, () => {});
        for (const { sql } of triggers) db.exec(sql);
        endPolicies(db, came, Date.now(), () => {});
        if (came.has("team_coordination_approvals")) endForbidden(db, Date.now());
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      const [forget, narrow] = [db.prepare("DELETE FROM present.kept WHERE id = ?"), db.prepare("UPDATE present.kept SET columns = ? WHERE id = ?")];
      for (const [id, columns] of left) columns.length ? narrow.run(JSON.stringify(columns), id) : forget.run(id);
      return back;
    } finally {
      db.exec("DETACH DATABASE present");
    }
  } catch (error) {
    throw new Error(`What was kept when an earlier version was put back can't be brought back: ${(error as Error).message} It is in ${file}.`);
  }
}
