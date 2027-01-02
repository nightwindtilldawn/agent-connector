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
import { isDeepStrictEqual } from "node:util";
import {
  CLEARABLE_REASONS,
  type HeldWith,
  type LeaderItem,
  type LeaderUntold,
  NEEDS_OWNER_REASONS,
  type NeedsOwnerReason,
  type PlanProposal,
  type ProjectWorkSettings,
  type ProposalView,
  type TaskEvidence,
  type TaskRecord,
  type TeamFinding,
  type TeamFolderBlocker,
  type TeamTaskView,
  type WakeCause,
  type WakeReason,
  type WorkWakeReason,
} from "./api-types.ts";
import { type BesideKnows, type BesideWhen, type Judged, judgedBeside, type Others, othersBeside } from "./team-beside.ts";
import { type Db, TURN_CHANGES_KEEP_MS } from "./db.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";
import { answeredBy, answerWaits, type Blocker, blockerOf, circleOf, followBlockers, leaderCould, sameBlocker } from "./team-blockers.ts";
import { type Circle, circleNamed, circleSubject, followCircle, isCircle, type Leaders, leadersCircle, policyStands, toldByCircle } from "./team-circles.ts";
import { lateWrites } from "./team-handoffs.ts";
import type { Asked, Owed, Stop } from "./team-owes.ts";
import type { ProviderStop } from "./team-provider-stops.ts";
import { quietTurns } from "./team-quiet-turns.ts";
import { BACKGROUND_WAIT, type ChecksSeen, openWait, type Wait, waitsInFolder } from "./team-waits.ts";
import type { LeaderRunView } from "./team-plans.ts";
import { REVIEWER_ROUND } from "./team-review-history.ts";
import {
  arbitrationOf,
  dismissedWhole,
  type LeaderRounds,
  lastHeldReview,
  leadersRound,
  progressOf,
  roundOf,
  standingHold,
  withoutProgress,
} from "./team-review-rounds.ts";
import { type Allowed, runTaskOf } from "./team-runs.ts";
import { changedFile } from "./team-sensitive.ts";
import { latestWords } from "./team-updates.ts";
import { callsName } from "./turn-changes.ts";
import { turnsBetween } from "./turn-records.ts";
import type { Actor, AgentTask, SessionNow, WorkEvent } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { named, type OfferRow, type WorkOffers } from "./working-offers.ts";
import { completionReport, failedAcceptance, storedCompletionReport } from "./working-reports.ts";
import { type ReviewRow, storedReview, type WorkReviews } from "./working-reviews.ts";
import { becameDone, evidenceWith, TASK_LIMITS } from "./working-state.ts";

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
    opts?: { attempt?: string; now?: number; notBefore?: number; sooner?: boolean },
  ): unknown;
  /**
   * What a session was last told of a record in a run, or null (`TeamWakes.told`). Without it nothing a session
   * leaves unfinished is raised again (src/team-owed.ts).
   */
  told?(about: { reason: WakeReason; record: string | null }, session: string, run: string): ToldCause | null;
  /**
   * A session's open turn that it is no longer at work in, by its record, and since when, or null (`TeamWakes.left`):
   * whether a session's turns are over has this one answer. Without it an open turn is one it is in.
   */
  left?(session: string, now?: number): { turn: number; at: number } | null;
  /** Whether a session is in a turn, or may be in one that no record tells of. */
  inTurn?(session: string, now: number): boolean;
  /** What the session's provider stopped its last turns at, or null (`TeamWakes.providerStop`). Without it no turn counts as stopped by one. */
  providerStop?(session: string, now: number): ProviderStop | null;
}

/** A session that is in no turn has this long, from when it was told of something, to show any sign of a turn. */
export const SILENT_MS = 30 * 60_000;

/**
 * Since when nothing has come of a session that was told of something at `told`, once that is SILENT_MS; else null. For
 * a session that is in no turn, and none of whose turns ended after it was told, by the times they are recorded with.
 * Those times can be wrong for good: when the computer's clock was set back in the turn it was told in, that turn ended
 * before it. So nothing waits for them longer than this: its turn since then is over, whatever is recorded of it.
 *
 * It goes by the stored time it was told, so a restart doesn't begin it again, and a clock that is set back adds only
 * as much as that. The signs of life are its turns, its log and the files beside it (as in TeamWakes.openTurns). One
 * that lies further ahead than this was dated before the clock was set back by more, and is none.
 */
export function silentSince(db: Db, session: string, told: number, now: number): number | null {
  if (now - told < SILENT_MS) return null;
  const last = db
    .prepare(
      `SELECT (SELECT max(max(started_at, coalesce(ended_at, 0))) FROM turn_records WHERE session = ?1) AS turn,
              (SELECT updated_at FROM sessions WHERE key = ?1) AS log,
              (SELECT max(f.mtime) FROM session_files o JOIN files f ON f.path = o.path WHERE o.session = ?1) AS beside`,
    )
    .get(session) as Record<"turn" | "log" | "beside", number | null>;
  const signs = [last.turn, last.log, last.beside].filter((at) => at !== null).map(Number);
  if (signs.some((at) => Math.abs(now - at) < SILENT_MS)) return null;
  return Math.max(told, ...signs.filter((at) => at <= now));
}

/**
 * How far the ledger had got at one moment, by its own orders: the last work event, the run's last plan by its revision,
 * and the session's last turn that had ended, by its record. What came before what is told by these, never by times:
 * the computer's clock can be set back, or forward, at any moment.
 */
export interface LedgerPlace {
  event: number;
  plan: number;
  turn: number;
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
  /** Whether a turn raised it that its provider didn't stop: the session was asked before, and could have answered. */
  askedBefore: boolean;
  /**
   * How far the ledger had got then. A turn after `turn` was under way when it was told, or came later. An event or a
   * plan after the others is no older than what raised it last, or than the wake-up that told it.
   */
  after: LedgerPlace;
}

/**
 * The agents' logs, which the engine reads (src/engine.ts, src/turn-records.ts). Completion by the rule needs the
 * turn history of every session it assesses to be current, and only a read made for that very attempt says so.
 */
export interface TurnLogs {
  /** Reads the log of each of these sessions to its end now, and stores what it says: turn records, and the marks still waiting for one. */
  refresh(sessions: readonly string[]): Promise<void>;
  /**
   * One look at each of these sessions' logs as they stand at this instant, reading nothing further. It answers with
   * the ones still read to their very end, and is the only proof of it a completion takes: one that grew or changed
   * since it was read, or can't be looked at, isn't in the answer. Synchronous: nothing else runs inside it.
   */
  look(sessions: readonly string[]): ReadonlySet<string>;
}

/** What looking at folders came to: those looked at just now, and those that never can be (gone, or Team is off there). */
export interface FoldersLooked {
  seen: ReadonlySet<string>;
  never: ReadonlySet<string>;
  /** Where each folder is, by its path from the repository's root: that of a turn nothing was noted of is taken from here. */
  places?: ReadonlyMap<string, string>;
  /** Of the folders an offer may follow in that were to be looked at in the same moment (TeamFolders.lookAt), those that were. */
  next?: ReadonlySet<string>;
}

/** The folders of sessions that tasks are offered to and held by (src/team-baselines.ts). */
export interface TeamFolders {
  /**
   * Looks now at every folder the sessions of a task worked in, and notes what changed since the last look that no turn
   * accounts for. `next`: folders of the sessions that what the task's completion sets free is offered to, looked at in
   * the same moment as beforeOffer does, and answered in `next`: the completing transaction offers on that look.
   */
  lookAt(task: string, next?: readonly string[]): Promise<FoldersLooked>;
  /** The folders a session may be at work in now: the one its log named last, and the one its client has it in, which can be ahead of the log. */
  foldersOf(session: string): string[];
  /**
   * Looks at these folders of sessions right before a task may be offered to them, and answers which were: one whose
   * look failed, or took longer than a call can wait, isn't among them. `patient`: it waits for each to its end. One
   * where nothing can ever be looked at is: nothing there is compared with anything, for this task or for another.
   */
  beforeOffer(folders: readonly string[], patient?: boolean): Promise<ReadonlySet<string>>;
  /**
   * What stopped the last look at a folder's checkout, for the owner to be shown: null when nothing did, undefined
   * when none was made yet. Nothing is decided on it: an offer goes by the look made for it.
   */
  blockerOf?(folder: string): TeamFolderBlocker | null | undefined;
  /**
   * What a session at work in one folder may have changed of what a turn in another shows. The answer is asked for a
   * file, by its path from the repository's root, or with none for whatever that turn's checkout shows.
   */
  reaches?(from: string, folder: string): (path?: string) => boolean;
}

/** The folder a session's log named last, or none. */
export function loggedFolder(db: Db, session: string): string[] {
  const { cwd } = (db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd: string | null } | undefined) ?? { cwd: null };
  return cwd ? [cwd] : [];
}

/**
 * Notes, for every claim and offer there is of a run's task (or of this task, or this session's), the folders its
 * session may be at work in now. They stay with it, wherever the session goes next: what changes in one of them is the
 * task's to answer for, and each of them is looked at from then on whenever one is.
 */
export function noteFolders(db: Db, foldersOf: (session: string) => string[], of: { task?: string; session?: string } = {}): void {
  const live = db
    .prepare(
      `SELECT h.hold, h.session FROM team_holds h JOIN team_ruled_tasks rt ON rt.task = h.task
        WHERE h.ended IS NULL AND (?1 IS NULL OR h.task = ?1) AND (?2 IS NULL OR h.session = ?2)`,
    )
    .all(of.task ?? null, of.session ?? null) as Array<{ hold: string; session: string }>;
  const note = db.prepare("INSERT OR IGNORE INTO team_hold_folders(hold, folder) VALUES (?, ?)");
  const known = new Map<string, string[]>();
  for (const { hold, session } of live) {
    if (!known.has(session)) known.set(session, foldersOf(session));
    for (const folder of known.get(session)!) note.run(hold, folder);
  }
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
  /** The engine's clock, for a read that is given no time. */
  clock(): number;
  settings(project: string): ProjectWorkSettings;
  task(id: string): TaskRecord | null;
  /**
   * The confirmed proposal a done task stands on, and whether the project's rule decided it: null when the task isn't
   * done, or was reopened or done some other way since. Read from the task's own history, whenever it is asked.
   */
  completion(task: TaskRecord): { proposal: string; byRule: boolean } | null;
  /** A task's acceptance criteria as a revision of it had them, or null when that isn't known. */
  criteriaAt(task: string, revision: number): string[] | null;
  access(principal: AgentSessionPrincipal, integration: string): boolean;
  /** The project a folder is in now (ClaimDeps.projectNow): null for none, undefined when that can't be told. */
  projectNow(workspace: string | null): string | null | undefined;
  /** Ready: open, every dependency done, no active claim, its scope readable. Refuses otherwise. */
  ready(task: TaskRecord): void;
  /** Whether the task's scope can be read now. */
  covers(task: string): boolean;
  /** Whether the owner can delegate the task to its own part again now: that was suspended, and a delegation of it there would be let through. */
  delegable(task: string): boolean;
  offers: WorkOffers;
  reviews: WorkReviews;
  /** Why the call that does what a run asks of a session would be refused now, by that call's own checks, or null. */
  refuses(asked: Asked): Stop | null;
  /** What each session has to do in a run now (src/team-owes.ts): in the whole run, on one task, or with `null` for the run itself. */
  owes(run: string, task?: string | null): Owed[];
  /**
   * Why the session that leads a run would be shown nothing more of this task than any session is, as far as the
   * ledger tells, or null: the leader's view is closed to it, or the run has no leader.
   */
  leaderBlind(run: string, task: string): LeaderUntold | null;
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
  /**
   * What a run's policy says of review rounds its leader manages, as the policy actually stands
   * (TeamAutonomy.leaderRounds). Without it no leader manages any.
   */
  leaderRounds?: (run: string, now: number) => LeaderRounds;
  /** Whether a policy of the owner's stands for a run now, so that nobody need be there (TeamAutonomy.standing). Without it none does. */
  unattended?: (run: string, now: number) => boolean;
  /** A session as its integration lists it now. Asked before a transaction, never inside one. */
  sessionNow?: (principal: AgentSessionPrincipal, integration: string) => Promise<SessionNow>;
  /** The folders a session may be at work in now (TeamFolders), where they are looked at. Where they aren't, no offer waits for that. */
  foldersOf?: (session: string) => string[];
  /** What keeps an offer from being made on a look at a folder (`TeamBaselines.blockerOf`): null when nothing does, undefined when none was made. Only shown, never decided on. */
  folderBlocker?: (folder: string) => TeamFolderBlocker | null | undefined;
  /** `TeamFolders.reaches`. Without it only a session in the very same folder is beside a turn. */
  reaches?: TeamFolders["reaches"];
  /** What a session's own tool calls said during one of its turns (`ownCalls`, src/turn-changes.ts). Without it none names a file. */
  ownCalls?: (session: string, turnAt: number, endAt: number) => string;
  /**
   * What development coordination found of the checks a wait is on (`seenChecks`, src/team-waits.ts). Without it, or with
   * null, nothing was seen and a wait is due when its time has come.
   */
  checks?: (wait: Wait) => ChecksSeen | null;
  /**
   * Notes that a claim's holder waits for the checks of its branch, where they still run: as its own report of such a
   * wait would (NOTED_WAIT, src/team-waits.ts). False where none runs, or that can't be told. Inside the caller's transaction.
   */
  waitsOnChecks?: (claim: string, at: number) => boolean;
  causes?: TeamCauses;
}

/**
 * Why a run's named reviewer can't take the review, as the owner is told it. `access-revoked`: its access to Agent
 * Connector is revoked, which comes first, since no role can be given to it until that is restored. `needs-role`: it has no live role to
 * review in the part of the project the task belongs to (one for the whole project doesn't reach a workstream's
 * tasks). `not-separate`: it isn't apart enough from a session that held the task. `separation-unknown`: that can't be
 * told now. `scope-unavailable`: the task's part can't be read now.
 */
export type ReviewerStop = "access-revoked" | "needs-role" | "not-separate" | "separation-unknown" | "scope-unavailable";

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

/**
 * Whether the next step on a run's task is the owner's, so nothing about it is asked of a session: two change requests
 * in a row, or an offer that couldn't be made. Every other mark only says who completes the task. Until its work is
 * proposed and has its verdict, that is still its worker's and its reviewer's to do.
 */
export const ownersStep = (t: Pick<TeamTask, "needsOwner">): boolean => t.needsOwner.includes("disagreement") || t.needsOwner.includes("unassignable");

/**
 * Whether the leader is told now that something is wrong with a task (blocked, stalled): asked when it happens and
 * again before it is sent. After two counting change requests in a row the engine sends nothing more of the task, but
 * that it is done.
 */
export const tellsOf = (t: TeamTask): boolean => t.approved && !t.needsOwner.includes("disagreement");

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

/**
 * What something was raised for, while it is still that session's to do: the item of `owes` that names the very same
 * event, unless its session has no say in it now. A session that was replaced and named again, or answered once more,
 * is asked by another event: what was raised for the first is over, though it names the same record.
 */
export const stillOwed = (owed: readonly Owed[], of: { reason: WakeReason; session: string | null; subject: string }): Owed | undefined =>
  owed.find((o) => o.reason === of.reason && (of.session === null || o.session === of.session) && o.subject === of.subject && o.stop?.how !== "no");
/** Whether what stalled is still that session's to do. */
export const stallStands = (owes: TeamWorkHost["owes"], s: Stall): boolean => stillOwed(owes(s.run, s.task), s) !== undefined;

/**
 * What wake-ups ask of each reason: whether the cause still stands now. Null: it isn't over, and can't be acted on or
 * can't be told at this moment. A leader's cause follows the run, so it is asked about whoever leads it.
 */
type StandsNow = (cause: WakeCause, recipient: string | null, run: { id: string }) => boolean | null;

/** One thing wrong with a run's task that its leader is told of, by the reason and the subject of its cause. */
interface Trouble extends Pick<LeaderItem, "item" | "reason"> {
  cause: "task-blocked" | "task-stalled";
  subject: string;
  session: string | null;
  at: number;
  /** When it arose: a worker that says the same again is blocked since the first time. */
  since: number;
  /** For a blocker that is part of a circle: its tasks, this one among them. */
  circle?: string[];
}

/** The circle a task's blocker is part of that its leader is to break first, or null (src/team-circles.ts). */
const circleOfBlocker = (db: Db, task: string, blocker: Pick<Blocker, "on">): Circle | null => {
  const circle = blocker.on === null ? null : leadersCircle(db, task);
  return circle?.tasks.includes(blocker.on as string) ? circle : null;
};
/** Whether an answer of the leader's to one of a circle's workers is written and comes by itself: then it is broken in a moment. */
const circleAnswered = (db: Db, circle: Circle): boolean => circle.tasks.some((task) => answerWaits(db, task));

/**
 * What is wrong with a run's task now that whoever leads the run is told of. The one place that says so: a wake-up for
 * it stands while it is here (teamStands), and list_tasks names it to the leader by the same subject (needsAttention),
 * which is how a read settles it (teamShows).
 */
