// Team, milestone 5: assignment and completion (docs/adr/0007-team-coordination-loop.md, "Assignment and
// completion"; docs/team.md). What the engine does for the tasks an approved plan created, and what it holds others
// to while it does.
//
// Two kinds of rule. Restrictions hold while Team is on in the project, the task is one of a run's tasks in the
// run's own project, and the run hasn't ended, whatever the task's revision: a task that names a session is
// reserved for it, and a proposal on a task that names a reviewer is reviewed only by that session. What the engine
// does by itself also needs the task at the revision the owner approved: the one offer it makes for the plan, the
// completion of a task a counting review approved, and the causes it raises for wake-ups.
//
// This module opens no transaction. Like the offers and the reviews (src/working-offers.ts, src/working-reviews.ts)
// it runs inside the write transaction WorkClaims holds, with that module's records, and WorkClaims calls `advance`
// before each of its transactions commits. So the first transaction in which a task is Ready and its session has
// room is the one that offers it, whatever made that so. What needs an integration or an agent's log (a session's
// listing, a log read to its end) is read before the transaction and handed in.
//
// It sends nothing and starts no turn. A wake-up is another module's (src/team-wakes.ts): this one only says that
// an event happened, through `causes.arise`, which does nothing unless that module is there.
//
// Completing a task changes Agent Connector's own records and nothing else. Nothing here merges, deploys, publishes
// or releases, runs a command, or writes a file.
import { createHash, randomUUID } from "node:crypto";
import {
  NEEDS_OWNER_REASONS,
  type NeedsOwnerReason,
  type ProjectWorkSettings,
  type TaskEvidence,
  type TaskRecord,
  type TeamFinding,
  type TeamTaskView,
  type WakeCause,
  type WakeReason,
} from "./api-types.ts";
import { type Db, TURN_CHANGES_KEEP_MS } from "./db.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";
import { type LeaderRunView, needsPlan } from "./team-plans.ts";
import { runTaskOf } from "./team-runs.ts";
import { sensitiveConcern } from "./team-sensitive.ts";
import { readThrough, turnsBetween } from "./turn-records.ts";
import type { Actor, AgentTask, SessionNow, WorkEvent } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { named, type OfferRow, type WorkOffers } from "./working-offers.ts";
import { storedCompletionReport } from "./working-reports.ts";
import { type ReviewRow, storedReview, type WorkReviews } from "./working-reviews.ts";
import { evidenceWith, TASK_LIMITS } from "./working-state.ts";

/**
 * Where a wake-up's causes are raised (src/team-wakes.ts, `TeamWakes.arise`). Called inside the transaction that
 * made the event possible; it only writes rows. `recipient` is "<agent>:<session id>" for a worker's or a
 * reviewer's cause and null for the leader's own, which follow the run. One recipient, reason and subject is one
 * cause; only what the recipient itself did renews it (`attempt`: its own refused attempt, or its turn that ended).
 */
export interface TeamCauses {
  arise(
    cause: { reason: WakeReason; subject: string; task?: string | null },
    recipient: string | null,
    run: string,
    opts?: { attempt?: string; now?: number; notBefore?: number },
  ): unknown;
  /**
   * What a session was last told of a record in a run, or null (`TeamWakes.told`). Without it nothing a session
   * leaves unfinished is raised again (src/team-owed.ts).
   */
  told?(about: { reason: WakeReason; record: string | null }, session: string, run: string): ToldCause | null;
}

/** What a session was last told of one record. */
export interface ToldCause {
  /** The cause's own subject: the record, and the event where it names one. */
  subject: string;
  /**
   * `coming`: its wake-up waits or is out. `told`: a wake-up went for it, or the session's own read showed it.
   * `withdrawn`: it stopped standing before anyone was told.
   */
  state: "coming" | "told" | "withdrawn";
  /** When it came to be so. */
  at: number;
  /** The last turn of the session that raised it, by its record, or null if none did. */
  turn: number | null;
}

/**
 * The agents' logs, which the engine reads (src/engine.ts, src/turn-records.ts). Completion by the rule needs the
 * turn history of every session it assesses to be current, and only a read made for that very attempt says so.
 */
export interface TurnLogs {
  /** Reads the log of each of these sessions to its end now, and stores what it says: turn records, and `readThrough` for each read to its end. */
  refresh(sessions: readonly string[]): Promise<void>;
  /**
   * One look at each of these sessions' logs as they stand at this instant, reading nothing further: for each that
   * is still read to its very end, the time of this look is noted as its `readThrough`. One that grew or changed
   * since it was read keeps its earlier time. Synchronous: nothing else runs inside it.
   */
  look(sessions: readonly string[]): void;
}

/** What this module uses of WorkClaims, inside that module's transactions. */
export interface TeamWorkHost {
  db: Db;
  /**
   * Whether the engine does anything by itself for runs' tasks here. False for claims nobody wired for it: the
   * restrictions still hold, and nothing is offered, completed, marked or listed.
   */
  automatic: boolean;
  event(actor: Actor, e: WorkEvent, at: number): void;
  /** Something the owner's pages show changed, beside what `event` records. */
  touched(): void;
  settings(project: string): ProjectWorkSettings;
  task(id: string): TaskRecord | null;
  access(principal: AgentSessionPrincipal, integration: string): boolean;
  projectOf(workspace: string | null): string | null;
  /** Ready: open, every dependency done, no active claim, its scope readable. Refuses otherwise. */
  ready(task: TaskRecord): void;
  /** Whether the task's scope can be read now. */
  covers(task: string): boolean;
  offers: WorkOffers;
  reviews: WorkReviews;
  /**
   * Confirms a pending proposal, as the owner's confirmation does: the proposal and its claim close, the evidence is
   * recorded, the task becomes done and its run is told, with `actor` as the decider.
   */
  confirm(proposal: string, evidence: TaskEvidence[], actor: Actor, reason: string, at: number): void;
  /**
   * Whether a call of this agent's sessions to a tool would be let through to it, by the dispatcher's own check
   * (offeredTool, src/messaging/agent-api.ts). Without it every agent is taken to have the tool.
   */
  offered?: (agent: string, tool: string) => unknown;
  /** A session as its integration lists it now. Asked before a transaction, never inside one. */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionNow>;
  causes?: TeamCauses;
}

/** One of a run's tasks while the restrictions hold: Team on, the run not ended, the task in the run's project. */
export interface TeamTask {
  task: string;
  run: string;
  project: string;
  /** The designation that leads the run now, or null. */
  leader: string | null;
  /** The revision the owner approved, and whether the task is at it now: only then does the engine act by itself. */
  revision: number;
  approved: boolean;
  agent: string | null;
  reviewer: string | null;
  cutoff: number | null;
  needsOwner: NeedsOwnerReason[];
}

const reasonsOf = (json: string): NeedsOwnerReason[] => {
  try {
    const list = JSON.parse(json) as unknown;
    return Array.isArray(list) ? NEEDS_OWNER_REASONS.filter((r) => list.includes(r)) : [];
  } catch {
    return [];
  }
};

/**
 * A task as one of a run's tasks, while the restrictions hold for it, or null: `runTaskOf`'s answer (src/team-runs.ts),
 * in the shape this module works with. `approved` is what the engine needs besides before it acts by itself.
 */
export function teamTask(db: Db, task: string): TeamTask | null {
  const found = runTaskOf(db, task);
  if (!found) return null;
  const { run, task: t, approved } = found;
  return {
    task: t.task,
    run: run.id,
    project: run.project,
    leader: run.leader,
    revision: t.revision,
    approved,
    agent: t.agent,
    reviewer: t.reviewer,
    cutoff: t.reviewCutoff,
    needsOwner: [...t.needsOwner],
  };
}

/** Every task the restrictions hold for now, run by run in the order the runs started, each run's in its plan's order. */
export function teamTasks(db: Db): TeamTask[] {
  const rows = db
    .prepare("SELECT rt.task FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended' ORDER BY r.started_at, r.id, rt.position")
    .all() as Array<{ task: string }>;
  return rows.flatMap((r) => teamTask(db, r.task) ?? []);
}

/**
 * The latest claim or proposal of a task, or the latest proposal of a claim, by the ledger's order of events: the one
 * whose first event is the last. Never by a time, since a clock can be set back.
 */
function latestOf(db: Db, what: "claim" | "proposal", of: "task" | "claim", id: string): string | null {
  const row = db
    .prepare(`SELECT ${what} AS id FROM work_events WHERE ${of} = ? AND ${what} IS NOT NULL GROUP BY ${what} ORDER BY min(seq) DESC LIMIT 1`)
    .get(id);
  return (row as { id: string } | undefined)?.id ?? null;
}

