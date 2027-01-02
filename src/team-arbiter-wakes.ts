// Waking an arbiter (docs/team-autonomy.md, "Waking an arbiter").
//
// An arbiter is a session with no part in the run that asks it (src/team-review-rounds.ts), so nothing of that run wakes
// it. The owner may let the run pay for it, with a number in the run's policy: off is 0, which every policy says unless
// the owner wrote more. There are two reasons:
//
//   - `arbitration-asked`: the leader asked this session to rule, and it could rule now. Once for each request;
//   - `arbitration-answered`: for the run's leader, that a request was ruled on or that its time passed.
//
// It is the coordinator's mechanism (src/team-coordinator-wakes.ts) for another kind of session: a cause arises inside
// the write that makes it true, the wake-ups (src/team-wakes.ts) do the rest, the run that asked pays with one of its
// own turns, and whose turn it costs is proved again in storage (src/team-arbiter-wakes-schema.ts). The arbiter takes
// part in no run by being woken, and being woken lets it do nothing it couldn't do before.
import type { ArbitrationWakeReason, WakeCause } from "./api-types.ts";
import type { Db } from "./db.ts";
import { PAID_BY_ARBITER } from "./team-arbiter-wakes-schema.ts";
import type { TeamAutonomy } from "./team-autonomy.ts";
import { participantRuns } from "./team-execution.ts";
import { openArbitration, type ReviewRounds, standingHold } from "./team-review-rounds.ts";
import type { Shows, Stands, TeamWakes } from "./team-wakes.ts";

/** What waits for a session, by the ids it rules or reads by. In list_tasks. */
export interface ArbitrationWaits {
  /** For an arbiter: the requests it is asked to rule on. */
  asked?: string[];
  /** For a run's leader: its requests that ended by themselves or by a ruling. */
  answered?: Array<{ arbitration: string; task: string; state: "ruled" | "lapsed" }>;
  next: string;
}

const ARBITER_NEXT = "You are asked to rule on a disputed review as an arbiter. Call team_run with action arbitrations to read it.";
const LEADER_NEXT = "What you asked an arbiter was ruled on, or its time has passed. Call team_run with action rounds to read what is still held for you.";

interface Request {
  id: string;
  run: string;
  task: string;
  hold: string;
  session: string;
  state: "open" | "ruled" | "ended";
  reason: string | null;
}

export interface ArbiterWakesDeps {
  rounds: Pick<ReviewRounds, "waits">;
  autonomy: Pick<TeamAutonomy, "leaderRounds">;
  wakes: Pick<TeamWakes, "arise">;
  clock?: () => number;
}

export class ArbiterWakes {
  private readonly db: Db;
  private readonly deps: ArbiterWakesDeps;
  private readonly clock: () => number;

