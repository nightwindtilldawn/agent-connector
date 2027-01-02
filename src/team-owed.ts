// Team, milestone 6: what a session still owes its run (docs/adr/0007-team-coordination-loop.md, "Unfinished work is
// raised again only after progress"; docs/team.md).
//
// A cause for a wake-up arises once, with its event, and the recipient's own list_tasks call settles it. So a session
// that read its tasks and then ended its turn, or was cut off, would never be asked again for what it left. This is
// the one rule for that, whatever the session's part in the run. When its turn has ended, what it still has to do in
// the run is raised once more, all of it in one wake-up, if it worked on the run since it was told of it, or if it
// was never told of it twice. That wake-up goes a minute after the turn ended, or with whatever else the session is
// woken for before that. Otherwise the engine stops: it is recorded as a stall, which lists it for the owner and
// tells the run's leader once. So a session that does nothing gets at most one turn more for each item, and every
// other turn follows work it did. The run's turn limit bounds both.
//
// Nothing here keeps a place of its own in time: each pass reads the ledger as it is (what the session was told, its
// turn records, its events) and writes only what has become true. So a pass that comes late, after a restart or once
// a pause is over, decides as one in time would have. Like the rest of Team's work it runs inside a transaction of
// WorkClaims', sends nothing and starts no turn.
import { TEAM_DEFAULTS } from "./api-types.ts";
import { newsOf } from "./team-blockers.ts";
import type { Owed } from "./team-owes.ts";
import { PROVIDER_TRIES, type ProviderStop } from "./team-provider-stops.ts";
import { followQuietTurns } from "./team-quiet-turns.ts";
import { noteResults } from "./team-waits.ts";
import {
  type LedgerPlace,
  openStalls,
  silentSince,
  type Stall,
  stallStands,
  type TeamWorkHost,
  teamTasks,
  tellsOf,
  type ToldCause,
  troublesOf,
} from "./team-work.ts";
import { turnAct } from "./team-wakes.ts";
import { lastTurn } from "./turn-records.ts";
import { storedProgressReport } from "./working-reports.ts";

/**
 * What moves a run's work on, as the ledger records it: [action, outcome]. Only what is here counts, so a kind of event
 * added later doesn't count by itself. A refused call moved nothing, whatever it asked for. Neither did reading, asking
 * again for what was already granted, or giving a claim back. Its reports on a claim count as `reported` says.
 */
const PROGRESS: ReadonlyArray<readonly [action: string, outcome: string]> = [
  ["claim", "active"],
  ["propose", "pending"],
  ["review-verdict", "approved"],
  ["review-verdict", "changes-requested"],
];

/** How long a question to the project's coordinator that nobody answers keeps the leader that asked from being told again. */
const ASKED_MS = 60 * 60_000;
/**
 * Whether words name a task by its whole id. One id can begin another: `r1-sort`, `r1-sort.command`, `r1-sort--old`. So
 * what goes on with a letter or a number, also after points and hyphens, isn't this one, and neither is a place where a
 * longer id of the run stands (`ids`): a full stop can end a sentence and an id.
 */
const names = (words: string, id: string, ids: readonly string[]) => {
  for (let at = words.indexOf(id); at >= 0; at = words.indexOf(id, at + 1)) {
    const [before, after] = [words.slice(Math.max(0, at - 41), at), words.slice(at + id.length, at + id.length + 41)];
    if (/[a-z0-9][._-]*$/i.test(before) || /^[._-]*[a-z0-9]/i.test(after)) continue;
    if (!ids.some((other) => other.length > id.length && other.startsWith(id) && words.startsWith(other, at))) return true;
  }
  return false;
};

/** Whether the session's provider stopped it so often in a row that it isn't asked again by itself. */
const givenUp = (stop: ProviderStop | null) => stop !== null && stop.turns >= PROVIDER_TRIES;

interface Led {
  id: string;
  /** The session of the designation that leads it now, or null. */
  leader: string | null;
}

export class TeamOwed {
  private readonly host: TeamWorkHost;
  /** Records that a task was listed for the owner, and names that event (TeamWork.held). */
  private readonly held: (task: string, reason: string, at: number) => string;
  /** Whether a turn is known to have changed a file itself (TeamWork.changed). */
  private readonly changed: (turn: number) => boolean;
  /** The runs' sessions with the last turn of each, as `turnsEnded` last found them. */
  private ended = "";