// ---- what a cause needs to stand, and whether a read showed it (milestone 6 registers these) ----

/** Whether a plan's offer is still pending for `session`, on a task the engine still acts for. */
export function offerStands(db: Db, offer: string, session: string): boolean {
  const o = db.prepare("SELECT task, session, state, maker FROM work_offers WHERE id = ?").get(offer) as
    | { task: string; session: string; state: string; maker: string }
    | undefined;
  if (o?.state !== "pending" || o.maker !== "plan" || o.session !== session) return false;
  const t = teamTask(db, o.task);
  return !!t?.approved && t.agent === session;
}

/** Whether `session` is the reviewer a run's task names and that proposal still waits for a review it could take. */
export function proposalReviewableBy(db: Db, proposal: string, session: string): boolean {
  const p = db
    .prepare(`SELECT p.task, p.revision, p.state, c.state AS claim FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.id = ?`)
    .get(proposal) as { task: string; revision: number; state: string; claim: string } | undefined;
  if (p?.state !== "pending" || p.claim !== "active") return false;
  const t = teamTask(db, p.task);
  if (!t?.approved || t.reviewer !== session || Number(p.revision) !== t.revision) return false;
  // Its own verdict on this proposal, recorded since the owner last changed the reviewer, is its answer.
  const given = db
    .prepare(
      `SELECT max(e.seq) AS seq FROM work_reviews v JOIN work_events e ON e.review = v.id AND e.action = 'review-verdict'
       WHERE v.proposal = ? AND v.session = ? AND v.verdict_seq IS NOT NULL`,
    )
    .get(proposal, session) as { seq: number | null };
  return given.seq === null || (t.cutoff !== null && Number(given.seq) <= t.cutoff);
}

/** Whether a counting change request still asks its worker for something: the review's proposal is the claim's latest, the claim is live and the task isn't the owner's. */
export function changesRequestedStands(db: Db, review: string, session: string): boolean {
  const v = db
    .prepare(
      `SELECT v.task, v.claim, v.proposal, c.state AS claim_state, c.session FROM work_reviews v JOIN work_claims c ON c.id = v.claim WHERE v.id = ? AND v.state = 'changes-requested'`,
    )
    .get(review) as { task: string; claim: string; proposal: string; claim_state: string; session: string } | undefined;
  if (!v || v.claim_state !== "active" || v.session !== session) return false;
  const t = teamTask(db, v.task);
  if (!t?.approved || t.needsOwner.includes("disagreement")) return false;
  // A newer proposal on the claim means the worker has answered.
  const latest = latestOf(db, "proposal", "claim", v.claim);
  return latest === v.proposal;
}

/**
 * Whether a claim is work its session still has to do: live, on a task the engine still acts for that doesn't need the
 * owner, not reported blocked, and with no proposal that waits for a review.
 */
export function workOpenStands(db: Db, claim: string, session: string): boolean {
  const c = db
    .prepare(
      `SELECT task FROM work_claims WHERE id = ? AND session = ? AND state = 'active' AND progress <> 'blocked'
         AND NOT EXISTS (SELECT 1 FROM work_proposals p WHERE p.claim = work_claims.id AND p.state = 'pending')`,
    )
    .get(claim, session) as { task: string } | undefined;
  const t = c && teamTask(db, c.task);
  return !!t?.approved && !t.needsOwner.length;
}

/** Something a session left undone turn after turn, as src/team-owed.ts recorded it. */
export interface Stall {
  seq: number;
  run: string;
  session: string;
  reason: "plan-requested" | "task-offered" | "review-ready" | "changes-requested" | "work-open";
  subject: string;
  task: string | null;
  held: number | null;
  turn: number;
  at: number;
}
export const openStalls = (db: Db, by: { run: string } | { task: string }): Stall[] =>
  ("run" in by
    ? db.prepare("SELECT * FROM team_stalls WHERE run = ? AND ended_at IS NULL ORDER BY seq").all(by.run)
    : db.prepare("SELECT * FROM team_stalls WHERE task = ? AND ended_at IS NULL ORDER BY seq").all(by.task)) as unknown as Stall[];

/** Whether what stalled is still that session's to do. */
export const stallStands = (db: Db, s: Stall): boolean =>
  teamStands(db)[s.reason]({ reason: s.reason, subject: s.subject, task: s.task, at: s.at }, s.session, { id: s.run });

/** What wake-ups ask of each reason: whether the cause still stands now. A leader's cause follows the run, so it is asked about whoever leads it. */
type StandsNow = (cause: WakeCause, recipient: string | null, run: { id: string }) => boolean;

/**
 * Whether each reason's cause still stands, one predicate per reason, for the `stands` registry of the wake-ups
 * (src/team-wakes.ts). Each reads the ledger as it is when it is asked.
 */
export function teamStands(db: Db): Record<WakeReason, StandsNow> {
  const led = (run: string) => db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended' AND leader IS NOT NULL").get(run) !== undefined;
  // A task the engine still acts for, in a run somebody leads.
  const acted = (cause: WakeCause, run: { id: string }) => led(run.id) && cause.task !== null && teamTask(db, cause.task)?.approved === true;
  return {
    "plan-requested": (_cause, _recipient, run) => needsPlan(db, run.id),
    "task-offered": (cause, recipient) => recipient !== null && offerStands(db, cause.subject, recipient),
    "review-ready": (cause, recipient) => recipient !== null && proposalReviewableBy(db, recordOf(cause), recipient),
    "changes-requested": (cause, recipient) => recipient !== null && changesRequestedStands(db, cause.subject, recipient),
    "work-open": (cause, recipient) => recipient !== null && workOpenStands(db, cause.subject, recipient),
    "task-blocked": (cause, _recipient, run) =>
      acted(cause, run) &&
      db.prepare("SELECT 1 FROM work_claims WHERE id = ? AND state = 'active' AND progress = 'blocked'").get(recordOf(cause)) !== undefined,
    // Listed for the owner by the engine's record of the task, or by this very stall while it lasts.
    "task-stalled": (cause, _recipient, run) =>
      acted(cause, run) &&
      (db.prepare("SELECT 1 FROM team_task_work WHERE task = ? AND listed IS NOT NULL").get(cause.task) !== undefined ||
        openStalls(db, { task: cause.task as string }).some((s) => `held:${s.held}` === cause.subject && stallStands(db, s))),
    // It finished, whatever the owner edits in it since: only a task that is no longer done, or no longer the run's,
    // has nothing left to tell.
    "task-done": (cause, _recipient, run) =>
      led(run.id) &&
      cause.task !== null &&
      teamTask(db, cause.task)?.run === run.id &&
      db.prepare("SELECT 1 FROM work_tasks WHERE id = ? AND json_extract(body, '$.status') = 'done'").get(cause.task) !== undefined,
    // The decision on the run's newest revision. One that a later revision has overtaken tells the leader nothing.
    "plan-decided": (cause, _recipient, run) => led(run.id) && newestPlan(db, run.id)?.id === cause.subject,
  };
}

/** The record a cause is about, where its subject names the event as well: "<record>:<event>". */
const recordOf = (cause: Pick<WakeCause, "subject">) => cause.subject.split(":")[0];