export function troublesOf(db: Db, owes: TeamWorkHost["owes"], t: TeamTask): Trouble[] {
  const found: Trouble[] = [];
  // What the worker waits for now, as long as that is the leader's to act on.
  const blocker = blockerOf(db, t);
  const circle = blocker?.to === "run-leader" ? circleOfBlocker(db, t.task, blocker) : null;
  if (blocker?.to === "run-leader" && !(circle ? circleAnswered(db, circle) : answerWaits(db, t.task))) {
    const holder = db.prepare("SELECT session FROM work_claims WHERE task = ? AND state = 'active'").get(t.task) as { session: string } | undefined;
    const said = { cause: "task-blocked", item: "blocker", session: holder?.session ?? null } as const;
    // One that waits for a task that waits for it is told of with the others, by one name for all of them.
    if (circle) found.push({ ...said, subject: circleSubject(circle), reason: "waits-in-circle", at: circle.at, since: circle.at, circle: circle.tasks });
    else found.push({ ...said, subject: blocker.subject, reason: "blocked", at: blocker.at, since: blocker.since });
  }
  // What a session left undone, while it is still that session's to do. What the session that leads by now left undone
  // itself is no news to it: that is only the owner's to hear.
  const leader = db.prepare("SELECT session FROM work_designations WHERE id = ?").get(t.leader) as { session: string } | undefined;
  const items = { "task-offered": "offer", "work-open": "work", "changes-requested": "changes", "review-ready": "review", "plan-requested": "task" } as const;
  const stalls = openStalls(db, { task: t.task }).filter((s) => s.held !== null);
  const own = stalls.filter((s) => s.session === leader?.session);
  const standing = stalls.filter((s) => !own.includes(s) && stallStands(owes, s));
  for (const s of standing)
    found.push({
      cause: "task-stalled",
      subject: `held:${Number(s.held)}`,
      item: items[s.reason],
      reason: "stalled",
      session: s.session,
      at: Number(s.at),
      since: Number(s.at),
    });
  // What waits for a session whose turn may be stuck (src/team-quiet-turns.ts).
  for (const q of quietTurns(db, t.task, owes(t.run, t.task)))
    if (q.session !== leader?.session)
      found.push({ cause: "task-stalled", subject: `held:${q.held}`, item: items[q.reason], reason: "turn-quiet", session: q.session, at: q.at, since: q.at });
  // Listed for the owner by the engine's record of the task, the last time it was. One that nobody was on isn't any
  // more once somebody offered it to a session: it is that session's, or the owner's, to answer.
  const listing = db
    .prepare(
      "SELECT max(e.seq) AS seq, w.listed, w.listed_at FROM team_task_work w JOIN work_events e ON e.task = w.task AND e.action = 'team-held' AND e.reason = w.listed WHERE w.task = ?",
    )
    .get(t.task) as { seq: number | null; listed: string; listed_at: number };
  // Held after review rounds without progress (src/team-review-rounds.ts): the leader's to do something else about,
  // until it handed the task to the owner.
  const hold = standingHold(db, t.task);
  if (hold?.state === "held")
    found.push({ cause: "task-stalled", subject: `held:${hold.held}`, item: "review", reason: "no-progress", session: null, at: hold.at, since: hold.at });
  const offered = () => db.prepare("SELECT 1 FROM work_offers WHERE task = ? AND state IN ('held', 'pending')").get(t.task) !== undefined;
  if (listing.seq !== null && ![...own, ...standing].some((s) => Number(s.held) === Number(listing.seq)) && !(listing.listed === "stalled" && offered()))
    found.push({
      cause: "task-stalled",
      subject: `held:${Number(listing.seq)}`,
      item: "task",
      reason: listing.listed,
      session: null,
      at: Number(listing.listed_at),
      since: Number(listing.listed_at),
    });
  return found;
}

/**
 * Whether each reason's cause still stands, one predicate per reason, for the `stands` registry of the wake-ups
 * (src/team-wakes.ts). Each reads the ledger as it is when it is asked. A cause that asks a session for something
 * stands while that is something it owes the run (src/team-owes.ts) and its call would be let through now. The others
 * are news for the leader. Each stands for the one event its subject names: once the same has happened again to the
 * same record, that is another cause, and this one is over. `clock`: for whether the owner's policy stands for a run
 * right now, which a circle of its tasks is told of under.
 */
export function teamStands(
  db: Db,
  owes: TeamWorkHost["owes"],
  blind: TeamWorkHost["leaderBlind"],
  clock: () => number = Date.now,
): Record<WorkWakeReason, StandsNow> {
  const asks: StandsNow = (cause, recipient, run) => {
    const o = stillOwed(owes(run.id, cause.task), { ...cause, session: recipient });
    return o ? (o.stop ? null : true) : false;
  };
  const led = (run: string) => db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended' AND leader IS NOT NULL").get(run) !== undefined;
  // Something is wrong with a task, in a run somebody leads. While the task waits for the owner after two change
  // requests, the leader is told nothing of it: not now, and what is still so once the owner has answered goes then.
  // Nor is a leader without the leader's view told of what only that view names: it would be woken for something its
  // answer can't show. That waits as well, until its answer can. A blocker is in the task's status for every session.
  const trouble: StandsNow = (cause, _recipient, run) => {
    const t = cause.task === null ? null : teamTask(db, cause.task);
    if (!led(run.id) || !t?.approved || !troublesOf(db, owes, t).some((x) => x.cause === cause.reason && x.subject === cause.subject)) return false;
    return tellsOf(t) && !(cause.reason === "task-stalled" && blind(run.id, t.task)) ? true : null;
  };
  // A circle is no one task's: it stands while its tasks wait for each other. Only the leader's view names it.
  const circle: StandsNow = (cause, _recipient, run) => {
    const c = circleNamed(db, cause.subject);
    if (!led(run.id) || c?.run !== run.id || !policyStands(db, run.id, clock()) || circleAnswered(db, c)) return false;
    return c.tasks.some((task) => blind(run.id, task)) ? null : true;
  };
  return {
    "plan-requested": asks,
    "task-offered": asks,
    "review-ready": asks,
    "changes-requested": asks,
    "work-open": asks,
    "task-blocked": (cause, recipient, run) => (isCircle(cause.subject) ? circle : trouble)(cause, recipient, run),
    "task-stalled": trouble,
    // It finished, whatever the owner edits in it since: only a task that is no longer done, was opened again since,
    // or is no longer the run's, has nothing left to tell of that time.
    "task-done": (cause, _recipient, run) =>
      led(run.id) && cause.task !== null && teamTask(db, cause.task)?.run === run.id && cause.subject === finishedAs(db, cause.task),
    // The decision on the run's newest revision. One that a later revision has overtaken tells the leader nothing.
    "plan-decided": (cause, _recipient, run) => led(run.id) && newestPlan(db, run.id)?.id === cause.subject,
  };
}

/** A task's completion, as the leader is told of it: "<task>:<the revision that made it done>". Null while it isn't done. */
const finishedAs = (db: Db, task: string): string | null => {
  const done = becameDone(db, task);
  return done && `${task}:${done.revision}`;
};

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
 * run's plan as it was decided, the task as blocked, stopped or done. A cause the answer didn't show hasn't
 * been seen, whatever else the caller read, and keeps its wake-up.
 */
export function teamShows(db: Db): Record<WorkWakeReason, ShowsIt> {
  type Answer = { tasks?: AgentTask[]; run?: LeaderRunView };
  const taskOf = (cause: WakeCause, answer: Answer) => answer.tasks?.find((t) => t.id === cause.task);
  /** The run the answer shows its leader, when it is this one, under the designation that leads it. */
  const led = (run: { id: string; leader: string | null }, answer: Answer) =>
    answer.run?.id === run.id && answer.run.designation === run.leader ? answer.run : undefined;
  /**
   * A cause that asks a holder for what it waits on in the background (src/team-waits.ts) is shown only by an answer
   * that says the wait is due: reading the task while its tests still run is not being told that they ended.
   */
  const waitDue = (cause: WakeCause, answer: Answer) => {
    if (!/:wait-\d+$/.test(cause.subject)) return true;
    const claim = taskOf(cause, answer)?.claim;
    const waiting = claim && "id" in claim ? claim.waitingOn : undefined;
    return !waiting || waiting.due;
  };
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
      if (!waitDue(cause, answer)) return false;
      const own = claim && "id" in claim ? claim.proposal : undefined;
      const v = db.prepare("SELECT proposal, verdict_at FROM work_reviews WHERE id = ?").get(recordOf(cause)) as
        | { proposal: string; verdict_at: number | null }
        | undefined;
      if (!own || !v || v.verdict_at === null || own.id !== v.proposal) return false;
      const at = new Date(Number(v.verdict_at)).toISOString();
      return own.verdicts.some((given) => given.verdict === "changes-requested" && given.at === at);
    },
    "work-open": (cause, _recipient, _run, answer) => {
      const claim = taskOf(cause, answer)?.claim;
      return waitDue(cause, answer) && !!claim && "id" in claim && claim.id === recordOf(cause);
    },
    // This very blocker: the task may be shown as blocked on another by now. A circle is named on each task blocked in it.
    "task-blocked": (cause, _recipient, _run, answer) => {
      if (isCircle(cause.subject)) return !!(answer as Answer).tasks?.some((t) => t.overseen?.needsAttention?.some((x) => x.id === cause.subject));
      const seen = taskOf(cause, answer)?.overseen;
      const blocker = seen?.progress === "blocked" ? seen.agentReported?.blocker : undefined;
      if (!seen || blocker === undefined) return false;
      const on = seen.blockedOnTaskOutsideView ? undefined : (seen.blockedOn ?? null);
      return sameBlocker(db, cause.subject, { blocker, cut: seen.agentReported?.blockerTruncated === true, on });
    },
    // This very listing or stall, by its name: the task alone doesn't say what stopped on it.
    "task-stalled": (cause, _recipient, _run, answer) => taskOf(cause, answer)?.overseen?.needsAttention?.some((x) => x.id === cause.subject) === true,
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

/** One time a session had to do with a task: a claim it held, or an offer it was made (team_holds, migration 43). */
interface Hold {
  hold: string;
  kind: "claim" | "offer";
  task: string;
  session: string;
  began: number;
  ended: number | null;
}

/** What a completion by the rule assessed, kept so a turn recorded afterwards can be told from one it read. */
interface Completed {
  at: number;
  proposal: string;
  /** Each time a session held the task or had an offer of it. */
  holds: Array<{ session: string; from: number; to: number }>;
  turns: number[];
  /** The last thing noted of its folders by then (team_task_strays): what is noted after it is a late change. */
  strays: number;
  /** Each turn of another session that one of `turns` was held against: what is known of it then is no late change. */
  beside?: Judged[];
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

/**
 * What an attempt's own looks proved: each session in `read` had its log read to its end in this very step, and each
 * folder in `folders.seen` was looked at in this attempt, after the logs were read. `rested`: none was to be looked at.
 */
export type Looked = { read: ReadonlySet<string>; folders: FoldersLooked; rested?: boolean };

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
export const TEAM_RULE = { kind: "engine", component: "team-rule" } as const satisfies Actor;
const OWNER: Actor = { kind: "owner" };
/** How long what was read just before a transaction is believed in it: a session's listing, and the look at a folder an offer needs. */
const FRESH_MS = 15_000;
const isNew = (read: number | undefined, at: number) => read !== undefined && at >= read && at - read <= FRESH_MS;
/** How long the engine tries to ask whether a session is there, or to look at its folders, before the owner is shown the task that waits for it. */
const UNREAD_LISTED_MS = 10 * 60_000;
/** What an offer can lack when nothing else keeps it back: a word on whether its session is there, or a look at that session's folders. */
type OfferLacks = "session-unread" | "folder-unread";
const isLack = (listed: string | null): listed is OfferLacks => listed === "session-unread" || listed === "folder-unread";
/**
 * How far from a recorded turn's start or end something in the session's log is still that turn's: a client writes its
 * last lines and its mark in no fixed order. What changed in the folder doesn't depend on it.
 */
const TURN_EDGE_MS = 2_000;
/** Findings that already say that a session's turns aren't all on record. */
const NO_RECORDS: ReadonlySet<TeamFinding["why"]> = new Set(["records-gone", "clock-set-back", "no-turns"]);
/**
 * How many ordinary files one finding lists for the owner, who is told how many more there are. A file that needs them
 * is always listed: nothing is decided about one they couldn't see.
 */
const ORDINARY_SHOWN = 20;
/** Tool calls of this many turns are kept, each once the turn has been over for a minute (`TeamWork.besides`). */
const CALLS_KEPT = 16;
const CALLS_FINAL_MS = 60_000;
const parsed = <T>(json: string | null, or: T): T => {
  try {
    return json === null ? or : (JSON.parse(json) as T);
  } catch {
    return or;
  }
};

/** A short name for what something says: another one as soon as any of it differs. */
const nameOf = (what: unknown) => createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 16);
/** What an assessment can wait for (TeamWork.assess). As a finding it is never accepted for good: it is found again while it lasts. */
const WAITS: ReadonlySet<string> = new Set(["history", "folder", "turn-open", "changes-pending"]);
/** What an assessment waited for (WAITS), each with whose it is: a folder is nobody's. */
type Waits = ReadonlyMap<string, string | null>;
/** The turn among them that may still change files, or whose changes are being measured. */
const openIn = (waits: Waits | undefined) => {
  for (const wait of ["turn-open", "changes-pending"]) {
    const who = waits?.get(wait);
    if (who) return { wait, who };
  }
  return null;
};
/** What the owner accepts with a finding: that finding with the files it was shown with, and not whatever it names later. */
const acceptedAs = (f: Finding) => (f.files.length ? `${f.key}#${nameOf(f.files)}` : f.key);
/** The same for a turn recorded after its task's completion, whose measurement can come later still. */
const lateAs = (l: { turn: number; files: unknown }) => `late:${l.turn}#${nameOf(l.files)}`;

const noOffer = () => new ClaimError("no-offer", "There's no pending offer with that id made to this session.");

export class TeamWork {
  private readonly host: TeamWorkHost;
  private readonly db: Db;
  /** The turns of sessions whose task could be completed, as turnsMoved last found them. */
  private turnsSeen = "";
  /** Per completed task: the last turn record its turns were held against, and those still open then. Only a newer one, or one of those, can tell of more work beside them. */
  private readonly against = new Map<string, { last: number; open: string }>();
  /** What the calls of turns that are long over said, for the last few asked about: the owner's page asks again and again. */
  private readonly calls = new Map<number, string>();
  /** Sessions as their integrations listed them just before a transaction (`observe`). */
  private readonly seen = new Map<string, { now: SessionNow; at: number }>();
  /** Sessions a task waits to be offered to whose listing hasn't been read lately, or whose folder wasn't looked at: the caller does that next. */
  private readonly unread = new Set<string>();
  /** The folders of sessions that were looked at right before the coming transaction, and when (`looked`). */
  private readonly lookedAt = new Map<string, number>();
  /** What the offer of each task waits for that nothing else keeps back, as the last transaction found it. */
  private readonly lacks = new Map<string, OfferLacks>();
  /** Tasks with nothing missing for their offer but a word on whether their session is there, and since when. */
  private readonly asked = new Map<string, number>();
  /** What each approved proposal's completion waited for at the last attempt, and whether it has waited too long. */
  private readonly waiting = new Map<string, { why: string; late: boolean }>();
  /** The proposals whose changes couldn't be assessed to the end yet, each with all that the last look waited for. */
  private readonly unsettled = new Map<string, Waits>();

  constructor(host: TeamWorkHost) {
    this.host = host;
    this.db = host.db;
  }

  // ---- reads ----

  /** The session a task is reserved for (the restriction, at any revision), or null. */
  reservedFor(task: string): string | null {
    return teamTask(this.db, task)?.agent ?? null;
  }

  /**
   * What of a run's task its leader is told of now, for its list_tasks: nothing more than a wake-up would be sent for.
   * `hideHolder`: the caller isn't told who works on the task, so it can't write to that session either. `may`: what
   * the engine would let the caller do now. Nothing it would refuse is named as the next step.
   */
  needsAttention(task: string, hideHolder: boolean, may: { message(session: string): boolean; offer: boolean }): LeaderItem[] {
    const t = this.host.automatic ? teamTask(this.db, task) : null;
    if (!t || !tellsOf(t)) return [];
    return troublesOf(this.db, this.host.owes, t).map(({ subject, item, reason, session, at, circle }) => {
      const named = session !== null && (item === "review" || !hideHolder);
      return {
        id: subject,
        item,
        reason,
        ...(named && { session }),
        ...(circle && { circle }),
        since: new Date(at).toISOString(),
        // A task its plan names a session for is offered only by the plan (WorkOffers, `reservedByPlan`).
        next:
          reason === "no-progress"
            ? "review-rounds"
            : named && may.message(session)
              ? "message-session"
              : item === "task" && reason === "stalled" && t.agent === null && may.offer
                ? "offer-task"
                : "owner-decides",
      };
    });
  }

  /** Who acted on what the holder of a run's task reported itself blocked on, for the holder's own list_tasks, or null. */
  blockerAnsweredBy(claim: Pick<ClaimRow, "id" | "task" | "progress">): ReturnType<typeof answeredBy> {
    const t = this.host.automatic && claim.progress === "blocked" ? teamTask(this.db, claim.task) : null;
    return t?.approved ? answeredBy(this.db, t, claim.id) : null;
  }

  /** Whether the engine acts for a task by itself now, so that a counting review may complete it. */
  byRule(task: string): boolean {
    return teamTask(this.db, task)?.approved === true;
  }