  constructor(host: TeamWorkHost, held: (task: string, reason: string, at: number) => string, changed: (turn: number) => boolean) {
    this.host = host;
    this.held = held;
    this.changed = changed;
  }

  private rows<T>(sql: string, ...args: Array<string | number>): T[] {
    return this.host.db.prepare(sql).all(...args) as T[];
  }
  private row<T>(sql: string, ...args: Array<string | number>): T | undefined {
    return this.host.db.prepare(sql).get(...args) as T | undefined;
  }

  /** The runs the engine acts for now: running, with Team and agents on in their projects, and not under Pause all. */
  private runs(): Led[] {
    if (!this.host.automatic || !this.host.causes?.told) return [];
    return this.rows<Led>(
      `SELECT r.id, (SELECT d.session FROM work_designations d WHERE d.id = r.leader AND d.state = 'live') AS leader
         FROM team_runs r JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
        WHERE r.state = 'running' AND (SELECT paused FROM team_pause WHERE id = 1) = 0 ORDER BY r.started_at, r.id`,
    );
  }

  /**
   * Whether a turn of a session that has a part in a run ended since this was last asked: the caller then makes a
   * pass. The housekeeping pass finds whatever this misses.
   */
  turnsEnded(): boolean {
    const runs = this.runs();
    const tasks = runs.length ? teamTasks(this.host.db) : [];
    const holders = tasks.length ? this.rows<{ session: string }>("SELECT session FROM work_claims WHERE state = 'active'").map((c) => c.session) : [];
    const sessions = new Set([...runs.map((r) => r.leader), ...tasks.flatMap((t) => [t.agent, t.reviewer]), ...holders]);
    sessions.delete(null);
    const now = JSON.stringify(
      [...(sessions as Set<string>)].sort().map((s) => {
        const turn = lastTurn(this.host.db, s);
        return [s, turn?.id, turn?.endedAt];
      }),
    );
    if (now === this.ended) return false;
    this.ended = now;
    return true;
  }

  /** One pass over every run the engine acts for. Inside a transaction, after TeamWork.advance: what is owed is read from what that left. */
  pass(at: number): void {
    const runs = this.runs();
    if (!runs.length) return;
    for (const run of runs) {
      // What a wait's checks came to is on record before its holder is asked for that (src/team-waits.ts).
      if (this.host.checks) noteResults(this.host.db, run.id, this.host.checks, at);
      const owed = this.host.owes(run.id).filter((o) => o.stop?.how !== "no");
      const stalls = openStalls(this.host.db, { run: run.id });
      const of = (o: Owed) => stalls.find((s) => s.session === o.session && s.reason === o.reason && s.subject === o.subject);
      const lasting = new Set(owed.map((o) => of(o)?.seq));
      for (const s of stalls) if (!lasting.has(s.seq)) this.over(s, at);
      for (const o of owed) this.raise(run, o, of(o), at);
      const quiet = followQuietTurns(this.host, run.id, owed, this.held, at);
      // Whoever leads the run by now, and whatever kept it from the leader when it was listed.
      for (const s of [...openStalls(this.host.db, { run: run.id }), ...quiet]) this.tell(run, s, at);
      this.remind(run, at);
    }
  }

