// Waking the project's coordinator (docs/team-autonomy.md, "Waking the coordinator").
//
// The coordinator holds no task and leads no run, so nothing of a run's own wakes it. The owner may let one run pay
// for waking it, with a number in that run's policy: off is 0, which every policy says unless the owner wrote more.
// What it is woken for is a decision that is the coordinator's to make and waits:
//
//   - `coordination-asked`: a leader's request is open (src/team-attention.ts);
//   - `coordination-plan`: a plan an agent proposed waits, and the coordinator's authority lets it approve that plan;
//   - `coordination-turns`: a run with work left has one or two turns left, and another run has one it could give.
//
// And `coordination-answered` tells the leader that asked that its answer is there. Nothing else is a reason: no
// progress, no status, no report, no check.
//
// A cause arises inside the write that makes it true (`raise`): the request, the plan, the turn that was counted, the
// run's policy, the coordinator's authority, and whatever gave another run turns to spare. Nothing here looks for work on a timer, and no model is asked anything.
// The wake-ups themselves (src/team-wakes.ts) do the rest as for any other: one at a time for a session, gathered,
// behind every hold, and never for what the session has read. Whose turn it costs is proved again in storage
// (src/team-coordinator-wakes-schema.ts).
import {
  COORDINATOR_WAKE_REASONS,
  type CoordinationWakeReason,
  type CoordinatorWakeups,
  type PlanProposal,
  type TurnTokens,
  type WakeCause,
  type WakeHold,
  type WakeReason,
  type WakeState,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import type { TeamCoordination } from "./team-coordination.ts";
import { PAID_BY } from "./team-coordinator-wakes-schema.ts";
import { participantRuns } from "./team-execution.ts";
import type { Shows, Stands, TeamWakes } from "./team-wakes.ts";

/** A run is short of turns from this many left: enough for the wake-up itself and one turn of the run's own. */
const SHORT = 2;
/** How far back the owner's view counts, and how many wake-ups it names. */
const REPORT_HOURS = 24;
const REPORT_SHOWN = 10;

const ALL: readonly WakeReason[] = [...COORDINATOR_WAKE_REASONS, "coordination-answered"];
const ALL_SQL = ALL.map((r) => `'${r}'`).join(", ");

/** What waits for a session, by the ids it decides or reads by. In list_tasks and in the answer to a coordinator's act. */
export interface CoordinationWaits {
  /** For the coordinator: leaders' requests, plans it may approve, and runs short of turns. */
  requests?: string[];
  plans?: Array<{ plan: string; revision: number }>;
  turns?: Array<{ run: string; limit: number; left: number }>;
  /** For a leader: its requests that were answered. */
  answers?: Array<{ asked: string; state: string }>;
  next: string;
}

const COORDINATOR_NEXT = "These wait for your decision as the project's coordinator. Call team_coordinate to read them.";
const LEADER_NEXT = "The coordinator answered what you asked. Call team_run with action status to read it.";

interface PayingRun {
  id: string;
  project: string;
  workstream: string;
  state: string;
  limit: number;
  used: number;
}

export interface CoordinatorWakesDeps {
  coordination: Pick<TeamCoordination, "askable" | "decidesPlan" | "couldFund">;
  wakes: Pick<TeamWakes, "arise">;
  clock?: () => number;
}

export class CoordinatorWakes {
  private readonly db: Db;
  private readonly deps: CoordinatorWakesDeps;
  private readonly clock: () => number;

  constructor(db: Db, deps: CoordinatorWakesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- what arises ----

  /**
   * Whatever of one run waits for the coordinator now and is so for the first time, as a cause. Called inside the
   * write that may have made something so, which then records both or neither. Repeated, it changes nothing: one
   * request, one plan and one turn limit are one cause each (TeamWakes.arise). For a run whose owner didn't turn this
   * on it reads one row.
   */
  raise(run: string, at = this.clock()): void {
    if (!this.allowed(run, at) || this.left(run, at, null) === "no") return;
    const r = this.run(run);
    const who = r && this.deps.coordination.askable(r.project, r.workstream, at);
    if (!r || !who) return;
    const arise = (reason: CoordinationWakeReason, subject: string) => this.deps.wakes.arise({ reason, subject }, who.session, r.id, { now: at });
    for (const { id } of this.db
      .prepare("SELECT id FROM team_coordination_requests WHERE run = ? AND revision = ? AND state = 'open' ORDER BY created_at, id")
      .all(r.id, who.revision) as Array<{ id: string }>)
      arise("coordination-asked", id);
    const plan = this.waitingPlan(r.id);
    if (plan && this.deps.coordination.decidesPlan(r.id, plan, at) !== "no") arise("coordination-plan", `${plan.id}:${plan.revision}@${who.revision}`);
    if (this.short(r, 0) && this.deps.coordination.couldFund(r.id, at) !== "no") arise("coordination-turns", `${r.id}:${r.limit}@${who.revision}`);
  }

  /**
   * The same for every run of a project but those in `except`: a new authority may cover what waited before it, and a
   * run that has turns to give now may help one that is short.
   */
  raiseProject(project: string, at = this.clock(), except: readonly string[] = []): void {
    for (const { id } of this.db.prepare("SELECT id FROM team_runs WHERE project = ? AND state <> 'ended' ORDER BY started_at, id").all(project) as Array<{
      id: string;
    }>)
      if (!except.includes(id)) this.raise(id, at);
  }

  /** A request was answered: the leader that asked is told, where its run pays for this. Inside the answer's own write. */
  answered(request: { id: string; run: string }, at = this.clock()): void {
    if (this.allowed(request.run, at)) this.deps.wakes.arise({ reason: "coordination-answered", subject: request.id }, null, request.run, { now: at });
  }

  // ---- whether it still stands ----

  /** For each reason, whether it stands now (`Stands`): asked at the pass, in the send's transaction and before the handoff. */
  readonly stands: Record<CoordinationWakeReason, Stands> = {
    "coordination-asked": (cause, to, run) =>
      this.decision(cause, to, run.id, (_r, revision) => {
        const q = this.db.prepare("SELECT state, revision FROM team_coordination_requests WHERE id = ? AND run = ?").get(cause.subject, run.id);
        return q?.state === "open" && Number(q.revision) === revision;
      }),
    "coordination-plan": (cause, to, run) =>
      this.decision(cause, to, run.id, (r, revision, at) => {
        const plan = this.waitingPlan(r.id);
        if (!plan || cause.subject !== `${plan.id}:${plan.revision}@${revision}`) return false;
        return MAY[this.deps.coordination.decidesPlan(r.id, plan, at)];
      }),
    "coordination-turns": (cause, to, run) =>
      this.decision(cause, to, run.id, (r, revision, at, wake) => {
        // Another limit is another matter: whoever set it knew what was left.
        if (cause.subject !== `${r.id}:${r.limit}@${revision}`) return false;
        const own = this.ownTurn(wake, r.id);
        // With nothing left it can't pay for being told. It waits, and the run's page says what for.
        if (!this.short(r, own)) return r.used - own >= r.limit && this.unfinished(r.id) ? null : false;
        return MAY[this.deps.coordination.couldFund(r.id, at)];
      }),
    // For whoever leads the run, while that is under the designation that asked. Its answer is there for good.
    "coordination-answered": (cause, _to, run) => {
      const q = this.db.prepare("SELECT state, designation FROM team_coordination_requests WHERE id = ? AND run = ?").get(cause.subject, run.id);
      return q?.state === "answered" && q.designation === run.leader && this.allowed(run.id, this.clock()) > 0;
    },
  };

  /**
   * What every decision of the coordinator's has to be: one for the session the authority names now, in a run that
   * pays for it, and a decision that waits (`its`). False ends it. Null: not at this moment.
   */
  private decision(
    cause: WakeCause,
    to: string,
    run: string,
    its: (r: PayingRun, revision: number, at: number, wake: string | null) => boolean | null,
  ): boolean | null {
    const at = this.clock();
    const r = this.run(run);
    const who = r && this.deps.coordination.askable(r.project, r.workstream, at);
    if (!r || !who || who.session !== to || !this.allowed(run, at)) return false;
    // The wake-up this cause is going in, once it is: its own turn and its own place don't count against it.
    const wake = this.db
      .prepare("SELECT wake FROM team_wake_causes WHERE run = ? AND recipient = ? AND reason = ? AND subject = ? AND state = 'sent'")
      .get(run, to, cause.reason, cause.subject)?.wake;
    const own = typeof wake === "string" ? wake : null;
    const left = this.left(run, at, own);
    const waits = left === "no" ? false : its(r, who.revision, at, own);
    if (waits === false) return false;
    return waits === true && left === "may" && who.now && r.state === "running" && !participantRuns(this.db, to).length ? true : null;
  }

  // ---- whether an answer showed it ----

  /**
   * For each reason, whether an answer named it (`Shows`): list_tasks' own words for it (`waits`), or the reading's in
   * those words. A decision the coordinator couldn't make then wasn't told by that: it is told once it can be made.
   */
  readonly shows: Record<CoordinationWakeReason, Shows> = {
    "coordination-asked": (cause, _to, run, answer) => !!waitsIn(answer)?.requests?.includes(cause.subject) && this.decidable("coordination-asked", run.id),
    "coordination-plan": (cause, _to, run, answer) =>
      !!waitsIn(answer)?.plans?.some((p) => cause.subject.startsWith(`${p.plan}:${p.revision}@`)) && this.decidable("coordination-plan", run.id),
    "coordination-turns": (cause, _to, run, answer) =>
      !!waitsIn(answer)?.turns?.some((t) => cause.subject.startsWith(`${t.run}:${t.limit}@`)) && this.decidable("coordination-turns", run.id),
    "coordination-answered": (cause, _to, _run, answer) => !!waitsIn(answer)?.answers?.some((a) => a.asked === cause.subject),
  };

  /**
   * Whether the coordinator could make a run's decision at this moment, by the rules its own acts are refused by. A
   * plan: not while its run is paused, its workstream is hidden or it couldn't be created as it is written. Turns: not
   * while only a paused run has any to give. Nothing while everything is paused. Each of these may pass.
   */
  private decidable(reason: CoordinationWakeReason, run: string): boolean {
    const at = this.clock();
    const r = this.run(run);
    if (!r || reason === "coordination-answered") return !!r;
    if (reason === "coordination-asked") return this.deps.coordination.askable(r.project, r.workstream, at)?.now === true;
    if (reason === "coordination-turns") return r.state === "running" && this.deps.coordination.couldFund(run, at) === "may";
    const plan = this.waitingPlan(run);
    return !!plan && this.deps.coordination.decidesPlan(run, plan, at) === "may";
  }

  /**
   * What waits for a session in a project and it wasn't told yet, or null for nothing: `coordinates` for what it
   * can decide now as the coordinator, `leads` for the run it leads. A session at work reads it in the turn it is in, and no
   * wake-up goes for it then. Only ids and numbers: the decision itself is read with the tool that decides it.
   */
  waits(project: string, session: string, as: { coordinates: boolean; leads: { id: string; leader: string } | null }): CoordinationWaits | null {
    const rows = this.db
      .prepare(
        `SELECT c.run, c.reason, c.subject, c.task, c.at FROM team_wake_causes c JOIN team_runs r ON r.id = c.run
          WHERE r.project = ?1 AND r.state <> 'ended' AND c.state IN ('waiting', 'sent') AND c.reason IN (${ALL_SQL})
            AND ((c.recipient = ?2 AND ?3) OR (c.recipient IS NULL AND c.run = ?4)) ORDER BY c.armed, c.seq`,
      )
      .all(project, session, as.coordinates ? 1 : 0, as.leads?.id ?? null) as unknown as Array<WakeCause & { run: string; reason: CoordinationWakeReason }>;
    const standing = rows.filter(
      (c) =>
        this.stands[c.reason](c, session, { id: c.run, leader: as.leads?.leader ?? null } as Parameters<Stands>[2]) !== false &&
        this.decidable(c.reason, c.run),
    );
    const of = (reason: CoordinationWakeReason) => standing.filter((c) => c.reason === reason);
    const requests = of("coordination-asked").map((c) => c.subject);
    const plans = of("coordination-plan").flatMap((c) => this.waitingPlan(c.run) ?? []);
    const turns = of("coordination-turns").flatMap((c) => this.run(c.run) ?? []);
    const answers = of("coordination-answered").map((c) => ({ asked: c.subject, state: "answered" }));
    if (!standing.length) return null;
    return {
      ...(requests.length > 0 && { requests }),
      ...(plans.length > 0 && { plans: plans.map(({ id, revision }) => ({ plan: id, revision })) }),
      ...(turns.length > 0 && { turns: turns.map((r) => ({ run: r.id, limit: r.limit, left: Math.max(0, r.limit - r.used) })) }),
      ...(answers.length > 0 && { answers }),
      next: answers.length === standing.length ? LEADER_NEXT : COORDINATOR_NEXT,
    };
  }

  /** What an answer of the coordinator's own tool showed it, in list_tasks' words: the reading in full, or what an act's answer says still waits. */
  readByCoordinator(out: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
    if (out.ok !== true || typeof out.project !== "string") return null;
    if (out.coordination !== undefined) return { project: out.project, coordination: out.coordination };
    const list = <T>(name: string) => (Array.isArray(out[name]) ? out[name] : []) as T[];
    const coordination: Omit<CoordinationWaits, "next"> = {
      requests: list<{ asked: string }>("requests").map((q) => q.asked),
      plans: list<{ plan: string; revision: number; mayDecide: boolean }>("plans").filter((p) => p.mayDecide),
      turns: list<{ run: { run: string; limit: number; used: number } | null }>("workstreams").flatMap(({ run }) =>
        run ? { run: run.run, limit: run.limit, left: run.limit - run.used } : [],
      ),
    };
    return { project: out.project, coordination };
  }

  /** The same for the leader's own tool: the answers its status shows, each with its words. */
  readByLeader(out: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
    const asked = (out.asking as { requests?: Array<{ asked: string; state: string; answer?: string }> } | undefined)?.requests?.filter((q) => q.answer);
    const project = asked?.length && this.db.prepare("SELECT project FROM team_coordination_requests WHERE id = ?").get(asked[0].asked)?.project;
    return typeof project === "string" ? { project, coordination: { answers: asked!.map(({ asked, state }) => ({ asked, state })) } } : null;
  }

  // ---- what the leader is told of it ----

  /**
   * What becomes of a request the leader recorded: whether the coordinator is woken for it, and if not, why. Said so
   * that a leader never ends its turn waiting for somebody who isn't told.
   */
  willWake(run: string, at = this.clock()): { wakes: boolean; left: number; why?: string } {
    const allowed = this.allowed(run, at);
    const left = Math.max(0, allowed - this.paid(run, null).all);
    if (!allowed) return { wakes: false, left, why: "The owner didn't allow this run to wake the coordinator. It reads the request when it next has a turn." };
    if (!left) return { wakes: false, left, why: "This run used every wake-up of the coordinator the owner allowed it. Only the owner can allow more." };
    const r = this.run(run);
    if (r && r.used >= r.limit)
      return { wakes: false, left, why: "This run has no turn left to pay for it. Say in your report what you need: the owner reads it." };
    return { wakes: true, left };
  }

  // ---- what it came to ----

  /**
   * What waking the coordinator of a project came to in the last day, read from the wake-ups, the turn records and
   * the usage in the agents' own logs. A turn whose usage isn't known is counted as that.
   */
  report(project: string, at = this.clock()): CoordinatorWakeups {
    const since = at - REPORT_HOURS * 3600_000;
    const runs = (
      this.db.prepare("SELECT id, leader_scope FROM team_runs WHERE project = ? AND state <> 'ended' ORDER BY started_at, id").all(project) as Array<{
        id: string;
        leader_scope: string;
      }>
    )
      .map(({ id, leader_scope }) => {
        const waiting = this.db.prepare(`SELECT count(*) AS n FROM team_wake_causes WHERE run = ? AND state = 'waiting' AND reason IN (${ALL_SQL})`).get(id)?.n;
        const held = this.db
          .prepare(
            `SELECT hold FROM team_wakes w WHERE w.run = ? AND w.state = 'waiting' AND EXISTS (SELECT 1 FROM team_wake_causes c
              WHERE c.run = w.run AND c.state = 'waiting' AND c.recipient = w.recipient AND c.reason IN (${ALL_SQL}))`,
          )
          .get(id) as { hold: WakeHold | null } | undefined;
        return {
          run: id,
          workstream: leader_scope,
          allowed: this.allowed(id, at),
          used: this.paid(id, null).all,
          waiting: Number(waiting ?? 0),
          hold: held?.hold ?? null,
        };
      })
      .filter((r) => r.workstream !== "" && (r.allowed > 0 || r.used > 0));
    const left = this.db
      .prepare(
        `SELECT w.id, w.run, w.recipient, w.state, w.causes, w.handed_at, w.settled_at FROM team_wakes w JOIN team_runs r ON r.id = w.run
          WHERE r.project = ? AND w.handed_at >= ? AND w.state IN ('sending', 'sent', 'answered', 'unanswered', 'uncertain')
            AND EXISTS (SELECT 1 FROM json_each(w.causes) c WHERE json_extract(c.value, '$.reason') IN (${ALL_SQL}))
          ORDER BY w.handed_at DESC, w.id`,
      )
      .all(project, since) as unknown as Array<{
      id: string;
      run: string;
      recipient: string;
      state: WakeState;
      causes: string;
      handed_at: number;
      settled_at: number | null;
    }>;
    const tokens: TurnTokens = { input: 0, cached: 0, output: 0 };
    const sent: CoordinatorWakeups["recent"] = [];
    let unmeasured = 0;
    // Told in a turn the session had anyway: no wake-up ever went for it.
    let withoutWake = Number(
      this.db
        .prepare(
          `SELECT count(*) AS n FROM team_wake_causes c JOIN team_runs r ON r.id = c.run
            WHERE r.project = ? AND c.reason IN (${ALL_SQL}) AND c.state = 'seen' AND c.wake IS NULL AND c.settled_at >= ?`,
        )
        .get(project, since)?.n ?? 0,
    );
    for (const w of left) {
      const reasons = (JSON.parse(w.causes) as WakeCause[]).map((c) => c.reason);
      const its = reasons.filter((r) => ALL.includes(r)).length;
      // A leader's wake-up that went for its run's own work as well would have gone without this.
      if (its < reasons.length) {
        withoutWake += its;
        continue;
      }
      withoutWake += its - 1;
      const used = this.tokensOf(w);
      if (used) for (const k of ["input", "cached", "output"] as const) tokens[k] += used[k];
      else unmeasured++;
      const answer = reasons[0] === "coordination-answered";
      sent.push({ id: w.id, run: w.run, answer, reasons: [...new Set(reasons)], state: w.state, at: Number(w.handed_at), tokens: used });
    }
    const coordinator = sent.filter((w) => !w.answer).length;
    return {
      runs,
      hours: REPORT_HOURS,
      coordinator,
      leaders: sent.length - coordinator,
      tokens,
      unmeasured,
      withoutWake,
      recent: sent.slice(0, REPORT_SHOWN),
    };
  }

  /**
   * What the turn a wake-up started used, or null where that isn't known. Its turn is the first the session began
   * after the wake-up left, and by the time it was answered or given up on: a later one is somebody else's. Nothing is
   * said while it lasts, nor of a wake-up that may never have arrived. A client whose log has no end for a turn leaves
   * the record open until the next one, so a turn is over here once its client was seen idle (`idle_at`). The moment the
   * next one begins is the next one's: a turn closed by it ends there by its record.
   */
  private tokensOf(w: { recipient: string; state: WakeState; handed_at: number; settled_at: number | null }): TurnTokens | null {
    if (w.state === "sending" || w.state === "uncertain") return null;
    const turn = this.db
      .prepare(
        `SELECT started_at, coalesce(ended_at, idle_at) AS over,
            (SELECT min(n.started_at) FROM turn_records n WHERE n.session = t.session AND n.late = 0 AND (n.started_at, n.id) > (t.started_at, t.id)) AS next
           FROM turn_records t WHERE session = ? AND late = 0 AND started_at >= ? AND started_at <= ? ORDER BY started_at, id LIMIT 1`,
      )
      .get(w.recipient, w.handed_at, w.settled_at ?? Number.MAX_SAFE_INTEGER) as { started_at: number; over: number | null; next: number | null } | undefined;
    if (!turn || turn.over === null) return null;
    const sum = this.db
      .prepare(
        `SELECT count(*) AS n, sum(input + cache_write) AS input, sum(cache_read) AS cached, sum(output) AS output
           FROM events WHERE session = ? AND at >= ? AND at <= ? AND at < ?`,
      )
      .get(w.recipient, turn.started_at, turn.over, turn.next ?? Number.MAX_SAFE_INTEGER) as { n: number; input: number; cached: number; output: number };
    return Number(sum.n) ? { input: Number(sum.input), cached: Number(sum.cached), output: Number(sum.output) } : null;
  }

  // ---- reads ----

  /** How many wake-ups of the coordinator the owner lets a run pay for now: its newest policy's number while that one lasts. */
  private allowed(run: string, at: number): number {
    const p = this.db.prepare("SELECT coordinator_wakes, withdrawn_at, until FROM team_autonomy WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run);
    return p && p.withdrawn_at === null && at < Number(p.until) ? Number(p.coordinator_wakes) : 0;
  }

  /** The wake-ups of the coordinator a run paid for but one, and how many of them can no longer turn out not to have arrived. */
  private paid(run: string, but: string | null): { all: number; final: number } {
    const n = this.db
      .prepare(
        `SELECT count(*) AS "all", coalesce(sum(w.state IN ('answered', 'unanswered') OR w.dismissed_at IS NOT NULL), 0) AS final
           FROM team_wakes w WHERE w.id IS NOT ?1 AND ${PAID_BY("w", "?2")}`,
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

  private run(id: string): PayingRun | null {
    const r = this.db.prepare("SELECT id, project, leader_scope, state, turn_limit, turns_used FROM team_runs WHERE id = ? AND state <> 'ended'").get(id);
    return r
      ? {
          id,
          project: r.project as string,
          workstream: r.leader_scope as string,
          state: r.state as string,
          limit: Number(r.turn_limit),
          used: Number(r.turns_used),
        }
      : null;
  }

  /** The plan of a run that waits to be decided, when an agent proposed it. One the owner wrote is the owner's. */
  private waitingPlan(run: string): { id: string; revision: number; proposal: PlanProposal } | null {
    const p = this.db.prepare("SELECT id, revision, proposal FROM team_plans WHERE run = ? AND state = 'proposed' AND author = 'session'").get(run);
    return p ? { id: p.id as string, revision: Number(p.revision), proposal: JSON.parse(p.proposal as string) as PlanProposal } : null;
  }

  /** Whether a run has one or two turns left, `own` of them reserved for the wake-up in question, and work they are for. */
  private short(r: PayingRun, own: number): boolean {
    const left = r.limit - r.used + own;
    return left >= 1 && left <= SHORT && this.unfinished(r.id);
  }

  /** Whether a run has something left to do: a task that isn't finished, or no task yet. */
  private unfinished(run: string): boolean {
    const t = this.db
      .prepare(
        `SELECT count(*) AS n, coalesce(sum(json_extract(t.body, '$.status') NOT IN ('done', 'cancelled')), 0) AS open
           FROM team_ruled_tasks rt JOIN work_tasks t ON t.id = rt.task WHERE rt.run = ?`,
      )
      .get(run) as { n: number; open: number };
    return Number(t.n) === 0 || Number(t.open) > 0;
  }

  /** The turn a wake-up that is going holds in its run: 1, or 0 before it is reserved. */
  private ownTurn(wake: string | null, run: string): number {
    if (wake === null) return 0;
    const t = this.db
      .prepare(
        "SELECT count(*) AS n FROM team_turns t JOIN team_wakes w ON w.message = t.message WHERE w.id = ? AND t.run = ? AND t.state IN ('reserved', 'used')",
      )
      .get(wake, run);
    return Number(t?.n ?? 0);
  }
}

const MAY = { may: true, later: null, no: false } as const;
const waitsIn = (answer: Readonly<Record<string, unknown>>) => answer.coordination as Partial<CoordinationWaits> | undefined;
