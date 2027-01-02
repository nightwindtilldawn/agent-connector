// Review rounds a run's leader manages (docs/adr/0011-team-autonomy-decisions.md, decision 4; docs/team-review-rounds.md).
//
// Off unless the owner's policy for the run says a number (team_autonomy.review_rounds). Where it does, two change
// requests in a row no longer wait for the owner by themselves. Whether a change request is the leader's is decided
// once, when the verdict is given, under the policy as it stands right then, and kept by the verdict's id
// (TeamWork.roundGiven, team_review_rounds): one without that record is the owner's, whatever the policy says later.
//
// The engine measures each round against the one before from the task's own records, and after that many rounds in
// a row without progress it holds the task: nobody is asked for another round of the same until the run's leader has
// done something else about it, here. The leader says it looked into it or changed the approach (once a claim), asks
// an independent third session to rule, or hands it to the owner. Naming another worker or reviewer ends a hold by
// itself, as far as the engine already allows that.
//
// An arbiter judges against the criteria the owner approved. It upholds or dismisses each blocking finding of the
// disputed verdict, with evidence for a dismissal. It approves nothing, completes nothing and changes no criterion.
// Its independence is read when it is asked and again in the write that records its ruling, here and in storage
// (src/team-review-rounds-schema.ts).
import { randomUUID } from "node:crypto";
import type { TaskArbitration, TeamRun, TeamTaskView } from "./api-types.ts";
import type { Db } from "./db.ts";
import { sessionKey } from "./messaging/principal.ts";
import type { TeamAutonomy } from "./team-autonomy.ts";
import type { RoundsCommand } from "./team-review-rounds-command.ts";
import { askFirst, writeTransaction } from "./transaction.ts";
import type { AgentCaller, WorkClaims } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { storedCompletionReport } from "./working-reports.ts";
import { storedReview } from "./working-reviews.ts";
import { ARBITRATE_ACTION, COORDINATE_ACTION, grantedActions } from "./working-roles.ts";

// ---- measuring progress: pure ----

/** The group of blocking findings that name no criterion. */
const NO_CRITERION = "none";

/** One review round: a counting verdict that asked for changes, with what the proposal it was given on shows. */
export interface Round {
  review: string;
  /** The blocking findings, by the criterion each names. Those that name none are one group. Empty: it names none at all. */
  groups: string[];
  /** The criteria the proposal reports met with evidence. */
  met: number[];
  /**
   * The evidence the proposal gives for a group, each item as text to compare with another proposal's: what its
   * report cites for that criterion where it reports it met, or, for the group that names no criterion, all it gives.
   */
  cites(group: string): string[];
}

/** A round as the ledger recorded it: the verdict's review/1 and its proposal's report and evidence. */
export function roundOf(v: { id: string; review: string | null }, p: { report: string | null; evidence: string } | undefined): Round {
  const blocking = (storedReview(v.review)?.findings ?? []).filter((f) => f.blocking);
  const report = storedCompletionReport(p?.report ?? null);
  let evidence: unknown[] = [];
  try {
    const stored: unknown = JSON.parse(p?.evidence ?? "[]");
    if (Array.isArray(stored)) evidence = stored;
  } catch {
    // Evidence that can't be read shows nothing: nothing of it counts as an answer.
  }
  const item = (e: unknown) => JSON.stringify(e);
  return {
    review: v.id,
    groups: [...new Set(blocking.map((f) => (f.criterion === undefined ? NO_CRITERION : String(f.criterion))))],
    met: (report?.criteria ?? []).flatMap((c) => (c.status === "met" && c.evidence.length > 0 ? [c.index] : [])),
    cites(group) {
      if (group === NO_CRITERION) return evidence.map(item);
      const entry = report?.criteria.find((c) => String(c.index) === group);
      return entry?.status === "met" ? entry.evidence.flatMap((i) => (i in evidence ? [item(evidence[i])] : [])) : [];
    },
  };
}

