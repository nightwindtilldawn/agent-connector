import { randomUUID } from "node:crypto";
import { writeTransaction } from "../transaction.ts";
import type { Db } from "../db.ts";
import { model } from "./claude-messages.ts";
import type { ClaudeView } from "./workbench.ts";

type Status = ClaudeView["status"];
type Entry = { id: string; prompt: string; text: string; status: Status; task: string | null; limited: number; notice: string | null };

// Only the dedicated offline conversation database has this journal. The main
// ledger and supervised trial have distinct owners and migration histories.
export function journal(db: Db, account: string, initialModel?: string) {
  const selected = () => db.prepare("SELECT id FROM chat_selected WHERE account=?").get(account)?.id as string | undefined;
  function select(id: string) {
    if (!db.prepare("SELECT 1 FROM chat_sessions WHERE account=? AND id=?").get(account, id)) throw Error("Session unavailable.");
    db.prepare("INSERT INTO chat_selected VALUES (?,?) ON CONFLICT(account) DO UPDATE SET id=excluded.id").run(account, id);
  }
  function create(choice = initialModel) {
    const id = randomUUID();
    db.prepare("INSERT INTO chat_sessions VALUES (?,?,?)").run(id, account, "New conversation");
    if (choice) db.prepare("INSERT INTO chat_models VALUES (?,?)").run(id, choice);
    select(id);
  }
  writeTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_sessions(id TEXT PRIMARY KEY,account TEXT NOT NULL,title TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_models(session TEXT PRIMARY KEY REFERENCES chat_sessions(id),model TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_breakdown(task TEXT PRIMARY KEY REFERENCES billing_tasks(id),cached INTEGER NOT NULL,reasoning INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS chat_selected(account TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES chat_sessions(id)) STRICT;
      CREATE TABLE IF NOT EXISTS chat_turns(id TEXT PRIMARY KEY,session TEXT NOT NULL REFERENCES chat_sessions(id),prompt TEXT NOT NULL,
        text TEXT NOT NULL,status TEXT NOT NULL,task TEXT UNIQUE REFERENCES billing_tasks(id),limited INTEGER NOT NULL DEFAULT 0,notice TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS chat_session ON chat_turns(session);
      UPDATE chat_turns SET status='failed',notice='Interrupted before completion. No request was retried. Check the budget for pending usage.'
      WHERE status IN ('running','approval');
    `);
    if (!selected()) create();
  });

  function measurement(task: string | null, choice: string) {
    if (!task) return;
    const row = db
      .prepare(`SELECT SUM(u.input) AS input,SUM(u.output) AS output,SUM(u.micros) AS micros,g.completed
      FROM billing_gateway_usage u JOIN billing_gateway_prompts g ON g.task=u.task WHERE u.task=? AND g.disputed=0 GROUP BY g.task`)
      .get(task);
    if (!row) return;
    const split = initialModel && db.prepare("SELECT cached,reasoning FROM chat_breakdown WHERE task=?").get(task);
    return {
      model: choice,
      ...(split ? { cached: Number(split.cached), reasoning: Number(split.reasoning) } : {}),
      input: Number(row.input),
      output: Number(row.output),
      micros: Number(row.micros),
      provisional: row.completed !== null,
    };
  }
  return {
    select,
    create: (choice?: string) => writeTransaction(db, () => create(choice)),
    split(task: string, cached: number, reasoning: number) {
      db.prepare("INSERT INTO chat_breakdown VALUES (?,?,?)").run(task, cached, reasoning);
    },
    start(prompt: string) {
      return writeTransaction(db, () => {
        const id = randomUUID();
        const session = selected()!;
        db.prepare("UPDATE chat_sessions SET title=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM chat_turns WHERE session=?)").run(
          [...prompt.trim().replace(/\s+/g, " ")].slice(0, 60).join(""),
          session,
          session,
        );
        db.prepare("INSERT INTO chat_turns(id,session,prompt,text,status) VALUES(?,?,?,'','running')").run(id, session, prompt);
        return id;
      });
    },
    bind(id: string, task: string) {
      if (db.prepare("UPDATE chat_turns SET task=? WHERE id=? AND task IS NULL AND status='running'").run(task, id).changes !== 1) throw Error();
    },
    save(id: string, text: string, status: Status, limited = false, notice?: string) {
      if (
        db
          .prepare("UPDATE chat_turns SET text=?,status=?,limited=?,notice=? WHERE id=? AND status IN ('running','approval')")
          .run(text, status, Number(limited), notice ?? null, id).changes !== 1
      )
        throw Error();
    },
    view() {
      const id = selected()!;
      const sessions = db.prepare("SELECT id,title FROM chat_sessions WHERE account=? ORDER BY rowid DESC").all(account) as { id: string; title: string }[];
      const entries = db.prepare("SELECT * FROM chat_turns WHERE session=? ORDER BY rowid").all(id) as Entry[];
      const last = entries.at(-1);
      const choice = initialModel ? String(db.prepare("SELECT model FROM chat_models WHERE session=?").get(id)?.model) : model;
      const turns = entries.map(({ prompt, text, status, task }) => ({ prompt, text, status, measurement: measurement(task, choice) }));
      return {
        model: choice,
        id,
        sessions,
        turns,
        status: last?.status ?? "idle",
        notice: last?.notice ?? undefined,
        canContinue: last?.status === "partial" && !!last.limited && !!last.text.trim() && !!turns.at(-1)?.measurement?.provisional,
      };
    },
  };
}
