// What sessions are told of overlaps, checks and integrations. A notice is a row, read by pull with the `development`
// tool. Where the owner lets notices wake a session, one short fixed message goes through the messenger's own engine
// sender: its guards, limiters (a team run's turn limit and the pauses), journal and billing gate all apply, and it never
// carries a branch's name, a path or a run's output. Nothing here retries, schedules or opens a session.
//
// Whom it is for is asked twice, by the same rule (Branches.audience): when it is written, and when it is counted, handed
// over or sent. In between a session can have lost the task, given its branch away or stopped leading. Then it hears
// nothing of it any more, and what it says of who has the task is worked out when it is read. Whether it is still about
// how things are is asked just then too: what isn't, or can't be judged now, is kept back until a record settles it. One
// that works in another project for now isn't woken: it could read nothing of it there. What waits for it stays until it
// is back.
//
// A message whose arrival nobody can confirm isn't sent again. Once it had the time to be read, those who lead are told
// the same in its place, and where that can't be either, the owner is shown it (passOn, unheard).
import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import type { EngineSender } from "../messaging/messenger.ts";
import { writeTransaction } from "../transaction.ts";
import type { NoticeView, UnheardView } from "./types.ts";

export type NoticeKind = NoticeView["kind"];
/** The whole text. Only the notice's own id is put in. */
export const NOTICE_TEXT = "Agent Connector development notice {id}: a finding about your branch is waiting. Call development with action status.";
/** One session is woken no more often than this, however much there is to tell it. */
export const WAKE_EVERY_MS = 10 * 60_000;
/** A message the session hasn't acted on holds the next one back this long, and no longer: it may never be read. */
export const UNREAD_MS = 60 * 60_000;
/** Findings nobody has to act on at once are read when the session next looks, and never wake it. */
const QUIET: readonly NoticeKind[] = ["overlap", "ci-verified"];

/** What those who lead are told under in place of a session that may not have heard of it, before that notice's own id. */
const UNHEARD = "unheard:";

interface Row {
  id: string;
  project: string;
  session: string;
  kind: NoticeKind;
  about: string;
  key: string;
  branches: string;
  facts: string;
  state: "waiting" | "sent" | "seen" | "void";
  message: string | null;
  at: number;
  sent_at: number | null;
}
export interface NoticesDeps {
  /** The sessions that lead these branches now. Without it: nobody. */
  leaders?(project: string, refs: readonly string[]): readonly string[];
  /** Whether news of a kind about these branches, by their names, is for a session now (Branches.audience). */
  concerns(project: string, session: string): (refs: readonly string[], kind: NoticeKind) => boolean;
  /** What it says by now, where that follows from who has the branch's task. Without it: what was written down. */
  facts?(project: string, kind: NoticeKind, facts: Record<string, unknown>): Record<string, unknown>;
  /** Whether what a notice says is about how things are, by what is known now (Development.current). */
  current(project: string, notice: { kind: NoticeKind; about: string; facts: Record<string, unknown> }): boolean;
  /** The project a session's folder is in, as the claims place it. */
  projectOf(workspace: string | null): string | null;
  clock?: () => number;
}

export class Notices {
  private readonly db: Db;
  private readonly deps: NoticesDeps;
  private readonly clock: () => number;