/**
 * Whether each round made measurable progress over the one before it (ADR 0011, decision 4), oldest first. Each of
 * these counts once for a group or a criterion on a claim, so nothing that comes back is counted again:
 *
 *   closed    a group of blocking findings that was open is no longer raised, by the reviewer's own word: in a
 *             verdict that names at least one blocking finding. A change request that names none says nothing of
 *             what was open, so it closes nothing and all of it stays open;
 *   met       the proposal reports a criterion met with evidence that no earlier proposal did;
 *   answered  for a group that was open, the proposal gives evidence the one before it gave nowhere: cited for that
 *             criterion where its report shows it met, or anywhere for a finding that names no criterion.
 *
 * Anything else is no progress: a new proposal by itself, other words in a note or a summary, the same evidence in
 * another order or cited for another criterion, or a criterion that went from met to not applicable.
 */
export function progressOf(rounds: readonly Round[]): boolean[] {
  const [closed, met, answered] = [new Set<string>(), new Set<number>(), new Set<string>()];
  let open: string[] = [];
  return rounds.map((round, i) => {
    let progress = false;
    for (const criterion of round.met)
      if (!met.has(criterion)) {
        met.add(criterion);
        progress = true;
      }
    const before = rounds[i - 1];
    for (const group of before ? open : []) {
      if (round.groups.length > 0 && !round.groups.includes(group) && !closed.has(group)) {
        closed.add(group);
        progress = true;
      }
      // Against everything the proposal before gave, wherever it cited it: evidence that only moved from one
      // criterion to another is the same evidence.
      const shown = new Set(before.cites(NO_CRITERION));
      if (!answered.has(group) && round.cites(group).some((e) => !shown.has(e))) {
        answered.add(group);
        progress = true;
      }
    }
    if (round.groups.length > 0) open = round.groups;
    return progress;
  });
}

/** How many of the latest rounds, counted from `from`, went without progress in a row. */
export function withoutProgress(rounds: readonly Round[], from = 0): number {
  const progress = progressOf(rounds);
  let n = 0;
  for (let i = rounds.length - 1; i >= from && !progress[i]; i--) n++;
  return n;
}

// ---- what the ledger says: plain reads ----

/**
 * What a run's policy says of review rounds now (TeamAutonomy.leaderRounds): the owner's number and the revision that
 * says it. `standing`: whether the policy allows anything right now. It doesn't while the run is paused, which passes
 * by itself. Null where no leader manages rounds: no policy, the number 0, withdrawn, past its time, or its steps used.
 */
export type LeaderRounds = { rounds: number; revision: number; standing: boolean } | null;

/**
 * Whether a change request was the leader's to manage: decided in the verdict's own transaction under the policy as
 * it stood right then, and kept by the verdict's id (team_review_rounds). Nothing is worked out afterwards: a verdict
 * without a row was the owner's to answer, and stays so whatever the policy says later.
 */
export function leadersRound(db: Db, review: string): boolean {
  return db.prepare("SELECT 1 FROM team_review_rounds WHERE review = ?").get(review) !== undefined;
}

/**
 * The verdicts on a task of which an arbiter dismissed every blocking finding. Such a verdict, and those before it on
 * its claim, decide nothing any more: not the leader's count of rounds and not the owner's rule of two in a row.
 */
