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
import { needsPlan } from "./team-plans.ts";
import {
  type MayReview,
  type Stall,
  openStalls,
  ownersStep,
  stallStands,
  type TeamTask,
  type TeamWorkHost,
  teamStands,
  teamTasks,
  type ToldCause,
} from "./team-work.ts";
import { turnAct } from "./team-wakes.ts";
import { lastTurn } from "./turn-records.ts";

/** One thing a session still has to do in a run. `record`: the offer, claim, review or proposal, or the run for a plan. */
interface Owed {
  reason: Stall["reason"];
  record: string;
  session: string;
  task: TeamTask | null;
  /** When it became the session's to do, where nobody tells it: a claim it took itself. */
  since: number | null;
}

interface Led {
  id: string;
  /** The session of the designation that leads it now, or null. */
  leader: string | null;
}

export class TeamOwed {
  private readonly host: TeamWorkHost;
  /** Records that a task was listed for the owner, and names that event (TeamWork.held). */
  private readonly held: (task: string, reason: string, at: number) => string;
  private readonly may: MayReview = (session, task) => this.host.reviewerStop(session, task) === null;
  /** The runs' sessions with the last turn of each, as `turnsEnded` last found them. */
  private ended = "";

  constructor(host: TeamWorkHost, held: (task: string, reason: string, at: number) => string) {
    this.host = host;
    this.held = held;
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
    const tasks = teamTasks(this.host.db);
    for (const run of runs) {
      const owed = this.owed(
        run,
        tasks.filter((t) => t.run === run.id),
        at,
      );
      const stalls = openStalls(this.host.db, { run: run.id });
      const of = (o: Owed) => stalls.find((s) => s.session === o.session && s.reason === o.reason && s.subject === o.record);
      const lasting = new Set(owed.map((o) => of(o)?.seq));
      for (const s of stalls) if (!lasting.has(s.seq)) this.over(s, at);
      for (const o of owed) this.raise(run, o, of(o), at);
    }
  }