  /** One item: left as it is, raised, or recorded as stalled. */
  private raise(run: Led, o: Owed, stall: Stall | undefined, at: number) {
    const causes = this.host.causes;
    const told = causes?.told?.({ reason: o.reason, record: o.task === null ? null : o.record }, o.session, run.id) ?? null;
    // Whether what it was last told of the record was the event that asks for it now.
    const again = told !== null && told.subject === o.subject;
    /** False: it was told of this very event before, and only a turn of its own raises it once more. */
    const arise = (turn?: { last: number; ended: number }): boolean => {
      const notBefore = turn ? turn.ended + TEAM_DEFAULTS.askAgainMs : o.notBefore;
      const raised = causes?.arise({ reason: o.reason, subject: o.subject, task: o.task }, o.reason === "plan-requested" ? null : o.session, run.id, {
        now: at,
        ...(turn && { attempt: turnAct(o.session, turn.last, turn.last === told?.turn ? turn.ended : undefined) }),
        ...(notBefore !== null && { notBefore }),
        // Only as the event itself: a turn of its own that renews it has its own time.
        ...(o.sooner && !turn && { sooner: true }),
      }) as { arisen?: boolean } | undefined;
      if (raised?.arisen === false) return false;
      if (stall) this.over(stall, at);
      return true;
    };
    if (again && told.state === "coming") {
      // On its way already. Where its time came sooner than was known when it arose, the cause that waits takes that.
      if (o.sooner) arise();
      if (stall) this.over(stall, at);
      return;
    }
    // Nobody told it of something its event would have told it of: a mark the owner has cleared kept it back, or it
    // stopped standing before the send and stands again. A claim is no event: its session took it itself.
    if ((again ? told.state === "withdrawn" : o.since === null) && arise()) return;
    // Not now: it is neither raised nor given up on until it can be done.
    if (o.stop) return;
    const turns = this.turnsSince(o.session, told, o.since, stall, at);
    if (!turns) return;
    // One whose provider stopped it as often as it is asked again isn't asked once more, whatever it had moved on or
    // reported in the last of those turns, and it isn't waiting for its checks, whatever still runs.
    const stopped = this.stopOf(o.session, turns.last, at);
    if (givenUp(stopped)) {
      if (!stall) this.stop(run, o, turns.last, at);
      return;
    }
    const worked = told === null || !told.askedBefore || stopped !== null || this.worked(run.id, o, told.after);
    if (o.reason === "work-open" && told !== null && !stopped && worked !== null) {
      const waits = this.waitsOnChecks(run.id, o, told.after, at);
      if (waits !== false) return;
    }
    if (worked) arise(turns);
    else if (worked !== null && !stall) this.stop(run, o, turns.last, at);
  }

  /**
   * Whether a holder has nothing to do for its task but wait for the checks of its branch: since it was last asked for
   * it, its turns moved nothing and changed no file, and a check of the commit its branch is at still runs. To ask it
   * every minute would spend the run's turns, and to list the task would tell the owner of a session that does what it
   * should. So the wait is noted for it, as if it had reported one, and it is woken when the checks end. Null: whether
   * its turns changed a file isn't known yet, and the next pass decides.
   */
  private waitsOnChecks(run: string, o: Owed, after: LedgerPlace, at: number): boolean | null {
    if (!this.host.waitsOnChecks || this.moved(run, o.session, after)) return false;
    const turns = this.rows<{ id: number; measured: number }>(
      "SELECT id, ended_at IS NULL OR changes <> 'pending' AS measured FROM turn_records WHERE session = ? AND id > ? AND late = 0",
      o.session,
      after.turn,
    );
    if (turns.some((t) => this.changed(Number(t.id)))) return false;
    return turns.every((t) => t.measured) ? this.host.waitsOnChecks(o.record, at) : null;
  }

  /**
   * Whether that turn of the session ended because its provider stopped it: at a usage limit, or at an error. It was
   * asked and couldn't answer, so the item is raised again, and the wake-up waits until it is time to ask once more
   * (src/team-provider-stops.ts), but for PROVIDER_TRIES such turns in a row.
   */
  private stoppedByProvider(session: string, turn: number, at: number): boolean {
    const stop = this.stopOf(session, turn, at);
    return stop !== null && !givenUp(stop);
  }

  /** How its provider stopped that turn of the session, or null where something else ended it. */
  private stopOf(session: string, turn: number, at: number): ProviderStop | null {
    const stop = this.host.causes?.providerStop?.(session, at) ?? null;
    return stop?.turn === turn ? stop : null;
  }