  /** What the reviews need of a run's task: its named reviewer, and where the owner last changed that. Null for any other task. */
  named(task: string): { reviewer: string | null; byRule: boolean; cutoff: number | null } | null {
    const t = teamTask(this.db, task);
    return t ? { reviewer: t.reviewer, byRule: t.approved, cutoff: t.cutoff } : null;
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
   * Tells the run's leader something about one of its tasks. A wake-up is something the engine does by itself, so
   * nothing is raised for a task that isn't at its approved revision (and see tellsOf).
   */
  private tell(t: TeamTask, reason: "task-blocked" | "task-stalled" | "task-done", subject: string, at: number) {
    if (reason === "task-done" ? !t.approved : !tellsOf(t)) return;
    this.host.causes?.arise({ reason, subject, task: t.task }, null, t.run, { now: at });
  }

  /**
   * Something happened to a run's task, or with null to the run: each session is asked for what it has to do on it now
   * (src/team-owes.ts). What it was asked before is the same cause. What its tool would refuse isn't asked: a turn for
   * it would settle nothing, and once it would be let through, src/team-owed.ts asks. A claim is no event: its session
   * took it itself, and is asked for the work when its turn has ended without it. That somebody acted on what it was
   * blocked on is one.
   */
  private ask(run: string, task: string | null, at: number) {
    if (!this.host.causes) return;
    for (const o of this.host.owes(run, task))
      if (o.since === null && o.stop?.how !== "no")
        this.host.causes.arise({ reason: o.reason, subject: o.subject, task: o.task }, o.reason === "plan-requested" ? null : o.session, o.run, {
          now: at,
          ...(o.notBefore !== null && { notBefore: o.notBefore }),
          ...(o.sooner && { sooner: true }),
        });
  }

  /** Only a permitted, pending designated offer has a receipt. A held contact has to be approved first. */
  delegatedOffer(offer: string, at: number) {
    const r = this.db.prepare("SELECT run,task FROM team_worker_requests WHERE offer=? AND action='assign' AND state='assigned'").get(offer) as
      | { run: string; task: string }
      | undefined;
    if (r) this.ask(r.run, r.task, at);
  }

  /**
   * Whether each blocked task waits in a circle, worked out anew from what is recorded now. The ledger keeps it with
   * the blocker, and an answer recorded since the last pass can have broken a circle or closed one.
   */
  circles(): void {
    if (!this.host.automatic) return;
    const tasks = this.db
      .prepare("SELECT DISTINCT b.task FROM team_blockers b JOIN team_ruled_tasks rt ON rt.task = b.task WHERE b.state = 'current'")
      .all() as Array<{ task: string }>;
    for (const { task } of tasks) this.followCircle(task);
  }

  /** Whether a task waits in a circle now, and whose that is, is taken in for every task of it (src/team-circles.ts). */
  private followCircle(task: string) {
    followCircle(this.db, task, this.underReview, this.leaders, this.host.clock());
  }

  /**
   * A circle is its run's leader's to break first while the owner's policy stands for the run, all of it is the run's at
   * the revisions the owner approved, and the leader could act on each blocker in it if the tasks didn't wait for each
   * other: none of them is the owner's, or held by the leader itself.
   */
  private readonly leaders: Leaders = (tasks) => {
    const found = tasks.map((task) => teamTask(this.db, task));
    const run = found[0]?.run;
    if (!run || !policyStands(this.db, run, this.host.clock())) return null;
    const all = found.flatMap((t) => (t?.run === run && tellsOf(t) ? [t] : []));
    const could = all.map((t) => leaderCould(this.db, t));
    if (all.length < tasks.length || could.includes(false) || !could.includes(true)) return null;
    return { run, revisions: all.map((t) => t.revision), told: () => all.every((t) => this.host.leaderBlind(run, t.task) === null) };
  };

  /** What became of a task's blockers is written before anything is asked, told or listed by them (src/team-blockers.ts). */
  private follow(t: TeamTask) {
    if (!this.host.automatic) return;
    followBlockers(this.db, t, this.activeClaim(t.task) ?? null);
    this.followCircle(t.task);
  }

  /** By the verdict everything else goes by (WorkReviews.deciding): the counting one, of the reviewer the task names now. */
  private readonly underReview = (claim: string): boolean => {
    const proposal = this.db.prepare("SELECT id, task FROM work_proposals WHERE claim = ? AND state = 'pending'").get(claim) as
      | { id: string; task: string }
      | undefined;
    const project = proposal && this.host.task(proposal.task)?.project;
    return !!proposal && !!project && this.host.reviews.deciding(proposal, this.host.settings(project))?.state !== "changes-requested";
  };

  /**
   * What a holder reported it is blocked on, for the run's leader, while that is the leader's to act on. The same
   * blocker is the same cause, however often it is reported.
   */
  private tellBlocker(t: TeamTask, at: number) {
    const blocker = blockerOf(this.db, t);
    if (blocker?.to !== "run-leader") return;
    const circle = circleOfBlocker(this.db, t.task, blocker);
    if (circle) {
      if (!circleAnswered(this.db, circle)) this.tell(t, "task-blocked", circleSubject(circle), at);
      return;
    }
    if (answerWaits(this.db, t.task)) return;
    // It was told of this one with its circle. That is broken, and what this task waited for goes on.
    if (this.goesOn(t, blocker) && toldByCircle(this.db, t.task)) return;
    this.tell(t, "task-blocked", blocker.subject, at);
  }

  /** Whether a blocker names an open task of the same run: it is settled once that is done. */
  private goesOn(t: TeamTask, blocker: Blocker): boolean {
    return blocker.on !== null && teamTask(this.db, blocker.on)?.run === t.run && this.host.task(blocker.on)?.status === "open";
  }

  // ---- before a transaction ----

  /**
   * Whether the last transaction held back an offer only because its session's listing hadn't been read lately, or its
   * folder hadn't been looked at right before.
   */
  wantsReading(): boolean {
    return this.unread.size > 0;
  }

  /**
   * The sessions a task would be offered to right now, if it were known that they are there; with `after`, also those
   * whose tasks wait for that one to be done, and the one that holds it, whose other tasks wait for room that its
   * completion makes. Their folders are looked at first.
   */
  offeredNext(after?: unknown): string[] {
    if (!this.active()) return [];
    const holder = typeof after === "string" ? this.activeClaim(after)?.session : undefined;
    const next = teamTasks(this.db).filter((t) => {
      const task = this.host.task(t.task);
      if (task?.status !== "open" || !t.agent || !t.approved || this.work(t).phase !== "waiting") return false;
      return (typeof after === "string" && task.dependencies.includes(after)) || t.agent === holder || this.place(t, task) === "offer";
    });
    return [...new Set(next.map((t) => t.agent as string))];
  }

  /**
   * These folders of sessions were to be looked at just now, and those in `seen` were: for the offers of the next
   * transaction and of no later one, and only while the look is new. After one that failed, the look before it is none.
   */
  looked(folders: Iterable<string>, seen: ReadonlySet<string>, at: number): void {
    for (const folder of folders)
      if (seen.has(folder)) this.lookedAt.set(folder, at);
      else this.lookedAt.delete(folder);
  }

  /** The folders a session that a task waits for may be at work in: what is known of it now, and where it was just listed. */
  /**
   * What keeps an offer from being made on a look at one of a session's folders, for the owner to be shown. Of several,
   * the one that waiting changes least: a folder that holds too much, then a look that failed otherwise, then one an
   * offer only waited too long for. Null with none.
   */
  private folderBlock(session: string | null): TeamFolderBlocker | null {
    if (!session || !this.host.folderBlocker) return null;
    const rank = (b: TeamFolderBlocker) => (b.code === "too-many-entries" ? 0 : b.code === "too-slow" && b.step === "wait" ? 2 : 1);
    const found = this.whereabouts(session).flatMap((folder) => this.host.folderBlocker?.(folder) ?? []);
    return found.reduce<TeamFolderBlocker | null>((first, b) => (first === null || rank(b) < rank(first) ? b : first), null);
  }

  whereabouts(session: string): string[] {
    const listed = this.seen.get(session)?.now;
    const workspace = listed && "workspace" in listed ? listed.workspace : null;
    return [...new Set([...(this.host.foldersOf?.(session) ?? []), ...(workspace ? [workspace] : [])])];
  }

  /**
   * A claim or an offer was just made, and its session is at work in these folders: what changes there is the task's to
   * answer for. So is what changes where it was seen while it had the offer that the claim accepts.
   */
  worksIn(hold: string, folders: readonly (string | null)[], offer: string | null = null): void {
    if (!this.host.foldersOf || !this.active()) return;
    if (offer) folders = [...folders, ...this.workedIn(offer)];
    const note = this.db.prepare(
      `INSERT OR IGNORE INTO team_hold_folders(hold, folder)
         SELECT h.hold, ?2 FROM team_holds h JOIN team_ruled_tasks rt ON rt.task = h.task WHERE h.hold = ?1`,
    );
    for (const folder of folders) if (folder) note.run(hold, folder);
  }

  /**
   * What a waiting task's offer needs: `offer`, nothing but that its session is there; `room`, its session's; or it is
   * `blocked`: not Ready, or its part of the project isn't there for it.
   *
   * A session that waits on something it started in its own folder has no room for more until that is due
   * (`waitsInFolder`, src/team-waits.ts): the engine starts no work of its that could get in the way of it. One that
   * waits on a CI check does have room.
   */
  private place(t: TeamTask, task: TaskRecord): "offer" | "room" | "blocked" {
    try {
      this.host.ready(task);
    } catch (error) {
      if (error instanceof ClaimError) return "blocked";
      throw error;
    }
    if (waitsInFolder(this.db, t.agent as string, this.host.clock())) return "room";
    return this.room(t.agent as string, this.host.settings(t.project).limits.claimsPerSession) ? "offer" : "room";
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
   *    in the plan's order, if every folder the session may be at work in was looked at right before; if not, it is
   *    held back for the transaction right after that look (`wantsReading`), also when one was tried and failed. One that can't be offered (the session isn't listed, is placed elsewhere, or its
   *    access is revoked) is marked `unassignable` for the owner instead. One whose session couldn't be checked now
   *    waits: that isn't a verdict on the session.
   * 5. A pending offer its session tried to accept and couldn't for room is a cause again once room is back.
   * 6. The folders each session that is offered or holds a task may be at work in are noted: changes there are the
   *    task's to answer for.
   *
   * Nothing here happens for a task that isn't at the revision the owner approved.
   */
  advance(at: number): void {
    this.unread.clear();
    try {
      this.proceed(at);
    } finally {
      this.lookedAt.clear();
    }
  }

  private proceed(at: number): void {
    for (const o of this.db
      .prepare("SELECT * FROM work_offers WHERE maker = 'plan' AND state = 'pending' ORDER BY created_at, id")
      .all() as unknown as OfferRow[]) {
      const t = teamTask(this.db, o.task);
      if (!t?.approved || t.agent !== o.session) this.host.offers.end(o, "ended", "team-rules-ended", ENGINE, at);
    }
    if (!this.active()) return;
    this.askForPlans(at);
    const tasks = teamTasks(this.db);
    for (const t of tasks) this.follow(t);
    // Once more, now that all is written that each of them can wait for.
    if (this.host.automatic) for (const t of tasks) this.followCircle(t.task);
    for (const t of tasks) {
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
        // Its own session took it by itself, so that it couldn't be offered to it says nothing any more.
        if (claim.session === t.agent) this.unmark(t, ["unassignable"], at, ENGINE);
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
      if (w.phase !== "waiting") continue;
      const unmet = task.dependencies.some((d) => this.host.task(d)?.status !== "done");
      if (!t.agent) {
        // Reserved for nobody, and listed as ready with nobody on it: it isn't ready once what it comes after was reopened.
        if (unmet && w.listed === "stalled") this.keep({ ...w, listed: null, listed_at: null }, at);
        continue;
      }
      const place = this.place(t, task);
      // Back in its place in the queue: approved as it stands, or its part of the project is there again. What was
      // listed because nothing can be done with it stays listed while that is so: pass() has the same word on it.
      const waits = place === "room" || unmet;
      if (waits ? w.listed === "stalled" || isLack(w.listed) : w.listed === "stalled" && place === "offer")
        this.keep({ ...w, listed: null, listed_at: null }, at);
      if (place !== "offer") this.asked.delete(t.task);
      else if (!this.host.offers.pending(t.task)) this.offer(t, task, this.work(t), this.host.settings(t.project), at);
    }
    noteFolders(this.db, this.host.foldersOf ?? ((session) => loggedFolder(this.db, session)));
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
      if (!this.planOwed(p.run)) continue;
      this.db.prepare("INSERT INTO team_plan_asks(plan, run, at) VALUES (?, ?, ?)").run(p.id, p.run, at);
      this.host.causes?.arise({ reason: "plan-requested", subject: `after:${p.id}`, task: null }, null, p.run, { now: at });
    }
  }

  /** Whether the run's leader has a plan to write now, and a say in it. */
  private planOwed(run: string): boolean {
    return this.host.owes(run, null).some((o) => o.reason === "plan-requested" && o.stop?.how !== "no");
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
      if (this.planOwed(id)) this.host.causes?.arise({ reason: "plan-requested", subject: `shown:${workstream}:${at}`, task: null }, null, id, { now: at });
  }