  constructor(db: Db, deps: NoticesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  /** Whether a folder is somewhere else than in the project, or can't be read now. One that isn't known says nothing. */
  private elsewhere(project: string, folder: unknown): boolean {
    if (typeof folder !== "string" || !folder) return false;
    try {
      return this.deps.projectOf(folder) !== project;
    } catch {
      return true;
    }
  }

  /**
   * Records it for each session, inside the caller's transaction. A session that was told this key before isn't told again.
   * One that was withdrawn before it was read told nobody, and waits again. Its last message still counts: the next one
   * keeps its distance, and where nobody can say whether that one arrived, no other is sent. `branches`: the names of
   * those it is about.
   */
  tell(
    project: string,
    sessions: Iterable<string | null>,
    kind: NoticeKind,
    about: string,
    key: string,
    branches: readonly string[],
    facts: Record<string, unknown>,
  ): number {
    let told = 0;
    const add = this.db.prepare(
      "INSERT OR IGNORE INTO development_notices (id, project, session, kind, about, key, branches, facts, state, message, sent_at, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // A settled row is never changed. This one makes way for one in its place, and one that was read stays.
    const withdrawn = this.db.prepare(
      `DELETE FROM development_notices WHERE project = ? AND session = ? AND key = ? AND state = 'void' RETURNING id, message, sent_at`,
    );
    const known = this.db.prepare("SELECT 1 FROM agent_messages WHERE id = ? AND state IN ('observed', 'failed')");
    for (const session of new Set(sessions)) {
      if (!session) continue;
      const before = withdrawn.get(project, session, key) as Pick<Row, "id" | "message" | "sent_at"> | undefined;
      const [id, message, sentAt] = [before?.id ?? `dn-${randomUUID().slice(0, 12)}`, before?.message ?? null, before?.sent_at ?? null];
      const its = [id, project, session, kind, about, key, JSON.stringify(branches), JSON.stringify(facts)] as const;
      told += Number(add.run(...its, message === null || known.get(message) ? "waiting" : "sent", message, sentAt, this.clock()).changes);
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

  /** The same of everything of one kind in a project but what is about these. */
  only(project: string, kind: NoticeKind, about: readonly string[]): void {
    this.db
      .prepare(
        "UPDATE development_notices SET state = 'void', settled_at = ? WHERE project = ? AND kind = ? AND settled_at IS NULL AND about NOT IN (SELECT value FROM json_each(?))",
      )
      .run(this.clock(), project, kind, JSON.stringify(about));
  }

  private current(project: string, { kind, about, facts }: Pick<Row, "kind" | "about" | "facts">): boolean {
    return this.deps.current(project, { kind, about, facts: JSON.parse(facts) });
  }

  /** What waits for a session and holds now, and whether it still concerns it. */
  private open(project: string, session: string): Array<Row & { its: boolean }> {
    const rows = (
      this.db
        .prepare("SELECT * FROM development_notices WHERE project = ? AND session = ? AND settled_at IS NULL ORDER BY at, kind, id")
        .all(project, session) as unknown as Row[]
    ).filter((r) => this.current(project, r));
    if (!rows.length) return [];
    const concerns = this.deps.concerns(project, session);
    return rows.map((r) => ({ ...r, its: this.isFor(project, r, concerns) }));
  }
  /**
   * Whether it is for its session now. What stands in for another session's news is for whoever leads there, and only while
   * that may still not have arrived: not once it was read, or is no longer for that session either.
   */
  private isFor(project: string, r: Row, concerns = this.deps.concerns(project, r.session)): boolean {
    const refs = JSON.parse(r.branches) as string[];
    if (!r.key.startsWith(UNHEARD)) return concerns(refs, r.kind);
    const first = this.row(r.key.slice(UNHEARD.length));
    return !!first && this.unsure(project, first) && (this.deps.leaders?.(project, refs) ?? []).includes(r.session);
  }
  private settle(id: string, state: "seen" | "void") {
    this.db.prepare("UPDATE development_notices SET state = ?, settled_at = ? WHERE id = ?").run(state, this.clock(), id);
  }

  /** Hands a session what waits for it, once. What doesn't concern it any more is void, and it hears nothing of it. */
  take(project: string, session: string): NoticeView[] {
    return writeTransaction(this.db, () => {
      const rows = this.open(project, session);
      for (const r of rows) this.settle(r.id, r.its ? "seen" : "void");
      return rows.flatMap((r) => {
        const { id, kind, about } = r;
        const notHeardBy = r.key.startsWith(UNHEARD) && this.row(r.key.slice(UNHEARD.length))?.session;
        const facts = this.deps.facts?.(project, kind, JSON.parse(r.facts)) ?? JSON.parse(r.facts);
        return r.its ? [{ ...{ id, kind, about }, ...(notHeardBy && { notHeardBy }), facts, at: Number(r.at) }] : [];
      });
    });
  }
  private row(id: string): Row | undefined {
    return this.db.prepare("SELECT * FROM development_notices WHERE id = ?").get(id) as Row | undefined;
  }

  waiting(project: string, session: string): number {
    return this.open(project, session).filter((r) => r.its).length;
  }

  /** What doesn't concern its session any more is void: nobody is woken for it, and it holds nothing else back. */
  private retire(project: string): void {
    writeTransaction(this.db, () => {
      const sessions = this.db.prepare("SELECT DISTINCT session FROM development_notices WHERE project = ? AND settled_at IS NULL").all(project);
      for (const { session } of sessions) for (const r of this.open(project, String(session))) if (!r.its) this.settle(r.id, "void");
    });
  }

  /** Whether nobody can say if a message of it arrived, and its session has had the time to read it. */
  private uncertain({ state, message, sent_at }: Row): boolean {
    if (state !== "sent" || Number(sent_at) > this.clock() - UNREAD_MS) return false;
    return this.db.prepare("SELECT state FROM agent_messages WHERE id = ?").get(message)?.state === "uncertain";
  }
  /** The same of one that still holds and is still its session's. */
  private unsure(project: string, row: Row): boolean {
    return this.uncertain(row) && this.current(project, row) && this.isFor(project, row);
  }

  /**
   * What holds and may not have reached the session it was for, with the sessions that lead there and those of them that
   * were told of the same: in its place, or beside it where it leads there too. Nothing of this is kept anywhere: it
   * follows from the notices and from the messenger's journal.
   */
  private unconfirmed(project: string): Array<{ row: Row; leaders: string[]; told: Row[] }> {
    const sent = this.db
      .prepare(
        `SELECT * FROM development_notices WHERE project = ? AND state = 'sent' AND substr(key, 1, ${UNHEARD.length}) <> '${UNHEARD}' ORDER BY sent_at, id`,
      )
      .all(project) as unknown as Row[];
    return sent.flatMap((row) => {
      const refs = JSON.parse(row.branches) as string[];
      if (!this.unsure(project, row)) return [];
      const leading = this.deps.leaders?.(project, refs) ?? [];
      const told = this.db
        .prepare("SELECT * FROM development_notices WHERE project = ? AND key IN (?, ?) AND state <> 'void'")
        .all(project, UNHEARD + row.id, leading.includes(row.session) ? row.key : null) as unknown as Row[];
      const leaders = leading.filter((session) => session !== row.session);
      return [{ row, leaders, told: told.filter((t) => leaders.includes(t.session)) }];
    });
  }

  /**
   * News whose arrival nobody can confirm is never sent to its session again. Once that had the time to read it and
   * didn't, those who lead are told the same once in its place, with whom it may not have reached. One that comes to lead
   * later is told then.
   */
  passOn(project: string): void {
    writeTransaction(this.db, () => {
      for (const { row, leaders, told } of this.unconfirmed(project)) {
        const others = leaders.filter((session) => !told.some((t) => t.session === session));
        this.tell(project, others, row.kind, row.about, UNHEARD + row.id, JSON.parse(row.branches), JSON.parse(row.facts));
      }
    });
  }

  /** What is left for the owner to see: nobody leads there, or none of those who do can be said to have heard of it. */
  unheard(project: string): UnheardView[] {
    return this.unconfirmed(project).flatMap(({ row: { id, kind, session, branches, sent_at }, told }) =>
      told.every((t) => this.uncertain(t)) ? [{ id, kind, session, branches: JSON.parse(branches), at: Number(sent_at) }] : [],
    );
  }

  /**
   * Wakes each session that has something to act on: with one message for all of it, no sooner than WAKE_EVERY_MS after
   * the last, and not within UNREAD_MS of one it hasn't read. What holds a message back (a pause, a limit, billing, a
   * closed session) leaves the notice waiting, to be read by pull or tried at a later pass. It becomes `sent` in the
   * transaction that journals its message, so an engine that stops there never sends it again.
   *
   * `may`: whether the owner still wants sessions woken in a project. Serving one session takes a while, so it is asked for
   * each, and again up to the moment its message leaves. Once it is turned off, what waits is only read by pull.
   */
  async wake(projects: readonly string[], send: EngineSender, may: (project: string) => boolean): Promise<number> {
    const now = this.clock();
    // A message that definitely didn't arrive told nobody. Any other word on it, "uncertain" too, leaves it sent.
    this.db
      .prepare(
        "UPDATE development_notices SET state = 'waiting' WHERE state = 'sent' AND EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = message AND m.state = 'failed')",
      )
      .run();
    let sent = 0;
    for (const project of projects) {
      if (!may(project)) continue;
      this.retire(project);
      const waiting = this.db
        .prepare(
          `SELECT * FROM development_notices n WHERE n.project = ? AND n.state = 'waiting' AND n.kind NOT IN (${QUIET.map(() => "?").join()})
             AND NOT EXISTS (SELECT 1 FROM development_notices o WHERE o.session = n.session AND (o.sent_at > ? OR (o.state = 'sent' AND o.sent_at > ?)))
           ORDER BY n.session, n.id`,
        )
        .all(project, ...QUIET, now - WAKE_EVERY_MS, now - UNREAD_MS) as unknown as Row[];
      const due = new Map<string, string>();
      for (const r of waiting) if (!due.has(r.session) && this.current(project, r)) due.set(r.session, r.id);
      for (const [session, id] of due) {
        if (!may(project)) break;
        const at = session.indexOf(":");
        const row = this.db.prepare("SELECT * FROM development_notices WHERE id = ? AND state = ?");
        const folder = () => this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session)?.cwd;
        /** What speaks against it by now. */
        const against = (state: "waiting" | "sent", at: unknown): string | undefined => {
          if (!may(project)) return "Waking sessions for this was turned off.";
          if (this.elsewhere(project, at)) return "The session works in another project now.";
          const now = row.get(id, state) as unknown as Row | undefined;
          const holds = !!now && this.current(project, now) && this.isFor(project, now);
          return holds ? undefined : "The finding no longer holds, was read, or is somebody else's now.";
        };
        const before = row.get(id, "waiting") as { message: string | null } | undefined;
        if (!before) continue; // read since
        const result = await send(
          {
            key: `development:${id}:${before.message ?? "first"}`,
            project,
            to: { agent: session.slice(0, at), sessionId: session.slice(at + 1) },
            text: NOTICE_TEXT.replace("{id}", id),
            before: () => against("waiting", folder()) ?? null,
            accepted: (message) => {
              this.db
                .prepare("UPDATE development_notices SET state = 'sent', message = ?, sent_at = ? WHERE id = ? AND state = 'waiting'")
                .run(message, now, id);
              return undefined;
            },
            lastLook: ({ folderNow }) => against("sent", folderNow()),
          },
          now,
        );
        if (!("heldBack" in result) && result.state !== "failed") sent++;
      }
    }
    return sent;
  }
}