  /**
   * The session's turns that ended since it was last told of an item, and since it stalled on it: null with none, or
   * while it is in a turn. `ended`: when the last of them did. One that had ended when it was told is none of them,
   * whatever times a clock set back gave the two.
   *
   * A turn with no recorded end that the session is no longer at work in is over (TeamCauses.left). It is counted
   * once, by its record: when its end is read later, or its process goes, nothing comes of it again. Only if it went
   * on after the session was told once more, by its log's own word or by what is seen of it, does what came after that
   * count, from then.
   *
   * With none by the times recorded, though it is in no turn, its turn since then is over all the same after half an
   * hour without a sign of it (silentSince), unless its client has it in one all the same (TeamCauses.inTurn): an item that a session was told of never waits in silence. That counts
   * once too, by its last record, whatever is read of that later. One that stalled is listed already.
   */
  private turnsSince(
    session: string,
    told: ToldCause | null,
    since: number | null,
    stall: Stall | undefined,
    now: number,
  ): { last: number; ended: number } | null {
    const left = this.host.causes?.left?.(session, now) ?? null;
    const turns = this.row<{ last: number | null; ended: number | null; open: number | null }>(
      `SELECT max(CASE WHEN ended IS NOT NULL THEN id END) AS last, max(ended) AS ended, sum(ended IS NULL) AS open
         FROM (SELECT id, started_at, iif(id = ?4, ?5, ended_at) AS ended, id = ?4 OR (closed_by = 'log' AND end_timed = 1) AS sure FROM turn_records WHERE session = ?1)
        WHERE ended IS NULL OR (id > ?6 AND ((ended >= ?2 AND id > ?3) OR (ended > ?2 AND id = ?3 AND sure)))`,
      session,
      Math.max(told?.at ?? since ?? 0, Number(stall?.at ?? 0)),
      Math.max(told?.turn ?? 0, Number(stall?.turn ?? 0)),
      left?.turn ?? -1,
      left?.at ?? 0,
      told?.after.turn ?? 0,
    );
    if (turns?.open) return null;
    if (turns && turns.last !== null) return { last: Number(turns.last), ended: Number(turns.ended) };
    const from = told?.at ?? since;
    if (stall || from === null || told?.state === "coming") return null;
    const quiet = silentSince(this.host.db, session, from, now);
    if (quiet === null || this.host.causes?.inTurn?.(session, now)) return null;
    const { last } = this.row<{ last: number | null }>("SELECT max(id) AS last FROM turn_records WHERE session = ?", session) ?? { last: null };
    return { last: Math.max(Number(last ?? 0), told?.turn ?? 0), ended: quiet };
  }

  /**
   * Whether the session moved the run's work on after that place in the ledger, so that it is asked for the item once
   * more: one of PROGRESS on one of its tasks, a plan for it, or a report on one of them, until reports are all it has
   * had to show for too many turns (`barren`). Null: that isn't known yet.
   */
  private worked(run: string, o: Owed, after: LedgerPlace): boolean | null {
    if (this.moved(run, o.session, after)) return true;
    if (!this.reported(run, o.session, after.event)) return false;
    const barren = this.barren(run, o);
    return barren === null ? null : !barren;
  }

  /**
   * Whether an item was raised TEAM_DEFAULTS.reportsOnly times by now, each by a turn of its session's own, and nothing
   * but reports came of it since the first of those. Only what the ledger can show counts against that: a file that the
   * measurement of one of those turns has as its own, or a criterion of a task of the run that was never reported met
   * before. What a turn changed where nothing could be measured isn't known, and shows nothing. Null while that is still
   * being measured for one of them: the next pass decides. A turn its provider stopped is none of those times.
   *
   * An event it was told of since begins the count again: the end of a wait, or an answer to what it was blocked on.
   * Both are bounded by themselves (src/team-waits.ts, src/team-blockers.ts).
   */
  private barren(run: string, o: Owed): boolean | null {
    const first = this.row<{ upto: string }>(
      `SELECT a.upto FROM team_wake_attempts a JOIN team_wake_causes c ON c.seq = a.cause
        WHERE c.run = ?1 AND c.reason = ?2 AND coalesce(c.recipient, ?3) = ?3 AND c.subject = ?4
          AND NOT EXISTS (SELECT 1 FROM turn_records t WHERE t.session = ?3 AND t.id = CAST(substr(a.attempt, length('turn:' || ?3 || ':') + 1) AS INTEGER)
                AND t.ended IN ('usage-limit', 'error'))
        ORDER BY a.raised DESC LIMIT 1 OFFSET ?5`,
      run,
      o.reason,
      o.session,
      o.subject,
      TEAM_DEFAULTS.reportsOnly - 1,
    );
    if (!first) return false;
    const from: LedgerPlace = { event: 0, plan: 0, turn: 0, ...JSON.parse(first.upto) };
    if (this.moved(run, o.session, from) || this.met(run, o.session, from.event)) return false;
    const event = this.row(
      `SELECT 1 FROM team_wake_causes c LEFT JOIN team_wakes w ON w.id = c.wake
        WHERE c.run = ? AND c.reason = ? AND c.recipient = ? AND c.subject <> ? AND substr(c.subject, 1, length(?) + 1) = ? || ':'
          AND json_extract(coalesce(w.upto, c.upto), '$.event') > ? LIMIT 1`,
      run,
      o.reason,
      o.session,
      o.subject,
      o.record,
      o.record,
      from.event,
    );
    if (event) return false;
    const turns = this.rows<{ id: number; measured: number }>(
      // An open turn that its session has left is never measured: nothing waits for that.
      "SELECT id, ended_at IS NULL OR changes <> 'pending' AS measured FROM turn_records WHERE session = ? AND id > ? AND late = 0",
      o.session,
      from.turn,
    );
    if (turns.some((t) => this.changed(Number(t.id)))) return false;
    return turns.every((t) => t.measured) ? true : null;
  }