  /**
   * What each session owes a run now. Whether something is still its to do is the word of the predicates the wake-ups
   * themselves are asked before a send (teamStands), so nothing that no longer stands is raised or listed. A task
   * whose next step is the owner's, or that isn't at the revision the owner approved, asks nothing of a session here.
   * One the owner will complete does: its work and its review are still to be done.
   */
  private owed(run: Led, tasks: readonly TeamTask[], at: number): Owed[] {
    const { db } = this.host;
    const out: Owed[] = [];
    if (run.leader !== null && needsPlan(db, run.id)) out.push({ reason: "plan-requested", record: run.id, session: run.leader, task: null, since: null });
    for (const task of tasks) {
      if (!task.approved || ownersStep(task) || this.host.task(task.task)?.status !== "open") continue;
      const offer = this.row<{ id: string; session: string }>(
        "SELECT id, session FROM work_offers WHERE task = ? AND state = 'pending' AND maker = 'plan'",
        task.task,
      );
      if (offer) out.push({ reason: "task-offered", record: offer.id, session: offer.session, task, since: null });
      const claim = this.row<{ id: string; session: string; acquired_at: number }>("SELECT * FROM work_claims WHERE task = ? AND state = 'active'", task.task);
      if (!claim) continue;
      const proposal = this.row<{ id: string }>("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id);
      if (!proposal) {
        out.push({ reason: "work-open", record: claim.id, session: claim.session, task, since: Number(claim.acquired_at) });
        continue;
      }
      const settings = this.host.settings(task.project);
      const counting = this.host.reviews.standing(proposal.id).filter((v) => this.host.reviews.counts(v.trust, settings));
      const verdict = counting.at(-1);
      if (verdict?.state === "changes-requested") out.push({ reason: "changes-requested", record: verdict.id, session: claim.session, task, since: null });
      if (task.reviewer) out.push({ reason: "review-ready", record: proposal.id, session: task.reviewer, task, since: null });
    }
    const stands = teamStands(db, this.may);
    return out.filter((o) => stands[o.reason]({ reason: o.reason, subject: o.record, task: o.task?.task ?? null, at }, o.session, run));
  }

  /** One item: left as it is, raised, or recorded as stalled. */
  private raise(run: Led, o: Owed, stall: Stall | undefined, at: number) {
    const causes = this.host.causes;
    const told = causes?.told?.({ reason: o.reason, record: o.task ? o.record : null }, o.session, run.id) ?? null;
    const arise = (turn?: { last: number; ended: number }) => {
      if (stall) this.over(stall, at);
      causes?.arise(
        { reason: o.reason, subject: told?.subject ?? o.record, task: o.task?.task ?? null },
        o.reason === "plan-requested" ? null : o.session,
        run.id,
        turn ? { now: at, attempt: turnAct(o.session, turn.last), notBefore: turn.ended + TEAM_DEFAULTS.askAgainMs } : { now: at },
      );
    };
    if (told?.state === "coming") {
      if (stall) this.over(stall, at);
      return;
    }
    // Nobody told it of something its event would have told it of: a mark the owner has cleared kept it back, or it
    // stopped standing before the send and stands again. A claim is no event: its session took it itself.
    if (told?.state === "withdrawn" || (told === null && o.since === null)) return arise();
    const turns = this.turnsSince(o.session, told, o.since, stall);
    if (!turns) return;
    if (told === null || told.turn === null || this.worked(run.id, o.session, turns.from)) arise(turns);
    else if (!stall) this.stop(run, o, turns.last, at);
  }

  /**
   * The session's turns that ended since it was last told of an item, and since it stalled on it: null with none, or
   * while it is in a turn. `from`: where the first of them began, so everything it did in them came after. `ended`:
   * when the last of them did.
   */
  private turnsSince(
    session: string,
    told: ToldCause | null,
    since: number | null,
    stall: Stall | undefined,
  ): { from: number; last: number; ended: number } | null {
    const turns = this.row<{ start: number | null; last: number | null; ended: number | null; open: number }>(
      `SELECT min(CASE WHEN ended_at IS NOT NULL THEN started_at END) AS start, max(CASE WHEN ended_at IS NOT NULL THEN id END) AS last, max(ended_at) AS ended, sum(ended_at IS NULL) AS open
         FROM turn_records WHERE session = ? AND (ended_at IS NULL OR (ended_at >= ? AND id > ?))`,
      session,
      Math.max(told?.at ?? since ?? 0, Number(stall?.at ?? 0)),
      Math.max(told?.turn ?? 0, Number(stall?.turn ?? 0)),
    );
    if (!turns || turns.open || turns.start === null || turns.last === null) return null;
    return { from: Number(turns.start), last: Number(turns.last), ended: Number(turns.ended) };
  }

  /** Whether the session changed the run's work since then: an offer accepted, a report, a proposal, a verdict, a release or a plan. */
  private worked(run: string, session: string, from: number): boolean {
    return (
      this.row(
        `SELECT 1 FROM work_events WHERE at >= ? AND json_extract(actor, '$.session') = ? AND task IN (SELECT task FROM team_run_tasks WHERE run = ?)
           AND ((action = 'claim' AND outcome = 'active') OR action IN ('report', 'propose', 'review-verdict') OR (action = 'claim-end' AND outcome = 'released'))
         LIMIT 1`,
        from,
        session,
        run,
      ) !== undefined ||
      this.row("SELECT 1 FROM team_plans WHERE run = ? AND author_session = ? AND proposed_at >= ? LIMIT 1", run, session, from) !== undefined
    );
  }

  /** The engine asks no more: the item is listed for the owner, and the leader is told once, unless it is the one that stalled. */
  private stop(run: Led, o: Owed, turn: number, at: number) {
    const held = o.task ? this.held(o.task.task, "stalled", at) : null;
    this.host.db
      .prepare("INSERT INTO team_stalls(run, session, reason, subject, task, held, turn, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(run.id, o.session, o.reason, o.record, o.task?.task ?? null, held && Number(held.split(":")[1]), turn, at);
    this.host.touched();
    if (o.task && held && run.leader !== o.session)
      this.host.causes?.arise({ reason: "task-stalled", subject: held, task: o.task.task }, null, run.id, { now: at });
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
      (s) => s.reason === "plan-requested" && s.session === leader?.session && stallStands(this.host.db, s, this.may),
    );
    return stall ? { session: stall.session, at: Number(stall.at) } : null;
  }
}