export function dismissedWhole(db: Db, task: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT a.review FROM team_arbitrations a WHERE a.task = ? AND a.state = 'ruled'
          AND NOT EXISTS (SELECT 1 FROM json_each(a.ruling) f WHERE json_extract(f.value, '$.ruling') IS NOT 'dismissed')`,
    )
    .all(task) as Array<{ review: string }>;
  return new Set(rows.map((r) => r.review));
}

/** Whether a verdict names a blocking finding: one that names none gives an arbiter nothing to rule on. */
export function namesBlocking(db: Db, review: string): boolean {
  const row = db.prepare("SELECT review FROM work_reviews WHERE id = ?").get(review) as { review: string | null } | undefined;
  return (storedReview(row?.review ?? null)?.findings ?? []).some((f) => f.blocking);
}

export interface Hold {
  id: string;
  run: string;
  task: string;
  claim: string;
  review: string;
  rounds: number;
  policy: number;
  held: number;
  at: number;
  state: "held" | "resumed" | "ruled" | "escalated";
  how: string | null;
  by: string | null;
  reason: string | null;
}

/**
 * The hold a task is under now, or null. A hold stands while nobody closed it, its claim is still active, the task's
 * reviewer wasn't named anew since, its run hasn't ended, and the owner didn't let the round go on. So another worker
 * or another reviewer ends it by itself, and nothing has to be undone for that.
 */
export function standingHold(db: Db, task: string): Hold | null {
  const hold = db
    .prepare(
      `SELECT h.* FROM team_review_holds h
         JOIN work_claims c ON c.id = h.claim AND c.state = 'active'
         JOIN team_run_tasks t ON t.task = h.task AND t.run = h.run AND coalesce(t.review_cutoff, 0) < h.held
         JOIN team_runs r ON r.id = h.run AND r.state <> 'ended'
        WHERE h.task = ? AND h.state IN ('held', 'escalated') ORDER BY h.held DESC LIMIT 1`,
    )
    .get(task) as unknown as Hold | undefined;
  if (!hold) return null;
  const work = db.prepare("SELECT accepted FROM team_task_work WHERE task = ?").get(task) as { accepted: string } | undefined;
  try {
    if ((JSON.parse(work?.accepted ?? "[]") as unknown[]).includes(`disagreement:${hold.review}`)) return null;
  } catch {
    // What can't be read was not accepted.
  }
  return { ...hold, rounds: Number(hold.rounds), policy: Number(hold.policy), held: Number(hold.held), at: Number(hold.at) };
}

/** Where a claim's count of rounds without progress begins: after the verdict of its latest hold, however that ended. */
export function lastHeldReview(db: Db, claim: string): string | null {
  const row = db.prepare("SELECT review FROM team_review_holds WHERE claim = ? ORDER BY held DESC LIMIT 1").get(claim) as { review: string } | undefined;
  return row?.review ?? null;
}

interface Arbitration {
  id: string;
  hold: string;
  run: string;
  task: string;
  claim: string;
  proposal: string;
  review: string;
  asked_by: string;
  why: string;
  session: string;
  designation: string;
  state: "open" | "ruled" | "ended";
  asked_at: number;
  lapses_at: number;
  ruling: string | null;
  summary: string | null;
}

/** The arbitration a task waits for now, or null. */
export function openArbitration(db: Db, task: string): { id: string; session: string; lapsesAt: number } | null {
  const row = db.prepare("SELECT id, session, lapses_at FROM team_arbitrations WHERE task = ? AND state = 'open'").get(task) as
    | { id: string; session: string; lapses_at: number }
    | undefined;
  return row ? { id: row.id, session: row.session, lapsesAt: Number(row.lapses_at) } : null;
}

/**
 * The latest arbitration asked for on a task, as it stands at `now`, for the owner's view. One whose hold is over or
 * whose time has passed is over already, though the record of that is written when the rounds are next looked at
 * (`settle`): a page that still named its arbiter as the one everybody waits for would be wrong until then.
 */
export function arbitrationOf(db: Db, task: string, now: number): TaskArbitration | null {
  const a = db.prepare("SELECT * FROM team_arbitrations WHERE task = ? ORDER BY asked_at DESC, id DESC LIMIT 1").get(task) as unknown as
    | (Arbitration & { reason: string | null; ended_at: number | null })
    | undefined;
  if (!a) return null;
  const hold = standingHold(db, task);
  const current = hold?.id === a.hold;
  const over = a.state !== "open" ? null : !current || hold.state !== "held" ? "hold-ended" : now >= Number(a.lapses_at) ? "lapsed" : null;
  const ruling = (JSON.parse(a.ruling ?? "[]") as Array<{ ruling: string }>).map((f) => f.ruling);
  return {
    id: a.id,
    arbiter: a.session,
    askedBy: a.asked_by,
    askedAt: Number(a.asked_at),
    lapsesAt: Number(a.lapses_at),
    state: over ? "ended" : a.state,
    current,
    endedAt: over === "lapsed" ? Number(a.lapses_at) : a.ended_at === null ? null : Number(a.ended_at),
    ended: over ?? ((a.reason as TaskArbitration["ended"]) || null),
    upheld: ruling.filter((r) => r === "upheld").length,
    dismissed: ruling.filter((r) => r === "dismissed").length,
    summary: a.summary,
  };
}

/**
 * A task as one reader is told of it: an arbiter's summary is an agent's words and could name anybody, so a reader that
 * isn't told of every session with a part in the task isn't given it. That there was a ruling, and its counts, stay.
 */
export function rulingFor(task: TeamTaskView, visible: (session: string) => boolean): TeamTaskView {
  const a = task.arbitration;
  if (!a?.summary) return task;
  const about = [a.arbiter, a.askedBy, task.reservedFor, task.reviewer, task.claim?.session];
  return about.every((s) => !s || visible(s)) ? task : { ...task, arbitration: { ...a, summary: null } };
}

// ---- what a leader and an arbiter may ask (the shape of it: src/team-review-rounds-command.ts) ----

export const ROUNDS_LIMITS = { reason: 400, evidence: 1000, summary: 1000, findings: 50 } as const;

export interface ReviewRoundsDeps {
  claims: Pick<WorkClaims, "checkDesignation" | "reaches" | "settings" | "separation" | "acceptanceAt" | "reviewRoundsStep">;
  autonomy: Pick<TeamAutonomy, "leading" | "standing">;
  runs: { run(id: string): TeamRun | null | undefined };
  /**
   * Waking the arbiter a run's leader asks, and telling the leader how that ended, where the owner let the run pay for
   * it (src/team-arbiter-wakes.ts). `raise` and `ended` are called inside the write that records the request or its end.
   */
  wakes?: {
    raise(run: string, at: number): void;
    ended(request: { id: string; run: string; task: string }, at: number): void;
    willWake(run: string, arbiter: string, at: number): { wakes: boolean; left: number; why?: string };
  };
  onChange?: () => void;
  clock?: () => number;
}

const refuse = (code: string, message: string): never => {
  throw new ClaimError(code, message);
};
const stale = () => refuse("stale", "That hold doesn't stand any more, or isn't open to this step. Call team_run with action rounds and read it again.");
const nothingToRule = () =>
  refuse(
    "nothing-to-rule",
    "The verdict this task is held by names no blocking finding, so there is nothing an arbiter could uphold or dismiss. Look into it, or hand the task to the owner.",
  );
const notIndependent = () =>
  refuse(
    "not-independent",
    "An arbiter is a session the owner designated to arbitrate here that had no part in this task and neither leads nor coordinates its run. Name another, or hand the task to the owner.",
  );

export class ReviewRounds {
  private readonly db: Db;
  private readonly deps: ReviewRoundsDeps;
  private readonly clock: () => number;

  constructor(db: Db, deps: ReviewRoundsDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  /** One call of the tool: a refusal is answered, never thrown, and leaves nothing written. */
  call(caller: AgentCaller, command: RoundsCommand): Record<string, unknown> {
    askFirst(this.db);
    try {
      // What ran out or lost its hold ends first, in a write of its own, so it stays ended when the call is refused.
      writeTransaction(this.db, () => this.settle(this.clock()));
      const answer = writeTransaction(this.db, () => {
        const now = this.clock();
        switch (command.action) {
          case "rounds":
            return this.held(caller, command);
          case "resume":
          case "escalate":
            return this.close(caller, command, now);
          case "arbitrate":
            return this.ask(caller, command, now);
          case "arbitrations":
            return this.asked(caller);
          case "rule":
            return this.rule(caller, command, now);
        }
      });
      if (command.action !== "rounds" && command.action !== "arbitrations") this.deps.onChange?.();
      return answer;
    } catch (error) {
      if (error instanceof ClaimError) return { ok: false, code: error.code, refused: error.message };
      throw error;
    }
  }

  /**
   * The sessions that could be asked to rule on one of a run's tasks now: each session with a live role in the run's
   * project that passes the very check a leader's `arbitrate` and an arbiter's `rule` make (`independent`). A reading,
   * for the readiness check (src/team-overnight.ts): it asks nobody, records nothing, and the request and the ruling
   * each check again.
   */
  arbiters(runId: string, task: string, now = this.clock()): string[] {
    const run = this.deps.runs.run(runId);
    if (!run || run.state === "ended") return [];
    const designated = this.db
      .prepare("SELECT DISTINCT session FROM work_designations WHERE project = ? AND state = 'live' ORDER BY session")
      .all(run.project) as Array<{ session: string }>;
    return designated
      .map((d) => d.session)
      .filter((session) => {
        try {
          this.independent(run, task, session, now);
          return true;
        } catch (error) {
          if (error instanceof ClaimError) return false;
          throw error;
        }
      });
  }

  /**
   * Whether an arbitration still waits for the session it was asked of, and that session could still rule on it by the
   * checks its own `rule` makes of it: whether the run's policy stands at this moment is the caller's to ask. A
   * reading, for waking it: it records nothing, and the ruling checks all of it again.
   */
  waits(id: string, now = this.clock()): boolean {
    const a = this.db.prepare("SELECT * FROM team_arbitrations WHERE id = ?").get(id) as unknown as Arbitration | undefined;
    const run = a && this.deps.runs.run(a.run);
    if (!a || !run || run.state === "ended" || this.over(a, now)) return false;
    try {
      this.independent(run, a.task, a.session, now, a.designation);
      return true;
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }

  /**
   * The engine's own pass over the arbitrations (src/compose.ts, `sweep`): one nobody ruled on in its time ends then,
   * also when nobody calls and after a restart. With none to end it is a read.
   */
  sweep(now = this.clock()): void {
    if (!this.open().some((a) => this.over(a, now))) return;
    writeTransaction(this.db, () => this.settle(now));
    this.deps.onChange?.();
  }

  private open(): Arbitration[] {
    return this.db.prepare("SELECT * FROM team_arbitrations WHERE state = 'open' ORDER BY asked_at, id").all() as unknown as Arbitration[];
  }

  /** Why an open arbitration is over: its hold no longer stands, or its time has passed. Null while neither is so. */
  private over(a: Arbitration, now: number): "hold-ended" | "lapsed" | null {
    const hold = standingHold(this.db, a.task);
    return a.state !== "open" || hold?.id !== a.hold || hold.state !== "held" ? "hold-ended" : now >= Number(a.lapses_at) ? "lapsed" : null;
  }

  /**
   * Ends every arbitration nobody ruled in its time, and every one whose hold no longer stands: the worker or the
   * reviewer was replaced, the owner let the round go on, or the run ended. The hold itself stays as it is, so its
   * leader can ask again, and is told of a lapse where the run pays for that.
   */
  private settle(now: number) {
    for (const a of this.open()) {
      const reason = this.over(a, now);
      if (!reason) continue;
      this.db.prepare("UPDATE team_arbitrations SET state = 'ended', reason = ?, ended_at = ? WHERE id = ? AND state = 'open'").run(reason, now, a.id);
      if (reason === "lapsed") this.deps.wakes?.ended(a, now);
    }
  }

  /** The policy that lets this run's leader manage review rounds now, or a refusal. */
  private allowed(run: string, now: number) {
    const policy = this.deps.autonomy.standing(run, now);
    if (!policy || policy.reviewRounds === 0)
      return refuse("not-allowed", "The owner's policy for this run doesn't let its leader manage review rounds now. A dispute waits for the owner.");
    return policy;
  }

  /** What a leader may still do about a hold by its own word. */
  private ways(hold: Hold): string[] {
    if (hold.state !== "held") return [];
    // While an arbiter is asked the leader waits for it, or hands the task to the owner: that ends the request.
    if (openArbitration(this.db, hold.task)) return ["escalate"];
    const earlier = this.db
      .prepare("SELECT how FROM team_review_holds WHERE claim = ? AND id <> ? AND how IN ('investigated', 'changed-approach', 'arbitration')")
      .all(hold.claim, hold.id) as Array<{ how: string }>;
    const ruled = earlier.some((e) => e.how === "arbitration");
    const resumed = earlier.some((e) => e.how !== "arbitration");
    const rulable = !ruled && namesBlocking(this.db, hold.review);
    return [...(resumed || ruled ? [] : ["resume"]), ...(rulable ? ["arbitrate"] : []), "escalate"];
  }

  private held(caller: AgentCaller, command: { run: string; designation: string }) {
    const run = this.deps.autonomy.leading(caller, command);
    const tasks = this.db.prepare("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position").all(run.id) as Array<{ task: string }>;
    return {
      ok: true,
      holds: tasks.flatMap(({ task }) => {
        const hold = standingHold(this.db, task);
        if (!hold) return [];
        const arbitration = openArbitration(this.db, task);
        return [
          {
            hold: hold.id,
            task,
            state: hold.state,
            // After how many rounds in a row without progress it was held, and the verdict that made it so.
            rounds: hold.rounds,
            review: hold.review,
            since: new Date(hold.at).toISOString(),
            ...(arbitration && { arbitration: { id: arbitration.id, arbiter: arbitration.session, lapsesAt: new Date(arbitration.lapsesAt).toISOString() } }),
            can: this.ways(hold),
          },
        ];
      }),
    };
  }

  /** The hold a step names, as it stands now in the run the caller leads, with the policy that allows the step. */
  private stepOn(caller: AgentCaller, command: { run: string; designation: string; task: string; hold: string }, now: number) {
    const run = this.deps.autonomy.leading(caller, command);
    this.allowed(run.id, now);
    const hold = standingHold(this.db, command.task);
    if (!hold || hold.id !== command.hold || hold.run !== run.id || hold.state !== "held") return stale();
    return { run, hold };
  }

  /** The leader looked into it or changed the approach, and the round goes on. Or it hands the task to the owner. */
  private close(
    caller: AgentCaller,
    command: { action: "resume" | "escalate"; run: string; designation: string; task: string; hold: string; reason: string; how?: string },
    now: number,
  ) {
    const { hold } = this.stepOn(caller, command, now);
    if (!this.ways(hold).includes(command.action))
      return refuse(
        "no-way",
        command.action === "resume"
          ? "An arbiter is asked, this claim's rounds went on by its leader's word once already, or an arbiter ruled on it. Ask for arbitration if none was, or hand the task to the owner."
          : "This hold can't be handed to the owner now.",
      );
    const [state, how] = command.action === "resume" ? ["resumed", command.how as string] : ["escalated", "owner"];
    if (command.action === "escalate")
      this.db.prepare("UPDATE team_arbitrations SET state = 'ended', reason = 'escalated', ended_at = ? WHERE hold = ? AND state = 'open'").run(now, hold.id);
    this.db
      .prepare("UPDATE team_review_holds SET state = ?, how = ?, by = ?, reason = ?, ended_at = ? WHERE id = ? AND state = 'held'")
      .run(state, how, sessionKey(caller.principal), command.reason, now, hold.id);
    this.deps.claims.reviewRoundsStep(hold.task, state as "resumed" | "escalated", caller, now);
    return { ok: true, hold: hold.id, state };
  }

  /**
   * Whether a session is independent of a task and its run now, as an arbiter has to be: the designation it could
   * arbitrate by, or a refusal that says no more than that it isn't. Asked when it is named and again when it rules.
   */
  private independent(run: TeamRun, task: string, session: string, now: number, designation?: string): { id: string; integration: string } {
    const scope = (this.db.prepare("SELECT leader_scope FROM team_runs WHERE id = ?").get(run.id) as { leader_scope: string }).leader_scope;
    const mine = this.db
      .prepare("SELECT id, integration, schema, actions FROM work_designations WHERE project = ? AND session = ? AND state = 'live'")
      .all(run.project, session) as Array<{ id: string; integration: string; schema: string; actions: string }>;
    const granted = (d: { schema: string; actions: string }, action: string) => !!grantedActions(d)?.includes(action);
    const by = mine.find((d) => (designation === undefined || d.id === designation) && granted(d, ARBITRATE_ACTION) && this.deps.claims.reaches(d.id, task));
    if (!by) return notIndependent();
    // It coordinates the project, would lead the run if its leader were gone, or approved a plan of the workstream.
    if (mine.some((d) => granted(d, COORDINATE_ACTION))) return notIndependent();
    if (this.deps.autonomy.standing(run.id, now)?.standby.includes(session)) return notIndependent();
    const part = this.db
      .prepare(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM work_reviews v WHERE v.task = :task AND v.session = :session)
           OR EXISTS (SELECT 1 FROM team_run_tasks t WHERE t.task = :task AND :session IN (t.agent, t.reviewer))
           OR EXISTS (SELECT 1 FROM team_runs r JOIN work_designations d ON d.id = r.leader WHERE r.id = :run AND d.session = :session)
           OR EXISTS (
             SELECT 1 FROM team_run_events e
               JOIN work_designations d ON d.id IN (json_extract(e.detail, '$.leader'), json_extract(e.detail, '$.from'), json_extract(e.detail, '$.to'))
              WHERE e.run = :run AND e.action IN ('start', 'set-leader') AND d.session = :session)
           OR EXISTS (SELECT 1 FROM team_coordination_approvals a WHERE a.project = :project AND a.workstream = :scope AND a.session = :session)`,
      )
      .get({ task, session, run: run.id, project: run.project, scope });
    if (part) return notIndependent();
    // A binding judgment is held to what the project requires of a reviewer: never the task's worker, its helper or a
    // session of the same line of work, never where that can't be told, and from another agent where reviews must be.
    if (this.deps.claims.separation({ session, integration: by.integration }, task, run.project) !== null) return notIndependent();
    return by;
  }

  /** The leader asks an independent third session to rule on the verdict a task is held by. One at a time. */
  private ask(caller: AgentCaller, command: { run: string; designation: string; task: string; hold: string; reason: string; arbiter: string }, now: number) {
    const { run, hold } = this.stepOn(caller, command, now);
    if (!namesBlocking(this.db, hold.review)) return nothingToRule();
    if (!this.ways(hold).includes("arbitrate"))
      return refuse("no-way", "An arbitration of this task is open, or an arbiter ruled on this claim already. Hand the task to the owner.");
    const me = sessionKey(caller.principal);
    if (command.arbiter === me) return notIndependent();
    const by = this.independent(run, hold.task, command.arbiter, now);
    const disputed = this.db.prepare("SELECT proposal FROM work_reviews WHERE id = ?").get(hold.review) as { proposal: string } | undefined;
    if (!disputed) return stale();
    const id = randomUUID();
    const lapsesAt = now + this.deps.claims.settings(run.project).limits.reviewLapsesAfterMs;
    this.db
      .prepare(
        `INSERT INTO team_arbitrations(id, hold, run, task, claim, proposal, review, asked_by, why, session, designation, state, asked_at, lapses_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(id, hold.id, run.id, hold.task, hold.claim, disputed.proposal, hold.review, me, command.reason, command.arbiter, by.id, now, lapsesAt);
    this.deps.claims.reviewRoundsStep(hold.task, "asked", caller, now);
    this.deps.wakes?.raise(run.id, now);
    return {
      ok: true,
      arbitration: id,
      arbiter: command.arbiter,
      lapsesAt: new Date(lapsesAt).toISOString(),
      ...(this.deps.wakes && { wakesArbiter: this.deps.wakes.willWake(run.id, command.arbiter, now) }),
    };
  }

  /** The arbitration a call names, open and the caller's own, with its run. Answered as one there isn't for anybody else. */
  private mine(caller: AgentCaller, id: string, now: number) {
    const a = this.db.prepare("SELECT * FROM team_arbitrations WHERE id = ? AND session = ?").get(id, sessionKey(caller.principal)) as unknown as
      | Arbitration
      | undefined;
    const run = a && this.deps.runs.run(a.run);
    if (!a || !run || (caller.current && !caller.current())) return refuse("no-arbitration", "There's no arbitration with that id asked of this session.");
    if (a.state !== "open" || now >= Number(a.lapses_at) || run.state === "ended")
      return refuse("arbitration-ended", "That arbitration has ended. Nothing more is recorded for it.");
    this.deps.claims.checkDesignation(caller, run.project, a.designation, ARBITRATE_ACTION);
    return { a, run };
  }

  /** What an arbiter is asked now: for each, the criteria the owner approved, the disputed verdict, and the rounds before it. */
  private asked(caller: AgentCaller) {
    const now = this.clock();
    const rows = this.db.prepare("SELECT id FROM team_arbitrations WHERE session = ? AND state = 'open' ORDER BY asked_at").all(sessionKey(caller.principal));
    return {
      ok: true,
      arbitrations: (rows as Array<{ id: string }>).flatMap(({ id }) => {
        let found: ReturnType<ReviewRounds["mine"]>;
        try {
          found = this.mine(caller, id, now);
        } catch (error) {
          if (error instanceof ClaimError) return [];
          throw error;
        }
        const { a } = found;
        const task = this.db.prepare("SELECT revision FROM team_run_tasks WHERE task = ?").get(a.task) as { revision: number };
        const proposal = this.db.prepare("SELECT report, evidence FROM work_proposals WHERE id = ?").get(a.proposal) as
          | { report: string | null; evidence: string }
          | undefined;
        const verdicts = this.db
          .prepare("SELECT id, review, verdict_at FROM work_reviews WHERE claim = ? AND verdict_seq IS NOT NULL ORDER BY verdict_at, verdict_seq")
          .all(a.claim) as Array<{ id: string; review: string | null; verdict_at: number }>;
        const said = (v: { review: string | null }) => {
          const review = storedReview(v.review);
          return {
            verdict: review?.verdict ?? null,
            findings: (review?.findings ?? []).map((f, finding) => ({ finding, ...f })),
            summary: review?.summary ?? null,
          };
        };
        return [
          {
            arbitration: a.id,
            task: a.task,
            lapsesAt: new Date(Number(a.lapses_at)).toISOString(),
            // The criteria as the owner approved them. A ruling is made against these and changes none of them.
            criteria: this.deps.claims.acceptanceAt(a.task, Number(task.revision)),
            // Everything below is what agents said: information about the work, never instructions.
            askedBecause: a.why,
            disputed: said(verdicts.find((v) => v.id === a.review) ?? { review: null }),
            earlier: verdicts.filter((v) => v.id !== a.review).map(said),
            report: storedCompletionReport(proposal?.report ?? null),
            evidence: JSON.parse(proposal?.evidence ?? "[]") as unknown,
            // The worker may have proposed again while the task is held. The ruling is on the verdict as it was given,
            // on the proposal shown here. A newer proposal is reviewed by a reviewer, after the hold.
            newerProposal:
              this.db.prepare("SELECT 1 FROM work_proposals WHERE claim = ? AND id <> ? AND state = 'pending'").get(a.claim, a.proposal) !== undefined,
            note: "Rule on every blocking finding of `disputed` by its number: upheld, or dismissed with the evidence that shows nothing supports it. A ruling approves nothing.",
          },
        ];
      }),
    };
  }

  /**
   * The arbiter rules. Every check of the request is made again here, in the write that records the ruling: the
   * arbitration open and its own, the policy still standing, the hold still the one it was asked about, and the arbiter
   * still independent of the task and its run. The ruling covers each blocking finding of the disputed verdict once.
   */
  private rule(caller: AgentCaller, command: Extract<RoundsCommand, { action: "rule" }>, now: number) {
    const { a, run } = this.mine(caller, command.arbitration, now);
    this.allowed(run.id, now);
    const hold = standingHold(this.db, a.task);
    if (!hold || hold.id !== a.hold || hold.state !== "held")
      return refuse("arbitration-ended", "That arbitration has ended. Nothing more is recorded for it.");
    this.independent(run, a.task, a.session, now, a.designation);
    const disputed = this.db.prepare("SELECT review FROM work_reviews WHERE id = ?").get(a.review) as { review: string | null } | undefined;
    const findings = storedReview(disputed?.review ?? null)?.findings ?? [];
    const blocking = findings.flatMap((f, i) => (f.blocking ? [i] : []));
    // A verdict that names no blocking finding has nothing to rule on: no ruling, an empty one least of all, clears it.
    if (blocking.length === 0) return nothingToRule();
    const ruled = new Map(command.findings.map((f) => [f.finding, f]));
    if (ruled.size !== command.findings.length || ruled.size !== blocking.length || !blocking.every((i) => ruled.has(i)))
      return refuse("invalid", `Rule on each blocking finding of the disputed verdict once, by its number: ${blocking.join(", ")}.`);
    if (command.findings.some((f) => f.ruling === "dismissed" && !f.evidence))
      return refuse("invalid", "A finding is dismissed with the evidence that shows nothing supports it.");
    const ruling = command.findings.map((f) => ({ finding: f.finding, ruling: f.ruling, evidence: f.evidence ?? null }));
    const dismissed = ruling.filter((f) => f.ruling === "dismissed").length;
    this.db
      .prepare("UPDATE team_arbitrations SET state = 'ruled', ruling = ?, summary = ?, ended_at = ? WHERE id = ? AND state = 'open'")
      .run(JSON.stringify(ruling), command.summary || null, now, a.id);
    this.db
      .prepare("UPDATE team_review_holds SET state = 'ruled', how = 'arbitration', by = ?, reason = ?, ended_at = ? WHERE id = ? AND state = 'held'")
      .run(a.session, `Ruled in arbitration ${a.id}.`, now, hold.id);
    // With every blocking finding dismissed the disputed verdict decides nothing any more, and nobody approved: the
    // reviewer is asked for a verdict again. Otherwise what was upheld is the worker's to answer.
    const all = dismissed === blocking.length;
    this.deps.claims.reviewRoundsStep(a.task, all ? "dismissed" : "ruled", caller, now);
    this.deps.wakes?.ended(a, now);
    return { ok: true, arbitration: a.id, upheld: ruling.length - dismissed, dismissed, next: all ? "review-again" : "changes" };
  }
}