  /**
   * Whether a report of the session's after that event says for the first time that a criterion of a task of the run is
   * met, at the revision it names. Each report has one note of its claim, in the same order.
   */
  private met(run: string, session: string, after: number): boolean {
    const claims = this.rows<{ id: string; task: string; reports: number; notes: number }>(
      `SELECT c.id, c.task, c.notes, count(*) AS reports FROM work_events e JOIN team_run_tasks t ON t.task = e.task AND t.run = ? JOIN work_claims c ON c.id = e.claim
        WHERE e.seq > ? AND e.action = 'report' AND e.outcome <> 'refused' AND json_extract(e.actor, '$.session') = ? GROUP BY c.id`,
      run,
      after,
      session,
    );
    const criteria = (sql: string, ...args: Array<string | number>) =>
      this.rows<{ report: string }>(sql, ...args).flatMap((n) => {
        const report = storedProgressReport(n.report);
        return (report?.criteria ?? []).flatMap((c) => (c.status === "met" ? [`${report!.revision}:${c.index}`] : []));
      });
    return claims.some((claim) => {
      const from = Number(claim.notes) - Number(claim.reports);
      const before = new Set(
        criteria(
          `SELECT n.report FROM work_claim_notes n JOIN work_claims c ON c.id = n.claim
            WHERE c.task = ?1 AND n.report IS NOT NULL AND (n.claim <> ?2 OR n.seq <= ?3)`,
          claim.task,
          claim.id,
          from,
        ),
      );
      return criteria("SELECT report FROM work_claim_notes WHERE claim = ? AND seq > ? AND report IS NOT NULL", claim.id, from).some((c) => !before.has(c));
    });
  }

  /**
   * One of PROGRESS on one of the run's tasks, or a plan for it, by the session after that place. By the ledger's own
   * order: by its time, one thing it did could count again and again once the clock was set back. A verdict counts where
   * the run's rule counts it (`countsByRule`): one that is only advice moves nothing, also one that was advice when it
   * was given and that the owner lets count since.
   */
  private moved(run: string, session: string, after: LedgerPlace): boolean {
    const done = this.rows<{ project: string; trust: string | null; review: string | null }>(
      `SELECT r.project, v.trust, v.id AS review FROM work_events e JOIN team_run_tasks t ON t.task = e.task AND t.run = ?
         JOIN team_runs r ON r.id = t.run LEFT JOIN work_reviews v ON v.id = e.review
        WHERE e.seq > ? AND json_extract(e.actor, '$.session') = ? AND json_array(e.action, e.outcome) IN (SELECT value FROM json_each(?))`,
      run,
      after.event,
      session,
      JSON.stringify(PROGRESS.map((p) => JSON.stringify(p))),
    );
    return (
      done.some((d) => d.review === null || this.host.reviews.countsByRule({ id: d.review, trust: d.trust }, this.host.settings(d.project))) ||
      this.row("SELECT 1 FROM team_plans WHERE run = ? AND author_session = ? AND revision > ? LIMIT 1", run, session, after.plan) !== undefined
    );
  }