  constructor(db: Db, deps: ArbiterWakesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- what arises ----

  /**
   * Every open request of a run, as a cause for the session it was asked of. Called inside the write that made the
   * request or the run's policy. Repeated, it changes nothing: one request is one cause (TeamWakes.arise), which waits
   * again only if it was dropped and nobody was told.
   */
  raise(run: string, at = this.clock()): void {
    if (!this.allowed(run, at) || this.left(run, at, null) === "no") return;
    for (const a of this.db
      .prepare("SELECT id, task, session FROM team_arbitrations WHERE run = ? AND state = 'open' ORDER BY asked_at, id")
      .all(run) as unknown as Request[])
      if (this.rulable(a.id, run, at) !== "no")
        this.deps.wakes.arise({ reason: "arbitration-asked", subject: a.id, task: a.task }, a.session, run, { now: at });
  }

  /** A request was ruled on, or its time passed: its leader is told, where its run pays for this. Inside the write that ended it. */
  ended(request: { id: string; run: string; task: string }, at = this.clock()): void {
    if (this.allowed(request.run, at))
      this.deps.wakes.arise({ reason: "arbitration-answered", subject: request.id, task: request.task }, null, request.run, { now: at });
  }

  // ---- whether it still stands, and whether an answer showed it ----

  readonly stands: Record<ArbitrationWakeReason, Stands> = {
    "arbitration-asked": (cause, to, run) => {
      const at = this.clock();
      const a = this.request(cause.subject);
      if (a?.session !== to || a.run !== run.id || !this.allowed(run.id, at)) return false;
      const may = this.rulable(a.id, run.id, at);
      const left = this.left(run.id, at, this.going(cause, to, run.id));
      if (may === "no" || left === "no") return false;
      // While it has a part in another run its turns are that run's. It waits until it has none, and can read the
      // request in a turn it has there.
      return may === "may" && left === "may" && participantRuns(this.db, to).every((its) => its === run.id) ? true : null;
    },
    // For whoever leads the run. A ruling is there for good. That nobody ruled matters while the task is still held
    // and nobody else is asked.
    "arbitration-answered": (cause, _to, run) => {
      const a = this.request(cause.subject);
      if (a?.run !== run.id || !this.allowed(run.id, this.clock())) return false;
      if (a.state !== "ended") return a.state === "ruled";
      const hold = standingHold(this.db, a.task);
      return a.reason === "lapsed" && hold?.id === a.hold && hold.state === "held" && !openArbitration(this.db, a.task);
    },
  };

  /** A request its arbiter couldn't rule on then, as while the run is paused, wasn't told by that: it is told once it can. */
  readonly shows: Record<ArbitrationWakeReason, Shows> = {
    "arbitration-asked": (cause, _to, run, answer) =>
      !!waitsIn(answer)?.asked?.includes(cause.subject) && this.rulable(cause.subject, run.id, this.clock()) === "may",
    "arbitration-answered": (cause, _to, _run, answer) => !!waitsIn(answer)?.answered?.some((a) => a.arbitration === cause.subject),
  };

  /**
   * What waits for a session in a project and it wasn't told yet, or null for nothing: as an arbiter, and for the run
   * it leads. A session at work reads it in the turn it is in, and no wake-up goes for it then. Only ids: what is asked
   * is read with the tool it is ruled by.
   */
  waits(project: string, session: string, leads: { id: string; leader: string } | null): ArbitrationWaits | null {
    const rows = this.db
      .prepare(
        `SELECT c.run, c.reason, c.subject, c.task, c.at FROM team_wake_causes c JOIN team_runs r ON r.id = c.run
          WHERE r.project = ?1 AND r.state <> 'ended' AND c.state IN ('waiting', 'sent')
            AND ((c.reason = 'arbitration-asked' AND c.recipient = ?2) OR (c.reason = 'arbitration-answered' AND c.run = ?3)) ORDER BY c.armed, c.seq`,
      )
      .all(project, session, leads?.id ?? null) as unknown as Array<WakeCause & { run: string; reason: ArbitrationWakeReason }>;
    const standing = rows.filter((c) => this.stands[c.reason](c, session, { id: c.run, leader: leads?.leader ?? null } as Parameters<Stands>[2]) !== false);
    const asked = standing.flatMap((c) => (c.reason === "arbitration-asked" && this.rulable(c.subject, c.run, this.clock()) === "may" ? [c.subject] : []));
    const answered = standing.flatMap((c) => {
      const a = c.reason === "arbitration-answered" ? this.request(c.subject) : undefined;
      return a ? [{ arbitration: a.id, task: a.task, state: a.state === "ruled" ? ("ruled" as const) : ("lapsed" as const) }] : [];
    });
    if (!asked.length && !answered.length) return null;
    return {
      ...(asked.length > 0 && { asked }),
      ...(answered.length > 0 && { answered }),
      next: [...(asked.length ? [ARBITER_NEXT] : []), ...(answered.length ? [LEADER_NEXT] : [])].join(" "),
    };
  }

  /** What the arbiter's own tool showed it, in list_tasks' words, for the project of the first of them: a wake-up is one project's. */
  readByArbiter(out: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
    const asked = out.ok === true && Array.isArray(out.arbitrations) ? (out.arbitrations as Array<{ arbitration: string }>).map((a) => a.arbitration) : [];
    const project =
      asked.length > 0 && this.db.prepare("SELECT r.project FROM team_arbitrations a JOIN team_runs r ON r.id = a.run WHERE a.id = ?").get(asked[0]!)?.project;
    return typeof project === "string" ? { project, arbitration: { asked } } : null;
  }

  // ---- what the leader and the owner are told of it ----

  /** How many wake-ups of arbiters the owner lets a run pay for now, and how many of them are left. */
  room(run: string, at = this.clock()): { allowed: number; left: number } {
    const allowed = this.allowed(run, at);
    return { allowed, left: Math.max(0, allowed - this.paid(run, null).all) };
  }

  /**
   * What becomes of a request the leader recorded: whether its arbiter is woken for it, and if not, why. Said so that
   * a leader never ends its turn waiting for somebody who isn't told.
   */
  willWake(run: string, arbiter: string, at = this.clock()): { wakes: boolean; left: number; why?: string } {
    const { allowed, left } = this.room(run, at);
    if (!allowed) return { wakes: false, left, why: "The owner didn't allow this run to wake an arbiter. It reads the request when it next has a turn." };
    if (!left) return { wakes: false, left, why: "This run used every wake-up of an arbiter the owner allowed it. Only the owner can allow more." };
    const r = this.db.prepare("SELECT turn_limit, turns_used FROM team_runs WHERE id = ?").get(run);
    if (r && Number(r.turns_used) >= Number(r.turn_limit))
      return { wakes: false, left, why: "This run has no turn left to pay for it. Say in your report what you need: the owner reads it." };
    if (participantRuns(this.db, arbiter).some((its) => its !== run))
      return {
        wakes: false,
        left,
        why: "That session has a part in another run now. It reads the request in a turn it has there, or is woken once that is over.",
      };
    return { wakes: true, left };
  }

  // ---- reads ----

  /** Whether the arbiter could rule on a request now. "later": only a pause of the run is in the way, which passes. */
  private rulable(id: string, run: string, at: number): "may" | "later" | "no" {
    const rounds = this.deps.autonomy.leaderRounds(run, at);
    return !rounds || !this.deps.rounds.waits(id, at) ? "no" : rounds.standing ? "may" : "later";
  }

  private request(id: string): Request | undefined {
    return this.db.prepare("SELECT id, run, task, hold, session, state, reason FROM team_arbitrations WHERE id = ?").get(id) as unknown as Request | undefined;
  }

  /** The wake-up a cause is going in, once it is: its own place doesn't count against it. */
  private going(cause: WakeCause, to: string, run: string): string | null {
    const wake = this.db
      .prepare("SELECT wake FROM team_wake_causes WHERE run = ? AND recipient = ? AND reason = ? AND subject = ? AND state = 'sent'")
      .get(run, to, cause.reason, cause.subject)?.wake;
    return typeof wake === "string" ? wake : null;
  }

  /** The number of the run's newest policy while that one lasts. */
  private allowed(run: string, at: number): number {
    const p = this.db.prepare("SELECT arbiter_wakes, withdrawn_at, until FROM team_autonomy WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run);
    return p && p.withdrawn_at === null && at < Number(p.until) ? Number(p.arbiter_wakes) : 0;
  }

  /** The wake-ups of arbiters a run paid for but one, and how many of them can no longer turn out not to have arrived. */
  private paid(run: string, but: string | null): { all: number; final: number } {
    const n = this.db
      .prepare(
        `SELECT count(*) AS "all", coalesce(sum(w.state IN ('answered', 'unanswered') OR w.dismissed_at IS NOT NULL), 0) AS final
           FROM team_wakes w WHERE w.id IS NOT ?1 AND ${PAID_BY_ARBITER("w", "?2")}`,
      )
      .get(but, run) as { all: number; final: number };
    return { all: Number(n.all), final: Number(n.final) };
  }

  /** Whether a run has a wake-up left to pay for. "later": only if one that is out turns out never to have arrived. */
  private left(run: string, at: number, but: string | null): "may" | "later" | "no" {
    const allowed = this.allowed(run, at);
    const paid = this.paid(run, but);
    return paid.all < allowed ? "may" : paid.final < allowed ? "later" : "no";
  }
}

const waitsIn = (answer: Readonly<Record<string, unknown>>) => answer.arbitration as Partial<ArbitrationWaits> | undefined;