const newestPlan = (db: Db, run: string) =>
  db.prepare("SELECT id, revision, state FROM team_plans WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run) as
    | { id: string; revision: number; state: string }
    | undefined;

/** What wake-ups ask of each reason: whether this very `list_tasks` answer showed its caller what the cause is about. */
type ShowsIt = (cause: WakeCause, recipient: string, run: { id: string; leader: string | null }, answer: Readonly<Record<string, unknown>>) => boolean;

/**
 * Whether a `list_tasks` answer showed its caller what a cause is about, one predicate per reason, for the `shows`
 * registry of the wake-ups. The offer itself, the proposal itself, the verdict on the caller's own proposal, the
 * run's plan as it was decided, the task as blocked, held by nobody or done. A cause the answer didn't show hasn't
 * been seen, whatever else the caller read, and keeps its wake-up.
 */
export function teamShows(db: Db): Record<WakeReason, ShowsIt> {
  type Answer = { tasks?: AgentTask[]; run?: LeaderRunView };
  const taskOf = (cause: WakeCause, answer: Answer) => answer.tasks?.find((t) => t.id === cause.task);
  /** The run the answer shows its leader, when it is this one, under the designation that leads it. */
  const led = (run: { id: string; leader: string | null }, answer: Answer) =>
    answer.run?.id === run.id && answer.run.designation === run.leader ? answer.run : undefined;
  return {
    "plan-requested": (_cause, _recipient, run, answer) => led(run, answer)?.mayPropose === true,
    "plan-decided": (cause, _recipient, run, answer) => {
      const plan = led(run, answer)?.plan;
      const row = db.prepare("SELECT revision, state FROM team_plans WHERE id = ?").get(cause.subject) as { revision: number; state: string } | undefined;
      return !!plan && !!row && plan.revision === Number(row.revision) && plan.state === row.state;
    },
    "task-offered": (cause, _recipient, _run, answer) => taskOf(cause, answer)?.offer?.id === cause.subject,
    "review-ready": (cause, _recipient, _run, answer) => taskOf(cause, answer)?.review?.proposal.id === recordOf(cause),
    "changes-requested": (cause, _recipient, _run, answer) => {
      const claim = taskOf(cause, answer)?.claim;
      const own = claim && "id" in claim ? claim.proposal : undefined;
      const v = db.prepare("SELECT proposal, verdict_at FROM work_reviews WHERE id = ?").get(cause.subject) as
        | { proposal: string; verdict_at: number | null }
        | undefined;
      if (!own || !v || v.verdict_at === null || own.id !== v.proposal) return false;
      const at = new Date(Number(v.verdict_at)).toISOString();
      return own.verdicts.some((given) => given.verdict === "changes-requested" && given.at === at);
    },
    "work-open": (cause, _recipient, _run, answer) => {
      const claim = taskOf(cause, answer)?.claim;
      return !!claim && "id" in claim && claim.id === cause.subject;
    },
    "task-blocked": (cause, _recipient, _run, answer) => taskOf(cause, answer)?.overseen?.progress === "blocked",
    // Open, and nobody holds it. A completed task listed for a change made late, or one whose holder or reviewer
    // stalled, isn't shown as that anywhere in the answer, so no read settles it.
    "task-stalled": (cause, _recipient, _run, answer) => {
      const t = taskOf(cause, answer);
      return t?.overseen !== undefined && t.status === "open" && t.claim === null;
    },
    "task-done": (cause, _recipient, _run, answer) => taskOf(cause, answer)?.status === "done",
  };
}

// ---- the engine's record of each task ----

type Phase = "waiting" | "offered" | "claimed" | "owner";
interface WorkRow {
  task: string;
  run: string;
  phase: Phase;
  offer: string | null;
  claim: string | null;
  listed: string | null;
  listed_at: number | null;
  last: string | null;
  /** JSON: what the change assessment found that needs the owner (Finding[]). */
  found: string;
  /** JSON: the keys of the findings the owner cleared. */
  accepted: string;
  completed: string | null;
  late: string | null;
}

/** One thing the change assessment found. `key` names it for good: a turn's measured changes are final. */
type Finding = TeamFinding & { key: string };

/** What a completion by the rule assessed, kept so a turn recorded afterwards can be told from one it read. */
interface Completed {
  at: number;
  proposal: string;
  claims: Array<{ session: string; from: number; to: number }>;
  turns: number[];
  /** The owner reopened the task since. */
  reopened?: true;
}

/** A turn recorded after a completion by the rule that began before it. */
type Late = { session: string; turn: number; startedAt: number };

interface ClaimRow {
  id: string;
  task: string;
  session: string;
  integration: string;
  state: string;
  basis: string;
  progress: string;
  acquired_at: number;
  ended_at: number | null;
}

interface ProposalRow {
  id: string;
  claim: string;
  task: string;
  revision: number;
  evidence: string;
  report: string | null;
  state: string;
  reason: string | null;
  at: number;
}

/** What one attempt to complete by the rule came to. Only `completed` changed the task. */
export type Attempt =
  | { state: "completed"; task: string }
  /** Something it needs isn't there yet, and may come: it is tried again. */
  | { state: "waiting"; why: string }
  /** The rule completes nothing here: the owner confirms or declines. */
  | { state: "owner"; why: string }
  /** Not a proposal the rule applies to. */
  | { state: "none" };

const ENGINE: Actor = { kind: "engine", component: "team" };
/** The decider the history names for a completion by the rule: the project's rule, never the owner. */
export const TEAM_RULE: Actor = { kind: "engine", component: "team-rule" };
const OWNER: Actor = { kind: "owner" };
/** How long a session's listing, read just before a transaction, is believed in it. */
const LISTING_FRESH_MS = 15_000;
/** The most files one finding names for the owner. The rest are in the turn's own changes. */
const FILES_SHOWN = 20;
const parsed = <T>(json: string | null, or: T): T => {
  try {
    return json === null ? or : (JSON.parse(json) as T);
  } catch {
    return or;
  }
};

const noOffer = () => new ClaimError("no-offer", "There's no pending offer with that id made to this session.");

export class TeamWork {
  private readonly host: TeamWorkHost;
  private readonly db: Db;
  /** The turns of sessions whose task could be completed, as turnsMoved last found them. */
  private turnsSeen = "";
  /** Sessions as their integrations listed them just before a transaction (`observe`). */
  private readonly seen = new Map<string, { now: SessionNow; at: number }>();
  /** Sessions a task waits to be offered to whose listing hasn't been read lately: the caller reads them next. */
  private readonly unread = new Set<string>();

  constructor(host: TeamWorkHost) {
    this.host = host;
    this.db = host.db;
  }

  // ---- reads ----

  /** The session a task is reserved for (the restriction, at any revision), or null. */
  reservedFor(task: string): string | null {
    return teamTask(this.db, task)?.agent ?? null;
  }

  /** Whether the engine acts for a task by itself now, so that a counting review may complete it. */
  byRule(task: string): boolean {
    return teamTask(this.db, task)?.approved === true;
  }

  /** What the reviews need of a run's task: its named reviewer and its review cutoff. Null for any other task. */
  named(task: string): { reviewer: string | null; cutoff: number | null; byRule: boolean } | null {
    const t = teamTask(this.db, task);
    return t ? { reviewer: t.reviewer, cutoff: t.cutoff, byRule: t.approved } : null;
  }

  /** Every task of a project that is reserved for the session its plan names, with that session. */
  reservations(project: string): Map<string, string> {
    if (!this.teamOn()) return new Map();
    return new Map(teamTasks(this.db).flatMap((t) => (t.project === project && t.agent ? [[t.task, t.agent] as const] : [])));
  }

  /** Whether any run could have work for the engine now: one cheap read, false wherever Team is off. */
  active(): boolean {
    return this.host.automatic && this.teamOn();
  }

  /** Whether a run that hasn't ended is in a project with Team and agent claims on. */
  private teamOn(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM team_runs r JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off' WHERE r.state <> 'ended' LIMIT 1",
        )
        .get() !== undefined
    );
  }

  private work(t: Pick<TeamTask, "task" | "run">): WorkRow {
    return (
      (this.db.prepare("SELECT * FROM team_task_work WHERE task = ?").get(t.task) as WorkRow | undefined) ?? {
        task: t.task,
        run: t.run,
        phase: "waiting",
        offer: null,
        claim: null,
        listed: null,
        listed_at: null,
        last: null,
        found: "[]",
        accepted: "[]",
        completed: null,
        late: null,
      }
    );
  }

  private keep(w: WorkRow, at: number) {
    this.db
      .prepare(
        `INSERT INTO team_task_work(task, run, phase, offer, claim, listed, listed_at, last, found, accepted, completed, late, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task) DO UPDATE SET phase = excluded.phase, offer = excluded.offer, claim = excluded.claim, listed = excluded.listed,
           listed_at = excluded.listed_at, last = excluded.last, found = excluded.found, accepted = excluded.accepted, completed = excluded.completed,
           late = excluded.late, updated_at = excluded.updated_at`,
      )
      .run(w.task, w.run, w.phase, w.offer, w.claim, w.listed, w.listed_at, w.last, w.found, w.accepted, w.completed, w.late, at);
    this.host.touched();
  }

  private activeClaim(task: string): ClaimRow | undefined {
    return this.db.prepare("SELECT * FROM work_claims WHERE task = ? AND state = 'active'").get(task) as ClaimRow | undefined;
  }

  private count(sql: string, ...args: Array<string | number>): number {
    return Number((this.db.prepare(sql).get(...args) as { n: number }).n);
  }

  /** A session has room for an offer while its live claims and its pending plan offers together are below its claim limit. */
  private room(session: string, limit: number): boolean {
    const claims = this.count("SELECT count(*) AS n FROM work_claims WHERE session = ? AND state = 'active'", session);
    const offers = this.count("SELECT count(*) AS n FROM work_offers WHERE session = ? AND state = 'pending' AND maker = 'plan'", session);
    return claims + offers < limit;
  }

  /**
   * Raises a cause about one of a run's tasks. A wake-up is something the engine does by itself, so none is raised
   * for a task that isn't at its approved revision. After two counting change requests in a row the engine sends
   * nothing more for the task, but that it is done.
   */
  private raise(t: TeamTask, reason: WakeReason, subject: string, recipient: string | null, at: number, attempt?: string) {
    if (!t.approved || (reason !== "task-done" && t.needsOwner.includes("disagreement"))) return;
    this.host.causes?.arise({ reason, subject, task: t.task }, recipient, t.run, attempt === undefined ? { now: at } : { now: at, attempt });
  }

  // ---- before a transaction ----

  /** Whether the last transaction held back an offer only because its session's listing hadn't been read lately. */
  wantsReading(): boolean {
    return this.unread.size > 0;
  }

  /** The sessions an offer may be made to in the coming transaction: each run's named workers whose tasks still wait. */
  waitingAgents(): string[] {
    if (!this.active()) return [];
    const waiting = teamTasks(this.db).filter((t) => t.agent && this.work(t).phase === "waiting" && this.host.task(t.task)?.status === "open");
    return [...new Set(waiting.map((t) => t.agent as string))];
  }

  /**
   * Reads how each of these sessions is listed by its integration now, for the offers of the next transaction: an
   * offer for a plan passes the checks the owner's own offer passes, and the owner's reads the listing just before.
   */
  async observe(sessions: readonly string[], clock: () => number): Promise<void> {
    const ask = this.host.sessionNow;
    if (!ask) return;
    await Promise.all(
      [...new Set(sessions)].map(async (session) => {
        const to = named(session);
        if (!to) return;
        let now: SessionNow;
        try {
          now = await ask(to.principal, to.integration);
        } catch {
          now = { unavailable: true };
        }
        this.seen.set(session, { now, at: clock() });
      }),
    );
  }

  // ---- inside a transaction: what the engine does by itself ----

  /**
   * Everything the engine does for the runs' tasks that needs no one's call, as the ledger stands in this
   * transaction. Idempotent: it writes only what has become true. In order:
   *
   * 1. A plan's offer whose task left the Team rules (the run ended, Team or agent claims turned off, another
   *    session named) ends.
   * 2. A run that needs a plan again, after one was declined or went stale, asks its leader.
   * 3. A task whose one offer, or whose claim, ended without completing it goes to the owner: the engine offers a
   *    task once.
   * 4. A task that is Ready, at its approved revision, never offered, and whose named session has room is offered,
   *    in the plan's order. One that can't be offered (the session isn't listed, is placed elsewhere, or its
   *    access is revoked) is marked `unassignable` for the owner instead. One whose session couldn't be checked now
   *    waits: that isn't a verdict on the session.
   * 5. A pending offer its session tried to accept and couldn't for room is a cause again once room is back.
   *
   * Nothing here happens for a task that isn't at the revision the owner approved.
   */
  advance(at: number): void {
    this.unread.clear();
    for (const o of this.db
      .prepare("SELECT * FROM work_offers WHERE maker = 'plan' AND state = 'pending' ORDER BY created_at, id")
      .all() as unknown as OfferRow[]) {
      const t = teamTask(this.db, o.task);
      if (!t?.approved || t.agent !== o.session) this.host.offers.end(o, "ended", "team-rules-ended", ENGINE, at);
    }
    if (!this.active()) return;
    this.askForPlans(at);
    for (const t of teamTasks(this.db)) {
      const task = this.host.task(t.task);
      if (!task) continue;
      const w = this.work(t);
      const shown = w.listed !== null && w.listed !== "late-change";
      if (task.status !== "open") {
        if (shown) this.keep({ ...w, listed: null, listed_at: null }, at);
        continue;
      }
      const claim = this.activeClaim(t.task);
      if (claim) {
        // However it was taken, the task is held now, and isn't waiting for the owner.
        if (w.phase !== "claimed" || w.claim !== claim.id || shown)
          this.keep({ ...w, phase: "claimed", claim: claim.id, listed: null, listed_at: null, last: "claimed" }, at);
        continue;
      }
      if (!t.approved) continue;
      if (w.phase === "claimed") {
        const state = (this.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(w.claim) as { state: string } | undefined)?.state ?? "ended";
        if (t.agent) this.toOwner(t, w, `claim-${state}`, at);
        // Reserved for nobody: any session may claim it again, and the housekeeping pass lists it if none does.
        else this.keep({ ...w, phase: "waiting", claim: null, last: `claim-${state}` }, at);
        continue;
      }
      if (w.phase === "offered") {
        const o = this.host.offers.get(w.offer);
        if (o?.state === "pending") this.renew(t, o, at);
        else if (o?.reason === "ineligible" || o?.reason === "revoked" || o?.reason === "access-revoked") {
          this.mark(t, "unassignable", at);
          this.toOwner(t, w, "unassignable", at);
        } else this.toOwner(t, w, `offer-${o?.state ?? "ended"}`, at);
        continue;
      }
      if (w.phase !== "waiting" || !t.agent) continue;
      // Edited and now approved as it stands: back in its place in the queue.
      if (w.listed === "stalled") this.keep({ ...w, listed: null, listed_at: null }, at);
      try {
        this.host.ready(task);
      } catch (error) {
        if (error instanceof ClaimError) continue;
        throw error;
      }
      if (this.host.offers.pending(t.task)) continue;
      const settings = this.host.settings(t.project);
      if (this.room(t.agent, settings.limits.claimsPerSession)) this.offer(t, task, this.work(t), settings, at);
    }
  }

  /** A run whose last plan was declined or went stale needs another: its leader is asked once for each such plan. */
  private askForPlans(at: number) {
    const ended = this.db
      .prepare(
        `SELECT p.id, p.run FROM team_plans p JOIN team_runs r ON r.id = p.run AND r.state <> 'ended' AND r.leader IS NOT NULL
         WHERE p.state IN ('declined', 'stale') AND p.revision = (SELECT max(q.revision) FROM team_plans q WHERE q.run = p.run)
           AND NOT EXISTS (SELECT 1 FROM team_plan_asks a WHERE a.plan = p.id)`,
      )
      .all() as Array<{ id: string; run: string }>;
    for (const p of ended) {
      if (!needsPlan(this.db, p.run)) continue;
      this.db.prepare("INSERT INTO team_plan_asks(plan, run, at) VALUES (?, ?, ?)").run(p.id, p.run, at);
      this.host.causes?.arise({ reason: "plan-requested", subject: `after:${p.id}`, task: null }, null, p.run, { now: at });
    }
  }

  /**
   * The owner showed a workstream to agents that was hidden (TeamPlans tells this in its transaction). While it was
   * hidden no plan could be asked of a leader designated for it alone. Now one can, though nothing about the run
   * changed: that is an event of its own.
   */
  workstreamShown(workstream: string, at: number): void {
    if (!this.host.automatic) return;
    const runs = this.db.prepare("SELECT id FROM team_runs WHERE leader_scope = ? AND state <> 'ended'").all(workstream) as Array<{ id: string }>;
    for (const { id } of runs)
      if (needsPlan(this.db, id))
        this.host.causes?.arise({ reason: "plan-requested", subject: `shown:${workstream}:${at}`, task: null }, null, id, { now: at });
  }

  /** The engine's one offer of a task, for its plan; or the task held for the owner when it can't be made. */
  private offer(t: TeamTask, task: TaskRecord, w: WorkRow, settings: ProjectWorkSettings, at: number) {
    const to = named(t.agent);
    const read = this.seen.get(t.agent as string);
    const now: SessionNow | undefined = read && at >= read.at && at - read.at <= LISTING_FRESH_MS ? read.now : undefined;
    // Nobody could accept: its access is revoked, or its agent isn't given the tool that accepts an offer.
    const revoked = !to || !this.host.access(to.principal, to.integration) || (this.host.offered && !this.host.offered(to.integration, "claim_task"));
    if (!revoked && now === undefined) {
      // Not read lately. The caller reads it at once and tries again (`wantsReading`).
      if (this.host.sessionNow) this.unread.add(t.agent as string);
      return;
    }
    if (!revoked && now !== null && now !== undefined && "unavailable" in now) return;
    if (revoked || !now || "unavailable" in now || this.host.projectOf(now.workspace) !== t.project) {
      this.mark(t, "unassignable", at);
      this.toOwner(t, w, "unassignable", at);
      return;
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, state, created_at, pending_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'plan', 'pending', ?, ?, ?)`,
      )
      .run(id, t.task, t.project, task.revision, to.key, to.integration, at, at, at + settings.limits.offerExpiresAfterMs);
    this.host.event(ENGINE, { action: "offer", outcome: "pending", reason: "plan", task: t.task, revision: task.revision, offer: id }, at);
    this.keep({ ...w, phase: "offered", offer: id, listed: null, listed_at: null, last: "offered" }, at);
    this.raise(t, "task-offered", id, to.key, at);
  }

  /** The engine does no more for this task by itself: it is listed for the owner, and is a cause for the leader. */
  private toOwner(t: TeamTask, w: WorkRow, reason: string, at: number) {
    this.keep({ ...w, phase: "owner", listed: reason, listed_at: at, last: reason }, at);
    this.raise(t, "task-stalled", this.held(t.task, reason, at), null, at);
  }

  /** Records that a task was listed for the owner, and names that event: a task can be listed more than once. */
  held(task: string, reason: string, at: number): string {
    this.host.event(ENGINE, { action: "team-held", outcome: "owner", reason, task, revision: this.host.task(task)?.revision ?? null }, at);
    const { seq } = this.db.prepare("SELECT max(seq) AS seq FROM work_events WHERE task = ? AND action = 'team-held'").get(task) as { seq: number };
    return `held:${Number(seq)}`;
  }

  /** A pending offer its session was refused for room when it tried to accept: once room is back, each recorded attempt is one new cause. */
  private renew(t: TeamTask, o: OfferRow, at: number) {
    const attempts = this.db.prepare("SELECT seq FROM team_offer_attempts WHERE offer = ? AND renewed_at IS NULL ORDER BY seq").all(o.id) as Array<{
      seq: number;
    }>;
    if (!attempts.length) return;
    const held = this.count("SELECT count(*) AS n FROM work_claims WHERE session = ? AND state = 'active'", o.session);
    if (held >= this.host.settings(t.project).limits.claimsPerSession) return;
    for (const a of attempts) {
      this.db.prepare("UPDATE team_offer_attempts SET renewed_at = ? WHERE offer = ? AND seq = ?").run(at, o.id, a.seq);
      this.raise(t, "task-offered", o.id, o.session, at, `${o.id}:${a.seq}`);
    }
  }

  // ---- inside a transaction: accepting a plan's offer ----

  /**
   * The plan's offer a claim_task call names, when it may be accepted now: pending, made for the plan to this
   * session, on a task the Team rules still apply to at its approved revision. Any other plan offer is the one
   * refusal an offer gets. An offer that isn't a plan's is none of this module's.
   */
  accepting(o: OfferRow, session: string): boolean {
    if (o.maker !== "plan") return false;
    const t = teamTask(this.db, o.task);
    if (o.state !== "pending" || o.session !== session || !t?.approved || t.agent !== session) throw noOffer();
    return true;
  }

  /**
   * A session's own attempt to accept a plan's offer that has no room for it: recorded, outside the refused
   * operation, so that room coming back renews the offer's cause once for this attempt.
   */
  refusedForRoom(o: OfferRow, at: number): void {
    const seq = 1 + this.count("SELECT count(*) AS n FROM team_offer_attempts WHERE offer = ?", o.id);
    this.db.prepare("INSERT INTO team_offer_attempts(offer, seq, at) VALUES (?, ?, ?)").run(o.id, seq, at);
    this.host.event(ENGINE, { action: "team-attempt", outcome: "no-room", task: o.task, revision: o.revision, offer: o.id }, at);
  }

  // ---- inside a transaction: the owner names sessions, re-offers, clears a mark ----

  /**
   * The owner named another session to do one of a run's tasks, or none (TeamRuns.setAgent calls this in its
   * transaction). A live claim must be ended first, by the claim's own action: the change is refused until then.
   * Every pending or held offer of the task ends, whatever made it, with the owner as the cause. The task then
   * waits as if the plan had named the new session, and is offered to it by the rule; a released task is open to
   * claims under the project's ordinary rules.
   */
  agentChanged(change: { run: string; task: string; from: string | null; to: string | null }, at: number): void {
    if (this.activeClaim(change.task))
      throw new ClaimError("claim-live", "A session holds this task now. End its claim first, then name another session or release the task.");
    this.host.offers.endWhere("task = ?", [change.task], change.to === null ? "released" : "worker-changed", OWNER, at);
    const t = teamTask(this.db, change.task);
    if (!t) return;
    this.unmark(t, ["unassignable"], at);
    this.keep(
      { ...this.work(t), phase: "waiting", offer: null, claim: null, listed: null, listed_at: null, last: change.to === null ? "released" : "worker-changed" },
      at,
    );
    this.advance(at);
  }

  /** The owner offers a reserved task again: the engine's one offer was spent, and this makes it once more, by the same rule. */
  offerAgain(task: unknown, at: number): { task: string; offer: string | null; phase: Phase } {
    const t = typeof task === "string" ? teamTask(this.db, task) : null;
    if (!t) throw new ClaimError("unknown", "That task isn't one of a run's tasks now.");
    if (!t.agent) throw new ClaimError("not-reserved", "This task names no session. Name one for it first.");
    if (!t.approved) throw new ClaimError("task-edited", "This task was edited since it was approved. Approve it as it stands first.");
    if (this.activeClaim(t.task)) throw new ClaimError("claimed", "A session holds this task now.");
    if (this.host.offers.pending(t.task)) throw new ClaimError("reserved", "This task already has a pending offer.");
    this.unmark(t, ["unassignable"], at);
    this.keep({ ...this.work(t), phase: "waiting", offer: null, claim: null, listed: null, listed_at: null, last: "offer-again" }, at);
    this.host.event(OWNER, { action: "team-offer-again", outcome: "waiting", task: t.task, revision: this.host.task(t.task)?.revision ?? null }, at);
    this.advance(at);
    const w = this.work(t);
    return { task: t.task, offer: w.phase === "offered" ? w.offer : null, phase: w.phase };
  }

  /**
   * The owner named another reviewer for one of a run's tasks, or none (TeamRuns.setReviewer calls this in its
   * transaction, after it recorded the cutoff). An active review of the task by any other session ends, as a review
   * the owner ends. A proposal still pending is ready for the newly named reviewer, which is a cause for it.
   */
  reviewerChanged(change: { run: string; task: string; from: string | null; to: string | null; cutoff: number }, at: number): void {
    this.host.reviews.endWhere("task = ? AND session <> ?", [change.task, change.to ?? ""], "ended", "reviewer-changed", OWNER, at);
    const t = teamTask(this.db, change.task);
    if (!t?.approved || !change.to) return;
    const p = this.pendingProposal(change.task);
    // The naming is its own event: a session named again, after another was, is asked again.
    if (p && Number(p.revision) === t.revision) this.raise(t, "review-ready", `${p.id}:${change.cutoff}`, change.to, at);
  }

  /** A name for a task's mark as it stands: its reasons and what was found. The owner clears the mark the page showed, and no other. */
  private markId(reasons: readonly NeedsOwnerReason[], w: WorkRow): string | null {
    if (!reasons.length) return null;
    const keys = parsed<Finding[]>(w.found, []).map((f) => f.key);
    const late = parsed<Array<{ turn: number }>>(w.late, []).map((l) => `late:${l.turn}`);
    return createHash("sha256")
      .update(JSON.stringify([reasons, keys.sort(), late]))
      .digest("hex")
      .slice(0, 16);
  }

  /**
   * The owner clears a task's mark, as the page showed it: `mark` names it, and one that has changed since is
   * refused, so nothing is accepted unseen. What the change assessment had found is accepted with it: the same
   * finding never marks the task again, and a later turn's does. A completed task listed for a late change is
   * listed no more. Only the owner clears a mark.
   */
  clearMark(task: unknown, mark: unknown, at: number): { task: string } {
    const row =
      typeof task === "string"
        ? (this.db.prepare("SELECT task, run, needs_owner FROM team_run_tasks WHERE task = ?").get(task) as
            | { task: string; run: string; needs_owner: string }
            | undefined)
        : undefined;
    if (!row) throw new ClaimError("unknown", "That task isn't part of a run.");
    const reasons = reasonsOf(row.needs_owner);
    const w = this.work(row);
    if (mark !== this.markId(reasons, w)) throw new ClaimError("mark-changed", "What this task needs you for changed since the page showed it. Look again.");
    if (!reasons.length) return { task: row.task };
    this.db.prepare("UPDATE team_run_tasks SET needs_owner = '[]' WHERE task = ?").run(row.task);
    const accepted = new Set([...parsed<string[]>(w.accepted, []), ...parsed<Finding[]>(w.found, []).map((f) => f.key)]);
    this.keep({ ...w, found: "[]", accepted: JSON.stringify([...accepted]), ...(w.listed === "late-change" && { listed: null, listed_at: null }) }, at);
    this.host.event(
      OWNER,
      { action: "team-mark-clear", outcome: "cleared", reason: reasons.join(","), task: row.task, revision: this.host.task(row.task)?.revision ?? null },
      at,
    );
    return { task: row.task };
  }

  /** Adds a reason to a task's mark. True when it wasn't there. */
  private mark(t: Pick<TeamTask, "task" | "needsOwner">, reason: NeedsOwnerReason, at: number): boolean {
    if (t.needsOwner.includes(reason)) return false;
    t.needsOwner.push(reason);
    this.db
      .prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?")
      .run(JSON.stringify(NEEDS_OWNER_REASONS.filter((r) => t.needsOwner.includes(r))), t.task);
    this.host.event(ENGINE, { action: "team-mark", outcome: reason, task: t.task, revision: this.host.task(t.task)?.revision ?? null }, at);
    return true;
  }

  /** Takes reasons off a task's mark as part of an owner's act that answers them (naming another worker, offering again). */
  private unmark(t: TeamTask, reasons: readonly NeedsOwnerReason[], at: number) {
    const left = t.needsOwner.filter((r) => !reasons.includes(r));
    if (left.length === t.needsOwner.length) return;
    t.needsOwner = left;
    this.db.prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify(left), t.task);
    this.host.event(
      OWNER,
      { action: "team-mark-clear", outcome: "cleared", reason: reasons.join(","), task: t.task, revision: this.host.task(t.task)?.revision ?? null },
      at,
    );
  }

  // ---- inside a transaction: what a call brings about ----

  private pendingProposal(task: string): ProposalRow | undefined {
    return this.db
      .prepare("SELECT p.* FROM work_proposals p JOIN work_claims c ON c.id = p.claim AND c.state = 'active' WHERE p.task = ? AND p.state = 'pending'")
      .get(task) as ProposalRow | undefined;
  }

  /** A completion proposal was just made on a task: it is ready for the reviewer its plan names. */
  proposed(task: string, proposal: string, at: number): void {
    const t = teamTask(this.db, task);
    if (t?.reviewer) this.raise(t, "review-ready", proposal, t.reviewer, at);
  }

  /** A holder just reported its claim blocked: a cause for the run's leader. */
  blocked(task: string, claim: string, note: number, at: number): void {
    const t = teamTask(this.db, task);
    // Each blocked report is its own event: a claim blocked, unblocked and blocked again is two causes.
    if (t) this.raise(t, "task-blocked", `${claim}:${note}`, null, at);
  }

  /**
   * A verdict was just recorded. Only one that counts under the project's trust setting has any consequence here.
   * A change request leaves the claim with its worker, who is a cause's recipient; the second in a row on one claim,
   * with no counting approval between, marks the task `disagreement` in this transaction and raises nothing more.
   * Returns whether it was a counting approval, which is when the caller schedules an attempt to complete.
   */
  verdictGiven(review: string, at: number): boolean {
    const v = this.db.prepare("SELECT * FROM work_reviews WHERE id = ?").get(review) as ReviewRow | undefined;
    if (!v || v.verdict_seq === null) return false;
    const t = teamTask(this.db, v.task);
    if (!t?.approved || Number(v.revision) !== t.revision) return false;
    const settings = this.host.settings(t.project);
    if (!this.host.reviews.counts(v.trust, settings)) return false;
    if (v.state === "approved") return true;
    // The counting verdicts on this claim, over every proposal it made, in the order they were recorded.
    const counting = (this.db.prepare("SELECT * FROM work_reviews WHERE claim = ? AND verdict_seq IS NOT NULL").all(v.claim) as unknown as ReviewRow[])
      .filter((r) => this.host.reviews.counts(r.trust, settings))
      .map((r) => ({ r, seq: this.host.reviews.verdictEvent(r.id) ?? 0 }))
      .sort((a, b) => a.seq - b.seq);
    const mine = counting.findIndex((c) => c.r.id === v.id);
    const before = mine > 0 ? counting[mine - 1].r : undefined;
    if (before?.state === "changes-requested") this.mark(t, "disagreement", at);
    const holder = this.db.prepare("SELECT session FROM work_claims WHERE id = ?").get(v.claim) as { session: string };
    this.raise(t, "changes-requested", v.id, holder.session, at);
    return false;
  }

  /** The owner decided a plan (TeamPlans tells this in its transaction): a cause for the leader. What follows from it is `advance`'s. */
  planDecided(decision: { run: string; plan: string; at: number }): void {
    this.host.causes?.arise({ reason: "plan-decided", subject: decision.plan, task: null }, null, decision.run, { now: decision.at });
    this.advance(decision.at);
  }

  /** One of a run's tasks was just confirmed done, by the owner or the rule: a cause for the leader, and what waited for it may be Ready. */
  finished(task: string, revision: number, at: number): void {
    const t = teamTask(this.db, task);
    if (t) this.raise(t, "task-done", `${task}:${revision}`, null, at);
  }

  /**
   * The owner reopened a done task. The rule's completion no longer stands, whoever completes the task next, and turns
   * it missed aren't looked for any more: the next assessment covers every claim there has been.
   */
  reopened(task: string, at: number): void {
    const w = this.db.prepare("SELECT * FROM team_task_work WHERE task = ?").get(task) as WorkRow | undefined;
    const done = w && parsed<Completed | null>(w.completed, null);
    if (w && done) this.keep({ ...w, completed: JSON.stringify({ ...done, reopened: true } satisfies Completed) }, at);
  }

  // ---- completion by the project's rule ----

  /** The sessions a task's change assessment covers: every one that ever held a claim on it. */
  covered(task: string): string[] {
    return (this.db.prepare("SELECT DISTINCT session FROM work_claims WHERE task = ? ORDER BY session").all(task) as Array<{ session: string }>).map(
      (r) => r.session,
    );
  }

  /** The pending proposals of run tasks that a counting review has approved: what an attempt could complete. */
  attemptable(): Array<{ proposal: string; task: string }> {
    if (!this.active()) return [];
    const approved = this.db.prepare("SELECT 1 FROM work_reviews WHERE proposal = ? AND state = 'approved'");
    return teamTasks(this.db).flatMap((t) => {
      const p = t.approved ? this.pendingProposal(t.task) : undefined;
      return p && Number(p.revision) === t.revision && approved.get(p.id) !== undefined ? [{ proposal: p.id, task: t.task }] : [];
    });
  }

  /**
   * Whether a turn of a session whose task could be completed began, ended or had its files measured since this was
   * last asked. Not whether a log grew: a session at work writes its log all the time, and only these change what an
   * attempt would find.
   */
  turnsMoved(): boolean {
    const sessions = [...new Set(this.attemptable().flatMap((a) => this.covered(a.task)))];
    const now = sessions.length
      ? JSON.stringify(
          this.db
            .prepare(
              `SELECT session, max(id), sum(ended IS NULL), sum(changes = 'pending') FROM turn_records
                WHERE session IN (SELECT value FROM json_each(?)) GROUP BY session ORDER BY session`,
            )
            .all(JSON.stringify(sessions)),
        )
      : "";
    if (now === this.turnsSeen) return false;
    this.turnsSeen = now;
    return now !== "";
  }

  /**
   * The last step of an attempt to complete a proposal by the rule, inside the completing transaction. Every
   * condition of the record is read here, now, whatever was true when the attempt began:
   *
   * 1. Team is on, the task is a run's task at its approved revision, and the run hasn't ended;
   * 2. the proposal is pending, its claim live, and it was made for that revision;
   * 3. every dependency is done;
   * 4. its completion report marks every criterion met, each with evidence;
   * 5. every check the owner's confirmation makes under owner-after-review holds, over the counting verdicts
   *    recorded after the task's review cutoff and, where it names a reviewer, that reviewer's alone;
   * 6. the task isn't marked as needing the owner;
   * 7. the change assessment is complete, current as of `since`, and found nothing that needs the owner.
   *
   * `since` is the moment of this step's own look at the logs, never earlier than the attempt's start: a session's
   * turn history is current only when its log was read to its end at or after it. With all seven it confirms the
   * proposal with the project's rule as the decider. A change that needs the owner marks the task instead.
   */
  complete(proposalId: string, since: number, at: number): Attempt {
    const p = this.db.prepare("SELECT * FROM work_proposals WHERE id = ?").get(proposalId) as ProposalRow | undefined;
    if (p?.state !== "pending") return { state: "none" };
    const t = teamTask(this.db, p.task);
    const task = this.host.task(p.task);
    if (!t?.approved || !task || Number(p.revision) !== t.revision) return { state: "none" };
    const claim = this.db.prepare("SELECT * FROM work_claims WHERE id = ?").get(p.claim) as ClaimRow | undefined;
    if (claim?.state !== "active") return { state: "none" };
    const settings = this.host.settings(t.project);
    if (task.dependencies.some((d) => this.host.task(d)?.status !== "done")) return { state: "waiting", why: "dependency-not-done" };
    const report = storedCompletionReport(p.report);
    if (!report) return { state: "owner", why: "needs-report" };
    if (report.criteria.length !== task.acceptance.length || report.criteria.some((c) => c.status !== "met" || c.evidence.length === 0))
      return { state: "owner", why: "criterion-not-met" };
    const needs = this.host.reviews.ruleNeeds(p, settings);
    if (needs) return { state: needs === "needs-approving-review" || needs === "separation-unknown" ? "waiting" : "owner", why: needs };
    if (!this.host.covers(p.task)) return { state: "waiting", why: "scope-unavailable" };
    // Read before the mark is looked at, so the owner of a task that is already marked sees everything it needs them for.
    const found = this.assess(t.task, since, at);
    this.record(t, found.findings, at);
    if (t.needsOwner.length) return { state: "owner", why: t.needsOwner[0] };
    if (found.wait) {
      // A log that can't be read to its end: the proposal waits as long as a review may stay open, then it is the owner's.
      const approvedAt = this.host.reviews
        .standing(p.id)
        .filter((v) => v.state === "approved")
        .at(-1)?.verdict_at;
      if (found.wait === "history" && approvedAt != null && at - approvedAt >= settings.limits.reviewLapsesAfterMs) {
        this.record(t, [{ key: "history", reason: "unassessed", why: "log-unread", session: found.unread[0] ?? null, files: [] }], at);
        return { state: "owner", why: "unassessed" };
      }
      return { state: "waiting", why: found.wait };
    }
    const evidence = evidenceWith(task, p.evidence);
    if (evidence.length > TASK_LIMITS.evidence) return { state: "owner", why: "evidence-full" };
    const w = this.work(t);
    // A task the rule completed before, that the owner reopened: this assessment covers every claim there has been, so
    // it replaces what the earlier completion assessed.
    const completed: Completed = { at, proposal: p.id, claims: found.claims, turns: found.turns };
    this.keep({ ...w, listed: null, listed_at: null, last: "completed", completed: JSON.stringify(completed), late: null }, at);
    this.host.confirm(p.id, evidence, TEAM_RULE, "team-rule", at);
    return { state: "completed", task: t.task };
  }

  /** Adds what an assessment found, but what the owner has accepted already, and marks the task for it. */
  private record(t: TeamTask, findings: readonly Finding[], at: number) {
    const w = this.work(t);
    const known = parsed<Finding[]>(w.found, []);
    const skip = new Set([...known.map((f) => f.key), ...parsed<string[]>(w.accepted, []).filter((k) => k !== "history")]);
    const fresh = findings.filter((f) => !skip.has(f.key));
    if (!fresh.length) return;
    this.keep({ ...w, found: JSON.stringify([...known, ...fresh]) }, at);
    for (const f of fresh) this.mark(t, f.reason, at);
  }

  /**
   * The change assessment of a task: every claim there has been on it, and for each every turn of its session
   * that overlaps the time it held the claim (up to now for the live one). `since`: a session's history is current
   * only if its log was read to its end at or after it.
   *
   * `wait`: something isn't there yet (a log not read since, a turn still open, a measurement under way).
   * `findings`: what needs the owner. `unassessed`: a turn's changes weren't or can't be measured in full, or a claim
   * has no recorded turn at all though its session's log is read through. `sensitive-change`: a turn changed a file
   * the owner always decides (src/team-sensitive.ts), or deleted one. Each turn's measured changes are final, so a
   * finding is named by its turn.
   */
  private assess(
    task: string,
    since: number,
    at: number,
  ): { wait: string | null; unread: string[]; findings: Finding[]; claims: Completed["claims"]; turns: number[] } {
    const claims = this.db.prepare("SELECT * FROM work_claims WHERE task = ? ORDER BY acquired_at, rowid").all(task) as unknown as ClaimRow[];
    let wait: string | null = null;
    const unread: string[] = [];
    const findings = new Map<string, Finding>();
    const turns = new Set<number>();
    const windows: Completed["claims"] = [];
    const find = (key: string, reason: Finding["reason"], why: Finding["why"], session: string, files: Finding["files"] = []) => {
      if (!findings.has(key)) findings.set(key, { key, reason, why, session, files });
    };
    for (const c of claims) {
      const to = Number(c.ended_at ?? at);
      windows.push({ session: c.session, from: Number(c.acquired_at), to });
      const current = (readThrough(this.db, c.session) ?? Number.NEGATIVE_INFINITY) >= since;
      if (!current) {
        wait ??= "history";
        unread.push(c.session);
      }
      const during = turnsBetween(this.db, c.session, Number(c.acquired_at), to);
      // No turn recorded for the time a session held the task: once its log is read through, that is a holder the
      // engine can say nothing about.
      if (!during.length && current) find(`claim:${c.id}`, "unassessed", "no-turns", c.session);
      for (const turn of during) {
        if (turn.ended === null) {
          wait ??= "turn-open";
          continue;
        }
        if (turn.changes === "pending") {
          wait ??= "changes-pending";
          continue;
        }
        turns.add(turn.id);
        const measured =
          turn.changesId === null
            ? undefined
            : (this.db.prepare("SELECT status, files FROM turn_changes WHERE id = ?").get(turn.changesId) as { status: string; files: string } | undefined);
        const list = measured && parsed<Array<{ path: string; old?: string; status: string; attributed?: boolean }> | null>(measured.files, null);
        if (!measured || !list) {
          find(`unmeasured:${turn.id}`, "unassessed", "not-measured", c.session);
          continue;
        }
        if (measured.status === "partial") find(`partial:${turn.id}`, "unassessed", "measured-late", c.session);
        // In a folder another session worked in, only the files this turn's own calls named are its own.
        const others = list.filter((f) => f.attributed === false);
        if (others.length)
          find(
            `shared:${turn.id}`,
            "unassessed",
            "shared-folder",
            c.session,
            others.slice(0, FILES_SHOWN).map((f) => ({ path: f.path, status: f.status, concern: null })),
          );
        const sensitive = list
          .filter((f) => f.attributed !== false)
          .map((f) => ({
            path: f.path,
            status: f.status,
            concern: f.status === "D" ? "deleted" : (sensitiveConcern(f.path) ?? (f.old ? sensitiveConcern(f.old) : null)),
          }))
          .filter((f) => f.concern !== null);
        if (sensitive.length) find(`sensitive:${turn.id}`, "sensitive-change", "files", c.session, sensitive.slice(0, FILES_SHOWN));
      }
    }
    return { wait, unread, findings: [...findings.values()], claims: windows, turns: [...turns] };
  }

  // ---- housekeeping ----

  /**
   * One housekeeping pass, inside a transaction, after `advance`. Nothing waits unseen: a run's Ready task with no
   * live claim, no pending offer, no place in a named session's queue for room and no entry already listed for the
   * owner is listed as stalled, with the last thing that happened to it, and is a cause for the leader. And a task
   * the rule completed, for which a turn that began before the completion was recorded afterwards unassessed, is
   * listed as completed with an unreviewed change: it stays done, and nothing is undone.
   */
  pass(at: number): void {
    if (!this.host.automatic) return;
    this.lateChanges(at);
    if (!this.active()) return;
    for (const t of teamTasks(this.db)) {
      const task = this.host.task(t.task);
      if (!task || task.status !== "open") continue;
      const w = this.work(t);
      if (w.listed !== null || this.activeClaim(t.task) || this.host.offers.pending(t.task)) continue;
      if (task.dependencies.some((d) => this.host.task(d)?.status !== "done")) continue;
      // Waiting for its named session to have room, or for its first offer, is a place in a queue, not a stall. A
      // task whose scope can't be read can't be offered, so it is one.
      if (w.phase === "waiting" && t.agent && t.approved && this.host.covers(t.task)) continue;
      const last = this.db.prepare("SELECT action, outcome, reason FROM work_events WHERE task = ? ORDER BY seq DESC LIMIT 1").get(t.task) as
        | { action: string; outcome: string; reason: string | null }
        | undefined;
      const said = !t.approved ? "task-edited" : (w.last ?? (last ? [last.action, last.outcome, last.reason].filter(Boolean).join(":") : "created"));
      this.keep({ ...w, listed: "stalled", listed_at: at, last: said }, at);
      this.raise(t, "task-stalled", this.held(t.task, "stalled", at), null, at);
    }
  }

  /**
   * Turns of a completed task's holders that began before the completion by the rule and were recorded afterwards.
   * Read only while turn records of that age are kept, and only while Team is on in the project.
   */
  private lateChanges(at: number) {
    const rows = this.db
      .prepare(
        `SELECT w.* FROM team_task_work w JOIN team_runs r ON r.id = w.run
           JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off'
         WHERE w.completed IS NOT NULL AND json_extract(w.completed, '$.at') > ?`,
      )
      .all(at - TURN_CHANGES_KEEP_MS) as unknown as WorkRow[];
    for (const w of rows) {
      const done = parsed<Completed | null>(w.completed, null);
      if (!done || done.reopened) continue;
      const known = parsed<Late[]>(w.late, []);
      const late: Late[] = [];
      for (const c of done.claims)
        for (const turn of turnsBetween(this.db, c.session, c.from, Math.min(c.to, done.at)))
          if (turn.startedAt < done.at && !done.turns.includes(turn.id) && ![...known, ...late].some((l) => l.turn === turn.id))
            late.push({ session: c.session, turn: turn.id, startedAt: turn.startedAt });
      if (!late.length) continue;
      const row = this.db.prepare("SELECT task, needs_owner FROM team_run_tasks WHERE task = ?").get(w.task) as { task: string; needs_owner: string };
      this.mark({ task: row.task, needsOwner: reasonsOf(row.needs_owner) }, "late-change", at);
      this.keep({ ...w, listed: "late-change", listed_at: at, last: "late-change", late: JSON.stringify([...known, ...late]) }, at);
      const subject = this.held(w.task, "late-change", at);
      const t = teamTask(this.db, w.task);
      if (t) this.raise(t, "task-stalled", subject, null, at);
    }
  }

  // ---- the owner's read ----

  /** The files a turn changed, as measured, or null when they weren't (or aren't yet). */
  private filesOf(turn: number): Array<{ path: string; status: string }> | null {
    const row = this.db.prepare("SELECT c.files FROM turn_records t JOIN turn_changes c ON c.id = t.changes_id WHERE t.id = ?").get(turn) as
      | { files: string }
      | undefined;
    return row ? parsed<Array<{ path: string; status: string }>>(row.files, []).map((f) => ({ path: f.path, status: f.status })) : null;
  }

  /** The session a claim is or was held by. */
  private holderOf(claim: string): string {
    return (this.db.prepare("SELECT session FROM work_claims WHERE id = ?").get(claim) as { session: string }).session;
  }

  /** How many verdicts on a task's proposals asked for changes, at a trust that counts under these settings. */
  private sentBack(task: string, settings: ProjectWorkSettings): number {
    const rows = this.db.prepare("SELECT trust FROM work_reviews WHERE task = ? AND state = 'changes-requested'").all(task) as Array<{ trust: string | null }>;
    return rows.filter((r) => this.host.reviews.counts(r.trust, settings)).length;
  }

  /** Each task of a run as the owner's page shows it: where it stands, why the owner is shown it, and what the owner can do. */
  tasks(run: string): TeamTaskView[] {
    const rows = this.db.prepare("SELECT * FROM team_run_tasks WHERE run = ? ORDER BY position").all(run) as unknown as Array<{
      task: string;
      run: string;
      key: string;
      revision: number;
      agent: string | null;
      reviewer: string | null;
      needs_owner: string;
    }>;
    return rows.flatMap((row): TeamTaskView[] => {
      const task = this.host.task(row.task);
      if (!task) return [];
      const t = teamTask(this.db, row.task);
      const w = this.work(row);
      const settings = task.project ? this.host.settings(task.project) : null;
      const claim =
        this.activeClaim(row.task) ??
        (this.db.prepare("SELECT * FROM work_claims WHERE id = ?").get(latestOf(this.db, "claim", "task", row.task)) as ClaimRow | undefined);
      const offer = w.offer === null ? undefined : this.host.offers.get(w.offer);
      const pending = this.pendingProposal(row.task);
      const proposal =
        pending ??
        (this.db.prepare("SELECT * FROM work_proposals WHERE id = ?").get(latestOf(this.db, "proposal", "task", row.task)) as ProposalRow | undefined);
      const report = proposal ? storedCompletionReport(proposal.report) : null;
      const evidence = proposal ? (JSON.parse(proposal.evidence) as TaskEvidence[]) : [];
      const verdicts = proposal ? this.host.reviews.verdicts(proposal.id) : [];
      const standing = proposal ? new Set(this.host.reviews.standing(proposal.id).map((v) => v.id)) : new Set<string>();
      const counts = (v: ReviewRow) => !!settings && this.host.reviews.counts(v.trust, settings) && standing.has(v.id);
      const needsOwner = reasonsOf(row.needs_owner);
      const live = claim?.state === "active";
      const confirmNeeds = pending && settings ? this.host.reviews.confirmationNeeds(pending, settings) : null;
      // A named reviewer whose verdict doesn't count here completes nothing: the owner is shown the task with what it can do.
      // One given before the owner named another reviewer isn't that: the one named now hasn't answered yet.
      const advisory = !!pending && standing.size > 0 && !verdicts.some(counts);
      // The session it waits for ended its turns without doing it: `last` is what it was asked for.
      const stall = openStalls(this.db, { task: row.task }).find((s) => stallStands(this.db, s));
      const listed =
        w.listed !== null
          ? { reason: w.listed, at: Number(w.listed_at), last: w.last }
          : stall
            ? { reason: "stalled", at: Number(stall.at), last: stall.reason }
            : advisory && task.status === "open"
              ? { reason: "advisory-review", at: Number(verdicts.at(-1)?.verdict_at ?? 0), last: null }
              : null;
      const can: string[] = [];
      if (t && task.status === "open") {
        if (!t.approved) can.push("approve-task");
        if (pending) can.push(...(confirmNeeds === null ? ["confirm"] : []), "decline");
        if (live) can.push("end-claim");
        else can.push("name-worker", ...(row.agent ? ["release"] : []));
        if (row.agent && !live && w.phase === "owner" && t.approved) can.push("offer-again");
        can.push("name-reviewer");
      }
      if (needsOwner.length) can.push("clear-mark");
      const byRule = parsed<Completed | null>(w.completed, null);
      const completedBy = task.status !== "done" ? null : byRule && !byRule.reopened ? "rule" : "owner";
      return [
        {
          run: row.run,
          task: row.task,
          key: row.key,
          title: task.title,
          status: task.status,
          revision: task.revision,
          approvedRevision: Number(row.revision),
          applies: t !== null,
          reservedFor: row.agent,
          reviewer: row.reviewer,
          needsOwner,
          mark: this.markId(needsOwner, w),
          found: parsed<Finding[]>(w.found, []).map(({ key: _key, ...f }) => f),
          phase: w.phase,
          queued: !!t?.approved && w.phase === "waiting" && !!row.agent && task.status === "open" && !live,
          listed,
          offer: offer ? { id: offer.id, to: offer.session, state: offer.state, reason: offer.reason, expiresAt: offer.expires_at } : null,
          claim: claim ? { id: claim.id, session: claim.session, state: claim.state, progress: claim.progress, basis: claim.basis } : null,
          proposal: proposal
            ? {
                id: proposal.id,
                by: this.holderOf(proposal.claim),
                state: proposal.state,
                revision: Number(proposal.revision),
                at: Number(proposal.at),
                confirmNeeds,
              }
            : null,
          rubric: task.acceptance.map((criterion, index) => {
            const said = report?.criteria.find((c) => c.index === index) ?? null;
            return {
              criterion,
              reported: said
                ? said.status === "met"
                  ? { status: said.status, evidence: said.evidence.map((i) => evidence[i]).filter(Boolean), note: said.note ?? null }
                  : { status: said.status, reason: said.reason, note: said.note ?? null }
                : null,
              findings: verdicts.flatMap((v) =>
                (storedReview(v.review)?.findings ?? [])
                  .filter((f) => f.criterion === index)
                  .map((f) => ({ review: v.id, reviewer: v.session, verdict: v.state, counts: counts(v), blocking: f.blocking, text: f.text })),
              ),
            };
          }),
          reviews: verdicts.map((v) => ({ id: v.id, reviewer: v.session, verdict: v.state, counts: counts(v), at: Number(v.verdict_at ?? 0) })),
          sentBack: settings ? this.sentBack(row.task, settings) : 0,
          completed: completedBy ? { by: completedBy, at: task.updatedAt } : null,
          late: w.late === null ? null : parsed<Late[]>(w.late, []).map((l) => ({ ...l, files: this.filesOf(l.turn) })),
          can,
        },
      ];
    });
  }
}