  /**
   * Whether it reported something on a claim of its own after that event. Where it said it is blocked, only a blocker nobody
   * had named before counts, the first two of a task's revision, and nothing it said beside it: blocked after blocked
   * says nothing, however it is put and whatever is said in between (src/team-blockers.ts).
   */
  private reported(run: string, session: string, after: number): boolean {
    const claims = this.rows<{ id: string; blocked: number }>(
      `SELECT e.claim AS id, max(e.outcome = 'blocked') AS blocked FROM work_events e JOIN team_run_tasks t ON t.task = e.task AND t.run = ?
        WHERE e.seq > ? AND e.action = 'report' AND e.outcome <> 'refused' AND json_extract(e.actor, '$.session') = ? GROUP BY e.claim`,
      run,
      after,
      session,
    );
    return claims.some((claim) => !claim.blocked || newsOf(this.host.db, claim.id, after));
  }

  /** The engine asks no more: the item is listed for the owner, and the leader is told once, unless it is the one that stalled. */
  private stop(run: Led, o: Owed, turn: number, at: number) {
    const held = o.task === null ? null : this.held(o.task, "stalled", at);
    this.host.db
      .prepare("INSERT INTO team_stalls(run, session, reason, subject, task, held, turn, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(run.id, o.session, o.reason, o.subject, o.task, held && Number(held.split(":")[1]), turn, at);
    this.host.touched();
  }

  /** The leader is told of a stall, or of a turn that may be stuck, once, whoever leads the run by then, unless it is its own. What it was told of before is no news. */
  private tell(run: Led, s: Pick<Stall, "session" | "held" | "task">, at: number) {
    if (s.held !== null && run.leader !== s.session)
      this.host.causes?.arise({ reason: "task-stalled", subject: `held:${Number(s.held)}`, task: s.task }, null, run.id, { now: at });
  }

  /**
   * What is wrong in a run that stays as it was after its leader was told of it and ended its turns is told once more,
   * as what a session owes is. Only while the owner left the run to a policy (TeamWorkHost.unattended): with the owner
   * there, one telling is enough, and what the leader leaves is the owner's to see. A leader that went away meanwhile
   * is found by it too: the wake-up that waits for it is what the policy goes by. A telling whose turn the leader's
   * provider stopped is no telling: that is given again in every run, later, as anything else is.
   */
  private remind(run: Led, at: number) {
    if (!run.leader) return;
    const unattended = this.host.unattended?.(run.id, at) ?? false;
    for (const { trouble, told } of this.leftByLeader(run.id, run.leader, at)) {
      const turns = this.turnsSince(run.leader, told, trouble.at, undefined, at);
      const stopped = turns && this.stopOf(run.leader, turns.last, at);
      if (!turns || givenUp(stopped) || !((unattended && !told.askedBefore) || stopped)) continue;
      this.host.causes?.arise({ reason: trouble.cause, subject: trouble.subject, task: trouble.task }, null, run.id, {
        now: at,
        notBefore: turns.ended + TEAM_DEFAULTS.askAgainMs,
        attempt: turnAct(run.leader, turns.last),
      });
    }
  }

  /**
   * What is wrong with a run's tasks now that this session, its leader, was told of and left, each with that telling.
   * What it put to the project's coordinator isn't left while that is with somebody else (`handedOn`). After that it
   * counts from then, as what it was told at that time.
   */
  private leftByLeader(run: string, leader: string, now: number) {
    return teamTasks(this.host.db)
      .filter((t) => t.run === run && t.approved && tellsOf(t))
      .flatMap((t) => troublesOf(this.host.db, this.host.owes, t).map((trouble) => ({ ...trouble, task: t.task })))
      .flatMap((trouble) => {
        const told = this.host.causes?.told?.({ reason: trouble.cause, record: trouble.subject }, leader, run);
        if (told?.state !== "told") return [];
        const since = this.handedOn(run, leader, trouble.circle ?? [trouble.task], trouble.since, now);
        return since === null ? [] : [{ trouble, told: { ...told, at: Math.max(told.at, since) } }];
      });
  }

  /**
   * Since when what is wrong with a task is its leader's again, after it asked the project's coordinator about it, or
   * null while it is somebody else's: the coordinator's while the question is open, for an hour at the most, and the
   * owner's while what the coordinator asked them because of it waits for them. 0 where it asked nothing. `tasks`: the
   * task, or all of a circle, which a question is about that names any of them. `from`: when it first went wrong, however
   * often that was said since. A question that names other tasks of the run and none of these isn't about it. What the
   * coordinator asks the owner is because of it only by its own words: they name such a task, or the answer to the leader
   * names it, or they the leader's question, and they name no other task of the run alone. That both came at one
   * time says nothing: a coordinator asks for several runs.
   */
  private handedOn(run: string, leader: string, tasks: readonly string[], from: number, now: number): number | null {
    const asked = this.rows<{ id: string; words: string; answer: string | null; by: string | null; at: number; settled: number | null }>(
      `SELECT id, words, answer, answered_session AS "by", created_at AS at, settled_at AS settled FROM team_coordination_requests
        WHERE run = ? AND session = ? AND state IN ('open', 'answered') AND created_at >= ?`,
      run,
      leader,
      from,
    );
    if (!asked.length) return 0;
    const ids = this.rows<{ task: string }>("SELECT task FROM team_run_tasks WHERE run = ?", run).map((t) => t.task);
    const here = (words: string) => tasks.some((id) => names(words, id, ids));
    const elsewhere = (words: string) => !here(words) && ids.some((id) => names(words, id, ids));
    let since = 0;
    for (const q of asked) {
      if (elsewhere(q.words)) continue;
      if (q.settled === null) {
        if (now < q.at + ASKED_MS) return null;
        since = Math.max(since, q.at + ASKED_MS);
        continue;
      }
      since = Math.max(since, q.settled);
      const passed = this.rows<{ id: string; words: string; decided: number | null }>(
        `SELECT e.id, e.words, e.decided_at AS decided FROM team_escalations e JOIN team_runs r ON r.project = e.project
          WHERE r.id = ? AND e.session = ? AND e.created_at BETWEEN ? AND ? AND (e.run IS NULL OR e.run = r.id)`,
        ...[run, q.by ?? "", q.at, q.settled],
      );
      for (const e of passed) {
        const named = (q.answer ?? "").includes(e.id.slice(0, 8)) || e.words.includes(q.id);
        if (!here(e.words) && (!named || elsewhere(e.words))) continue;
        if (e.decided === null) return null;
        since = Math.max(since, e.decided);
      }
    }
    return since;
  }

  /**
   * Since when a run's leader has left what only it can do, or null: the plan it was asked for twice, or a worker that
   * waits for its answer and that it was told of twice. A stalled task is no such thing: there may be nothing a leader
   * can do about one, so leaving it says nothing of the leader.
   */
  leaderStalled(run: string): { at: number } | null {
    const plan = this.planStalled(run);
    if (plan) return { at: plan.at };
    const leader = this.row<{ session: string }>(
      "SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = ? AND r.state <> 'ended'",
      run,
    )?.session;
    if (!leader || !this.host.causes?.told) return null;
    const now = this.host.clock();
    const left = this.leftByLeader(run, leader, now).flatMap(({ trouble, told }) => {
      const turns = trouble.cause === "task-blocked" && told.askedBefore ? this.turnsSince(leader, told, trouble.at, undefined, now) : null;
      return turns && !this.stoppedByProvider(leader, turns.last, now) ? [turns.ended] : [];
    });
    return left.length ? { at: Math.min(...left) } : null;
  }

  private over(stall: Stall, at: number) {
    this.host.db.prepare("UPDATE team_stalls SET ended_at = ? WHERE seq = ? AND ended_at IS NULL").run(at, stall.seq);
    this.host.touched();
  }

  /** For the owner's page: the leader's session when it was asked for a plan twice and ended its turns without one, and since when. */
  planStalled(run: string): { session: string; at: number } | null {
    const leader = this.row<{ session: string }>(
      "SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = ? AND r.state <> 'ended'",
      run,
    );
    const stall = openStalls(this.host.db, { run }).find(
      (s) => s.reason === "plan-requested" && s.session === leader?.session && stallStands(this.host.owes, s),
    );
    return stall ? { session: stall.session, at: Number(stall.at) } : null;
  }
}
