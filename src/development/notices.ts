// What sessions are told of overlaps, checks and integrations. A notice is a row, read by pull with the `development`
// tool. Where the owner lets notices wake a session, one short fixed message goes through the messenger's own engine
// sender: its guards, limiters (a team run's turn limit and the pauses), journal and billing gate all apply, and it never
// carries a branch's name, a path or a run's output. Nothing here retries, schedules or opens a session.
import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import type { EngineSender } from "../messaging/messenger.ts";
import type { NoticeView } from "./types.ts";

export type NoticeKind = NoticeView["kind"];
/** The whole text. Only the notice's own id is put in. */
export const NOTICE_TEXT = "Agent Connector development notice {id}: a finding about your branch is waiting. Call development with action status.";
/** One session is woken no more often than this, however much there is to tell it. */
export const WAKE_EVERY_MS = 10 * 60_000;
/** A message the session hasn't acted on holds the next one back this long, and no longer: it may never be read. */
export const UNREAD_MS = 60 * 60_000;
/** Findings nobody has to act on at once are read when the session next looks, and never wake it. */
const QUIET: readonly NoticeKind[] = ["overlap", "ci-verified"];

interface Row {
  id: string;
  project: string;
  session: string;
  kind: NoticeKind;
  about: string;
  facts: string;
  at: number;
}

export class Notices {
  private readonly db: Db;
  private readonly clock: () => number;

  constructor(db: Db, clock: () => number = Date.now) {
    this.db = db;
    this.clock = clock;
  }

  /**
   * Records it for each session, inside the caller's transaction. A session that was told this key before isn't told again.
   * One that was withdrawn before anybody heard of it told nobody.
   */
  tell(project: string, sessions: Iterable<string | null>, kind: NoticeKind, about: string, key: string, facts: Record<string, unknown>): number {
    let told = 0;
    const add = this.db.prepare(
      "INSERT OR IGNORE INTO development_notices (id, project, session, kind, about, key, facts, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?)",
    );
    const unheard = this.db.prepare("DELETE FROM development_notices WHERE session = ? AND key = ? AND state = 'void' AND message IS NULL");
    for (const session of new Set(sessions)) {
      if (!session) continue;
      unheard.run(session, key);
      told += Number(add.run(`dn-${randomUUID().slice(0, 12)}`, project, session, kind, about, key, JSON.stringify(facts), this.clock()).changes);
    }
    return told;
  }

  /** What is known now of something nobody has read about yet. */
  renew(about: string, kind: NoticeKind, facts: Record<string, unknown>): void {
    this.db
      .prepare("UPDATE development_notices SET facts = $facts WHERE about = $about AND kind = $kind AND settled_at IS NULL AND facts <> $facts")
      .run({ $facts: JSON.stringify(facts), $about: about, $kind: kind });
  }

  /** What a record says no longer holds: nobody is told of it any more. */
  withdraw(about: string, kinds?: readonly NoticeKind[]): void {
    const kept = kinds ? ` AND kind IN (${kinds.map(() => "?").join()})` : "";
    this.db
      .prepare(`UPDATE development_notices SET state = 'void', settled_at = ? WHERE about = ? AND settled_at IS NULL${kept}`)
      .run(this.clock(), about, ...(kinds ?? []));
  }

  /** Hands a session what waits for it, once. */
  take(project: string, session: string): NoticeView[] {
    const rows = this.db
      .prepare(
        "SELECT id, project, session, kind, about, facts, at FROM development_notices WHERE project = ? AND session = ? AND settled_at IS NULL ORDER BY at, kind, id",
      )
      .all(project, session) as unknown as Row[];
    const settle = this.db.prepare("UPDATE development_notices SET state = 'seen', settled_at = ? WHERE id = ?");
    for (const r of rows) settle.run(this.clock(), r.id);
    return rows.map((r) => ({ id: r.id, kind: r.kind, about: r.about, facts: JSON.parse(r.facts), at: Number(r.at) }));
  }

  waiting(project: string, session: string): number {
    return Number(
      this.db.prepare("SELECT count(*) AS n FROM development_notices WHERE project = ? AND session = ? AND settled_at IS NULL").get(project, session)?.n ?? 0,
    );
  }

  /**
   * Wakes each session that has something to act on: with one message for all of it, no sooner than WAKE_EVERY_MS after
   * the last, and not within UNREAD_MS of one it hasn't read. What holds a message back (a pause, a limit, billing, a
   * closed session) leaves the notice waiting, to be read by pull or tried at a later pass. It becomes `sent` in the
   * transaction that journals its message, so an engine that stops there never sends it again.
   */
  async wake(projects: readonly string[], send: EngineSender): Promise<number> {
    const now = this.clock();
    // A message that definitely didn't arrive told nobody. Any other word on it, "uncertain" too, leaves it sent.
    this.db
      .prepare(
        "UPDATE development_notices SET state = 'waiting' WHERE state = 'sent' AND EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = message AND m.state = 'failed')",
      )
      .run();
    let sent = 0;
    for (const project of projects) {
      const due = this.db
        .prepare(
          `SELECT min(n.id) AS id, n.session FROM development_notices n WHERE n.project = ? AND n.state = 'waiting' AND n.kind NOT IN (${QUIET.map(() => "?").join()})
             AND NOT EXISTS (SELECT 1 FROM development_notices o WHERE o.session = n.session AND (o.sent_at > ? OR (o.state = 'sent' AND o.sent_at > ?)))
           GROUP BY n.session`,
        )
        .all(project, ...QUIET, now - WAKE_EVERY_MS, now - UNREAD_MS) as Array<{ id: string; session: string }>;
      for (const { id, session } of due) {
        const at = session.indexOf(":");
        const still = this.db.prepare("SELECT message FROM development_notices WHERE id = ? AND state = ?");
        const before = still.get(id, "waiting") as { message: string | null } | undefined;
        if (!before) continue; // read since
        const result = await send(
          {
            key: `development:${id}:${before.message ?? "first"}`,
            to: { agent: session.slice(0, at), sessionId: session.slice(at + 1) },
            text: NOTICE_TEXT.replace("{id}", id),
            before: () => (still.get(id, "waiting") ? null : "gone"),
            accepted: (message) => {
              this.db
                .prepare("UPDATE development_notices SET state = 'sent', message = ?, sent_at = ? WHERE id = ? AND state = 'waiting'")
                .run(message, now, id);
              return undefined;
            },
            lastLook: () => (still.get(id, "sent") ? undefined : "The finding no longer holds, or was read."),
          },
          now,
        );
        if (!("heldBack" in result) && result.state !== "failed") sent++;
      }
    }
    return sent;
  }
}
