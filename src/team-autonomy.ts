// Team autonomy (docs/team-autonomy.md): what the owner allowed the engine to do for a run without asking, within
// bounds the owner set and until a time the owner chose.
//
// The owner writes one policy for a run. It is off until they do, each change is a new revision, and it ends by
// itself: at its time, when the run ends, while the run or everything is paused, or when the owner withdraws it. Under
// a policy that stands:
//
//   - the engine may name another worker for a task whose named worker is gone, from the sessions the owner listed;
//   - the engine may name a reviewer for a proposal that has none, or whose named reviewer can't review or is gone,
//     from the sessions the owner designated as reviewers, another provider's first;
//   - the engine may hand a run whose leader is gone to a session the owner listed as its standby, and, only where
//     the owner said so (`succession`), to a session that knows the run's work. Either must meet every requirement of
//     leading it (src/team-leadership.ts). A workstream's run is handed on only on the owner's word for that run
//     (`workstreamHandoff`), which names the role given and says whether what is open under the gone leader may end,
//     and it stays in its workstream;
//   - the run's leader may, only where the owner said so (`adoption`), bring a task that is already under way in the
//     run's part of the project into the run as it is (src/team-adoption.ts).
//
// A run's turn limit is the owner's alone: one ceiling for the whole run, set with the goal and changed only by the
// owner. Its leader uses any number of turns up to it and is told how many are left (TeamAutonomy.leader). Nothing
// here raises it.
//
// Agents provide the intelligence, and this provides the governance. Nothing here decides what work to do. Each act is
// one the owner's own page offers, taken through the owner's own code path (TeamRuns.setAgent, setReviewer,
// WorkClaims.designate), so every check that path makes still holds: a live claim is never taken away, a reviewer
// stays separate from every holder, a verdict from before the change no longer completes anything. Each act is
// recorded with its reason and the revision that allowed it, and every history names the engine for it, never the
// owner.
//
// What it never does: spend anything, change billing, grant access to memory, files or tools, open or create a
// session, create a designation for a session the owner didn't name unless the owner allowed succession to a session
// that knows the work, complete a task, or act for a run without a policy. A turn limit counts deliveries. Whether a
// delivery may cost anything is still billing's decision at each one.
import { z } from "zod";
import {
  AUTONOMY_ACTS,
  type AutonomyAct,
  type AutonomyActKind,
  type AutonomyBrief,
  type AutonomyPolicy,
  type AutonomyView,
  type LeaderHandoff,
  type LeadershipRequirement,
  REVIEWER_RULES,
  type ReviewerRule,
  type SessionPresence,
  SUCCESSION_RULES,
  type TaskHandoff,
  type TeamTaskView,
  type TeamWake,
  type WorkstreamHandoff,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { logOnce } from "./log-once.ts";
import { meetsTrust, sessionKey } from "./messaging/principal.ts";
import { ARBITER_WAKES_MAX } from "./team-arbiter-wakes-schema.ts";
import { COORDINATOR_WAKES_MAX } from "./team-coordinator-wakes-schema.ts";
import { adoptionsOf } from "./team-adoption.ts";
import { handoffsUsed } from "./team-handoffs.ts";
import { HANDOFF_LIMITS } from "./team-handoffs-schema.ts";
import type { HeadlessSessions } from "./team-headless.ts";
import type { PassingDelegations } from "./team-worker-api.ts";
import { bars, type LeadTarget, type TeamLeadership } from "./team-leadership.ts";
import { type ProviderStop, usageSpent } from "./team-provider-stops.ts";
import type { TeamRuns } from "./team-runs.ts";
import { LEADER_REASONS, SIGN_OF_LIFE_MS } from "./team-wakes.ts";
import { BACKGROUND_WAIT } from "./team-waits.ts";
import { askFirst, writeTransaction } from "./transaction.ts";
import type { AgentCaller, WorkClaims } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";

/** The bounds of a policy itself. Each is a limit on what the owner can set, not a default. */
export const AUTONOMY_LIMITS = {
  /** A policy lasts from five minutes to a day. */
  minutes: { min: 5, max: 24 * 60 },
  /** How long a session must have been gone before another is named in its place, in minutes. */
  grace: { min: 1, max: 60, default: 10 },
  workers: 12,
  standby: 4,
  /** The most acts under one revision. */
  acts: { max: 200, default: 40 },
  /** Review rounds in a row without progress before a task is held for its leader, where the owner turned that on (0 is off). */
  reviewRounds: { min: 2, max: 5, default: 2 },
  /** Wake-ups of the project's coordinator a run may pay for, over the whole run (0 is off): the default is for the page's own switch. */
  coordinatorWakes: { min: 1, max: COORDINATOR_WAKES_MAX, default: 5 },
  /** Wake-ups of arbiters the run's leader asked, over the whole run (0 is off): the default is for the page's own switch. */
  arbiterWakes: { min: 1, max: ARBITER_WAKES_MAX, default: 3 },
  /** Handoffs a run's leader may make under one revision, where this engine carries them at all (src/team-handoffs.ts). 0 is off. */
  reassignments: { max: HANDOFF_LIMITS.max },
} as const;

// What the owner's page reads is in the shared contract (src/api-types.ts), which the page can import.
export { AUTONOMY_ACTS, type AutonomyAct, type AutonomyActKind, type AutonomyPolicy, type AutonomyView, REVIEWER_RULES, type ReviewerRule };

const session = z.string().regex(/^[\w-]{1,40}:[\w-]{1,128}$/);
const key = z.string().min(1).max(128);
const minutes = z.number().int().min(AUTONOMY_LIMITS.minutes.min).max(AUTONOMY_LIMITS.minutes.max);
const written = z.strictObject({
  action: z.literal("set"),
  run: key,
  /** The revision the page showed: 0 where there was none. A policy is never written over one the owner didn't see. */
  revision: z.number().int().min(0),
  /**
   * Whether the policy the page showed stood: not withdrawn, and its time not passed. Withdrawing and running out
   * leave the revision as it was, so the revision alone wouldn't tell a form opened before from one opened after,
   * and the earlier one would put back everything that was withdrawn.
   */
  standing: z.boolean(),
  /**
   * For how long from now. Null: the end stays where the policy that stands has it, so a change to anything else
   * never lengthens what was allowed. A new end is only ever one the owner asked for.
   */
  minutes: minutes.nullable(),
  workers: z.array(session).max(AUTONOMY_LIMITS.workers).default([]),
  reviewers: z.enum(REVIEWER_RULES).default("off"),
  standby: z.array(session).max(AUTONOMY_LIMITS.standby).default([]),
  /**
   * Who may take over leading. `listed`: the standby list alone, as before. `familiar`: those first, then a session
   * that knows the run's work. Left out, it is `listed`: nothing passes to a session the owner didn't name unasked.
   */
  succession: z.enum(SUCCESSION_RULES).default("listed"),
  /**
   * For a workstream's run only, and never by default: that it may be handed on, to a successor given this role, the
   * one its leader holds, and whether that may end what is open under the leader it replaces. The role is named so
   * that what the owner allows is what the page showed. Left out or null, a workstream's run is handed to nobody.
   */
  workstreamHandoff: z
    .strictObject({ role: z.string().min(1).max(64), endOpen: z.boolean() })
    .nullable()
    .default(null),
  endGoneClaims: z.boolean().default(false),
  /** Off unless the owner says so: a policy written without it replaces only a session that is gone. */
  replaceStopped: z.boolean().default(false),
  graceMinutes: z.number().int().min(AUTONOMY_LIMITS.grace.min).max(AUTONOMY_LIMITS.grace.max).default(AUTONOMY_LIMITS.grace.default),
  actsMax: z.number().int().min(1).max(AUTONOMY_LIMITS.acts.max).default(AUTONOMY_LIMITS.acts.default),
  /** Off unless the owner says a number: a policy written without it lets no leader manage review rounds. */
  reviewRounds: z.union([z.literal(0), z.number().int().min(AUTONOMY_LIMITS.reviewRounds.min).max(AUTONOMY_LIMITS.reviewRounds.max)]).default(0),
  /**
   * How many times the run may wake the project's coordinator on its own turns (src/team-coordinator-wakes.ts). Off
   * unless the owner says a number, for every run by itself: a policy written without it wakes nobody.
   */
  coordinatorWakes: z.number().int().min(0).max(AUTONOMY_LIMITS.coordinatorWakes.max).default(0),
  /**
   * How many times the run may wake an arbiter its leader asked, on its own turns (src/team-arbiter-wakes.ts). Off
   * unless the owner says a number: a policy written without it wakes nobody. It lets no leader ask by itself: that
   * is `reviewRounds`.
   */
  arbiterWakes: z.number().int().min(0).max(AUTONOMY_LIMITS.arbiterWakes.max).default(0),
  /** Off unless the owner says so: a policy written without it lets no leader adopt a task (src/team-adoption.ts). */
  adoption: z.boolean().default(false),
  /**
   * Off unless the owner says a number, and refused above 0 by every engine that isn't told the behaviour is
   * qualified (TeamAutonomyDeps.qualified): how many handoffs the run's leader may make (docs/team-reassignment.md).
   */
  reassignments: z.number().int().min(0).max(AUTONOMY_LIMITS.reassignments.max).default(0),
});
const ownerCommand = z.discriminatedUnion("action", [written, z.strictObject({ action: z.literal("withdraw"), run: key, revision: z.number().int().min(1) })]);
/** A policy given with the goal, for a run that doesn't exist yet: it has no earlier end to keep. */
const first = written.omit({ action: true, run: true, revision: true, standing: true }).extend({ minutes });
type Written = z.infer<typeof first>;

/** What the leader's tool takes (src/team-autonomy-tools.ts). It reads, and changes nothing. */
export const leaderCommand = z.strictObject({ action: z.literal("status"), run: key, designation: key });
export type LeaderCommand = z.infer<typeof leaderCommand>;

interface PolicyRow {
  run: string;
  revision: number;
  written_at: number;
  until: number;
  workers: string;
  reviewers: ReviewerRule;
  standby: string;
  succession: AutonomyPolicy["succession"];
  scoped_handoff: string | null;
  end_claims: number;
  replaces_stopped: number;
  grace_ms: number;
  acts_max: number;
  review_rounds: number;
  coordinator_wakes: number;
  arbiter_wakes: number;
  adopts: number;
  /** Not there in a ledger from before the version that added it: such a policy says nothing of handoffs. */
  reassignments?: number;
  withdrawn_at: number | null;
}

const policyOf = (r: PolicyRow): AutonomyPolicy => ({
  run: r.run,
  revision: Number(r.revision),
  writtenAt: Number(r.written_at),
  until: Number(r.until),
  workers: JSON.parse(r.workers) as string[],
  reviewers: r.reviewers,
  standby: JSON.parse(r.standby) as string[],
  succession: r.succession,
  workstreamHandoff: r.scoped_handoff === null ? null : (JSON.parse(r.scoped_handoff) as WorkstreamHandoff),
  endGoneClaims: Number(r.end_claims) === 1,
  replaceStopped: Number(r.replaces_stopped) === 1,
  graceMs: Number(r.grace_ms),
  actsMax: Number(r.acts_max),
  reviewRounds: Number(r.review_rounds),
  coordinatorWakes: Number(r.coordinator_wakes),
  arbiterWakes: Number(r.arbiter_wakes),
  adoption: Number(r.adopts) === 1,
  ...(Number(r.reassignments ?? 0) > 0 && { reassignments: Number(r.reassignments) }),
  withdrawnAt: r.withdrawn_at === null ? null : Number(r.withdrawn_at),
});

export type Presence = SessionPresence;

export interface TeamAutonomyDeps {
  runs: Pick<TeamRuns, "run" | "setAgent" | "setReviewer" | "pausedAll">;
  claims: Pick<
    WorkClaims,
    | "runTasks"
    | "candidates"
    | "reviewerStop"
    | "readForTask"
    | "offerAgainUnder"
    | "designate"
    | "succeed"
    | "scopedLead"
    | "checkDesignation"
    | "revokeClaim"
    | "owes"
    | "leaderStalled"
  >;
  /** Who could lead a run, and who knows its work (src/team-leadership.ts). A reading: it gives nobody a run. */
  leadership: Pick<TeamLeadership, "eligibility" | "equipped" | "recheck" | "familiar">;
  wakes: { list(filter: { run?: string | null }): TeamWake[] };
  /**
   * What a session's own integration says of it now, as a verdict. `gone`: closed, not one of its sessions, or its
   * access revoked. `here`: it lists the session. `unknown`: that can't be told now. Nobody is replaced on
   * `unknown`, and nobody is named on it.
   */
  presence: (session: string) => Promise<Presence>;
  /**
   * Has the session's own source look up afresh what it reads without waiting inside a designation's write
   * (SessionSource.lookAgain), so a standby is given a run on a reading made for that decision. Without it, or for a
   * source that has none, nothing more is looked up.
   */
  lookAgain?: (session: string) => Promise<void>;
  /** Whose service a session's agent runs on, for "another provider's first". Default: the agent's id. */
  provider?: (agent: string) => string;
  /** Whether an agent's client is offered the review tool now. Without it, nobody is passed over for that. */
  reviews?: (agent: string) => boolean;
  /** What a session's provider stopped its last turns at, or null (TeamWakes.providerStop). Without it no session counts as stopped by one. */
  stop?: (session: string) => ProviderStop | null;
  /** Whether a session is in a turn, or may be (TeamWakes.inTurn). One that is hasn't stopped. */
  inTurn?: (session: string) => boolean;
  /** Whether its client shows it in a turn, asked now (TeamWakes.working): also in one that no record tells of. */
  working?: (session: string) => Promise<boolean>;
  /** Told inside the write in which the owner wrote a run's policy, after it. */
  wrote?: (run: string, at: number) => void;
  /**
   * What is built and not yet independently reviewed, and so is carried only by an engine that is told so
   * (ComposeOptions.qualified). `reassignment`: a policy may say `reassignments` above 0. Without it such a policy is
   * refused, and one a ledger holds all the same allows no handoff (src/team-handoffs.ts).
   */
  qualified?: { reassignment?: boolean };
  /** Each handoff a run's leader made, for the owner's view (TeamHandoffs.of). Without it the view names none. */
  reassigned?: (run: string) => TaskHandoff[];
  onChange?: () => void;
  clock?: () => number;
}

const refuse = (code: string, message: string): never => {
  throw new ClaimError(code, message);
};
const agentOf = (s: string) => s.slice(0, s.indexOf(":"));

/**
 * A run's view for a reader that isn't told of every session (a browser, of one only the desktop app shows). Such a
 * session is in no list of the policy and in nothing an act recorded. Every act is the engine's and its reason is one
 * of the engine's fixed sentences (ENGINE_REASONS), so no reason can name a session.
 */
export function autonomyFor(view: AutonomyView, visible: (session: string) => boolean): AutonomyView {
  const hidden = (v: unknown): v is string => typeof v === "string" && v.includes(":") && !visible(v);
  const waits = view.handoff ? [view.handoff.leader, ...view.handoff.passedOver.map((p) => p.session)] : [];
  const moved = (view.reassignments ?? []).flatMap((m) => [m.by, m.from, m.to]);
  const order = view.succession?.order ?? [];
  const unseen = [
    view.leads?.session,
    ...order.map((c) => c.session),
    ...(view.policy ? [...view.policy.workers, ...view.policy.standby] : []),
    ...view.acts.flatMap((a) => Object.values(a.detail)),
    ...waits,
    ...(view.adoptions ?? []).map((a) => a.session),
    ...moved,
  ].some(hidden);
  if (!unseen) return view;
  // A handoff that waits for a leader this reader isn't told of is not told either. One it is told of names no such session.
  // Nor who leads, where that is such a session: absent, as where it wasn't asked, and never null, which says nobody does.
  const { handoff, reassignments, leads, succession, ...rest } = view;
  const told = (s: string | null) => (hidden(s) ? null : s);
  return {
    ...rest,
    ...(leads !== undefined && !hidden(leads?.session) && { leads }),
    ...(succession && { succession: { ...succession, order: order.filter((c) => visible(c.session)) } }),
    // A leader's reason is an agent's words and could name anybody: a reader that isn't told of every session isn't given it.
    ...(reassignments && { reassignments: reassignments.map((m) => ({ ...m, by: told(m.by), from: told(m.from), to: told(m.to), reason: null })) }),
    policy: view.policy && { ...view.policy, workers: view.policy.workers.filter(visible), standby: view.policy.standby.filter(visible) },
    acts: view.acts.map((a) => ({ ...a, detail: Object.fromEntries(Object.entries(a.detail).map(([k, v]) => [k, hidden(v) ? null : v])) })),
    ...(handoff && visible(handoff.leader) && { handoff: { ...handoff, passedOver: handoff.passedOver.filter((p) => visible(p.session)) } }),
    // What a leader adopted or left is told, and which leader it was only where this reader is told of that session.
    ...(view.adoptions && { adoptions: view.adoptions.map((a) => (hidden(a.session) ? { ...a, session: null } : a)) }),
  };
}

/** The words the engine records for its acts. Fixed: no agent's text is ever a reason, so a reason names no session. */
const ENGINE_REASONS = {
  workerGone: "The named worker's session is gone, and the task waited for it.",
  holderGone: "The session that holds the task is gone, and the task waited for it.",
  noReviewer: "A proposal waited for a review and the task named no reviewer.",
  reviewerCannot: "The named reviewer can't review this task now.",
  reviewerGone: "The named reviewer's session is gone, and a proposal waited for it.",
  reviewerStalled: "The named reviewer ended its turns without a verdict.",
  reviewerSilent: "A request to review may or may not have reached the named reviewer, which has been silent since.",
  leaderGone: "The run's leader is gone, and something waited for it.",
  workerStopped: "The named worker's session stopped, and the task waited for it.",
  workerFree: "The named worker turned the task down or let its offer end, and has nothing else to do now.",
  holderStopped: "The session that holds the task stopped, and the task waited for it.",
  leaderStopped: "The run's leader stopped, and something waited for it.",
} as const;

/**
 * Whether a policy lets a run pass to anybody when its leader is gone. A workstream's run only where the owner said
 * so for that run in so many words (`workstreamHandoff`): a list of standbys alone never did, and still doesn't.
 */
const hands = (policy: AutonomyPolicy, scope: string) =>
  (policy.standby.length > 0 || policy.succession === "familiar") && (scope === "" || policy.workstreamHandoff !== null);
/** A role's actions name each action once, so two lists of one length with nothing missing are the same. */
const sameActions = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
/**
 * Creating a session to lead is nothing a policy can allow today: no authorization of the owner's names it (a worker
 * grant is for workers, asked for by the run's leader). Where nobody that exists can lead, the run waits for the owner.
 */
export const FRESH_LEADER = "not-authorized" as const;
/** A successor that no longer met a requirement of leading when its write came: nothing changed, and the next has its turn. */
const NOT_ELIGIBLE = "not-eligible";

/** What a session is asked for as a task's worker, and as its reviewer (the reasons of what it owes, src/team-owes.ts). */
export const ASKED_OF_WORKER: readonly string[] = ["task-offered", "work-open", "changes-requested"];
const ASKED_OF_HOLDER: readonly string[] = ["work-open", "changes-requested"];
const ASKED_OF_REVIEWER: readonly string[] = ["review-ready"];
/** A wake-up that may or may not have arrived: never sent again, and nothing more goes to its session until it is settled (src/team-wakes.ts). */
const lost = (w: TeamWake) => w.state === "uncertain" && w.settledAt === null;
/** What a wake-up waits with while its session's provider keeps it from working (src/team-provider-stops.ts). */
const PROVIDER_HOLDS: readonly string[] = ["usage-limit", "provider-error"];
/** Why a named reviewer can never take a review as things are. Not among them: what can't be told now. */
const REVIEWER_NEVER: readonly string[] = ["access-revoked", "needs-role", "not-separate", "no-tool"];

/** A task the engine acts on by itself: open, in its run, and exactly as the owner approved it. */
const approved = (t: TeamTaskView) => t.applies && t.status === "open" && t.revision === t.approvedRevision;
/** The same task as it was shown before the lookups, still approved as it was then: an edit meanwhile is the owner's to approve. */
const unchanged = (again: TeamTaskView | undefined, shown: TeamTaskView): again is TeamTaskView =>
  !!again && approved(again) && again.revision === shown.revision && again.approvedRevision === shown.approvedRevision;

/**
 * What a standing policy would find for a run now if it had to act (TeamAutonomy.unattended): a reading, never a
 * decision. Sessions are named, so whoever passes it on leaves out those its reader isn't told of.
 */
export interface Unattended {
  /** The policy's revision this was read under. */
  revision: number;
  succession: {
    /**
     * Why the run passes to nobody under this policy, or null where it may: `nobody-named` with no standby and no
     * succession to a session that knows the work, `workstream-word` for a workstream's run the owner gave no word for.
     */
    off: "nobody-named" | "workstream-word" | null;
    /** For a workstream's run that may pass: why nobody at all could be named now (LeaderHandoff.held), or null. */
    held: NonNullable<LeaderHandoff["held"]> | null;
    /** In the order they would be tried, each with whether it is there and what it lacks. One that is there and lacks nothing would be named. */
    candidates: Array<{ session: string; listed: boolean; presence: Presence; lacks: LeadershipRequirement[] }>;
  };
  /** The run's tasks the engine acts on by itself: open, and exactly as the owner approved them. */
  tasks: Array<{
    task: string;
    key: string;
    /** The session that holds it or is named for it, or null. `holds`: it has a live claim, which is never taken away. */
    worker: string | null;
    holds: boolean;
    /**
     * Its claim is one the engine doesn't end under this policy (`keptClaim`): while it stands nobody is named in the
     * holder's place, whoever is listed, so a holder that is gone leaves the task where it is.
     */
    kept: boolean;
    /** The listed sessions that could be named for it now in the named worker's place. For a claim that is kept: once it has ended. */
    replacements: string[];
    reviewer: string | null;
    /** The sessions that could be named to review it now, other than its named reviewer. Empty where the policy names no reviewers. */
    reviewers: string[];
  }>;
}

/**
 * Whether a task is held by a claim this policy doesn't let the engine end. A claim that stands is never taken away,
 * and a gone worker's is ended only where the owner allowed that: until it ends or lapses, nobody else is named.
 */
const keptClaim = (policy: Pick<AutonomyPolicy, "endGoneClaims">, shown: Pick<TeamTaskView, "claim">) =>
  shown.claim?.state === "active" && !policy.endGoneClaims;

/** The listings a task has when its named worker stopped before holding it, or after its claim ended. */
const workerStopped = (listed: NonNullable<TeamTaskView["listed"]>) =>
  listed.reason === "unassignable" ||
  listed.reason === "worker-cannot-claim" ||
  listed.reason.startsWith("offer-") ||
  listed.reason.startsWith("claim-") ||
  (listed.reason === "stalled" && (listed.last === "task-offered" || listed.last === "work-open" || listed.last === "changes-requested"));

/** How often a worker is offered a task again that it turned down: after that it means no, and the task is the owner's. */
const OFFERS_AGAIN = 3;

export class TeamAutonomy {
  private readonly db: Db;
  private readonly deps: TeamAutonomyDeps;
  private readonly clock: () => number;
  private passing = false;
  /** Since when each thing a pass watches has held (`lasting`), and what the pass under way has asked about. */
  private readonly lastingSince = new Map<string, number>();
  private asked = new Set<string>();
  /**
   * Each run whose leader is gone and whose handoff waits, as the last pass found it: for the owner's view only. In
   * memory like the count it rests on, so a restart shows none until a pass has looked, and nothing is decided by it.
   * Each is of the policy's revision and the leader's designation the pass went by. Under any other it says nothing:
   * the owner who changed the policy isn't told what became of the one before, also not by a pass that ends late.
   */
  private readonly handoffs = new Map<string, { revision: number; led: string; handoff: LeaderHandoff }>();
  /**
   * Headless sessions under a run's worker delegation (docs/team-headless-sessions.md), where the engine has that
   * part: set by whoever makes it (src/server.ts), since it is made after this. Without it nothing here changes: a
   * reviewer that is gone is replaced under the policy, or waits for the owner, as before.
   */
  headless?: HeadlessSessions;
  /**
   * The run's worker delegations, set beside `headless`. A handoff of a workstream's run asks it about those the owner
   * let go on with a leader named here (docs/team-workers.md, "When the leader changes"). Without it each ends with
   * its leader, as it does with any other change of leader.
   */
  delegations?: PassingDelegations;

  constructor(db: Db, deps: TeamAutonomyDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- reading ----

  private newest(run: string): PolicyRow | undefined {
    return this.db.prepare("SELECT * FROM team_autonomy WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run) as PolicyRow | undefined;
  }

  /** The workstream a run is led for, "" for the whole project, or undefined where there's no such run. */
  private scopeOf(run: string): string | undefined {
    return (this.db.prepare("SELECT leader_scope FROM team_runs WHERE id = ?").get(run) as { leader_scope: string } | undefined)?.leader_scope;
  }

  private used(run: string, revision: number): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM team_autonomy_acts WHERE run = ? AND revision = ?").get(run, revision) as { n: number }).n);
  }

  /** Why a run's newest revision allows nothing now, or null when it does. Read as the ledger stands, in the caller's transaction. */
  private stop(run: string, now: number): AutonomyView["why"] {
    const row = this.newest(run);
    if (!row) return "none";
    if (row.withdrawn_at !== null) return "withdrawn";
    if (now >= Number(row.until)) return "expired";
    const state = this.deps.runs.run(run)?.state;
    if (state === undefined || state === "ended") return "run-ended";
    if (state !== "running" || this.deps.runs.pausedAll().paused) return "paused";
    if (this.used(run, Number(row.revision)) >= Number(row.acts_max)) return "acts-used";
    return null;
  }

  /** Whether any run has a policy that isn't withdrawn or past its time: the leader's tool is offered only then. */
  offered(now = this.clock()): boolean {
    return this.runs(now).length > 0;
  }

  /** The policy that allows something now, or null. */
  standing(run: string, now = this.clock()): AutonomyPolicy | null {
    const row = this.newest(run);
    return row && this.stop(run, now) === null ? policyOf(row) : null;
  }

  /**
   * What a run's policy says of review rounds its leader manages (docs/team-review-rounds.md), read as the ledger
   * stands in the caller's transaction: the owner's number and the revision that says it. `standing`: whether the
   * policy allows anything right now, by the same reading as everything else it allows. A pause is the one stop that
   * passes by itself, so it is told apart: nothing is decided under a paused policy, and nothing held under it is
   * taken from its leader. Null where no leader manages rounds: no policy, the number 0, withdrawn, past its time, its
   * steps used, or the run ended.
   */
  leaderRounds(run: string, now = this.clock()): { rounds: number; revision: number; standing: boolean } | null {
    const row = this.newest(run);
    if (!row || Number(row.review_rounds) === 0) return null;
    const why = this.stop(run, now);
    return why === null || why === "paused" ? { rounds: Number(row.review_rounds), revision: Number(row.revision), standing: why === null } : null;
  }

  private actsOf(run: string, limit = 200): AutonomyAct[] {
    return (
      this.db.prepare("SELECT * FROM team_autonomy_acts WHERE run = ? ORDER BY seq DESC LIMIT ?").all(run, limit) as unknown as Array<
        Omit<AutonomyAct, "detail"> & { detail: string }
      >
    )
      .map((a) => ({ ...a, seq: Number(a.seq), revision: Number(a.revision), at: Number(a.at), detail: JSON.parse(a.detail) as Record<string, unknown> }))
      .reverse();
  }

  /** Everything done under a run's policies between two times, oldest first. Asked by time, so a long run's report misses none. */
  actsIn(run: string, from: number, to: number): AutonomyAct[] {
    return (
      this.db.prepare("SELECT * FROM team_autonomy_acts WHERE run = ? AND at BETWEEN ? AND ? ORDER BY seq").all(run, from, to) as unknown as Array<
        Omit<AutonomyAct, "detail"> & { detail: string }
      >
    ).map((a) => ({ ...a, seq: Number(a.seq), revision: Number(a.revision), at: Number(a.at), detail: JSON.parse(a.detail) as Record<string, unknown> }));
  }

  view(run: string, now = this.clock()): AutonomyView {
    const row = this.newest(run);
    const why = this.stop(run, now);
    const led = this.deps.runs.run(run);
    // A handoff waits only under a policy that stands, as the revision and the designation it was found under.
    const found = why === null ? this.handoffs.get(run) : undefined;
    const handoff = found && found.revision === Number(row?.revision) && found.led === led?.leader ? found.handoff : undefined;
    // What a handoff of a workstream's run would give and end, for the owner to allow or not: its leader's role now.
    const lead = led?.leader && led.state !== "ended" ? this.deps.claims.scopedLead(led.leader) : null;
    const adoptions = adoptionsOf(this.db, run);
    const moved = this.deps.reassigned?.(run) ?? [];
    return {
      run,
      policy: row ? policyOf(row) : null,
      stands: why === null,
      why,
      actsUsed: row ? this.used(run, Number(row.revision)) : 0,
      acts: this.actsOf(run),
      ...(handoff && led?.leaderSession === handoff.leader && { handoff }),
      ...(lead && { scoped: { workstream: lead.scope, role: lead.role, label: lead.label, actions: lead.actions } }),
      ...(adoptions.length > 0 && { adoptions }),
      ...(moved.length > 0 && { reassignments: moved }),
    };
  }

  /** How what the owner allowed a run stands, for a list of runs: read from the ledger alone, and it names no session. */
  brief(run: string, now = this.clock()): AutonomyBrief | null {
    const row = this.newest(run);
    if (!row) return null;
    const revision = Number(row.revision);
    return { why: this.stop(run, now), revision, until: Number(row.until), actsUsed: this.used(run, revision), actsMax: Number(row.acts_max) };
  }

  /**
   * The owner's view with what takes asking: whether the run's leader is there now, and whom the run would pass to,
   * in the order that is tried. A reading that decides nothing. What the last pass found of a leader that was gone is
   * left out once that leader is there again: until the next pass it would say what isn't so any more.
   */
  async shown(run: string): Promise<AutonomyView> {
    const led = this.deps.runs.run(run);
    if (!led || led.state === "ended") return this.view(run);
    // A policy that is paused or whose steps are used keeps its order: the owner can let it go on.
    const keeps = (at: number) => {
      const why = this.stop(run, at);
      const row = why === null || why === "paused" || why === "acts-used" ? this.newest(run) : undefined;
      return row ? policyOf(row) : null;
    };
    const orderAt = this.clock();
    const policy = keeps(orderAt);
    const next = policy && (await this.succession(run, policy));
    // The leader is asked for last: asking the others takes time, and one that came back in it isn't gone.
    const session = led.leader ? led.leaderSession : null;
    const presence = session ? await this.deps.presence(session) : null;
    // Read with nothing more to wait for. What was asked is told only of the leader and the policy it was asked of,
    // and the order only while that policy still keeps one: a withdrawal leaves the revision as it was.
    const readAt = this.clock();
    const kept = keeps(readAt);
    const view = this.view(run);
    const now = this.deps.runs.run(run);
    if (now?.leader !== led.leader || now.leaderSession !== led.leaderSession || now.state === "ended") return view;
    const { handoff, ...rest } = view;
    return {
      ...rest,
      leads: session && led.leader && presence ? { session, designation: led.leader, presence, readAt } : null,
      ...(next && kept?.revision === policy.revision && { succession: { readAt: orderAt, off: next.off, held: next.held, order: next.candidates } }),
      ...(handoff && presence !== "here" && { handoff }),
    };
  }

  // ---- the owner's decisions ----

  /** The owner writes a run's policy, or withdraws the one that stands. Anything else is refused as invalid. */
  owner(input: unknown): AutonomyView {
    const parsed = ownerCommand.safeParse(input);
    if (!parsed.success) return refuse("invalid", "Check the policy's limits: its time and the sessions it names.");
    const command = parsed.data;
    askFirst(this.db);
    writeTransaction(this.db, () => {
      // Read here, with the write lock held and nothing more to wait for: what was asked first takes time, and a
      // policy that ran out in it no longer stands when this decides whether the one the form showed still does.
      const now = this.clock();
      const run = this.deps.runs.run(command.run);
      if (!run) return refuse("unknown", "There's no such run.");
      const current = this.newest(run.id);
      if (command.action === "withdraw") {
        if (!current || Number(current.revision) !== command.revision) return refuse("stale", "The policy changed since the page showed it. Read it again.");
        if (current.withdrawn_at === null)
          this.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = ?").run(now, run.id, command.revision);
        return;
      }
      if (run.state === "ended") return refuse("run-ended", "This run has ended.");
      if (Number(current?.revision ?? 0) !== command.revision) return refuse("stale", "The policy changed since the page showed it. Read it again.");
      const stands = !!current && current.withdrawn_at === null && Number(current.until) > now;
      if (command.standing !== stands)
        return refuse(
          "stale",
          stands ? "The policy changed since the page showed it. Read it again." : "What was allowed has ended since the page showed it. Read it again.",
        );
      // The end the policy has is kept unless the owner asked for another. With none that stands there is none to keep.
      if (command.minutes === null && !stands) return refuse("invalid", "Say for how long to allow it.");
      this.write(run, command.revision + 1, command, now, command.minutes === null ? Number(current?.until) : now + command.minutes * 60_000);
    });
    this.deps.onChange?.();
    return this.view(command.run);
  }

  /**
   * The owner starts a run and says in the same act what it may do without asking: one decision, so a run never
   * starts without the policy the owner gave with its goal, and a policy that can't be written starts no run.
   * `begin` starts the run (TeamRuns.start) and joins this transaction.
   */
  start<R extends { id: string }>(begin: () => R, policy: unknown): R {
    const parsed = first.safeParse(policy);
    if (!parsed.success) return refuse("invalid", "Check the policy's limits: its time and the sessions it names.");
    askFirst(this.db);
    const run = writeTransaction(this.db, () => {
      const now = this.clock();
      const started = begin();
      this.write(started, 1, parsed.data, now, now + parsed.data.minutes * 60_000);
      return started;
    });
    this.deps.onChange?.();
    return run;
  }

  private write(run: { id: string }, revision: number, command: Omit<Written, "minutes">, now: number, until: number) {
    if (new Set(command.workers).size !== command.workers.length || new Set(command.standby).size !== command.standby.length)
      return refuse("invalid", "Name each session once.");
    // Handing a task away from a worker that is there is built and not yet independently reviewed (ADR 0011, decision
    // 5). An engine that isn't told it is qualified writes no policy that says it, whoever asks.
    if (command.reassignments > 0 && !this.deps.qualified?.reassignment)
      return refuse("not-qualified", "Handing tasks to other sessions isn't available in this Agent Connector yet. Nothing was written.");
    // That a workstream's run may be handed on is said for the role its leader holds as this is written, and kept
    // with the actions that role has now: what the owner allowed is what stood in front of them, and no more.
    let handoff: WorkstreamHandoff | null = null;
    if (command.workstreamHandoff) {
      const led = this.deps.runs.run(run.id)?.leader;
      const lead = led ? this.deps.claims.scopedLead(led) : null;
      if (!lead) return refuse("invalid", "Only a workstream's run that has a leader can be allowed to pass to another session.");
      if (lead.role !== command.workstreamHandoff.role) return refuse("stale", "The run's leader changed since the page showed it. Read it again.");
      handoff = { role: lead.role, actions: lead.actions, endOpen: command.workstreamHandoff.endOpen };
    }
    // Said only where it is said: a policy without the term is written as it always was. A revision is fixed from the
    // statement that writes it, so the term is part of that statement.
    const more = command.reassignments > 0 ? { column: ", reassignments", mark: ", ?", value: [command.reassignments] } : { column: "", mark: "", value: [] };
    this.db
      .prepare(
        `INSERT INTO team_autonomy(run, revision, written_at, until, workers, reviewers, standby, succession, scoped_handoff, end_claims, replaces_stopped, grace_ms, acts_max, review_rounds, coordinator_wakes, arbiter_wakes, adopts${more.column})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${more.mark})`,
      )
      .run(
        run.id,
        revision,
        now,
        until,
        JSON.stringify(command.workers),
        command.reviewers,
        JSON.stringify(command.standby),
        command.succession,
        handoff && JSON.stringify(handoff),
        command.endGoneClaims ? 1 : 0,
        command.replaceStopped ? 1 : 0,
        command.graceMinutes * 60_000,
        command.actsMax,
        command.reviewRounds,
        command.coordinatorWakes,
        command.arbiterWakes,
        command.adoption ? 1 : 0,
        ...more.value,
      );
    this.deps.wrote?.(run.id, now);
  }

  // ---- the leader's part ----

  /**
   * What the run's leader is told of its own run: the turns used and left under the owner's limit, and what the
   * policy allows until when. It reads and changes nothing: the limit is the owner's to set, once for the whole run,
   * and a leader paces its work inside it. Refused with the same words whatever the reason.
   */
  leader(caller: AgentCaller, command: LeaderCommand): Record<string, unknown> {
    askFirst(this.db);
    try {
      // One reading of the ledger, as the designation's own check asks for: it writes nothing.
      return writeTransaction(this.db, () => {
        const now = this.clock();
        const run = this.leading(caller, command);
        const policy = this.standing(run.id, now);
        return {
          ok: true,
          state: run.state,
          // The limit is the most this run may use, never a number to reach. Only the owner changes it.
          turns: { used: run.turnsUsed, limit: run.turnLimit, left: Math.max(0, run.turnLimit - run.turnsUsed) },
          allowance: policy && {
            revision: policy.revision,
            until: new Date(policy.until).toISOString(),
            replacesWorkers: policy.workers.length > 0,
            appointsReviewers: policy.reviewers !== "off",
            failover: hands(policy, this.scopeOf(run.id) ?? ""),
            // After how many review rounds in a row without progress a task is held for this leader. 0: the owner decides disputes.
            reviewRounds: policy.reviewRounds,
            // How many times this run may wake the project's coordinator, each on one of its own turns. 0: it can't.
            coordinatorWakes: policy.coordinatorWakes,
            // How many times this run may wake an arbiter its leader asks, each on one of its own turns. 0: it can't.
            arbiterWakes: policy.arbiterWakes,
            // Whether this leader may adopt a task that is already under way in the run's part of the project.
            adoption: policy.adoption,
            // Only where the owner allowed handoffs and this engine carries them: how many, and how many are left.
            ...(policy.reassignments &&
              this.deps.qualified?.reassignment && {
                reassignments: {
                  max: policy.reassignments,
                  left: Math.max(0, policy.reassignments - handoffsUsed(this.db, run.id, policy.revision)),
                  to: policy.workers,
                },
              }),
          },
        };
      });
    } catch (error) {
      if (error instanceof ClaimError) return { ok: false, code: error.code, refused: error.message };
      throw error;
    }
  }

  /**
   * The run a call leads, by the check every call of a run's leader goes through, inside the caller's own
   * transaction: the run not ended, led by the designation the call names, that designation the caller's and usable
   * now, and an identity the engine derived itself. Refused with the same words whatever the reason.
   */
  leading(caller: AgentCaller, command: { run: string; designation: string }) {
    const run = this.deps.runs.run(command.run);
    if (
      !run ||
      run.state === "ended" ||
      run.leader !== command.designation ||
      run.leaderSession !== sessionKey(caller.principal) ||
      (caller.current && !caller.current()) ||
      !meetsTrust(caller.principal.trust, "corroborated")
    )
      return refuse("not-leading", "This is for the session that leads the run, under the designation it leads by. Call list_tasks.");
    this.deps.claims.checkDesignation(caller, run.project, command.designation, "oversee");
    return run;
  }

  // ---- the engine's part ----

  private record(run: string, revision: number, kind: AutonomyActKind, task: string | null, detail: Record<string, unknown>, reason: string, at: number) {
    this.db
      .prepare("INSERT INTO team_autonomy_acts(run, revision, kind, task, detail, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(run, revision, kind, task, JSON.stringify(detail), reason, at);
  }

  /** The runs whose newest revision may allow something now. Each is read again, in full, where an act is decided. */
  private runs(now: number): string[] {
    return (
      this.db
        .prepare(
          `SELECT p.run FROM team_autonomy p JOIN team_runs r ON r.id = p.run AND r.state = 'running'
            WHERE p.withdrawn_at IS NULL AND p.until > ? AND p.revision = (SELECT max(revision) FROM team_autonomy q WHERE q.run = p.run)
            ORDER BY r.started_at, r.id`,
        )
        .all(now) as Array<{ run: string }>
    ).map((r) => r.run);
  }

  /**
   * One pass, for the housekeeping timer: for each run with a policy that stands, the next step the owner's page
   * would offer and the policy allows. At most one act for a task in a pass, and each is decided again inside its own
   * transaction, from the ledger as it is then. A run that fails leaves the others their pass.
   */
  async pass(): Promise<number> {
    if (this.passing) return 0;
    this.passing = true;
    let acts = 0;
    const seen = new Set<string>();
    this.asked = seen;
    const looked = new Set<string>();
    try {
      for (const run of this.runs(this.clock())) {
        looked.add(run);
        try {
          acts += await this.passRun(run);
        } catch (error) {
          logOnce("team:autonomy", "[team] couldn't take a run's next allowed step: tried again at the next housekeeping pass", error);
        }
      }
    } finally {
      // What no pass asks about any more is no longer waited for: its count begins again if it comes back.
      for (const k of this.lastingSince.keys()) if (!seen.has(k)) this.lastingSince.delete(k);
      // A run this pass had no reason to look at has no handoff that waits under a policy.
      for (const run of this.handoffs.keys()) if (!looked.has(run)) this.handoffs.delete(run);
      this.passing = false;
    }
    if (acts) this.deps.onChange?.();
    return acts;
  }

  private async passRun(runId: string): Promise<number> {
    const policy = this.standing(runId);
    const run = this.deps.runs.run(runId);
    const passes = !!policy && !!run && hands(policy, this.scopeOf(runId) ?? "");
    if (!passes) this.handoffs.delete(runId);
    if (!policy || !run) return 0;
    const wakes = this.deps.wakes.list({ run: runId });
    if (passes && (await this.failover(run, policy, wakes))) return 1;
    let acts = 0;
    for (const shown of this.deps.claims.runTasks(runId)) {
      if (!approved(shown)) continue;
      if (policy.workers.length && (await this.replaceWorker(run, policy, shown, wakes))) acts++;
      else if (policy.replaceStopped && (await this.offerAgain(run, policy, shown))) acts++;
      // Also with no reviewer rule, where the engine has headless sessions: a named reviewer's own session may be taken
      // up again under the task's worker delegation, which names nobody (nameReviewer stops there without a rule).
      else if ((policy.reviewers !== "off" || this.headless) && (await this.nameReviewer(run, policy, shown, wakes))) acts++;
    }
    return acts;
  }

  /**
   * The wake-up that waits for a session because it is closed or may not be written to: any of the leader's, or the
   * one that asks it for `reasons` on `task`. A session is never replaced in one part for what waits for it in another.
   *
   * One whose message may or may not have arrived is such a wait too, and so is one that waits behind it: it is never
   * sent again, so a session that went away before it read its tasks would otherwise be waited for without end. That
   * says nothing of the session: every caller asks apart from this whether it is gone, or silent (`silentSince`).
   */
  private heldFor(run: string, wakes: TeamWake[], recipient: string, task?: string, reasons?: readonly string[]): TeamWake | undefined {
    const behind = wakes.some((w) => w.recipient === recipient && lost(w));
    return this.asking(
      run,
      wakes,
      recipient,
      (w) => lost(w) || (w.state === "waiting" && (w.hold === "closed" || w.hold === "not-permitted" || (behind && w.hold === "outstanding"))),
      task,
      reasons,
    );
  }

  /** The run's first wake-up to a session of which this holds: any of them, or one that asks it for `reasons`, on `task` where one is named. */
  private asking(run: string, wakes: TeamWake[], recipient: string, holds: (w: TeamWake) => boolean, task?: string, reasons?: readonly string[]) {
    return wakes.find(
      (w) =>
        w.run === run &&
        w.recipient === recipient &&
        holds(w) &&
        w.causes.some((c) => (task === undefined || c.task === task) && (!reasons || reasons.includes(c.reason))),
    );
  }

  /**
   * Since when a session that is there has been silent with a wake-up that may or may not have arrived, where that one,
   * or one that waits behind it, asks it for `reasons`; or null. Nothing more is ever sent to such a session, so its
   * part would wait without end. It is not asked again: its part goes to another, and what it is then told it may no
   * longer take, so nothing is done twice if the message did arrive. One that read its tasks has settled that wake-up.
   * One that is in a turn isn't silent, and a session of which that can't be asked is left alone. For half an hour it
   * may be at the message in a turn that no record tells of, also where it had another meanwhile.
   */
  private silentSince(
    run: string,
    wakes: TeamWake[],
    session: string,
    naming: "set-agent" | "set-reviewer",
    task?: string,
    reasons?: readonly string[],
  ): number | null {
    const sent = wakes.find((w) => w.recipient === session && lost(w));
    if (!sent || this.deps.inTurn?.(session) !== false) return null;
    const tried = sent.triedAt ?? sent.createdAt;
    if (this.clock() - tried < SIGN_OF_LIFE_MS) return null;
    const waits = this.asking(run, wakes, session, (w) => w === sent || (w.state === "waiting" && w.hold === "outstanding"), task, reasons);
    return waits ? Math.max(tried, this.partSince(run, task, naming)) : null;
  }

  /**
   * `at`, since when a session has stopped, unless its client shows it at work now, or it may only be silent and nobody
   * can tell whether it is there: nobody is replaced on that. Asked when a pass finds it, and again as the last thing
   * before the act, which takes its time to come to.
   */
  private async ifIdle(session: string, at: number | null, wakes: TeamWake[]): Promise<number | null> {
    if (at === null) return null;
    if (wakes.some((w) => w.recipient === session && lost(w)) && (await this.deps.presence(session)) !== "here") return null;
    return (await this.deps.working?.(session)) ? null : at;
  }

  /**
   * Since when a session that is there has stopped with `reasons` left to do, or null: it hasn't, it is in a turn, or
   * the owner's policy doesn't have such a session replaced. It stopped where its provider stopped its last turns, so
   * that its wake-up waits (src/team-provider-stops.ts), where it has been silent with a wake-up that may not have
   * reached it (`silentSince`), or where `listed`, the record of what it left undone after it was asked twice or gave
   * back, says so. Its provider may have stopped it before it was given this to do: then it
   * counts from there (`partSince`). Every time here is stored, so a restart doesn't begin it again.
   */
  private stoppedSince(
    run: string,
    policy: AutonomyPolicy,
    wakes: TeamWake[],
    session: string,
    listed: number | null,
    task?: string,
    reasons?: readonly string[],
  ): number | null {
    if (!policy.replaceStopped || this.deps.inTurn?.(session)) return null;
    const silent = this.silentSince(run, wakes, session, "set-agent", task, reasons);
    if (silent !== null) return silent;
    const held = this.asking(run, wakes, session, (w) => w.state === "waiting" && PROVIDER_HOLDS.includes(w.hold ?? ""), task, reasons);
    const stop = held ? this.deps.stop?.(session) : null;
    if (!held) return listed;
    return stop ? Math.max(stop.since, this.partSince(run, task, "set-agent")) : null;
  }

  /**
   * Since when the one who has it has a part of a run: a task, as its worker, holder (`set-agent`) or reviewer, whose
   * part begins with each proposal anew, or without one, leading the run.
   */
  private partSince(run: string, task: string | undefined, naming: "set-agent" | "set-reviewer"): number {
    const row =
      task === undefined
        ? this.db.prepare("SELECT max(r.started_at, d.created_at) AS at FROM team_runs r JOIN work_designations d ON d.id = r.leader WHERE r.id = ?").get(run)
        : this.db
            .prepare(
              `SELECT max(t.created_at,
                 coalesce((SELECT max(e.at) FROM team_run_events e WHERE e.run = t.run AND e.action = $naming AND json_extract(e.detail, '$.task') = t.task), 0),
                 CASE $naming WHEN 'set-agent' THEN coalesce((SELECT max(c.acquired_at) FROM work_claims c WHERE c.task = t.task AND c.state = 'active'), 0)
                   ELSE coalesce((SELECT max(p.at) FROM work_proposals p WHERE p.task = t.task AND p.state = 'pending'), 0) END) AS at
                FROM team_run_tasks t WHERE t.task = $task AND t.run = $run`,
            )
            .get({ $naming: naming, $task: task, $run: run });
    return Number((row as { at: number } | undefined)?.at ?? 0);
  }

  /**
   * Whether a session could take anything up now as far as its provider goes: it isn't waited for itself after its
   * provider stopped it, and the last that is known of its agent's account isn't a usage limit. Naming one that can't
   * work in the place of one that can't is no help, and neither is one that nothing can be sent to (`unsure`).
   */
  private usable(session: string): boolean {
    const now = this.clock();
    const stop = this.deps.stop?.(session);
    return !(stop && now - stop.last < stop.wait) && !usageSpent(this.db, agentOf(session), now);
  }

  /** Whether a wake-up of any run may or may not have reached this session: until that is settled nothing else is sent to it. */
  private unsure(session: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM team_wakes WHERE recipient = ? AND state = 'uncertain' AND settled_at IS NULL").get(session);
  }

  /** Whether `session` has one of `reasons` to do on `task` now, by the run's own rule for who owes what. */
  private asks(run: string, task: string, session: string, reasons: readonly string[]): boolean {
    // What its holder waits on in the background isn't asked of it until that is due (src/team-waits.ts): a session
    // that started its tests and went is no worker to replace while they run.
    return this.deps.claims.owes(run, task).some((o) => o.session === session && reasons.includes(o.reason) && o.stop?.why !== BACKGROUND_WAIT);
  }

  /** When a session took up the review of a proposal that it has open now, or 0. */
  private takenUp(proposal: string | undefined, session: string): number {
    if (proposal === undefined) return 0;
    const row = this.db.prepare("SELECT max(taken_at) AS at FROM work_reviews WHERE proposal = ? AND session = ? AND state = 'active'").get(proposal, session);
    return Number((row as { at: number | null }).at ?? 0);
  }

  /** The place in the ledger from which the task's reviewer is the one named now. Another naming, another place. */
  private reviewerSince(task: string): number | null {
    const row = this.db.prepare("SELECT review_cutoff FROM team_run_tasks WHERE task = ?").get(task) as { review_cutoff: number | null } | undefined;
    return row?.review_cutoff == null ? null : Number(row.review_cutoff);
  }

  /**
   * How long something has held, pass after pass, without a pass that found it otherwise or couldn't tell: null while
   * it doesn't hold, or can't be told now. `holds` null: it can't be told now. That ends the count as surely as a pass
   * that found it otherwise does, since nobody knows what was so in between: only time it was seen to hold through is
   * counted. Kept in memory only: after a restart the count begins again, so a restart can delay an act and never
   * hasten one.
   */
  private lasting(run: string, what: string, holds: boolean | null): number | null {
    const k = `${run}\n${what}`;
    this.asked.add(k);
    if (!holds) this.lastingSince.delete(k);
    if (!holds) return null;
    const now = this.clock();
    const since = this.lastingSince.get(k) ?? now;
    this.lastingSince.set(k, since);
    return now - since;
  }

  /** What has held for one thing goes on for another that it now holds for, with the time it has lasted. A pass that finds it otherwise, or doesn't ask, ends it as ever. */
  private lastsOn(run: string, was: string, is: string) {
    const since = this.lastingSince.get(`${run}\n${was}`);
    if (since === undefined) return;
    this.lastingSince.set(`${run}\n${is}`, since);
    this.asked.add(`${run}\n${is}`);
  }

  /**
   * How long `session` has been gone for `what`, by its integration's own verdict given now and at every pass since
   * the first: a session that closed a moment ago, however long something waited for it while it was busy, has been
   * gone for a moment. Null while it is there, or that can't be told.
   */
  private async goneFor(run: string, what: string, session: string): Promise<number | null> {
    const presence = await this.deps.presence(session);
    return this.lasting(run, `${what}\n${session}`, presence === "gone" ? true : presence === "here" ? false : null);
  }

  /** The sessions an act already took off a task: none is named for it again by the engine. */
  private removed(run: string, task: string, kinds: readonly AutonomyActKind[]): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT json_extract(detail, '$.from') AS was FROM team_autonomy_acts WHERE run = ? AND task = ? AND kind IN (${kinds.map(() => "?").join(", ")})`,
      )
      .all(run, task, ...kinds) as Array<{ was: string | null }>;
    return new Set(rows.flatMap((r) => (r.was ? [r.was] : [])));
  }

  /**
   * The time an act is recorded at, taken as the last thing before it is written: the policy must stand then. One
   * that ended while the act's own reads and writes ran undoes them all.
   */
  private stamp(run: string, revision: number): number {
    const at = this.clock();
    if (this.standing(run, at)?.revision !== revision) throw new Undone();
    return at;
  }

  /**
   * One act, decided again from the ledger as it is inside its own transaction. `decide` answers null to leave
   * everything as it is. What it answers makes the change and then asks `stamp` for the act's time, after everything
   * else it reads or writes.
   */
  private act(run: string, revision: number, decide: () => ((stamp: () => number) => void) | null): boolean {
    askFirst(this.db);
    return writeTransaction(this.db, () => {
      // A lookup that began before the policy's time was up never acts after it: asked here before anything is read,
      // and once more where the act is written.
      const policy = this.standing(run, this.clock());
      if (!policy || policy.revision !== revision) return false;
      const apply = decide();
      if (!apply) return false;
      try {
        apply(() => this.stamp(run, revision));
        return true;
      } catch (error) {
        // The owner's own path refused it: a claim came to be held meanwhile, a session joined another run. Nothing
        // was written for this act, and what the path wrote before it threw is undone with the transaction.
        if (error instanceof ClaimError) throw new Undone();
        throw error;
      }
    });
  }

  private tried(decide: () => boolean): boolean {
    try {
      return decide();
    } catch (error) {
      if (error instanceof Undone) return false;
      throw error;
    }
  }

  // ---- who could be named: one reading for the act and for the readiness check (`unattended`) ----

  /**
   * The sessions a policy lets stand in for a task's named worker, in the owner's order: listed in the project now,
   * not the worker itself, not the task's reviewer, and none an act already took off the task. Whether each is there
   * is asked by whoever reads this, one at a time.
   */
  private async workerPool(run: { id: string; project: string }, policy: AutonomyPolicy, shown: TeamTaskView, named: string): Promise<string[]> {
    const before = this.removed(run.id, shown.task, ["replace-worker"]);
    const listed = new Set((await this.deps.claims.candidates(run.project)).map((c) => c.session));
    return policy.workers.filter((to) => !(to === named || to === shown.reviewer || before.has(to) || !listed.has(to)) && this.usable(to) && !this.unsure(to));
  }

  /**
   * The sessions that could be named to review a task now, in the order they would be tried: designated to review in
   * the project, apart from the task's worker and its named reviewer, not the run's leader, able to take the review
   * by the checks a review is taken by, and listed by their integration now. Another provider's first where the owner
   * prefers that, and only those where the owner requires it.
   */
  private async reviewerPool(
    run: { id: string; project: string; leaderSession: string | null },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    named: string | null,
    presence: (session: string) => Promise<Presence> = this.deps.presence,
  ): Promise<Array<{ session: string; cross: boolean; open: number }>> {
    const worker = shown.claim?.session ?? shown.proposal?.by ?? shown.reservedFor;
    const before = this.removed(run.id, shown.task, ["replace-reviewer"]);
    const provider = (s: string) => this.deps.provider?.(agentOf(s)) ?? agentOf(s);
    // The sessions the owner designated to review in this project, oldest designation first, with how many reviews each has open.
    const designated = this.db
      .prepare(
        `SELECT d.session, min(d.created_at) AS since,
                (SELECT count(*) FROM work_reviews r WHERE r.session = d.session AND r.state = 'active') AS open
           FROM work_designations d WHERE d.project = ? AND d.state = 'live' GROUP BY d.session ORDER BY since, d.session`,
      )
      .all(run.project) as Array<{ session: string; since: number; open: number }>;
    const able: Array<{ session: string; cross: boolean; open: number }> = [];
    for (const d of designated) {
      if (d.session === named || d.session === worker || d.session === shown.reservedFor || before.has(d.session)) continue;
      // Never the run's own leader, by the engine's choice: it planned the work and handed it out. The owner may name it.
      if (d.session === run.leaderSession) continue;
      // The checks a review is taken by: its access, a role that reaches this task, that it is apart from every holder,
      // and that its client offers it the review tool.
      if (this.reviewerCannot(d.session, shown.task) !== null || !this.usable(d.session) || this.unsure(d.session)) continue;
      // Named only when its integration lists it now: one that can't be told of is no better than the one replaced.
      if ((await presence(d.session)) !== "here") continue;
      able.push({ session: d.session, cross: !!worker && provider(d.session) !== provider(worker), open: Number(d.open) });
    }
    const pool = policy.reviewers === "require-cross-provider" ? able.filter((c) => c.cross) : able;
    // Another provider's first where the owner prefers that, then whoever has the fewest reviews open. The sort is stable.
    if (policy.reviewers !== "any") pool.sort((a, b) => Number(b.cross) - Number(a.cross) || a.open - b.open);
    else pool.sort((a, b) => a.open - b.open);
    return pool;
  }

  /**
   * The sessions a run may pass to under a policy, in the order they are tried: the owner's standbys in the owner's
   * order, then, only where the policy says so, the sessions that know the run's work, most familiar first.
   */
  private successionOrder(run: string, policy: AutonomyPolicy): Array<readonly [session: string, listed: boolean]> {
    const known = policy.succession === "familiar" ? this.deps.leadership.familiar(run).filter((s) => !policy.standby.includes(s)) : [];
    return [...policy.standby.map((s) => [s, true] as const), ...known.map((s) => [s, false] as const)];
  }

  /**
   * What keeps a session from being handed a run now, before the write's own checks: whether it is there, and each
   * requirement of leading that bars it. Nobody is named that isn't known to be there. Beyond that, what is missing
   * bars anybody, and what can't be told bars a session the owner didn't list (src/team-leadership.ts, `bars`).
   */
  private async considered(target: LeadTarget, to: string, listed: boolean): Promise<{ presence: Presence; lacks: LeadershipRequirement[] }> {
    const presence = await this.deps.presence(to);
    const reading = await this.deps.leadership.eligibility(target, to, { presence });
    const lacks = reading.requirements.filter((r) => bars(r, listed) || (r.id === "open" && r.state !== "met"));
    if (!this.usable(to))
      lacks.push({ id: "open", state: "missing", says: "Its provider doesn't let it work now: a usage limit, or an error, ended the last turn." });
    if (this.unsure(to))
      lacks.push({ id: "open", state: "missing", says: "A wake-up may or may not have reached it, and nothing else is sent to it until that is settled." });
    return { presence, lacks };
  }

  /**
   * For a workstream's run, why nobody at all could be named under the owner's word for it, or null: the leader's
   * role is no longer the one the owner allowed with the actions it had, or something is open under the leader and
   * the owner didn't allow ending it.
   */
  private heldBy(led: string, terms: WorkstreamHandoff | null): NonNullable<LeaderHandoff["held"]> | null {
    if (!terms) return null;
    const lead = this.deps.claims.scopedLead(led);
    if (!lead || lead.role !== terms.role || !sameActions(lead.actions, terms.actions)) return "role-changed";
    return !terms.endOpen && lead.open ? "open-work" : null;
  }

  /**
   * Whom a run would pass to under a policy if its leader were gone, in the order the handover tries them, read as
   * things are now. One reading for the owner's view (`shown`) and the readiness check (`unattended`), so the two
   * can't say different things of the same moment.
   */
  private async succession(runId: string, policy: AutonomyPolicy): Promise<Unattended["succession"] | null> {
    const run = this.deps.runs.run(runId);
    const scope = this.scopeOf(runId);
    if (!run || scope === undefined) return null;
    // Whether it passes to anybody is the acts' own question (`hands`). Which of its two halves says no is for the owner to read.
    const off = hands(policy, scope) ? null : policy.standby.length === 0 && policy.succession !== "familiar" ? "nobody-named" : "workstream-word";
    const target = { project: run.project, scope, run: run.id };
    const candidates: Unattended["succession"]["candidates"] = [];
    if (!off)
      for (const [session, listed] of this.successionOrder(run.id, policy)) {
        if (session === run.leaderSession) continue;
        candidates.push({ session, listed, ...(await this.considered(target, session, listed)) });
      }
    return { off, held: !off && run.leader ? this.heldBy(run.leader, scope ? policy.workstreamHandoff : null) : null, candidates };
  }

  /**
   * What the policy that stands would do for a run left unattended, read as things are now: who would be handed the
   * run if its leader were gone, and for each task the engine acts on by itself who could stand in for its worker
   * and who could review it. Null where no policy stands: then nothing is done without asking.
   *
   * A reading, for the readiness check (src/team-overnight.ts). It is made by the helpers the acts themselves use,
   * so it says what a pass would find now, and it decides nothing: no grace time is counted, nobody is named,
   * nothing is recorded, and each act still reads everything again inside its own write. A session that would be
   * named here may not be named when the time comes.
   */
  async unattended(runId: string): Promise<Unattended | null> {
    const policy = this.standing(runId);
    const run = this.deps.runs.run(runId);
    const scope = this.scopeOf(runId);
    if (!policy || !run || scope === undefined) return null;
    // One answer for a session within this reading: the same question is asked for several tasks.
    const asked = new Map<string, Promise<Presence>>();
    const presence = (session: string) => asked.get(session) ?? asked.set(session, this.deps.presence(session)).get(session)!;

    const succession = await this.succession(runId, policy);
    if (!succession) return null;

    const tasks: Unattended["tasks"] = [];
    for (const shown of this.deps.claims.runTasks(runId)) {
      if (!approved(shown)) continue;
      const holds = shown.claim?.state === "active";
      const named = shown.reservedFor;
      const replacements: string[] = [];
      if (named) for (const to of await this.workerPool(run, policy, shown, named)) if ((await presence(to)) === "here") replacements.push(to);
      tasks.push({
        task: shown.task,
        key: shown.key,
        worker: holds ? (shown.claim?.session ?? null) : named,
        holds,
        kept: keptClaim(policy, shown),
        replacements,
        reviewer: shown.reviewer,
        reviewers: policy.reviewers === "off" ? [] : (await this.reviewerPool(run, policy, shown, shown.reviewer, presence)).map((c) => c.session),
      });
    }
    return {
      revision: policy.revision,
      succession,
      tasks,
    };
  }

  private async replaceWorker(run: { id: string; project: string }, policy: AutonomyPolicy, shown: TeamTaskView, wakes: TeamWake[]): Promise<boolean> {
    const named = shown.reservedFor;
    if (shown.claim?.state === "active") return !keptClaim(policy, shown) && this.endGoneClaim(run, policy, shown, shown.claim, wakes);
    if (!named) return false;
    // Something waits for it as this task's worker: the task stopped at it, or what asks it for the task can't reach it.
    const waits = (t: TeamTaskView, w: TeamWake[]) => (!!t.listed && workerStopped(t.listed)) || !!this.heldFor(run.id, w, named, t.task, ASKED_OF_WORKER);
    const gone = waits(shown, wakes) ? await this.goneFor(run.id, `worker\n${shown.task}`, named) : null;
    // Or it is there and has stopped, and the owner has that replaced too: since its provider stopped it, or since the
    // task was listed for what it left. One whose claim on this task was ended for that has had its grace time.
    const since = (t: TeamTaskView, w: TeamWake[]) => {
      const left = t.listed && workerStopped(t.listed) ? (this.endedFor(run.id, t, named) ? 0 : t.listed.at) : null;
      return this.stoppedSince(run.id, policy, w, named, left, t.task, ASKED_OF_WORKER);
    };
    const stopped = gone === null ? await this.ifIdle(named, since(shown, wakes), wakes) : null;
    const lasted = gone ?? (stopped === null ? null : this.clock() - stopped);
    if (lasted === null || lasted < policy.graceMs) return false;
    // In the owner's order. One the owner's own path refuses, as a session that works in another run is, leaves the next its turn.
    for (const to of await this.workerPool(run, policy, shown, named)) {
      if ((await this.deps.presence(to)) !== "here") continue;
      // How the session is listed now, so the transaction that names it also makes its offer.
      await this.deps.claims.readForTask(shown.task, to);
      if ((await this.deps.presence(to)) !== "here") continue;
      // Read again after every other lookup, as the last thing before the act: a worker that came back while they
      // ran keeps its task.
      const still = gone !== null ? await this.goneFor(run.id, `worker\n${shown.task}`, named) : await this.ifIdle(named, stopped, wakes);
      if (still === null) return false;
      const done = this.tried(() =>
        this.act(run.id, policy.revision, () => {
          const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
          if (!unchanged(again, shown) || again.reservedFor !== named || again.claim?.state === "active" || again.reviewer === to) return null;
          const now = this.deps.wakes.list({ run: run.id });
          if (gone !== null ? !waits(again, now) : since(again, now) === null) return null;
          return (stamp) => {
            const reason = gone !== null ? ENGINE_REASONS.workerGone : ENGINE_REASONS.workerStopped;
            this.deps.runs.setAgent(shown.task, to, { policy: policy.revision, reason });
            this.record(run.id, policy.revision, "replace-worker", shown.task, { from: named, to, listed: again.listed?.reason ?? null }, reason, stamp());
          };
        }),
      );
      if (done) return true;
    }
    return false;
  }

  /**
   * Offers a task again to the worker it names. That turned it down or let its offer end, as one does whose hands are
   * full, and nobody could be named in its place. It is asked once it holds nothing and is offered nothing any more, a
   * few times at most. The owner approved this session for the task, and nothing here names another. An offer that
   * the owner or a leader ended, or a task that was given back, is never made again by this.
   */
  private async offerAgain(run: { id: string }, policy: AutonomyPolicy, shown: TeamTaskView): Promise<boolean> {
    const named = shown.reservedFor;
    if (!named || !shown.listed || this.clock() - shown.listed.at < policy.graceMs) return false;
    const free = (t: TeamTaskView | undefined) =>
      !!t?.listed?.id &&
      t.listed.id === shown.listed!.id &&
      t.reservedFor === named &&
      this.turnedDown(t, named) &&
      this.handsFree(named) &&
      this.offeredAgain(run.id, shown.task, named) < OFFERS_AGAIN &&
      !this.deps.inTurn?.(named) &&
      this.usable(named) &&
      !this.unsure(named);
    if (!free(shown) || (await this.deps.presence(named)) !== "here") return false;
    await this.deps.claims.readForTask(shown.task, named);
    if (await this.deps.working?.(named)) return false;
    return this.tried(() =>
      this.act(run.id, policy.revision, () => {
        const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
        if (!free(again)) return null;
        return (stamp) => {
          const reason = ENGINE_REASONS.workerFree;
          this.deps.claims.offerAgainUnder({ policy: policy.revision, reason }, shown.task, shown.listed!.id);
          this.record(run.id, policy.revision, "offer-again", shown.task, { to: named, listed: shown.listed!.reason }, reason, stamp());
        };
      }),
    );
  }

  /**
   * Whether a task is listed because this session declined its offer itself, or let it end unanswered. The listing says
   * so: a claim that came after that offer, and ended, is another listing and the owner's. Both are written as the offer ends.
   */
  private turnedDown(t: TeamTaskView, session: string): boolean {
    const state = t.listed?.reason === "offer-declined" ? "declined" : t.listed?.reason === "offer-expired" ? "expired" : null;
    if (state === null) return false;
    const last = this.db.prepare("SELECT session, state, reason FROM work_offers WHERE task = ? ORDER BY ended_at DESC, created_at DESC LIMIT 1").get(t.task);
    const offer = last as { session: string; state: string; reason: string | null } | undefined;
    return offer?.session === session && offer.state === state && (state === "expired" || offer.reason === "session-declined");
  }

  /** Whether a session holds no task and is offered none, in any project. */
  private handsFree(session: string): boolean {
    return !this.db
      .prepare("SELECT 1 FROM work_claims WHERE session = ?1 AND state = 'active' UNION ALL SELECT 1 FROM work_offers WHERE session = ?1 AND state = 'pending'")
      .get(session);
  }

  private offeredAgain(run: string, task: string, session: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM team_autonomy_acts WHERE run = ? AND task = ? AND kind = 'offer-again' AND json_extract(detail, '$.to') = ?")
      .get(run, task, session);
    return Number((row as { n: number }).n);
  }

  /** Whether a session of the owner's list is there now that could be named in this one's place. */
  private async somebody(run: { id: string; project: string }, policy: AutonomyPolicy, shown: TeamTaskView, named: string): Promise<boolean> {
    for (const to of await this.workerPool(run, policy, shown, named)) if ((await this.deps.presence(to)) === "here") return true;
    return false;
  }

  /** Whether the task is listed because the engine itself ended this session's claim on it, which it does after the grace time: the last claim there was, not one from before. */
  private endedFor(run: string, t: TeamTaskView, session: string): boolean {
    return (
      !!t.listed?.reason.startsWith("claim-") &&
      this.db
        .prepare(`SELECT 1 FROM team_autonomy_acts WHERE run = ?1 AND task = ?2 AND kind = 'end-claim' AND json_extract(detail, '$.from') = ?3 AND at <= ?4
             AND json_extract(detail, '$.claim') = (SELECT id FROM work_claims WHERE task = ?2 ORDER BY acquired_at DESC LIMIT 1)`)
        .get(run, t.task, session, t.listed.at) !== undefined
    );
  }

  /**
   * Where the owner allowed it: the claim of a worker that is gone is ended, as the owner's page would end it, so the
   * next pass can name another session for the task. Only while the holder has something to do on it that it can't be
   * asked for: a proposal that waits for its review needs nothing of its worker, and is left alone. So is the claim of
   * one that is there and has stopped, unless the owner has those replaced as well: it may come back to its work, and
   * what it then writes under the ended claim is refused.
   */
  private async endGoneClaim(
    run: { id: string; project: string },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    claim: NonNullable<TeamTaskView["claim"]>,
    wakes: TeamWake[],
  ): Promise<boolean> {
    const holder = claim.session;
    // The task's own work is the holder's to do now (not its review's, and not a part the session has elsewhere in
    // the run), and what asks it for that can't reach it or got no answer.
    const left = (t: TeamTaskView) => t.listed?.reason === "stalled" && ASKED_OF_HOLDER.includes(t.listed.last ?? "");
    const reached = (t: TeamTaskView, w: TeamWake[]) =>
      this.asks(run.id, t.task, holder, ASKED_OF_HOLDER) &&
      (!!this.heldFor(run.id, w, holder, t.task, ASKED_OF_HOLDER) || t.listed?.reason === "worker-cannot-report" || left(t));
    const gone = reached(shown, wakes) ? await this.goneFor(run.id, `holder\n${shown.task}`, holder) : null;
    const since = (t: TeamTaskView, w: TeamWake[]) =>
      this.asks(run.id, t.task, holder, ASKED_OF_HOLDER)
        ? this.stoppedSince(run.id, policy, w, holder, left(t) ? t.listed!.at : null, t.task, ASKED_OF_HOLDER)
        : null;
    const stopped = gone === null ? await this.ifIdle(holder, since(shown, wakes), wakes) : null;
    const lasted = gone ?? (stopped === null ? null : this.clock() - stopped);
    if (lasted === null || lasted < policy.graceMs) return false;
    // A claim is ended for one that is there only where another session can have the task: there is nothing to gain by
    // taking it from one that may yet go on.
    if (gone === null && !((await this.somebody(run, policy, shown, holder)) && (await this.ifIdle(holder, stopped, wakes)) !== null)) return false;
    const waits = (t: TeamTaskView, w: TeamWake[]) => (gone !== null ? reached(t, w) : since(t, w) !== null);
    const reason = gone !== null ? ENGINE_REASONS.holderGone : ENGINE_REASONS.holderStopped;
    try {
      // The claims' own transaction, as for the owner's button. Inside it, at its own time: the policy still stands,
      // the task is as the owner approved it, and its work still waits for the holder.
      let listed: string | null = null;
      const ended = this.deps.claims.revokeClaim(claim.id, {
        still: () => {
          const standing = this.standing(run.id, this.clock());
          const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
          if (standing?.revision !== policy.revision || !unchanged(again, shown) || again.claim?.id !== claim.id || again.claim.state !== "active")
            return false;
          if (!waits(again, this.deps.wakes.list({ run: run.id }))) return false;
          listed = again.listed?.reason ?? null;
          return true;
        },
        // After those reads and the ending itself: the policy once more, at the time the act is recorded at.
        made: () => {
          const at = this.clock();
          if (this.standing(run.id, at)?.revision !== policy.revision) throw new ClaimError("stale", "The run changed.");
          this.record(run.id, policy.revision, "end-claim", shown.task, { from: holder, claim: claim.id, listed }, reason, at);
        },
      });
      // Gone all this time, it is gone for the next pass too, which names another: that is one absence and one grace time.
      if (ended.state === "revoked" && gone !== null) this.lastsOn(run.id, `holder\n${shown.task}\n${holder}`, `worker\n${shown.task}\n${holder}`);
      return ended.state === "revoked";
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }

  /**
   * Why a task's proposal may need another reviewer named, as the ledger stands: before any question of how long it
   * has been so. Null where it waits for nobody, or for a reviewer who can still give its verdict. A verdict the named
   * reviewer gave meanwhile is never set aside: the proposal then asks nothing of it, and this answers null.
   */
  private reviewerNeed(run: string, t: TeamTaskView, wakes: TeamWake[]): "noReviewer" | "reviewerCannot" | "reviewerStalled" | "reviewerGone" | null {
    if (t.proposal?.state !== "pending") return null;
    const listed = t.listed;
    const named = t.reviewer;
    if (!named) return listed?.reason === "no-reviewer" ? "noReviewer" : null;
    if (!this.asks(run, t.task, named, ASKED_OF_REVIEWER)) return null;
    // What keeps it from this review now, by the checks a review is taken by. Asked first, whatever the task is listed
    // for: whether it is apart from the holders, or its part of the project can be read, are things that can't be told
    // now, and nobody is replaced for that, nor for an earlier stall while that is so.
    const stop = this.reviewerCannot(named, t.task);
    if (stop !== null && !REVIEWER_NEVER.includes(stop)) return null;
    if (listed?.reason === "reviewer-cannot-review") {
      // Only a reason that stays so.
      const why = stop ?? listed.last;
      return why !== null && REVIEWER_NEVER.includes(why) ? "reviewerCannot" : null;
    }
    if (listed?.reason === "stalled" && listed.last === "review-ready") return "reviewerStalled";
    // Its provider stopped it, and its review waits for that: it gives no verdict for now, as one that stalled.
    if (this.asking(run, wakes, named, (w) => w.state === "waiting" && PROVIDER_HOLDS.includes(w.hold ?? ""), t.task, ASKED_OF_REVIEWER))
      return "reviewerStalled";
    return this.heldFor(run, wakes, named, t.task, ASKED_OF_REVIEWER) ? "reviewerGone" : null;
  }

  /** Why a session can't take a task's review now: the claims' own checks, and whether its client offers it the review tool at all. */
  private reviewerCannot(session: string, task: string): string | null {
    return this.deps.claims.reviewerStop(session, task) ?? (this.deps.reviews?.(agentOf(session)) === false ? "no-tool" : null);
  }

  private async nameReviewer(
    run: { id: string; project: string; leaderSession: string | null },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    wakes: TeamWake[],
  ): Promise<boolean> {
    const need = this.reviewerNeed(run.id, shown, wakes);
    if (!need) return false;
    const named = shown.reviewer;
    // The same reviewer session across rounds: where the named reviewer is gone and the engine has headless sessions.
    // Only while it is known that it wasn't asked: one that may have the message already isn't given it a second time.
    const unasked = (w: TeamWake) => w.state === "waiting" && (w.hold === "closed" || w.hold === "not-permitted");
    let resumes =
      !!this.headless && !!named && !!shown.proposal && need === "reviewerGone" && !!this.asking(run.id, wakes, named, unasked, shown.task, ASKED_OF_REVIEWER);
    if (policy.reviewers === "off" && !resumes) return false;
    // A task that names nobody is given a reviewer at once. One that names somebody keeps it for the owner's grace
    // time, counted from when the reason was first found and through every pass since.
    // By reviewer and by naming: one the owner names in another's place begins its own time, also when it is a session
    // that was named before.
    const since = this.reviewerSince(shown.task);
    const what = `${need}\n${shown.task}\n${shown.proposal?.id}\n${named}\n${since}`;
    // Why the named reviewer's own session wasn't taken up again, where that was tried: kept with the act that names another.
    let notResumed: string | undefined;
    // Or it is there, and silent with a request that may not have reached it. Nobody is replaced for that by a pass
    // that can't tell whether it is there.
    let silent: number | null = null;
    // Or it stopped, by what it left undone or by its provider. Then it isn't at it now: not in a turn, by the records
    // or by its client. Only one that has been gone for the grace time is taken for stopped whatever its last signs say.
    const stopped = need === "reviewerStalled";
    let left = false;
    const atIt = async () => {
      if (!named) return false;
      if (!stopped) return silent !== null && (await this.ifIdle(named, silent, wakes)) === null;
      left = ((await this.goneFor(run.id, what, named)) ?? -1) >= policy.graceMs;
      return !left && (!!this.deps.inTurn?.(named) || !!(await this.deps.working?.(named)));
    };
    if (named) {
      const gone = need === "reviewerGone" ? await this.goneFor(run.id, what, named) : null;
      if (need === "reviewerGone" && gone === null && policy.reviewers !== "off")
        silent = await this.ifIdle(named, this.silentSince(run.id, wakes, named, "set-reviewer", shown.task, ASKED_OF_REVIEWER), wakes);
      if (silent !== null) resumes = false;
      const lasted =
        need === "reviewerGone"
          ? (gone ?? (silent === null ? null : this.clock() - silent))
          : need === "reviewerStalled"
            ? Math.min(
                // One that has taken the review up since has its time from there.
                this.clock() - this.takenUp(shown.proposal?.id, named),
                Math.max(
                  this.lasting(run.id, what, true) ?? 0,
                  this.clock() -
                    Math.max(shown.listed?.at ?? this.deps.stop?.(named)?.since ?? this.clock(), this.partSince(run.id, shown.task, "set-reviewer")),
                ),
              )
            : this.lasting(run.id, what, true);
      if (lasted === null || (stopped && (await atIt()))) return false;
      if (resumes && this.headless && shown.proposal) {
        // Before anybody else is considered, and without the grace time: taking the same session up again takes
        // nothing from anybody. Decided by the part that holds the owner's delegation, with this pass's own reading
        // asked again inside its write: the policy as it stands then, the task as approved, the same reviewer by the
        // same naming for the same proposal, and still gone while the proposal waits for it.
        const round = await this.headless.reviewerRound({ run: run.id, task: shown.task, session: named, proposal: shown.proposal.id }, () => {
          if (this.standing(run.id, this.clock())?.revision !== policy.revision) return false;
          const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
          if (!unchanged(again, shown) || again.reviewer !== named || again.proposal?.id !== shown.proposal?.id) return false;
          if (this.reviewerSince(shown.task) !== since) return false;
          if (stopped && !left && this.deps.inTurn?.(named)) return false;
          return this.reviewerNeed(run.id, again, this.deps.wakes.list({ run: run.id })) === need;
        });
        if (round.outcome === "resumed") return true;
        if (round.outcome === "changed") return false;
        if (round.outcome === "not-resumed") notResumed = round.reason;
      }
      if (policy.reviewers === "off" || lasted < policy.graceMs) return false;
    }
    // One the owner's own path refuses, as a session that works in another run is, leaves the next its turn.
    for (const next of await this.reviewerPool(run, policy, shown, named)) {
      // Read again after every candidate was looked at: a candidate that went meanwhile is passed over, and, as the
      // last thing before the act, a reviewer that came back keeps its review.
      if ((await this.deps.presence(next.session)) !== "here") continue;
      if (named && need === "reviewerGone" && silent === null && (await this.goneFor(run.id, what, named)) === null) return false;
      if (await atIt()) return false;
      const done = this.tried(() =>
        this.act(run.id, policy.revision, () => {
          const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
          if (!unchanged(again, shown) || again.reviewer !== named || again.proposal?.id !== shown.proposal?.id) return null;
          // The same naming the time was counted for, and a candidate that doesn't lead the run as it is led now.
          if (this.reviewerSince(shown.task) !== since) return null;
          if (this.deps.runs.run(run.id)?.leaderSession === next.session) return null;
          // The same reason, read again from the ledger as it is now: a reviewer that came back and gave its verdict keeps it.
          const still = this.deps.wakes.list({ run: run.id });
          if (this.reviewerNeed(run.id, again, still) !== need) return null;
          if (named && silent !== null && this.silentSince(run.id, still, named, "set-reviewer", shown.task, ASKED_OF_REVIEWER) === null) return null;
          if (named && stopped && !left && (this.deps.inTurn?.(named) || this.clock() - this.takenUp(shown.proposal?.id, named) < policy.graceMs)) return null;
          if (this.reviewerCannot(next.session, shown.task) !== null) return null;
          return (stamp) => {
            const reason = ENGINE_REASONS[silent === null ? need : "reviewerSilent"];
            this.deps.runs.setReviewer(shown.task, next.session, { policy: policy.revision, reason });
            this.record(
              run.id,
              policy.revision,
              named ? "replace-reviewer" : "appoint-reviewer",
              shown.task,
              { from: named, to: next.session, crossProvider: next.cross, listed: again.listed?.reason ?? null, ...(notResumed && { notResumed }) },
              reason,
              stamp(),
            );
          };
        }),
      );
      if (done) return true;
    }
    return false;
  }

  /**
   * A run whose leader is gone while something waits for it goes to the first session that may take it and can lead
   * it: the owner's standbys in the owner's order, then, only where the policy says so (`succession`), the sessions
   * that know the run's work, most familiar first (TeamLeadership.familiar). Each one, listed or not, must miss no
   * requirement of leading this run (src/team-leadership.ts, `bars`): one that falls short is passed over and leaves
   * the next its turn, and so is one of which something can't be told, unless the owner listed it and it isn't its
   * tools that can't be told. Nobody is created: with nobody left the run waits for the owner, and the view says so
   * (`handoff`).
   *
   * The successor is designated as the owner's own page would designate it, which ends the earlier leader's
   * designation and hands the run over in one transaction: the approved plan, every task, claim, review and the run's
   * history stay as they are, and so do the run's turns, the policy's end and its count of acts. So there is one
   * leader at every moment, before the write and after it, whatever stops in between. A plan the earlier leader
   * proposed and the owner hasn't decided goes stale, as with any change of leader.
   *
   * A workstream's run is handed on only under the owner's word for it in the policy that stands
   * (`workstreamHandoff`): without it this does nothing and says nothing, as before there was such a word. With it
   * the run stays in its workstream: its successor is given the owner's scoped grant for that workstream and nothing
   * wider, from the role the owner named, while that is still the leader's role with the actions it had. That grant
   * ends the leader's designation and with it the offers and undecided reviews open under it, so while any is open
   * the run is handed on only if the owner said that too. Otherwise it waits, and the view says why (`held`).
   *
   * Only for a leader that still leads and is gone. A run nobody leads is as the owner left it: they removed its
   * leader, or revoked its access, and whoever leads next is theirs to name. The successor's designation is for this
   * run: storage ends it in the statement that ends the run (src/team-autonomy-schema.ts).
   */
  private async failover(
    run: { id: string; project: string; leader: string | null; leaderSession: string | null },
    policy: AutonomyPolicy,
    wakes: TeamWake[],
  ): Promise<boolean> {
    const scope = this.scopeOf(run.id);
    const was = run.leaderSession;
    const led = run.leader;
    // A workstream's run only under the owner's word for it, in the policy that stands (`hands`). Asked here too, so
    // that nothing reaches this for such a run on a list of standbys alone, whoever calls it.
    const terms = scope ? policy.workstreamHandoff : null;
    // Something waits for it as the run's leader. What waits for the same session as a worker or a reviewer is that
    // task's matter, and no reason to take the run from it.
    const passes = scope !== undefined && !!was && !!led && (scope === "" || terms !== null);
    const reached = (w: TeamWake[]) => !!this.heldFor(run.id, w, was ?? "", undefined, LEADER_REASONS);
    const gone = passes && reached(wakes) ? await this.goneFor(run.id, "leading", was) : null;
    // Or it is there and has stopped, where the owner has that replaced too: its provider stopped it with something
    // waiting for it, or it was asked twice for the run's plan, or for an answer to a blocked worker, and gave none.
    const since = (w: TeamWake[]) =>
      this.stoppedSince(run.id, policy, w, was ?? "", this.deps.claims.leaderStalled(run.id)?.at ?? null, undefined, LEADER_REASONS);
    const stopped = passes && gone === null && policy.replaceStopped ? await this.ifIdle(was, since(wakes), wakes) : null;
    const lasted = gone ?? (stopped === null ? null : this.clock() - stopped);
    if (scope === undefined || !was || !led || lasted === null) {
      this.handoffs.delete(run.id);
      return false;
    }
    const waits = (w: TeamWake[]) => (gone !== null ? reached(w) : since(w) !== null);
    /** As the last thing before the act: whether the leader is still gone, or still hasn't gone on. */
    const still = async () => {
      if (gone !== null) return (await this.goneFor(run.id, "leading", was)) !== null;
      const now = this.deps.wakes.list({ run: run.id });
      return (await this.ifIdle(was, since(now), now)) !== null;
    };
    const waiting = (state: LeaderHandoff["state"], passedOver: LeaderHandoff["passedOver"] = [], held?: LeaderHandoff["held"]) => {
      const readAt = this.clock();
      const handoff: LeaderHandoff = {
        leader: was,
        ...(gone === null && { stopped: true as const }),
        since: readAt - lasted,
        readAt,
        state,
        passedOver,
        fresh: FRESH_LEADER,
        ...(held && { held }),
      };
      this.handoffs.set(run.id, { revision: policy.revision, led, handoff });
    };
    if (lasted < policy.graceMs) {
      waiting("grace");
      return false;
    }
    // The successor is appointed from the role the leader it replaces was appointed from, as that designation recorded
    // it: nothing here names a role.
    const role = (this.db.prepare("SELECT role FROM work_designations WHERE id = ?").get(led) as { role: string } | undefined)?.role;
    if (!role) return false;
    // For a workstream's run, what the owner allowed is one role with the actions it had, and what may end with the
    // leader's designation. Read here so that the view can say why nobody is considered, and again in the write.
    const within = () => this.heldBy(led, terms);
    const held = within();
    if (held) {
      waiting("no-successor", [], held);
      return false;
    }
    const target = { project: run.project, scope, run: run.id };
    const reason = gone !== null ? ENGINE_REASONS.leaderGone : ENGINE_REASONS.leaderStopped;
    const passedOver: LeaderHandoff["passedOver"] = [];
    // The owner's order first. One that falls short, or that the owner's own path refuses, leaves the next its turn.
    for (const [to, listed] of this.successionOrder(run.id, policy)) {
      if (to === was) continue;
      const { presence, lacks } = await this.considered(target, to, listed);
      if (presence !== "here" || lacks.length) {
        passedOver.push({ session: to, listed, lacks });
        continue;
      }
      // Read again after those lookups: a leader that came back while they ran keeps its run.
      if (!(await still())) {
        this.handoffs.delete(run.id);
        return false;
      }
      let at = 0;
      // At its own time: the policy still stands, the run is still led as it was, and something still waits for
      // that leader.
      const stillStands = () => {
        at = this.clock();
        const standing = this.standing(run.id, at);
        const current = this.deps.runs.run(run.id);
        if (
          !standing ||
          standing.revision !== policy.revision ||
          !current ||
          current.leader !== run.leader ||
          current.leaderSession !== was ||
          !waits(this.deps.wakes.list({ run: run.id }))
        )
          throw new ClaimError("stale", "The run changed.");
        // The role the owner allowed, as it is in this write. What is open under the leader is the grant's own check.
        if (within() === "role-changed") throw new ClaimError("stale", "The run changed.");
        // A session the owner didn't list is considered for one reason, that it knows the run's work. If the records
        // stopped saying so meanwhile (its task was given to another, say), the next pass reads the order anew.
        if (!listed && !this.deps.leadership.familiar(run.id).includes(to)) throw new ClaimError("stale", "The run changed.");
        // The successor once more, as it is in this write: what was read of it before took time, and access, a review
        // taken or a part in another run may have changed since. So may what its client reported of its tools: the
        // leader was asked for after that list was read, which waits, and a report gone stale meanwhile or a list
        // from before the tools changed hands the run to nobody. It leaves the next its turn.
        const lacks = this.deps.leadership.recheck(target, to, listed);
        if (lacks) {
          passedOver.push({ session: to, listed, lacks: [lacks] });
          throw new ClaimError(NOT_ELIGIBLE, lacks.says);
        }
        // Nothing has ended yet: what the owner let go on with this leader's successor is told from what ends with it.
        this.delegations?.passing(run.id, policy.revision);
      };
      try {
        const allowed = {
          policy: policy.revision,
          reason,
          // The designation looks the standby up itself, which takes time. After that, and with nothing looked up
          // after it, the leader is asked for once more: one that came back meanwhile keeps its run, whatever
          // still waits for it.
          last: async () => {
            // First the standby's own source looks up afresh what the write will read of it without waiting.
            await this.deps.lookAgain?.(to);
            // Its client's tool list once more: the one it reported when this pass began to ask may be an old one
            // by now, and a run isn't handed to a session on a list its client no longer holds.
            const tools = await this.deps.leadership.equipped(target, to);
            if (bars(tools, listed)) {
              passedOver.push({ session: to, listed, lacks: [tools] });
              throw new ClaimError(NOT_ELIGIBLE, tools.says);
            }
            if (!(await still())) throw new ClaimError("stale", "The leader is there again.");
          },
          // Inside the designation's own transaction, before it reads anything else.
          still: stillStands,
          made: (toDesignation: string) => {
            // The policy once more, as the last thing before the act is written. The designation asked the
            // standby's agent and read its folder's project in between, which takes time of its own: a policy
            // that ended meanwhile gives no run, and the act's time is this one. A throw undoes the designation
            // with it. The run is led by the standby by now, so only the policy is asked about.
            at = this.clock();
            if (this.standing(run.id, at)?.revision !== policy.revision) throw new ClaimError("stale", "The run changed.");
            // For this run, and said so where every check of what a designation reaches reads it.
            this.db.prepare("INSERT INTO team_autonomy_standbys(designation, run, made_at) VALUES (?, ?, ?)").run(toDesignation, run.id, at);
            // `chosen` says by which of the owner's two permissions it was named.
            const detail = { from: was, to, fromDesignation: led, toDesignation, chosen: listed ? "listed" : "familiar", ...(scope && { scope }) };
            this.record(run.id, policy.revision, "failover", null, detail, reason, at);
            this.delegations?.passed(run.id, toDesignation);
          },
        };
        // A workstream's run is led under a scoped grant: its successor is given that grant, for that workstream.
        const made = terms
          ? await this.deps.claims.succeed(
              { project: run.project, scope, session: to, role },
              { replaces: led, endOpen: terms.endOpen },
              { id: run.id },
              allowed,
            )
          : await this.deps.claims.designate(run.project, to, role, undefined, { id: run.id }, allowed);
        if (made.state === "live") {
          this.handoffs.delete(run.id);
          return true;
        }
      } catch (error) {
        if (!(error instanceof ClaimError)) throw error;
        if (error.code === "stale") {
          // Left as it was found: the next pass reads what waits now.
          this.handoffs.delete(run.id);
          return false;
        }
        // Something was opened under the leader since this pass read it, and the owner didn't allow ending it: that
        // holds whoever would be named, so nobody else is tried.
        if (error.code === "open-work") {
          waiting("no-successor", passedOver, "open-work");
          return false;
        }
        // The owner's own path refused it, in words that are that path's own: the view says only that it did.
        if (error.code !== NOT_ELIGIBLE) passedOver.push({ session: to, listed, lacks: [] });
      }
    }
    waiting("no-successor", passedOver);
    return false;
  }
}

/** An act the owner's own path refused: its transaction is undone, and the pass goes on. */
class Undone extends Error {}