  /** The engine's one offer of a task, for its plan; or the task held for the owner when it can't be made. */
  private offer(t: TeamTask, task: TaskRecord, w: WorkRow, settings: ProjectWorkSettings, at: number) {
    const to = named(t.agent);
    const read = this.seen.get(t.agent as string);
    const now: SessionNow | undefined = read && isNew(read.at, at) ? read.now : undefined;
    // Nobody could accept: its access is revoked, or its agent isn't given the tool that accepts an offer.
    const revoked = !to || !this.host.access(to.principal, to.integration) || (this.host.offered && !this.host.offered(to.integration, "claim_task"));
    if (!revoked && now === undefined) {
      // Not read lately, which says nothing new of it. The caller reads it at once and tries again (`wantsReading`).
      if (this.host.sessionNow) this.unread.add(t.agent as string);
      return;
    }
    this.lacks.set(t.task, "session-unread");
    if (!revoked && now !== null && now !== undefined && "unavailable" in now) return;
    const project = revoked || !now || "unavailable" in now ? null : this.host.projectNow(now.workspace);
    // Neither is a folder whose project can't be read a verdict on the session. It is read again at the next pass.
    if (project === undefined) return;
    if (!to || project !== t.project) {
      this.mark(t, "unassignable", at);
      this.toOwner(t, w, "unassignable", at);
      return;
    }
    // Whatever made the task Ready: what changed in its session's folders before the offer isn't about the task, so each
    // is looked at right before. Held back until it was, as for a reading (`wantsReading`): a look that failed is none.
    const folders = this.whereabouts(to.key);
    if (this.host.foldersOf && !folders.every((folder) => isNew(this.lookedAt.get(folder), at))) {
      this.lacks.set(t.task, "folder-unread");
      this.unread.add(to.key);
      return;
    }
    this.asked.delete(t.task);
    this.lacks.delete(t.task);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, state, created_at, pending_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'plan', 'pending', ?, ?, ?)`,
      )
      .run(id, t.task, t.project, task.revision, to.key, to.integration, at, at, at + settings.limits.offerExpiresAfterMs);
    this.worksIn(id, folders);
    this.host.event(ENGINE, { action: "offer", outcome: "pending", reason: "plan", task: t.task, revision: task.revision, offer: id }, at);
    this.keep({ ...w, phase: "offered", offer: id, listed: null, listed_at: null, last: "offered" }, at);
    this.ask(t.run, t.task, at);
  }

  /** The engine does no more for this task by itself: it is listed for the owner, and is a cause for the leader. */
  private toOwner(t: TeamTask, w: WorkRow, reason: string, at: number) {
    this.keep({ ...w, phase: "owner", listed: reason, listed_at: at, last: reason }, at);
    this.tell(t, "task-stalled", this.held(t.task, reason, at), at);
  }

  /** Records that a task was listed for the owner, and names that event: a task can be listed more than once. */
  held(task: string, reason: string, at: number): string {
    this.host.event(ENGINE, { action: "team-held", outcome: "owner", reason, task, revision: this.host.task(task)?.revision ?? null }, at);
    return this.heldId(task) as string;
  }

  /** The name of the last time a task was listed for the owner, or null if it never was. */
  private heldId(task: string): string | null {
    const { seq } = this.db.prepare("SELECT max(seq) AS seq FROM work_events WHERE task = ? AND action = 'team-held'").get(task) as { seq: number | null };
    return seq === null ? null : `held:${Number(seq)}`;
  }

  /** A pending offer its session was refused for room when it tried to accept: once room is back, each recorded attempt is one new cause. */
  private renew(t: TeamTask, o: OfferRow, at: number) {
    const attempts = this.db.prepare("SELECT seq FROM team_offer_attempts WHERE offer = ? AND renewed_at IS NULL ORDER BY seq").all(o.id) as Array<{
      seq: number;
    }>;
    if (!attempts.length) return;
    const owed = stillOwed(this.host.owes(t.run, t.task), { reason: "task-offered", session: o.session, subject: o.id });
    if (!owed || owed.stop) return;
    for (const a of attempts) {
      this.db.prepare("UPDATE team_offer_attempts SET renewed_at = ? WHERE offer = ? AND seq = ?").run(at, o.id, a.seq);
      this.host.causes?.arise({ reason: "task-offered", subject: o.id, task: t.task }, o.session, t.run, { now: at, attempt: `${o.id}:${a.seq}` });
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
  agentChanged(change: { run: string; task: string; from: string | null; to: string | null; delegated?: true }, at: number): void {
    if (this.activeClaim(change.task))
      throw new ClaimError("claim-live", "A session holds this task now. End its claim first, then name another session or release the task.");
    this.host.offers.endWhere("task = ?", [change.task], change.to === null ? "released" : "worker-changed", change.delegated ? ENGINE : OWNER, at);
    const t = teamTask(this.db, change.task);
    if (!t) return;
    this.unmark(t, ["unassignable"], at, change.delegated ? ENGINE : OWNER);
    this.keep(
      { ...this.work(t), phase: "waiting", offer: null, claim: null, listed: null, listed_at: null, last: change.to === null ? "released" : "worker-changed" },
      at,
    );
    this.advance(at);
  }

  /**
   * The owner offers a reserved task again: the engine's one offer was spent, and this makes it once more, by the same
   * rule. `held` names what the page showed (`listed.id`): the offer or claim that ended, and no later one, so the
   * same request sent twice never makes a second offer the owner didn't ask for. `allowed`: the engine does it, by the
   * run's policy that says so (TeamAutonomy).
   */
  offerAgain(task: unknown, held: unknown, at: number, allowed?: Allowed): { task: string; offer: string | null; phase: Phase } {
    const t = typeof task === "string" ? teamTask(this.db, task) : null;
    if (!t) throw new ClaimError("unknown", "That task isn't one of a run's tasks now.");
    if (!t.agent) throw new ClaimError("not-reserved", "This task names no session. Name one for it first.");
    if (!t.approved) throw new ClaimError("task-edited", "This task was edited since it was approved. Approve it as it stands first.");
    if (this.activeClaim(t.task)) throw new ClaimError("claimed", "A session holds this task now.");
    if (this.host.offers.pending(t.task)) throw new ClaimError("reserved", "This task already has a pending offer.");
    if (held !== this.heldId(t.task) || this.work(t).phase !== "owner")
      throw new ClaimError("listing-changed", "What happened to this task changed since the page showed it. Look again.");
    this.unmark(t, ["unassignable"], at);
    this.keep({ ...this.work(t), phase: "waiting", offer: null, claim: null, listed: null, listed_at: null, last: "offer-again" }, at);
    const { revision } = this.host.task(t.task) ?? { revision: null };
    this.host.event(
      allowed ? ENGINE : OWNER,
      { action: "team-offer-again", outcome: "waiting", task: t.task, revision, ...(allowed && { reason: allowed.reason }) },
      at,
    );
    this.advance(at);
    const w = this.work(t);
    return { task: t.task, offer: w.phase === "offered" ? w.offer : null, phase: w.phase };
  }

  /**
   * The owner named another reviewer for one of a run's tasks, or none (TeamRuns.setReviewer calls this in its
   * transaction, after it recorded the cutoff). An active review of the task by any other session ends, as a review
   * the owner ends. A proposal still pending is ready for the newly named reviewer, which is a cause for it.
   */
  reviewerChanged(change: { run: string; task: string; from: string | null; to: string | null; cutoff: number; delegated?: true }, at: number): void {
    this.host.reviews.endWhere("task = ? AND session <> ?", [change.task, change.to ?? ""], "ended", "reviewer-changed", change.delegated ? ENGINE : OWNER, at);
    this.ask(change.run, change.task, at);
  }

  /**
   * A name for a task's mark as it stands. First the event that last added to it or took from it, by its place in the
   * ledger's order: every reason and every finding is written with an event of its own, so no two marks ever share a
   * name, however alike they are. A mark only the plan made has no event yet. Then a name for all it says, as the page
   * shows it: what a late turn changed is read from its measurement, which can come at any time and is no event of the
   * mark's. The owner clears the mark the page showed, and no other.
   */
  private markId(row: Pick<TeamTask, "task" | "run">, reasons: readonly NeedsOwnerReason[]): string | null {
    if (!reasons.length) return null;
    const w = this.work(row);
    const says = [reasons, parsed<Finding[]>(w.found, []), reasons.includes("late-change") ? this.lateOf(w) : null];
    const last = this.db.prepare("SELECT max(seq) AS seq FROM work_events WHERE task = ? AND action IN ('team-mark', 'team-mark-clear')").get(row.task);
    return `mark:${Number((last as { seq: number | null }).seq ?? 0)}:${nameOf(says)}`;
  }

  /**
   * A name for what the owner confirms a proposal by, as the Team page shows it (`shown:`): the proposal, everything
   * its task is marked with, and each verdict there is on it. Null for a task of no run. The project's plan and board
   * show the same, or say that something was found which the Team page shows: then they have it by another name (`part:`).
   */
  shown(p: Pick<ProposalRow, "id" | "task">, on: "team" | "board" = "team"): string | null {
    const row = this.db.prepare("SELECT task, run, needs_owner FROM team_run_tasks WHERE task = ?").get(p.task) as
      | { task: string; run: string; needs_owner: string }
      | undefined;
    if (!row) return null;
    const verdicts = this.host.reviews.verdicts(p.id).map((v) => [v.id, v.state]);
    const all = on === "team" || !this.onTeamPage(p.task);
    return `${all ? "shown" : "part"}:${nameOf([p.id, this.markId(row, reasonsOf(row.needs_owner)), verdicts])}`;
  }

  /** Whether something was found about a run's task that only the Team page shows: the owner confirms it there. */
  onTeamPage(task: string): boolean {
    const t = teamTask(this.db, task);
    return !!t?.needsOwner.length && (t.needsOwner.includes("late-change") || parsed<Finding[]>(this.work(t).found, []).length > 0);
  }

  /** Whether the last look at a proposal's folders, as far as it knows, left one that couldn't be looked at. */
  folderUnread(proposal: string): boolean {
    return !!this.unsettled.get(proposal)?.has("folder");
  }

  /** The turn the owner's confirmation of a proposal waits for where nothing else keeps it (`changes-unread`), as `unseen` answers it: whose, and whether it `ended` and is being measured. */
  openTurn(p: Pick<ProposalRow, "id" | "task" | "at">): { session: string; ended: boolean } | null {
    const turn = openIn(this.unsettled.get(p.id));
    const t = turn && teamTask(this.db, p.task);
    return t && !this.waitedLong(p, t, this.host.clock()) ? { session: turn.who, ended: turn.wait === "changes-pending" } : null;
  }

  /**
   * What the board shows of a run's mark on a task: its reasons, and all that was found, wherever that isn't the Team
   * page's to show (`onTeamPage`). None of it keeps the owner from confirming the task. Null where nothing stands.
   */
  runFound(task: string): NonNullable<ProposalView["runFound"]> | null {
    const row = this.db
      .prepare("SELECT rt.task, rt.run, rt.needs_owner, r.state FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run WHERE rt.task = ?")
      .get(task) as { task: string; run: string; needs_owner: string; state: string } | undefined;
    const needsOwner = row ? reasonsOf(row.needs_owner).filter((r) => r !== "unassignable") : [];
    if (!row || !needsOwner.length || this.onTeamPage(task)) return null;
    const late = needsOwner.includes("late-change") ? this.lateOf(this.work(row)) : null;
    return { ended: row.state === "ended", needsOwner, found: this.foundAs(row), ...(late?.length && { late }) };
  }

  /** What was found about a task, as the owner is shown it. */
  private foundAs(row: { task: string; run: string }): TeamFinding[] {
    return parsed<Finding[]>(this.work(row).found, []).map(({ key: _key, ...f }) => f);
  }

  /** The task of a pending proposal while the rules hold for it, or null: its confirmation is for what changed up to then. */
  looksFirst(proposal: unknown): string | null {
    if (!this.host.automatic || typeof proposal !== "string") return null;
    const p = this.db.prepare("SELECT task FROM work_proposals WHERE id = ? AND state = 'pending'").get(proposal) as { task: string } | undefined;
    return p && teamTask(this.db, p.task) ? p.task : null;
  }

  /**
   * Why the owner's confirmation of a proposal isn't applied though nothing else stands in its way, or null. What
   * changed up to now is assessed first, as for a completion by the rule (`looked`, null where the rules don't hold),
   * whatever the rule says of the proposal. `shown` names what they were shown: with anything else there by now, they
   * decide again. One that names nothing is never applied (`not-shown`), nor one from a place that only said that
   * something was found (`team-findings`). So it is for as long as the task is a run's, also once that run has ended or
   * Team is off. For a task of no run nothing is asked, whatever is sent. While a turn may still change files, or is
   * being measured, none is applied (`changes-unread`, with what it `waits` for): after as long as a review may stay
   * open that is a finding itself, and the owner decides with it. A log that can't be read, or a folder that can't be
   * looked at, is one at once: the owner is there, and waiting tells nobody more.
   */
  unseen(
    p: Pick<ProposalRow, "id" | "claim" | "task" | "at">,
    shown: unknown,
    looked: Looked | null,
    at: number,
  ): { reason: "not-shown" | "changed-since-shown" | "team-findings" | "changes-unread"; waits?: string } | null {
    const t = looked && teamTask(this.db, p.task);
    let waits: string | null = null;
    if (t) {
      const found = this.examine(p, t, looked, at, true);
      waits = this.waitedLong(p, t, at) ? null : (openIn(found.waits)?.wait ?? null);
      if (!waits) this.unassessed(t, found.waits, at);
    }
    const now = this.shown(p);
    if (now === null) return null;
    if (shown === undefined || shown === null) return { reason: "not-shown" };
    if (shown !== now) return { reason: shown === this.shown(p, "board") ? "team-findings" : "changed-since-shown" };
    return waits ? { reason: "changes-unread", waits } : null;
  }

  /**
   * The owner clears one reason of a task's mark, as the page showed it: `mark` names it, and one that has changed
   * since is refused, so nothing is accepted unseen. What was found for that reason is accepted with it, as it was
   * shown: the same finding never marks the task again, and a later turn's does, or more files found for the same one.
   * Every other reason stays, with what was found for it. So a completion the plan or the owner reserved ends being
   * theirs only by their own confirmation, or by this act naming that reason. A completed task listed for a late change
   * is listed no more once that is the reason. Only the owner clears a mark.
   */
  clearMark(task: unknown, mark: unknown, reason: unknown, at: number): { task: string } {
    const row =
      typeof task === "string"
        ? (this.db
            .prepare("SELECT rt.task, rt.run, rt.needs_owner, r.project FROM team_run_tasks rt JOIN team_runs r ON r.id = rt.run WHERE rt.task = ?")
            .get(task) as { task: string; run: string; needs_owner: string; project: string } | undefined)
        : undefined;
    if (!row) throw new ClaimError("unknown", "That task isn't part of a run.");
    if (this.host.settings(row.project).team === "off")
      throw new ClaimError("team-off", "Team is off in this project, so nothing completes its tasks but you. Turn it on to clear what a run marked.");
    if (this.host.task(row.task)?.project !== row.project)
      throw new ClaimError("task-moved", "This task is in another project now, where its run says nothing. Move it back first.");
    const cleared = CLEARABLE_REASONS.find((r) => r === reason);
    if (!cleared) throw new ClaimError("invalid", `Name the one reason to clear: ${CLEARABLE_REASONS.join(", ")}.`);
    const reasons = reasonsOf(row.needs_owner);
    const w = this.work(row);
    if (mark !== this.markId(row, reasons) || !reasons.includes(cleared))
      throw new ClaimError("mark-changed", "What this task needs you for changed since the page showed it. Look again.");
    this.db.prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify(reasons.filter((r) => r !== cleared)), row.task);
    const found = parsed<Finding[]>(w.found, []);
    const accepted = new Set([...parsed<string[]>(w.accepted, []), ...found.filter((f) => f.reason === cleared).map(acceptedAs)]);
    // What the plan leaves to the owner is no finding: that they gave it to the review is kept by its own name.
    if (cleared === "plan") accepted.add("plan");
    // With the files each late turn was shown with. One whose files weren't known is decided once they are (lateChanges).
    if (cleared === "late-change") for (const l of this.lateOf(w) ?? []) if (l.files?.length) accepted.add(lateAs(l));
    this.keep(
      {
        ...w,
        found: JSON.stringify(found.filter((f) => f.reason !== cleared)),
        accepted: JSON.stringify([...accepted]),
        ...(cleared === "late-change" && w.listed === "late-change" && { listed: null, listed_at: null }),
      },
      at,
    );
    this.host.event(
      OWNER,
      { action: "team-mark-clear", outcome: "cleared", reason: cleared, task: row.task, revision: this.host.task(row.task)?.revision ?? null },
      at,
    );
    return { task: row.task };
  }

  /** Marks a task for something new that needs the owner. The event names the mark from here on (markId), also where the reason was there already. */
  private mark(t: Pick<TeamTask, "task" | "needsOwner">, reason: NeedsOwnerReason, at: number) {
    if (!t.needsOwner.includes(reason)) {
      t.needsOwner.push(reason);
      this.db
        .prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?")
        .run(JSON.stringify(NEEDS_OWNER_REASONS.filter((r) => t.needsOwner.includes(r))), t.task);
    }
    this.host.event(ENGINE, { action: "team-mark", outcome: reason, task: t.task, revision: this.host.task(t.task)?.revision ?? null }, at);
  }

  /** Takes reasons off a task's mark as part of what answers them: an owner's act (naming another worker, offering again), or the claim of the session it couldn't be offered to. */
  private unmark(t: TeamTask, reasons: readonly NeedsOwnerReason[], at: number, by: Actor = OWNER) {
    const left = t.needsOwner.filter((r) => !reasons.includes(r));
    if (left.length === t.needsOwner.length) return;
    t.needsOwner = left;
    this.db.prepare("UPDATE team_run_tasks SET needs_owner = ? WHERE task = ?").run(JSON.stringify(left), t.task);
    this.host.event(
      by,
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

  /**
   * The owner approved a task as it now stands. While its revision waited nothing was raised about it, so everything
   * that stands on it by now is raised: what its sessions have to do, a claim reported blocked, and that it was done
   * meanwhile. Its offer is `advance`'s. A cause that was raised before is the same cause.
   */
  approvedAsItStands(task: string, at: number): void {
    const t = teamTask(this.db, task);
    if (!t) return;
    this.follow(t);
    const finished = finishedAs(this.db, task);
    if (finished) this.tell(t, "task-done", finished, at);
    if (!this.activeClaim(task)) return;
    this.ask(t.run, task, at);
    this.tellBlocker(t, at);
  }

  /** A completion proposal was just made on a task: it is ready for the reviewer its plan names. */
  proposed(task: string, at: number): void {
    const t = teamTask(this.db, task);
    if (!t) return;
    this.follow(t);
    this.ask(t.run, task, at);
  }

  /**
   * A holder just reported that it waits on something that finishes by itself (src/team-waits.ts): it is asked for
   * the task when that time has come, and not before.
   */
  waitsInBackground(task: string, at: number): void {
    const t = teamTask(this.db, task);
    if (!t) return;
    this.follow(t);
    this.ask(t.run, task, at);
  }

  /** A holder just reported its claim blocked: a cause for the run's leader, unless it has heard of that or it is the owner's. */
  blocked(task: string, at: number): void {
    const t = teamTask(this.db, task);
    if (!t) return;
    this.follow(t);
    this.tellBlocker(t, at);
  }

  /**
   * A verdict was just recorded. Only one that counts under the project's trust setting has any consequence here.
   * A change request leaves the claim with its worker, who is a cause's recipient; the second in a row on one claim,
   * with no counting approval between, marks the task `disagreement` in this transaction and raises nothing more. That
   * holds for a verdict on a revision the owner hasn't approved yet too: what the reviewer said of the claim is a fact
   * about it, and it isn't lost when the owner approves the task as it stands.
   * Returns whether it was an approval an attempt to complete could stand on, which is when the caller schedules one.
   */
  verdictGiven(review: string, at: number): boolean {
    const v = this.db.prepare("SELECT * FROM work_reviews WHERE id = ?").get(review) as ReviewRow | undefined;
    if (!v || v.verdict_seq === null) return false;
    const t = teamTask(this.db, v.task);
    if (!t) return false;
    const settings = this.host.settings(t.project);
    if (!this.host.reviews.countsByRule(v, settings)) return false;
    const current = t.approved && Number(v.revision) === t.revision;
    if (v.state === "approved") return current;
    this.roundGiven(t, v, settings, at);
    this.record(t, this.disagreements(t.task, settings), at);
    if (!current) return false;
    this.ask(t.run, t.task, at);
    return false;
  }

  /**
   * A claim's review rounds that stand now, oldest first (src/team-review-rounds.ts): its counting change requests
   * since the last counting approval and since the task's reviewer was last named, each with its proposal.
   */
  private rounds(t: Pick<TeamTask, "task" | "cutoff">, claim: string, settings: ProjectWorkSettings) {
    let verdicts: ReviewRow[] = [];
    for (const r of this.counting(t.task, settings)) {
      if (r.claim !== claim || (t.cutoff !== null && (this.host.reviews.verdictEvent(r.id) ?? 0) <= t.cutoff)) continue;
      verdicts = r.state === "approved" ? [] : [...verdicts, r];
    }
    const proposal = this.db.prepare("SELECT report, evidence FROM work_proposals WHERE id = ?");
    return verdicts.map((r) => roundOf(r, proposal.get(r.proposal) as { report: string | null; evidence: string } | undefined));
  }

  /**
   * A change request is the leader's to manage where the owner's policy for the run says so and stands right now, in
   * the verdict's own transaction: not withdrawn, in its time, with steps left, the run running and nothing paused.
   * That is decided here, once, and kept by the verdict's id with whether the round made measurable progress
   * (team_review_rounds). A verdict that gets no row is the owner's to answer by the rule there always was, and stays
   * so whatever the policy says later. One that makes it the owner's number of rounds in a row without progress holds
   * the task for the leader: nobody is asked for another round of the same (src/team-owes.ts), and the leader is told
   * as of any task nobody goes on with.
   */
  private roundGiven(t: TeamTask, v: ReviewRow, settings: ProjectWorkSettings, given: number) {
    // The moment of this decision, read now: the verdict's own time was taken before its transaction began, and a
    // policy that ran out while the verdict was being written allows nothing. Never earlier than the verdict.
    const at = Math.max(given, this.host.clock());
    const allowed = this.host.leaderRounds?.(t.run, at);
    if (!allowed?.standing || leadersRound(this.db, v.id)) return;
    const rounds = this.rounds(t, v.claim, settings);
    if (rounds.at(-1)?.review !== v.id) return;
    const progress = progressOf(rounds).at(-1) === true;
    this.db
      .prepare("INSERT INTO team_review_rounds(review, run, task, claim, policy, rounds, progress, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(v.id, t.run, t.task, v.claim, allowed.revision, allowed.rounds, progress ? 1 : 0, at);
    const dealt = lastHeldReview(this.db, v.claim);
    const from = dealt === null ? 0 : rounds.findIndex((r) => r.review === dealt) + 1;
    if (withoutProgress(rounds, from) < allowed.rounds) return;
    const held = Number(this.held(t.task, "no-progress", at).slice("held:".length));
    this.db
      .prepare("INSERT INTO team_review_holds(id, run, task, claim, review, rounds, policy, held, at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'held')")
      .run(randomUUID(), t.run, t.task, v.claim, v.id, allowed.rounds, allowed.revision, held, at);
    this.tell(t, "task-stalled", `held:${held}`, at);
  }

  /** What a run's policy says of review rounds its leader manages now, as it actually stands, or null. */
  private leaderRounds(run: string): LeaderRounds {
    return this.host.leaderRounds?.(run, this.host.clock()) ?? null;
  }

  /** Whether a task is held after review rounds without progress: no review of it is taken until that has ended. */
  heldWithoutProgress(task: string): boolean {
    return this.host.automatic && standingHold(this.db, task) !== null;
  }

  /**
   * A step out of a hold was recorded (src/team-review-rounds.ts calls this in its transaction). `dismissed`: an
   * arbiter dismissed every blocking finding of the verdict the task was held by, so that verdict and those before it
   * decide nothing any more: the task's review cutoff moves past them, as when a reviewer is named, and nobody
   * approved anything. `escalated`: the leader handed the hold to the owner, which marks the task. Whoever has the
   * next step is asked for it.
   */
  roundsStepped(task: string, step: "resumed" | "asked" | "ruled" | "dismissed" | "escalated", by: Actor, at: number): void {
    const t = teamTask(this.db, task);
    if (!t) return;
    this.host.event(by, { action: "team-rounds", outcome: step, task, revision: this.host.task(task)?.revision ?? null }, at);
    if (step === "dismissed") {
      const { seq } = this.db.prepare("SELECT max(seq) AS seq FROM work_events WHERE task = ? AND action = 'team-rounds'").get(task) as { seq: number };
      this.db.prepare("UPDATE team_run_tasks SET review_cutoff = ? WHERE task = ?").run(Number(seq), task);
    }
    if (step === "escalated") this.record(t, this.disagreements(task, this.host.settings(t.project)), at);
    this.ask(t.run, t.task, at);
  }

  /**
   * Every verdict on a task that counts for the run's rule: under the project's trust setting now and when it was
   * given. In the order the ledger recorded them.
   */
  private counting(task: string, settings: ProjectWorkSettings): ReviewRow[] {
    return (this.db.prepare("SELECT * FROM work_reviews WHERE task = ? AND verdict_seq IS NOT NULL").all(task) as unknown as ReviewRow[])
      .filter((r) => this.host.reviews.countsByRule(r, settings))
      .map((r) => ({ r, seq: this.host.reviews.verdictEvent(r.id) ?? 0 }))
      .sort((a, b) => a.seq - b.seq)
      .map(({ r }) => r);
  }

  /** The task's counting verdicts, as they were given and in that order, for what the report counts of them. */
  verdicts(task: string): Array<{ id: string; review: string | null }> {
    const project = this.host.task(task)?.project;
    return project ? this.counting(task, this.host.settings(project)).map(({ id, review }) => ({ id, review })) : [];
  }

  /**
   * Every time two counting verdicts in a row on one claim of the task each requested changes, over all the proposals
   * the claim made and at whatever revision each was given, in the order the ledger recorded them. Worked out from the
   * verdicts themselves whenever the task is decided, so nothing depends on a mark having been written at the time.
   * Each is named by its second verdict: the owner answers that one, and the next is another.
   */
  private disagreements(task: string, settings: ProjectWorkSettings): Finding[] {
    const last = new Map<string, ReviewRow>();
    const found = (r: Pick<ReviewRow, "id" | "session">): Finding => ({
      key: `disagreement:${r.id}`,
      reason: "disagreement",
      why: "changes-twice",
      session: r.session,
      files: [],
    });
    // A verdict an arbiter dismissed whole is no first of two: the next change request on its claim begins again.
    const dismissed = dismissedWhole(this.db, task);
    const twice = this.counting(task, settings).flatMap((r) => {
      const before = last.get(r.claim);
      if (dismissed.has(r.id)) last.delete(r.claim);
      else last.set(r.claim, r);
      // The second was the leader's to manage only where that was decided when it was given, under the policy as it
      // stood right then, and kept by its id (roundGiven). Nothing is worked out here: without that record it is the
      // owner's, as it always was.
      return r.state !== "approved" && before && before.state !== "approved" && !leadersRound(this.db, r.id) ? [found(r)] : [];
    });
    // A hold only the owner can end: its leader handed it over, or what let the leader manage it has ended since.
    // A pause ends nothing: the hold is its leader's again when the run goes on.
    const hold = standingHold(this.db, task);
    if (!hold || twice.some((f) => f.key === `disagreement:${hold.review}`)) return twice;
    if (hold.state !== "escalated" && this.leaderRounds(hold.run) !== null) return twice;
    const by = this.db.prepare("SELECT id, session FROM work_reviews WHERE id = ?").get(hold.review) as Pick<ReviewRow, "id" | "session"> | undefined;
    return by ? [...twice, found(by)] : twice;
  }

  /** Workbench only. After a stop the board can report another disagreement on the same
   * claim. Match its newest reviewed proposal to the exact verdict the owner cleared.
   * Use ledger order as in WorkReviews.disagreement, independent of display history limits. */
  clearedDisagreement(t: Pick<TeamTask, "task" | "run">, claim: string): boolean {
    const accepted = parsed<string[]>(this.work(t).accepted, []);
    if (!accepted.some((key) => key.startsWith("disagreement:"))) return false;
    const last = this.db
      .prepare(
        `SELECT v.id FROM work_proposals p JOIN work_reviews v ON v.proposal = p.id
         WHERE p.claim = ? AND v.verdict_seq IS NOT NULL ORDER BY p.rowid DESC, v.verdict_seq DESC LIMIT 1`,
      )
      .get(claim) as { id: string } | undefined;
    return !!last && accepted.includes(`disagreement:${last.id}`);
  }

  /** The owner decided a plan (TeamPlans tells this in its transaction): a cause for the leader. What follows from it is `advance`'s. */
  planDecided(decision: { run: string; plan: string; at: number }): void {
    this.host.causes?.arise({ reason: "plan-decided", subject: decision.plan, task: null }, null, decision.run, { now: decision.at });
    this.advance(decision.at);
  }

  /** One of a run's tasks was just confirmed done, by the owner or the rule: a cause for the leader, and what waited for it may be Ready. */
  finished(task: string, revision: number, at: number): void {
    const t = teamTask(this.db, task);
    if (t) this.tell(t, "task-done", `${task}:${revision}`, at);
  }

  // ---- completion by the project's rule ----

  /** The folders the deciding step looks at for a task: those its sessions worked in, but for what an earlier look closed. */
  private foldersOf(task: string): string[] {
    return (
      this.db
        .prepare("SELECT DISTINCT f.folder FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold WHERE h.task = ? AND f.closed = 0 ORDER BY f.folder")
        .all(task) as Array<{ folder: string }>
    ).map((r) => r.folder);
  }

  /** The folders a claim or an offer's session was seen in while it lasted. */
  private workedIn(hold: string): string[] {
    const rows = this.db.prepare("SELECT folder FROM team_hold_folders WHERE hold = ? ORDER BY folder").all(hold) as Array<{ folder: string }>;
    return rows.map((r) => r.folder);
  }

  /** Where the folders a claim or an offer's session worked in are, by their paths from the repository's root. */
  private placesOf(hold: string, { places }: FoldersLooked): string[] {
    const found = this.workedIn(hold).map((folder) => places?.get(folder) ?? "");
    return found.length ? [...new Set(found)] : [""];
  }

  /** When a done task became done, by its own history: an edit since that left it done isn't its completion. */
  private doneAt(task: TaskRecord): number {
    const first = this.db
      .prepare(
        `SELECT at FROM work_task_history WHERE task = ?1 AND revision > (
           SELECT coalesce(max(revision), 0) FROM work_task_history WHERE task = ?1 AND json_extract(body, '$.status') <> 'done')
          ORDER BY revision LIMIT 1`,
      )
      .get(task.id) as { at: number } | undefined;
    return Number(first?.at ?? task.updatedAt);
  }

  /** Whether an attempt could complete a task as its mark and its review stand: the owner isn't asked already, and a counting verdict approves. */
  completable(task: string): boolean {
    const t = teamTask(this.db, task);
    const p = this.pendingProposal(task);
    return !!t && !!p && !t.needsOwner.length && this.host.reviews.deciding(p, this.host.settings(t.project))?.state === "approved";
  }

  /** The sessions a task's change assessment covers: every one that ever held a claim on it. */
  covered(task: string): string[] {
    return (this.db.prepare("SELECT DISTINCT session FROM team_holds WHERE task = ? ORDER BY session").all(task) as Array<{ session: string }>).map(
      (r) => r.session,
    );
  }

  /**
   * The pending proposals of run tasks: what an attempt completes where the rule can, and what it finds for the owner
   * in every case. Also with no approving review, or at a revision the owner hasn't approved for the run: they may
   * confirm it all the same.
   */
  attemptable(): Array<{ proposal: string; task: string }> {
    if (!this.active()) return [];
    return teamTasks(this.db).flatMap((t) => {
      const p = this.pendingProposal(t.task);
      return p ? [{ proposal: p.id, task: t.task }] : [];
    });
  }

  /**
   * Whether a turn of a session whose task has a proposal began, ended or had its files measured since this was
   * last asked. Not whether a log grew: a session at work writes its log all the time, and only these change what an
   * attempt would find.
   */
  turnsMoved(): boolean {
    const sessions = [...new Set(this.attemptable().flatMap((a) => this.covered(a.task)))];
    const now = sessions.length
      ? JSON.stringify(
          this.db
            .prepare(
              `SELECT t.session, max(t.id), sum(t.ended IS NULL), sum(t.changes = 'pending'), sum(k.state = 'under-way')
                 FROM turn_records t LEFT JOIN team_turn_checks k ON k.turn = t.id
                WHERE t.session IN (SELECT value FROM json_each(?)) GROUP BY t.session ORDER BY t.session`,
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
   * 4. its completion report marks every criterion met with evidence and has no failed acceptance check;
   * 5. every check the owner's confirmation makes under owner-after-review holds, over the counting verdicts
   *    recorded after the task's review cutoff and, where it names a reviewer, that reviewer's alone;
   * 6. the task isn't marked as needing the owner;
   * 7. the change assessment is complete, current, and found nothing that needs the owner.
   *
   * `looked` is what this step's own look at the logs answered, just before this transaction and with nothing run
   * between: a session's turn history is current only when it is in that answer. So are the folders it looked at: what
   * changed in one of them up to now is noted. No earlier reading and no time is ever asked. With all seven it confirms the proposal with the project's rule as the decider. Something that needs
   * the owner, or that can't be shown not to, marks the task instead: 7 is asked first, of every proposal, so what the
   * owner is shown never depends on whether the rule could complete the task.
   */
  complete(proposalId: string, looked: Looked, at: number): Attempt {
    const attempt = this.decide(proposalId, looked, at);
    const p = this.db.prepare("SELECT * FROM work_proposals WHERE id = ?").get(proposalId) as ProposalRow | undefined;
    const t = p && teamTask(this.db, p.task);
    if (!p || !t) return attempt;
    // Whatever it waits for, the owner is shown the task once that takes as long as a review may stay open.
    const approved = this.host.reviews.deciding(p, this.host.settings(t.project))?.state === "approved";
    if (attempt.state !== "waiting" || !approved) this.waiting.delete(p.task);
    else this.waiting.set(p.task, { why: attempt.why, late: this.waitedLong(p, t, at) });
    return attempt;
  }

  /** Whether a proposal has waited as long as a review may stay open: since the verdict its completion stands on, or with none that counts since it was made. */
  private waitedLong(p: Pick<ProposalRow, "id" | "task" | "at">, t: TeamTask, at: number): boolean {
    const settings = this.host.settings(t.project);
    return at - Number(this.host.reviews.deciding(p, settings)?.verdict_at ?? p.at) >= settings.limits.reviewLapsesAfterMs;
  }

  /**
   * Assesses what changed (assess), and marks the task for all of it that needs the owner. That no turn of the
   * proposal's own claim is recorded is said only once something is `decided` by it: its worker may still be in the
   * turn that proposed it, and the record comes with its log.
   */
  private examine(p: Pick<ProposalRow, "id" | "claim">, t: TeamTask, looked: Looked, at: number, decided: boolean) {
    const found = this.assess(t.task, looked, at);
    const waits = new Map(found.waits);
    // Where the folders weren't to be looked at this time, what the last look at them came to stands.
    if (looked.rested && !this.folderUnread(p.id)) waits.delete("folder");
    if (waits.size) this.unsettled.set(p.id, waits);
    else this.unsettled.delete(p.id);
    const findings = decided ? found.findings : found.findings.filter((f) => f.why !== "no-turns" || !f.key.startsWith(`claim:${p.claim}`));
    this.record(t, [...this.disagreements(t.task, this.host.settings(t.project)), ...findings], at);
    return found;
  }

  /** What an assessment waited for, and no longer does, is a finding itself: nobody can say what changed there. */
  private unassessed(t: TeamTask, waits: Waits, at: number) {
    const why = (wait: string) => (wait === "history" ? "log-unread" : wait === "folder" ? "folder-unread" : "not-measured");
    this.record(
      t,
      [...waits].map(([wait, session]) => ({ key: wait, reason: "unassessed", why: why(wait), session, files: [] })),
      at,
    );
  }

  private decide(proposalId: string, looked: Looked, at: number): Attempt {
    const p = this.db.prepare("SELECT * FROM work_proposals WHERE id = ?").get(proposalId) as ProposalRow | undefined;
    if (p?.state !== "pending") return { state: "none" };
    const t = teamTask(this.db, p.task);
    const task = this.host.task(p.task);
    const claim = this.db.prepare("SELECT * FROM work_claims WHERE id = ?").get(p.claim) as ClaimRow | undefined;
    if (!t || !task || claim?.state !== "active") return { state: "none" };
    // Read from the plan itself, so the owner's own word there doesn't rest on the mark made from it.
    if (!t.needsOwner.includes("plan") && this.planLeaves(t) && !parsed<string[]>(this.work(t).accepted, []).includes("plan")) this.mark(t, "plan", at);
    // Before anything the rule asks, and before the mark is looked at: the owner sees all there is, whoever completes it.
    const settings = this.host.settings(t.project);
    const found = this.examine(p, t, looked, at, this.host.reviews.deciding(p, settings)?.state === "approved");
    if (!t.approved || Number(p.revision) !== t.revision) return { state: "none" };
    if (task.dependencies.some((d) => this.host.task(d)?.status !== "done")) return { state: "waiting", why: "dependency-not-done" };
    const never = this.ruleCannot(p, task, settings);
    if (never) return { state: "owner", why: never };
    const needs = this.host.reviews.ruleNeeds(p, settings);
    if (needs) return { state: "waiting", why: needs };
    if (!this.host.covers(p.task)) return { state: "waiting", why: "scope-unavailable" };
    if (t.needsOwner.length) return { state: "owner", why: t.needsOwner[0] };
    if (found.wait) {
      // A log that can't be read to its end, or a folder that can't be looked at: the proposal waits as long as a review
      // may stay open, then it is the owner's. From the verdict the completion stands on: one that doesn't count moves
      // nothing.
      if ((found.wait === "history" || found.wait === "folder") && this.waitedLong(p, t, at)) {
        this.unassessed(t, new Map([[found.wait, found.waits.get(found.wait) ?? null]]), at);
        return { state: "owner", why: "unassessed" };
      }
      return { state: "waiting", why: found.wait };
    }
    const evidence = evidenceWith(task, p.evidence);
    const w = this.work(t);
    // A task the rule completed before, that the owner reopened: this assessment covers every claim there has been, so
    // it replaces what the earlier completion assessed.
    const strays = this.count("SELECT coalesce(max(id), 0) AS n FROM team_task_strays");
    const beside = found.turns.flatMap((turn) => judgedBeside(this.db, turn, this.knows()));
    const completed: Completed = { at, proposal: p.id, holds: found.holds, turns: found.turns, strays, beside };
    this.keep({ ...w, listed: null, listed_at: null, last: "completed", completed: JSON.stringify(completed), late: null }, at);
    // Its folders are looked at once more now (unlooked): what changed since this step's own look is a late change.
    this.host.confirm(p.id, evidence, TEAM_RULE, "team-rule", at);
    return { state: "completed", task: t.task };
  }

  /**
   * Why the rule can never complete this proposal as things stand, or null: nothing any agent does to it, and no
   * waiting, changes that. It is the owner's to confirm or decline, or the worker's to replace with another.
   */
  private ruleCannot(p: ProposalRow, task: TaskRecord, settings: ProjectWorkSettings): string | null {
    if (!storedCompletionReport(p.report)) return "needs-report";
    const issue = this.reportIssue(p, task);
    if (issue) return issue;
    const needs = this.host.reviews.ruleNeeds(p, settings);
    if (needs && needs !== "needs-approving-review" && needs !== "separation-unknown") return needs;
    return evidenceWith(task, p.evidence).length > TASK_LIMITS.evidence ? "evidence-full" : null;
  }

  /**
   * Why a stored report cannot support automatic completion. It is held to
   * every rule a report is held to when it is sent, against this proposal and these criteria, and isn't taken at its
   * word: one written for another revision, or that points to evidence the proposal doesn't have, says nothing.
   */
  private reportIssue(p: ProposalRow, task: TaskRecord): string | null {
    try {
      const { schema: _schema, ...said } = JSON.parse(p.report ?? "null") as Record<string, unknown>;
      const report = completionReport(said, { revision: Number(p.revision), evidence: JSON.parse(p.evidence) as TaskEvidence[] }, task.acceptance);
      if (!report.criteria.every((c) => c.status === "met" && c.evidence.length > 0)) return "criterion-not-met";
      // This decision belongs to the current proposal. A replacement goes through review again.
      return failedAcceptance(report) ? "verification-failed" : null;
    } catch {
      return "criterion-not-met";
    }
  }

  /**
   * Whether the run's approved plan leaves the task's completion to the owner. A plan that can't be read, that isn't
   * there or that doesn't name the task leaves it to them too.
   */
  private planLeaves(t: TeamTask): boolean {
    const row = this.db
      .prepare("SELECT p.proposal, p.tasks, rt.key FROM team_run_tasks rt JOIN team_plans p ON p.run = rt.run AND p.state = 'approved' WHERE rt.task = ?")
      .get(t.task) as { proposal: string; tasks: string; key: string } | undefined;
    // A task the plan didn't make is the plan's all the same where the owner adopted it into the run by an act of
    // their own (docs/team-adoption.md): the run's history, which is only added to, says so.
    if (!row || parsed<Record<string, unknown>>(row.tasks, {})[row.key] !== t.task)
      return !this.db
        .prepare("SELECT 1 FROM team_run_events WHERE run = ? AND action = 'adopt-task' AND actor = 'owner' AND json_extract(detail, '$.task') = ?")
        .get(t.run, t.task);
    const list = parsed<Partial<PlanProposal>>(row.proposal, {}).tasks;
    const planned = Array.isArray(list) ? list.find((p) => p?.key === row.key) : undefined;
    return !planned || planned.ownerOnly !== undefined;
  }

  /** Adds what was found, but what the owner has accepted already, and marks the task for it. */
  private record(t: Pick<TeamTask, "task" | "run" | "needsOwner">, findings: readonly Finding[], at: number) {
    const w = this.work(t);
    // What was said to be one session's change isn't any more once another is known to have been at work beside it.
    const keys = new Set(findings.map((f) => f.key));
    const known = parsed<Finding[]>(w.found, []).filter((k) => keys.has(k.key) || !keys.has(`${k.key.replace(/:around$/, "")}:beside`));
    const accepted = new Set(parsed<string[]>(w.accepted, []).filter((k) => !WAITS.has(k)));
    // Only what the owner accepted is passed over. One noted before whose reason isn't in the mark is marked again.
    const open = findings.filter((f) => !accepted.has(acceptedAs(f)));
    // One that counts how much there is so far says so after a bar, and more of it takes its place.
    const sameAs = (a: Finding) => (b: Finding) => a.key.split("|")[0] === b.key.split("|")[0];
    const fresh = open.filter((f) => !known.some(sameAs(f)));
    const now = [...known.map((k) => open.find(sameAs(k)) ?? k), ...fresh];
    if (JSON.stringify(now) !== w.found) this.keep({ ...w, found: JSON.stringify(now) }, at);
    // Whatever is new in what the page shows gives the mark another name, so nothing is cleared that wasn't seen.
    const shown = new Set(known.map((k) => JSON.stringify(k)));
    for (const f of open) if (!shown.has(JSON.stringify(f)) || !t.needsOwner.includes(f.reason)) this.mark(t, f.reason, at);
  }

  /** What changed in a task's folders that no turn accounts for, noted after `after`. Null files: that couldn't be told. */
  private strays(task: string, after = 0): Array<{ key: string; session: string | null; files: TeamFinding["files"] | null }> {
    const rows = this.db
      .prepare("SELECT id, session, files FROM team_task_strays WHERE task = ? AND kind = 'folder' AND id > ? ORDER BY id")
      .all(task, after) as Array<{ id: number; session: string | null; files: string | null }>;
    return rows.map((s) => {
      const files = parsed<TeamFinding["files"] | null>(s.files, null);
      return { key: `stray:${s.id}`, session: s.session, files: Array.isArray(files) ? files : null };
    });
  }

  /** The turns of one claim or offer, in the order they were recorded. */
  private turnsOf(hold: string) {
    return this.db
      .prepare(
        `SELECT t.id, t.started_at AS startedAt, t.ended_at AS endedAt, t.ended, t.changes, t.changes_id AS changesId
           FROM team_hold_turns v JOIN turn_records t ON t.id = v.turn WHERE v.hold = ? ORDER BY t.id`,
      )
      .all(hold) as unknown as Array<{
      id: number;
      startedAt: number;
      endedAt: number | null;
      ended: string | null;
      changes: string;
      changesId: number | null;
    }>;
  }

  /**
   * The change assessment of a task: every claim there has been on it and every offer of it to a session, taken or not,
   * and for each every turn of its session that is its own by its times or by the order it was recorded in (turnsOf).
   * So a session that was offered the task, changed something and never took it counts too. A session's history is
   * current only if this step's own look found its log read to its end (`looked`).
   *
   * And the folders those sessions worked in, whoever worked there: what changed in one while the task was offered or
   * held that always needs the owner, and that no assessed turn accounts for, up to this step's own look.
   *
   * `wait`: something isn't there yet (a log not read to its end, a folder not looked at, a turn still open, a
   * measurement under way); `waits` has all of those, each with the first session it is of. `findings`: what needs the owner, each with its session where one turn alone covers it.
   * `unassessed`: a turn's changes weren't or can't be measured in full, also from the last look at its folder before
   * it to its beginning (src/team-baselines.ts), a record of that time was removed since, the clock went back during
   * it, it has no recorded turn at all though its session's log is read through, or that log shows work outside its
   * recorded turns.
   * `sensitive-change`: a turn changed a file the owner always decides (src/team-sensitive.ts), or deleted one. Each turn's measured changes are final, so a finding is named by its turn.
   */
  private assess(
    task: string,
    looked: Looked,
    at: number,
  ): { wait: string | null; waits: Waits; findings: Finding[]; holds: Completed["holds"]; turns: number[] } {
    const holds = this.db.prepare("SELECT * FROM team_holds WHERE task = ? ORDER BY began, hold").all(task) as unknown as Hold[];
    const waits = new Map<string, string | null>();
    const waitFor = (what: string, who: string | null) => void (waits.has(what) || waits.set(what, who));
    const findings = new Map<string, Finding>();
    const turns = new Set<number>();
    const windows: Completed["holds"] = [];
    const find = (
      key: string,
      reason: Finding["reason"],
      why: Finding["why"],
      session: string | null,
      files: Finding["files"] = [],
      also: Pick<Finding, "around" | "more"> = {},
    ) => {
      if (!findings.has(key)) findings.set(key, { key, reason, why, session, files, ...also });
    };
    for (const folder of this.foldersOf(task)) {
      if (looked.folders.never.has(folder)) find(`folder:${folder}`, "unassessed", "folder-unread", null);
      else if (!looked.folders.seen.has(folder)) waitFor("folder", null);
    }
    // While it was in another project nothing about it was written, so nobody can say what happened to it then. Read
    // from its own history, and once for each time it was away.
    const away = this.db
      .prepare(
        `SELECT max(h.revision) AS revision FROM work_task_history h JOIN team_run_tasks rt ON rt.task = h.task JOIN team_runs r ON r.id = rt.run
          WHERE h.task = ? AND json_extract(h.body, '$.project') IS NOT r.project`,
      )
      .get(task) as { revision: number | null };
    if (away.revision !== null) find(`moved:${away.revision}`, "unassessed", "task-moved", null);
    for (const s of this.strays(task)) {
      if (s.files) find(s.key, "sensitive-change", "files", s.session, s.files);
      else find(s.key, "unassessed", "folder-gap", null);
    }
    for (const c of holds) {
      windows.push({ session: c.session, from: Number(c.began), to: Number(c.ended ?? at) });
      const current = looked.read.has(c.session);
      if (!current) waitFor("history", c.session);
      const gaps = (this.db.prepare("SELECT turn FROM team_hold_gaps WHERE hold = ?").all(c.hold) as Array<{ turn: number }>).map((g) => Number(g.turn));
      // Named with how many there are: one more, after the owner accepted these, is another thing to accept.
      const gone = gaps.filter((turn) => turn > 0).length;
      if (gone) find(`gone:${c.hold}:${gone}`, "unassessed", "records-gone", c.session);
      const back = gaps.length - gone;
      if (back) find(`clock:${c.hold}:${back}`, "unassessed", "clock-set-back", c.session);
      const during = this.turnsOf(c.hold);
      // No turn recorded for the time a session held the task: once its log is read through, that is a holder the
      // engine can say nothing about. A session that was only offered it needs none.
      if (!during.length && current && c.kind === "claim") find(`claim:${c.hold}`, "unassessed", "no-turns", c.session);
      for (const turn of during) {
        if (turn.ended === null) {
          waitFor("turn-open", c.session);
          continue;
        }
        const check = this.db.prepare("SELECT state FROM team_turn_checks WHERE turn = ?").get(turn.id) as { state: string } | undefined;
        if (turn.changes === "pending" || check?.state === "under-way") {
          waitFor("changes-pending", c.session);
          continue;
        }
        turns.add(turn.id);
        for (const f of this.changesOf({ ...turn, session: c.session }, () => this.placesOf(c.hold, looked.folders)))
          if (!findings.has(f.key)) findings.set(f.key, f);
      }
    }
    // What a session's log shows that no record holds, once for each session: with why its records are missing, where
    // that was found, and otherwise by itself.
    for (const session of new Set(holds.map((h) => h.session))) {
      const untold = this.untold(task, session);
      if (!untold) continue;
      const missing = [...findings.values()].find((f) => f.session === session && NO_RECORDS.has(f.why));
      if (missing) missing.key += `|${untold}`;
      else find(`untold:${session}|${untold}`, "unassessed", "no-record", session);
    }
    // A session a handoff took the task from that changed the task's files after it (src/team-handoffs.ts): nobody
    // holds those changes. None for a task no handoff moved.
    const late = lateWrites(this.db, task);
    for (const w of late.waits) waitFor(w.what, w.session);
    for (const w of late.writes) find(w.key, "unassessed", "shared-folder", w.session, w.files);
    // A log is named before a folder that wasn't looked at: with one unread, no look is the last word anyway.
    const wait = waits.has("folder") && waits.has("history") ? "history" : ([...waits.keys()][0] ?? null);
    return { wait, waits, findings: [...findings.values()], holds: windows, turns: [...turns] };
  }

  /** What is asked of the sessions beside a turn, beside the ledger (src/team-beside.ts). */
  private knows(): BesideKnows {
    const { foldersOf, reaches, causes } = this.host;
    return { foldersOf, reaches, ...(causes?.left && { left: (session) => causes.left!(session, this.host.clock()) }) };
  }

  /** Who else may have changed a file that one of these turns did, and whether the turn's own calls named it: the one answer for all that is said of the turn. */
  private besides(
    turn: { id: number; session: string; startedAt: number; endedAt: number | null },
    when?: BesideWhen,
    judged?: ReadonlyMap<number, boolean>,
  ): Others & { named(f: { path: string; old?: string }): boolean } {
    const { ownCalls } = this.host;
    const others = othersBeside(this.db, turn.id, this.knows(), when, judged);
    const calls = () => {
      const known = this.calls.get(turn.id);
      if (known !== undefined) return known;
      const said = ownCalls?.(turn.session, turn.startedAt, Number(turn.endedAt)) ?? "";
      // Its client may still be writing the last of them.
      if (this.host.clock() - Number(turn.endedAt) > CALLS_FINAL_MS) this.calls.set(turn.id, said);
      if (this.calls.size > CALLS_KEPT) this.calls.delete(this.calls.keys().next().value!);
      return said;
    };
    let said: string | undefined;
    return { ...others, named: (f) => callsName((said ??= calls()), f) };
  }

  /**
   * What an ended turn's two measurements found that needs the owner: its own, and what that can't show, which is what
   * changed before the turn was noticed and the files the snapshots leave out (src/team-baselines.ts). `places`: where
   * it may have run, for a turn whose check doesn't say.
   */
  private changesOf(
    turn: { id: number; session: string; startedAt: number; endedAt: number | null; changesId: number | null },
    places: () => string[],
    when?: BesideWhen,
    judged?: ReadonlyMap<number, boolean>,
  ): Finding[] {
    const found: Finding[] = [];
    const find = (
      key: string,
      reason: Finding["reason"],
      why: Finding["why"],
      session: string | null,
      files: Finding["files"] = [],
      also: Pick<Finding, "around" | "more"> = {},
    ) => {
      if (!found.some((f) => f.key === key)) found.push({ key, reason, why, session, files, ...also });
    };
    const check = this.db.prepare("SELECT state, files, place FROM team_turn_checks WHERE turn = ?").get(turn.id) as
      | { state: string; files: string | null; place: string | null }
      | undefined;
    // A turn nobody could compare with the time before it isn't one that changed nothing.
    const looks = check?.state === "complete" ? parsed<Array<TeamFinding["files"][number] & { early?: string }> | null>(check.files, null) : null;
    if (!check || check.state === "none") find(`baseline:${turn.id}`, "unassessed", "no-baseline", turn.session);
    // One finding for one turn, whichever of its two measurements is missing.
    else if (!Array.isArray(looks)) find(`unmeasured:${turn.id}`, "unassessed", "not-measured", turn.session);
    const measured =
      turn.changesId === null
        ? undefined
        : (this.db
            .prepare("SELECT status, files FROM turn_changes WHERE id = ? AND session = ? AND turn_at = ? AND end_at = ?")
            .get(turn.changesId, turn.session, turn.startedAt, turn.endedAt) as { status: string; files: string } | undefined);
    const all =
      measured &&
      parsed<Array<{ path: string; old?: string; status: string; attributed?: boolean; branch?: boolean; before?: boolean }> | null>(measured.files, null);
    // (A file that left the folder with its branch is as it was: no change of anybody's.)
    const list = Array.isArray(all) ? all.filter((f) => !f.branch) : all;
    const others = this.besides(turn, when, judged);
    // The turn's alone; what changed right before it, and so around it; and what somebody else may have changed.
    const [sensitive, around, anyones] = [0, 1, 2].map(() => new Map<string, TeamFinding["files"][number]>());
    for (const { path, status, concern, early } of Array.isArray(looks) ? looks : [])
      (early === "soon" && !others.may(path) ? around : early || (others.may(path) && !others.named({ path })) ? anyones : sensitive).set(`${status} ${path}`, {
        path,
        status,
        concern,
      });
    const decided = () => {
      for (const name of sensitive.keys()) for (const other of [around, anyones]) other.delete(name);
      if (sensitive.size) find(`sensitive:${turn.id}`, "sensitive-change", "files", turn.session, [...sensitive.values()]);
      if (around.size) find(`sensitive:${turn.id}:around`, "sensitive-change", "files", turn.session, [...around.values()], { around: true });
      if (anyones.size) find(`sensitive:${turn.id}:beside`, "sensitive-change", "files", null, [...anyones.values()]);
      return found;
    };
    if (!measured || !Array.isArray(list)) {
      find(`unmeasured:${turn.id}`, "unassessed", "not-measured", turn.session);
      return decided();
    }
    // Measured in full only by a status that says so: any but these two, known to this engine or not, isn't.
    if (measured.status !== "complete" && measured.status !== "shared") find(`partial:${turn.id}`, "unassessed", "measured-late", turn.session);
    // In a folder another session worked in, only the files this turn's own calls named are its own. The measurement
    // looked for that itself where it knew of the other session, or took one for at work that had left its turn.
    const shared = measured.status === "shared";
    const named = (f: (typeof list)[number]) => (shared ? f.attributed === true : f.attributed !== false && others.named(f));
    const its = new Set(list.filter((f) => (others.folder ? named(f) : shared || f.attributed !== false)));
    const theirs = list.filter((f) => !its.has(f)).map((f) => changedFile(f, check?.place ?? ""));
    if (theirs.length) {
      const plain = theirs.filter((f) => !f.concern);
      const more = Math.max(0, plain.length - ORDINARY_SHOWN);
      const files = [...theirs.filter((f) => f.concern), ...plain.slice(0, ORDINARY_SHOWN)];
      find(`shared:${turn.id}`, "unassessed", "shared-folder", turn.session, files, more ? { more } : {});
    }
    // Its paths are from the folder the turn ran in. Where nothing says which that was, it is each its session worked in.
    // With another session at work elsewhere in the checkout too, only what this turn's own calls named is its own.
    // (One that stood so before the turn began, as far as anybody can tell, isn't shown to be the turn's.)
    for (const f of its)
      for (const file of (typeof check?.place === "string" ? [check.place] : places()).map((place) => changedFile(f, place)))
        if (file.concern)
          ((others.may(file.path) && !named(f)) || (f.before && anyones.has(`${file.status} ${file.path}`)) ? anyones : sensitive).set(
            `${file.status} ${file.path}`,
            file,
          );
    return decided();
  }

  /**
   * What a session's log tells of its time with a task that no turn record holds: turns whose marks the records
   * couldn't take, changes measured for a turn with no record, and work outside every recorded turn. Each counted, so
   * that more of it reads differently; null with none.
   */
  private untold(task: string, session: string): string | null {
    const during = "EXISTS (SELECT 1 FROM team_holds h WHERE h.task = $task AND h.session = $session";
    const n = (sql: string, more: Record<string, number> = {}) =>
      Number((this.db.prepare(sql).get({ $task: task, $session: session, ...more }) as { n: number }).n);
    const marks = n("SELECT count(*) AS n FROM team_task_strays WHERE task = $task AND kind = 'mark' AND session = $session");
    const measured = n(
      `SELECT count(*) AS n FROM turn_changes c WHERE c.session = $session
         AND ${during} AND c.end_at >= h.began AND (h.ended IS NULL OR c.turn_at <= h.ended))
         AND NOT EXISTS (SELECT 1 FROM turn_records r WHERE r.session = c.session AND (r.changes_id = c.id OR r.started_at = c.turn_at))`,
    );
    const work = n(
      `SELECT count(*) AS n FROM events e WHERE e.session = $session
         AND ${during} AND e.at >= h.began AND (h.ended IS NULL OR e.at <= h.ended))
         AND NOT EXISTS (SELECT 1 FROM turn_records r WHERE r.session = e.session AND r.started_at - $edge <= e.at AND (r.ended_at IS NULL OR r.ended_at + $edge >= e.at))`,
      { $edge: TURN_EDGE_MS },
    );
    return marks + measured + work ? `${marks}.${measured}.${work}` : null;
  }

  // ---- housekeeping ----

  /**
   * One housekeeping pass, inside a transaction, after `advance`. Nothing waits unseen: a run's Ready task with no
   * live claim, no pending offer, no place in a named session's queue for room and no entry already listed for the
   * owner is listed as stalled, with the last thing that happened to it, and is a cause for the leader. One that waits
   * only to hear whether its session is there is listed too (`session-unread`), or for a look at that session's folders
   * (`folder-unread`), once that takes ten minutes. And a task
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
      // A task held for its leader after review rounds without progress, once what let the leader manage those has
      // ended: it is the owner's from then on, by the mark two change requests in a row always had.
      if (!t.needsOwner.includes("disagreement") && standingHold(this.db, t.task))
        this.record(t, this.disagreements(t.task, this.host.settings(t.project)), at);
      const w = this.work(t);
      // Whoever leads the run by now, and whatever kept it from the leader when it was reported.
      if (this.activeClaim(t.task)) this.tellBlocker(t, at);
      const lacking = isLack(w.listed);
      // And of what the task was listed for: an edit, or a leader who was the one that stalled, may have kept that back.
      const { listing } = this.db
        .prepare("SELECT max(seq) AS listing FROM work_events WHERE task = ? AND action = 'team-held' AND reason = ?")
        .get(t.task, w.listed) as { listing: number | null };
      if (listing !== null) this.tell(t, "task-stalled", `held:${Number(listing)}`, at);
      if ((w.listed !== null && !lacking) || this.activeClaim(t.task) || this.host.offers.pending(t.task)) continue;
      if (task.dependencies.some((d) => this.host.task(d)?.status !== "done")) continue;
      // Waiting for its named session to have room, or for its first offer, is a place in a queue, not a stall. A
      // task whose scope can't be read can't be offered, so it is one. advance() has the same word on it (place).
      const place = w.phase === "waiting" && t.agent && t.approved ? this.place(t, task) : null;
      if (place === "room") continue;
      if (place === "offer") {
        const since = Math.min(this.asked.get(t.task) ?? at, at);
        this.asked.set(t.task, since);
        const lack = this.lacks.get(t.task) ?? "session-unread";
        // Listed already, and by now for the other of the two: the owner is shown which, and nobody is told again.
        if (lacking && w.listed !== lack) this.keep({ ...w, listed: lack }, at);
        // A folder with more in it than a look may read stays so until somebody changes that: waiting says nothing new.
        const certain = lack === "folder-unread" && this.folderBlock(t.agent)?.code === "too-many-entries";
        if (lacking || (at - since < UNREAD_LISTED_MS && !certain)) continue;
        this.keep({ ...w, listed: lack, listed_at: at }, at);
        this.tell(t, "task-stalled", this.held(t.task, lack, at), at);
        continue;
      }
      if (lacking) continue;
      const last = this.db.prepare("SELECT action, outcome, reason FROM work_events WHERE task = ? ORDER BY seq DESC LIMIT 1").get(t.task) as
        | { action: string; outcome: string; reason: string | null }
        | undefined;
      const said = !t.approved ? "task-edited" : (w.last ?? (last ? [last.action, last.outcome, last.reason].filter(Boolean).join(":") : "created"));
      this.keep({ ...w, listed: "stalled", listed_at: at, last: said }, at);
      this.tell(t, "task-stalled", this.held(t.task, "stalled", at), at);
    }
  }

  /** The tasks the rule completed with a folder that wasn't looked at since: what changed right before that isn't known yet. */
  unlooked(): string[] {
    if (!this.host.automatic) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT w.* FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold JOIN team_watched_tasks x ON x.task = h.task
           JOIN team_task_work w ON w.task = h.task AND w.completed IS NOT NULL WHERE f.closed = 0 ORDER BY w.task`,
      )
      .all() as unknown as WorkRow[];
    return rows.filter((w) => this.ruleStands(w)).map((w) => w.task);
  }

  /**
   * The look after a completion came to this. A folder it saw is done with, and what it noted is a late change. One
   * that is gone by now, or that can't be looked at for as long as a review may stay open, is a late change by itself,
   * unless the owner accepted already that it can't be.
   */
  lookedAfter(task: string, folders: FoldersLooked, at: number): void {
    if (!this.unlooked().includes(task)) {
      this.lateChanges(at);
      return;
    }
    const w = this.db.prepare("SELECT * FROM team_task_work WHERE task = ?").get(task) as unknown as WorkRow;
    const { project } = this.db.prepare("SELECT project FROM team_runs WHERE id = ?").get(w.run) as { project: string };
    const over = at - (parsed<Completed | null>(w.completed, null)?.at ?? 0) >= this.host.settings(project).limits.reviewLapsesAfterMs;
    const accepted = parsed<string[]>(w.accepted, []);
    const missed = this.foldersOf(task).filter((folder) => folders.never.has(folder) || over);
    for (const folder of missed)
      this.db.prepare("UPDATE team_hold_folders SET closed = 1 WHERE folder = ? AND hold IN (SELECT hold FROM team_holds WHERE task = ?)").run(folder, task);
    const unknown = missed.filter((folder) => !accepted.includes(`folder:${folder}`));
    this.lateChanges(
      at,
      unknown.map((folder) => ({ task, key: `late-folder:${folder}`, reason: "late-change", why: "folder-unread", session: null, files: [] })),
    );
  }

  /**
   * What the completion by the rule didn't know of a task, though it happened before: turns of its holders that began
   * before it and were recorded afterwards, another session that is only now known to have been at work beside one of
   * its turns, and what the look at its folders right after it found (`unlooked`), or
   * that this look couldn't be made (`missed`). And what one of those turns changed, where that was measured only after
   * the owner cleared it: they accepted what they were shown, and this wasn't there. Read only while turn records of
   * that age are kept, and only while Team is on in the project and the task is in it. The task stays done, and is
   * listed for the owner.
   */
  private lateChanges(at: number, missed: ReadonlyArray<Finding & { task: string }> = []) {
    const rows = this.db
      .prepare(
        `SELECT w.* FROM team_task_work w JOIN team_runs r ON r.id = w.run
           JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off'
           JOIN work_tasks t ON t.id = w.task AND json_extract(t.body, '$.project') IS r.project
         WHERE w.completed IS NOT NULL AND json_extract(w.completed, '$.at') > ?`,
      )
      .all(at - TURN_CHANGES_KEEP_MS) as unknown as WorkRow[];
    if (!rows.length) return;
    const records = this.db
      .prepare("SELECT coalesce(max(id), 0) AS last, (SELECT json_group_array(id) FROM turn_records WHERE ended IS NULL) AS open FROM turn_records")
      .get() as { last: number; open: string };
    for (const w of rows) {
      const done = parsed<Completed | null>(w.completed, null);
      if (!done) continue;
      const known = parsed<Late[]>(w.late, []);
      const late: Late[] = [];
      for (const c of done.holds)
        for (const turn of turnsBetween(this.db, c.session, c.from, Math.min(c.to, done.at)))
          if (turn.startedAt < done.at && !done.turns.includes(turn.id) && ![...known, ...late].some((l) => l.turn === turn.id))
            late.push({ session: c.session, turn: turn.id, startedAt: turn.startedAt });
      const accepted = parsed<string[]>(w.accepted, []);
      const told = new Set([...accepted, ...parsed<Finding[]>(w.found, []).map(acceptedAs)]);
      const found: Finding[] = this.strays(w.task, done.strays).map(({ key, session, files }) => ({
        key,
        reason: "late-change",
        why: files ? "files" : "folder-gap",
        session: files ? session : null,
        files: files ?? [],
      }));
      found.push(...missed.flatMap(({ task, ...f }) => (task === w.task ? [f] : [])));
      const beside = this.knownBeside(w.task, done).filter((f) => !told.has(acceptedAs(f)));
      // Asked again until it is noted, whatever becomes of this transaction.
      if (!beside.length) this.against.set(w.task, records);
      found.push(...beside);
      const fresh = found.filter((f) => !told.has(acceptedAs(f)));
      const row = this.db.prepare("SELECT needs_owner FROM team_run_tasks WHERE task = ?").get(w.task) as { needs_owner: string };
      const marked = { task: w.task, run: w.run, needsOwner: reasonsOf(row.needs_owner) };
      // While the task is still marked for it the page shows what is measured by now, and the mark's name says so.
      const measured = !marked.needsOwner.includes("late-change") && !!this.lateOf(w)?.some((l) => l.files?.length && !accepted.includes(lateAs(l)));
      if ((!late.length && !fresh.length && !measured) || !this.ruleStands(w)) continue;
      this.record(marked, fresh, at);
      if (late.length || measured) this.mark(marked, "late-change", at);
      this.keep(
        {
          ...this.work(marked),
          listed: "late-change",
          listed_at: at,
          last: "late-change",
          ...(late.length && { late: JSON.stringify([...known, ...late]) }),
        },
        at,
      );
      const subject = this.held(w.task, "late-change", at);
      const t = teamTask(this.db, w.task);
      if (t) this.tell(t, "task-stalled", subject, at);
    }
  }

  /**
   * What of a completed task's assessed turns can't be said to be their own any more: a turn record made or read since
   * shows another session at work beside them. The turns the completion judged them against were known (`Judged`).
   */
  private knownBeside(task: string, { turns, beside = [] }: Completed): Finding[] {
    const since = this.against.get(task) ?? { last: 0, open: "[]" };
    const again = this.db
      .prepare(
        `SELECT t.id, t.session, t.started_at AS startedAt, t.ended_at AS endedAt, t.changes_id AS changesId FROM turn_records t
          WHERE t.id IN (SELECT value FROM json_each(?)) AND EXISTS (
            SELECT 1 FROM turn_records o WHERE (o.id > ? OR o.id IN (SELECT value FROM json_each(?))) AND o.session <> t.session
               AND o.started_at < t.ended_at AND (o.ended_at IS NULL OR o.ended_at > t.started_at))`,
      )
      .all(JSON.stringify(turns), since.last, since.open) as unknown as Array<{
      id: number;
      session: string;
      startedAt: number;
      endedAt: number;
      changesId: number | null;
    }>;
    return again.flatMap((turn) =>
      this.changesOf(turn, () => [""], "later", new Map(beside.flatMap((j) => (j.turn === turn.id ? [[j.other, j.over]] : []))))
        .filter((f) => f.key === `shared:${turn.id}` || f.key === `sensitive:${turn.id}:beside`)
        .map((f) => ({ ...f, reason: "late-change" as const })),
    );
  }

  /** Whether a task is still done by the completion the rule made: not reopened since, nor done some other way. */
  private ruleStands(w: WorkRow): boolean {
    const task = this.host.task(w.task);
    const stands = task && this.host.completion(task);
    return !!stands?.byRule && stands.proposal === parsed<Completed | null>(w.completed, null)?.proposal;
  }

  /**
   * Whether a blocker waits for the owner though it is the leader's to act on: the leader was told of it and has ended
   * its turns since without an answer, or never answered the wake-up. A turn with no recorded end that it is no longer
   * at work in is over (TeamCauses.left), and so is any after half an hour without a sign of it (silentSince),
   * unless its client has it in one all the same (TeamCauses.inTurn). One that names an open task of the run waits for that: it goes on by itself, or is itself what the owner is shown.
   */
  private unanswered(t: TeamTask, blocker: Blocker): "unanswered" | null {
    return this.goesOn(t, blocker) || answerWaits(this.db, t.task) ? null : this.ignored(t, blocker.subject);
  }

  /**
   * The same of a circle the leader was to break: it stands, and nobody but the owner will act on it now. None of its
   * tasks goes on by itself, so that each names another says nothing. `circular`: its leader can't be told of it now.
   */
  private unbroken(t: TeamTask, circle: Circle): "unanswered" | "circular" | null {
    if (circleAnswered(this.db, circle)) return null;
    return this.host.leaderBlind(t.run, t.task) ? "circular" : this.ignored(t, circleSubject(circle));
  }

  /** Whether the leader was told of this, and its turns since ended without anything that settled it. */
  private ignored(t: TeamTask, subject: string): "unanswered" | null {
    const leader = this.db.prepare("SELECT session FROM work_designations WHERE id = ?").get(t.leader) as { session: string } | undefined;
    const told = leader && this.host.causes?.told?.({ reason: "task-blocked", record: subject }, leader.session, t.run);
    if (!leader || told?.state !== "told") return null;
    const now = this.host.clock();
    const left = this.host.causes?.left?.(leader.session, now) ?? null;
    const turns = this.db
      .prepare(
        "SELECT max(CASE WHEN id = ?2 THEN ?3 WHEN id > ?4 THEN ended_at END) AS ended, sum(ended_at IS NULL AND id IS NOT ?2) AS open FROM turn_records WHERE session = ?1",
      )
      .get(leader.session, left?.turn ?? null, left?.at ?? null, told.after.turn) as { ended: number | null; open: number | null };
    const ignored = this.db
      .prepare(
        "SELECT 1 FROM team_wake_causes c JOIN team_wakes w ON w.id = c.wake AND w.state = 'unanswered' WHERE c.run = ? AND c.reason = 'task-blocked' AND c.subject = ? AND c.state = 'sent'",
      )
      .get(t.run, subject);
    if (Number(turns.open) > 0) return null;
    if (ignored || Number(turns.ended ?? 0) >= told.at) return "unanswered";
    return silentSince(this.db, leader.session, told.at, now) !== null && !this.host.causes?.inTurn?.(leader.session, now) ? "unanswered" : null;
  }

  // ---- the owner's read ----

  /** The turns recorded after a completion by the rule that began before it, each with what it changed as that is known now. */
  private lateOf(w: Pick<WorkRow, "late">): TeamTaskView["late"] {
    return w.late === null ? null : parsed<Late[]>(w.late, []).map((l) => ({ ...l, ...this.changedIn(l.turn) }));
  }

  /**
   * What a turn changed, by its own measurement and by the looks at its folders, which see what a snapshot leaves out:
   * every file, those that need the owner first. `around`: somebody else may have changed it. `partly`: one of the two
   * is missing or isn't of the whole turn, so there may be more. Null files: neither names any, and that isn't all.
   */
  private changedIn(turn: number): Pick<NonNullable<TeamTaskView["late"]>[number], "files" | "partly"> {
    const row = this.db
      .prepare(
        `SELECT t.id, t.session, t.started_at AS startedAt, t.ended_at AS endedAt, c.status, c.files, k.files AS beside, k.place FROM turn_records t
           LEFT JOIN turn_changes c ON c.id = t.changes_id LEFT JOIN team_turn_checks k ON k.turn = t.id AND k.state = 'complete' WHERE t.id = ?`,
      )
      .get(turn) as
      | {
          id: number;
          session: string;
          startedAt: number;
          endedAt: number | null;
          status: string | null;
          files: string | null;
          beside: string | null;
          place: string | null;
        }
      | undefined;
    const own = parsed<Array<{ path: string; old?: string; status: string; attributed?: boolean; branch?: boolean; before?: boolean }> | null>(
      row?.files ?? null,
      null,
    );
    const beside = parsed<Array<TeamFinding["files"][number] & { early?: string }> | null>(row?.beside ?? null, null);
    const files = new Map<string, { path: string; status: string; concern?: string; around?: true }>();
    const add = ({ path, status, concern }: TeamFinding["files"][number], its: boolean) => {
      const name = `${status} ${path}`;
      if (its || !files.has(name)) files.set(name, { path, status, ...(concern && { concern }), ...(!its && { around: true }) });
    };
    const shared = row?.status === "shared";
    const others = row && this.besides(row, "later");
    for (const f of beside ?? []) add(f, !f.early && (!others?.may(f.path) || others.named(f)));
    for (const f of own ?? []) {
      if (f.branch) continue;
      const file = changedFile(f, row?.place ?? "");
      // One that stood so when the turn before was measured isn't known to be this one's.
      add(file, !f.before && (shared || f.attributed !== false) && (!others?.may(file.path) || (shared ? f.attributed === true : others.named(f))));
    }
    const whole = own !== null && beside !== null && (row?.status === "complete" || shared);
    if (own === null && !files.size) return { files: null };
    const all = [...files.values()];
    return { files: [...all.filter((f) => f.concern), ...all.filter((f) => !f.concern)], ...(!whole && { partly: true }) };
  }

  /** Whether a turn is known to have changed a file itself (src/team-owed.ts). */
  changed(turn: number): boolean {
    return this.changedIn(turn).files?.some((f) => !f.around) ?? false;
  }

  /** The session a claim is or was held by. */
  private holderOf(claim: string): string {
    return (this.db.prepare("SELECT session FROM work_claims WHERE id = ?").get(claim) as { session: string }).session;
  }

  /** How many verdicts on a task's proposals asked for changes and count for the run's rule under these settings. */
  private sentBack(task: string, settings: ProjectWorkSettings): number {
    const rows = this.db.prepare("SELECT * FROM work_reviews WHERE task = ? AND state = 'changes-requested'").all(task) as unknown as ReviewRow[];
    return rows.filter((r) => this.host.reviews.countsByRule(r, settings)).length;
  }

  /**
   * A task's review history round by round (TeamTaskView.reviewRounds): each verdict with whether its reviewer was the
   * session of the round before, there or taken up again, or another. Read from the verdicts themselves and from what
   * the run's history says became of a reviewer between two rounds (REVIEWER_ROUND). It decides nothing.
   */
  private reviewRounds(run: string, task: string): NonNullable<TeamTaskView["reviewRounds"]> {
    // A verdict's own number counts within its proposal only. Across a task's proposals the order is the ledger's, as
    // the review history has it (src/team-review-history.ts): a clock can be set back, a sequence can't.
    const given = this.db
      .prepare(
        `SELECT r.id, r.proposal, r.session, r.state, r.verdict_at,
                (SELECT max(e.seq) FROM work_events e WHERE e.review = r.id AND e.action = 'review-verdict' AND e.outcome <> 'refused') AS given
           FROM work_reviews r
          WHERE r.task = ? AND r.verdict_seq IS NOT NULL AND r.state IN ('approved', 'changes-requested') ORDER BY given, r.verdict_at, r.id`,
      )
      .all(task) as Array<{ id: string; proposal: string; session: string; state: string; verdict_at: number | null }>;
    if (!given.length) return [];
    const noted = (
      this.db
        .prepare(`SELECT detail FROM team_run_events WHERE run = ? AND action = '${REVIEWER_ROUND}' AND json_extract(detail, '$.task') = ? ORDER BY seq`)
        .all(run, task) as Array<{ detail: string }>
    ).map((e) => JSON.parse(e.detail) as { proposal?: string; session?: string; outcome?: string; reason?: string });
    return given.map((v, i) => {
      const round = { review: v.id, reviewer: v.session, verdict: v.state, at: Number(v.verdict_at ?? 0) };
      const before = given[i - 1];
      if (!before) return { ...round, continuity: "first" as const };
      if (before.session === v.session) {
        const resumed = noted.some((n) => n.outcome === "resumed" && n.proposal === v.proposal && n.session === v.session);
        return { ...round, continuity: resumed ? ("resumed" as const) : ("same" as const) };
      }
      // Why the reviewer of the round before wasn't taken up again for this proposal, where the engine tried to.
      const reason = noted.findLast((n) => n.outcome === "not-resumed" && n.proposal === v.proposal && n.session === before.session)?.reason;
      return { ...round, continuity: "replaced" as const, ...(typeof reason === "string" && { reason }) };
    });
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
      review_cutoff: number | null;
      needs_owner: string;
    }>;
    const { project, state } = (this.db.prepare("SELECT project, state FROM team_runs WHERE id = ?").get(run) ?? {}) as { project?: string; state?: string };
    const running = state !== undefined && state !== "ended";
    const teamOff = !project || this.host.settings(project).team === "off";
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
      const completion = this.host.completion(task);
      // What was said of a proposal is said of the criteria it was made for. It is shown against them alone: at the
      // revision it was made for, or for the completion the task stands on while its criteria are still those.
      const fits =
        !!proposal &&
        (Number(proposal.revision) === task.revision ||
          (completion?.proposal === proposal.id && isDeepStrictEqual(this.host.criteriaAt(row.task, Number(proposal.revision)), task.acceptance)));
      const report = proposal && fits ? storedCompletionReport(proposal.report) : null;
      // Confirming made the next revision: the reports are still about the criteria they were written for.
      const words = latestWords(
        this.db,
        row.task,
        fits && completion?.proposal === proposal?.id ? Number(proposal?.revision) : task.revision,
        task.acceptance.length,
      );
      const evidence = proposal ? (JSON.parse(proposal.evidence) as TaskEvidence[]) : [];
      const verdicts = proposal ? this.host.reviews.verdicts(proposal.id) : [];
      // Which of them the run's rule read is its history, and stays so after the run (`standing` is what decides now).
      const cutoff = row.review_cutoff === null ? null : Number(row.review_cutoff);
      const standing = new Set(this.host.reviews.since(verdicts, cutoff).map((v) => v.id));
      const counts = (v: ReviewRow) => !!settings && this.host.reviews.countsByRule(v, settings) && standing.has(v.id);
      const needsOwner = reasonsOf(row.needs_owner);
      const live = claim?.state === "active";
      // As the confirmation itself would answer now: what it needs, and that the task has room for the evidence.
      const crowded = !!pending && evidenceWith(task, pending.evidence).length > TASK_LIMITS.evidence;
      const openTurn = pending ? this.openTurn(pending) : null;
      const confirmNeeds = crowded
        ? "evidence-full"
        : pending && settings
          ? (this.host.reviews.confirmationNeeds(pending, settings) ?? (openTurn && "changes-unread"))
          : null;
      // What the owner's own confirmation reads (confirmationNeeds): any reviewer's, also from before another was named.
      const trusted = (v: ReviewRow) => !!settings && this.host.reviews.counts(v.trust, settings);
      // A named reviewer whose verdict doesn't count for the rule completes nothing: the owner is shown the task with
      // what it can do. That is one below the project's review trust, and also one that was below it when it was given
      // and that the owner's own confirmation reads now. One from before another reviewer was named says nothing of
      // the one who is asked now.
      const given = verdicts.filter((v) => standing.has(v.id));
      const advisory = !!pending && given.length > 0 && !given.some(counts);
      const edited = !!t && !t.approved;
      // Something here is a session's to do, and it can't: nobody but the owner can move it on.
      const owed = running ? this.host.owes(run, row.task) : [];
      const stopped = (...reasons: Array<Owed["reason"]>) =>
        owed.find((o) => reasons.includes(o.reason) && o.stop && o.stop.how !== "later")?.stop?.why ?? null;
      const [stop, worker, taker] = [stopped("review-ready"), stopped("work-open", "changes-requested"), stopped("task-offered")];
      const unmet = task.dependencies.some((d) => this.host.task(d)?.status !== "done");
      // Its part of the project was suspended, or can't be verified: no call about it is let through, whoever makes it.
      const adrift = running && !!t && task.status === "open" && !this.host.covers(row.task);
      const approval = pending && settings && t?.approved ? this.host.reviews.deciding(pending, settings) : undefined;
      const attempt = approval?.state === "approved" && !needsOwner.length ? (this.waiting.get(row.task) ?? { why: "completion", late: false }) : null;
      const circle = running && t?.approved && task.status === "open" ? circleOf(this.db, row.task, this.underReview) : null;
      // It comes after a task nobody will ever do, in the run or outside it: only the owner can change that.
      const lost =
        running && t?.approved && task.status === "open"
          ? task.dependencies.find((d) => (this.host.task(d)?.status ?? "cancelled") === "cancelled")
          : undefined;
      const now = (reason: string, at: number, last: string | null = null) => ({ id: null, reason, at, last });
      const arbitration = arbitrationOf(this.db, row.task, this.host.clock());
      const hold = running && t?.approved && task.status === "open" ? standingHold(this.db, row.task) : null;
      // With no policy that lets the leader manage rounds (withdrawn, past its time, its steps used) nobody but the
      // owner can end the hold, from that moment: the engine marks the task when it next looks at it.
      const heldWith: HeldWith =
        needsOwner.includes("disagreement") || (hold && this.leaderRounds(hold.run) === null)
          ? "with-owner"
          : arbitration?.state === "open" && arbitration.current
            ? "with-arbiter"
            : "with-leader";
      // While the run hasn't ended, whatever keeps it from ending and is the owner's alone is listed, stored or not.
      const listed = (): TeamTaskView["listed"] => {
        // Whatever it was listed for, and also once it is edited: until its part is there again, no session can do anything with it.
        const reason = w.listed !== null && adrift ? "scope-unavailable" : w.listed;
        if (reason !== null) return { id: this.heldId(row.task), reason, at: Number(w.listed_at), last: w.last };
        if (!running) return null;
        if (!t) return now("task-moved", task.updatedAt);
        if (task.status !== "open" && task.status !== "done") return now(`task-${task.status}`, task.updatedAt);
        if (adrift) return now("scope-unavailable", task.updatedAt);
        if (edited) return now("task-edited", task.updatedAt);
        // Held after review rounds without progress (src/team-review-rounds.ts). `last`: whose it is to end now.
        if (hold) return { id: `held:${hold.held}`, reason: "no-progress", at: hold.at, last: heldWith };
        // The session it waits for ended its turns without doing it: `last` is what it was asked for.
        const stall = openStalls(this.db, { task: row.task }).find((s) => stallStands(this.host.owes, s));
        if (stall) return { id: stall.held === null ? null : `held:${Number(stall.held)}`, reason: "stalled", at: Number(stall.at), last: stall.reason };
        // The session it waits for has been in one turn for long without a sign of work (src/team-quiet-turns.ts).
        const quiet = quietTurns(this.db, row.task, owed)[0];
        if (quiet) return { id: `held:${quiet.held}`, reason: "turn-quiet", at: quiet.at, last: quiet.reason };
        if (worker) return now("worker-cannot-report", Number(claim?.acquired_at), worker);
        // Its offer waits for a session that couldn't accept it, so nobody asks it to. One past its time ends by itself.
        if (offer && taker && taker !== "no-offer") return now("worker-cannot-claim", Number(offer.created_at), taker);
        // Its worker waits for somebody else, and nobody but the owner will act now. `last` is why. While a proposal
        // of it waits for a review that isn't against it, that goes on.
        const blocker = owed.some((o) => o.reason === "review-ready") ? null : blockerOf(this.db, t);
        const inside = blocker && circleOfBlocker(this.db, row.task, blocker);
        const why = blocker && (blocker.why ?? (inside ? this.unbroken(t, inside) : this.unanswered(t, blocker)));
        if (blocker && why) return now("worker-blocked", blocker.at, why);
        // It waits for a task that waits for it: neither is done until the owner breaks that, or its leader, who is asked first.
        const leads = circle && leadersCircle(this.db, row.task);
        if (circle && (!leads || this.unbroken(t, leads))) return now("waits-in-circle", circle.at);
        if (lost !== undefined) return now("dependency-cancelled", this.host.task(lost)?.updatedAt ?? task.updatedAt);
        if (!pending || !settings || task.status !== "open") return null;
        if (stop) return now("reviewer-cannot-review", Number(pending.at), stop);
        if (advisory) return now("advisory-review", Number(verdicts.at(-1)?.verdict_at ?? 0));
        // Nobody is asked to review it: any reviewer may, and none is told.
        if (!t.reviewer && !given.length) return now("no-reviewer", Number(pending.at));
        if (approval?.state !== "approved") return null;
        const verdictAt = Number(approval.verdict_at ?? 0);
        const needs = this.ruleCannot(pending, task, settings) ?? this.host.reviews.ruleNeeds(pending, settings);
        if (needs) return now("rule-cannot-complete", verdictAt, needs);
        return attempt?.late ? now("completion-waiting", verdictAt, attempt.why) : null;
      };
      // Whether the run's leader would be told of what is listed, and can't be: then nobody but the owner knows of it.
      const withUntold = (l: TeamTaskView["listed"]): TeamTaskView["listed"] => {
        if (!l || !t || !tellsOf(t) || !troublesOf(this.db, this.host.owes, t).some((x) => x.cause === "task-stalled")) return l;
        const leaderUntold = this.host.leaderBlind(t.run, t.task);
        return leaderUntold ? { ...l, leaderUntold } : l;
      };
      // What it waits for that nobody has to do anything about.
      const waits = (): string | null => {
        if (!running || !t?.approved || task.status !== "open") return null;
        // Its holder said it waits on something that finishes by itself, and that time hasn't come.
        if (live) return attempt?.why ?? (owed.some((o) => o.stop?.why === BACKGROUND_WAIT) ? "background" : null);
        // Also with an offer pending: one that was done and was reopened keeps it from being accepted.
        if (unmet) return "dependency-not-done";
        if (this.host.offers.pending(row.task)) return null;
        const place = w.phase === "waiting" && row.agent ? this.place(t, task) : null;
        return place === "room" ? "room" : place === "offer" ? (this.lacks.get(row.task) ?? "session-unread") : null;
      };
      const waited = waits();
      const background = live && claim ? openWait(this.db, claim.id) : null;
      const shown = withUntold(listed());
      const can: string[] = [];
      // Set aside by the owner's own edit: nothing here goes on until it is open in the project again, or the run ends.
      if (running && (!t || (task.status !== "open" && task.status !== "done"))) can.push("edit-task", "stop-run");
      if (edited && task.status === "done") can.push("approve-task");
      if (t && task.status === "open") {
        if (!t.approved) can.push("approve-task");
        const confirmable = confirmNeeds === null && !unmet && !adrift && Number(pending?.revision) === task.revision;
        if (pending) can.push(...(confirmable ? ["confirm"] : []), "decline");
        if (adrift && this.host.delegable(row.task)) can.push("delegate-task");
        if (live) can.push("end-claim");
        else can.push("name-worker", ...(row.agent ? ["release"] : []));
        if (row.agent && !live && !adrift && w.phase === "owner" && t.approved) can.push("offer-again");
        can.push("name-reviewer", ...(stop === "needs-role" ? ["give-role"] : []));
        if (circle || lost !== undefined) can.push("edit-task");
      }
      if (!teamOff && task.project === project && needsOwner.some((r) => CLEARABLE_REASONS.includes(r))) can.push("clear-mark");
      const completedBy = task.status !== "done" ? null : completion?.byRule ? "rule" : "owner";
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
          mark: this.markId(row, needsOwner),
          found: this.foundAs(row),
          phase: w.phase,
          queued: !!t?.approved && w.phase === "waiting" && !!row.agent && task.status === "open" && !live && !adrift,
          waits: waited,
          ...(background && { background: { kind: background.kind, note: background.note, until: background.until } }),
          folder: waited === "folder-unread" || shown?.reason === "folder-unread" ? this.folderBlock(row.agent) : null,
          listed: shown,
          // The leader's only while it is there to be told: with none, or one that isn't told, nobody but the owner acts.
          ...(hold &&
            shown?.reason === "no-progress" && {
              hold: { at: hold.at, rounds: hold.rounds, with: heldWith === "with-leader" && (!t?.leader || shown.leaderUntold) ? "with-owner" : heldWith },
            }),
          ...(arbitration && { arbitration }),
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
                ...(report && { verification: report.verification ?? null }),
                ...(confirmNeeds === "changes-unread" && openTurn && { openTurn }),
                shown: this.shown(proposal) as string,
              }
            : null,
          rubric: task.acceptance.map((criterion, index) => {
            const said = report?.criteria.find((c) => c.index === index) ?? null;
            return {
              criterion,
              latest: words[index],
              reported: said
                ? said.status === "met"
                  ? { status: said.status, evidence: said.evidence.map((i) => evidence[i]).filter(Boolean), note: said.note ?? null }
                  : { status: said.status, reason: said.reason, note: said.note ?? null }
                : null,
              findings: (fits ? verdicts : []).flatMap((v) =>
                (storedReview(v.review)?.findings ?? [])
                  .filter((f) => f.criterion === index)
                  .map((f) => ({ review: v.id, reviewer: v.session, verdict: v.state, counts: counts(v), blocking: f.blocking, text: f.text })),
              ),
            };
          }),
          reviews: verdicts.map((v) => ({
            id: v.id,
            reviewer: v.session,
            verdict: v.state,
            counts: counts(v),
            countsForOwner: trusted(v),
            ...(fits && { summary: storedReview(v.review)?.summary ?? null }),
            beforeSetting: trusted(v) && this.host.reviews.adviceThen(v),
            at: Number(v.verdict_at ?? 0),
          })),
          reviewRounds: this.reviewRounds(row.run, row.task),
          sentBack: settings ? this.sentBack(row.task, settings) : 0,
          completed: completedBy ? { by: completedBy, at: this.doneAt(task) } : null,
          late: this.lateOf(w),
          can,
        },
      ];
    });
  }
}
