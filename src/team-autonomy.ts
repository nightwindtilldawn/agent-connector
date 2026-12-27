// Team autonomy (docs/team-autonomy.md): what the owner allowed a run's leader and the engine to do without asking,
// within bounds the owner set and until a time the owner chose.
//
// The owner writes one policy for a run. It is off until they do, each change is a new revision, and it ends by
// itself: at its time, when the run ends, while the run or everything is paused, or when the owner withdraws it. Under
// a policy that stands:
//
//   - the run's leader may raise the run's turn limit, up to the owner's ceiling and by no more than the owner's step
//     at once, with a reason that is recorded;
//   - the engine may name another worker for a task whose named worker is gone, from the sessions the owner listed;
//   - the engine may name a reviewer for a proposal that has none, or whose named reviewer can't review or is gone,
//     from the sessions the owner designated as reviewers, another provider's first;
//   - the engine may hand a run whose leader is gone to a session the owner listed as its standby.
//
// Agents provide the intelligence, and this provides the governance. Nothing here decides what work to do. Each act is
// one the owner's own page offers, taken through the owner's own code path (TeamRuns.setLimit, setAgent, setReviewer,
// WorkClaims.designate), so every check that path makes still holds: a live claim is never taken away, a reviewer
// stays separate from every holder, a verdict from before the change no longer completes anything. Each act is
// recorded with its reason and the revision that allowed it, and every history names the engine for it, never the
// owner.
//
// What it never does: spend anything, change billing, grant access to memory, files or tools, open a session, create a
// designation for a session the owner didn't name, complete a task, or act for a run without a policy. A turn limit
// counts deliveries. Whether a delivery may cost anything is still billing's decision at each one.
import { z } from "zod";
import type { TeamTaskView, TeamWake } from "./api-types.ts";
import type { Db } from "./db.ts";
import { logOnce } from "./log-once.ts";
import { meetsTrust, sessionKey } from "./messaging/principal.ts";
import { type Allowed, type TeamRuns, TURN_LIMIT_MAX } from "./team-runs.ts";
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
  reasonChars: 240,
} as const;

export const REVIEWER_RULES = ["off", "any", "prefer-cross-provider", "require-cross-provider"] as const;
export type ReviewerRule = (typeof REVIEWER_RULES)[number];

export const AUTONOMY_ACTS = ["raise-limit", "end-claim", "replace-worker", "appoint-reviewer", "replace-reviewer", "failover"] as const;
export type AutonomyActKind = (typeof AUTONOMY_ACTS)[number];

/** A run's policy at one revision, as the owner wrote it. */
export interface AutonomyPolicy {
  run: string;
  revision: number;
  writtenAt: number;
  /** When it ends by itself. */
  until: number;
  /** The most the leader may raise the run's turn limit to, and by how much at once. Null: the leader raises nothing. */
  turnCeiling: number | null;
  turnStep: number | null;
  /** The sessions that may be named in place of a worker that is gone, in the owner's order. Empty: none is. */
  workers: string[];
  reviewers: ReviewerRule;
  /** The sessions that may take over leading, in the owner's order. Empty: nobody does. */
  standby: string[];
  /**
   * Whether the claim of a worker that is gone may be ended, so that another can be named for its task. Off, a task a
   * gone worker holds waits for the owner or until the claim lapses by the project's own rule.
   */
  endGoneClaims: boolean;
  graceMs: number;
  actsMax: number;
  withdrawnAt: number | null;
}

export interface AutonomyAct {
  seq: number;
  run: string;
  revision: number;
  kind: AutonomyActKind;
  /** `engine`, or the session whose own call it was. */
  actor: string;
  task: string | null;
  detail: Record<string, unknown>;
  /** A leader's reason is its own words: agent-reported, shown as that and never followed. The engine's are fixed. */
  reason: string;
  at: number;
}

/** What the owner's page reads of a run's autonomy. */
export interface AutonomyView {
  run: string;
  /** The newest revision, standing or not, or null when none was ever written. */
  policy: AutonomyPolicy | null;
  /** Whether it allows anything at this moment, and if not, the first reason why. */
  stands: boolean;
  why: "none" | "withdrawn" | "expired" | "run-ended" | "paused" | "acts-used" | null;
  actsUsed: number;
  acts: AutonomyAct[];
}

const session = z.string().regex(/^[\w-]{1,40}:[\w-]{1,128}$/);
const key = z.string().min(1).max(128);
const written = z.strictObject({
  action: z.literal("set"),
  run: key,
  /** The revision the page showed: 0 where there was none. A policy is never written over one the owner didn't see. */
  revision: z.number().int().min(0),
  minutes: z.number().int().min(AUTONOMY_LIMITS.minutes.min).max(AUTONOMY_LIMITS.minutes.max),
  turnCeiling: z.number().int().min(1).max(TURN_LIMIT_MAX).nullable().default(null),
  turnStep: z.number().int().min(1).max(TURN_LIMIT_MAX).nullable().default(null),
  workers: z.array(session).max(AUTONOMY_LIMITS.workers).default([]),
  reviewers: z.enum(REVIEWER_RULES).default("off"),
  standby: z.array(session).max(AUTONOMY_LIMITS.standby).default([]),
  endGoneClaims: z.boolean().default(false),
  graceMinutes: z.number().int().min(AUTONOMY_LIMITS.grace.min).max(AUTONOMY_LIMITS.grace.max).default(AUTONOMY_LIMITS.grace.default),
  actsMax: z.number().int().min(1).max(AUTONOMY_LIMITS.acts.max).default(AUTONOMY_LIMITS.acts.default),
});
const ownerCommand = z.discriminatedUnion("action", [written, z.strictObject({ action: z.literal("withdraw"), run: key, revision: z.number().int().min(1) })]);
/** A policy given with the goal, for a run that doesn't exist yet. */
const first = written.omit({ action: true, run: true, revision: true });
type Written = z.infer<typeof first>;

/** What the leader's tool takes (src/team-autonomy-tools.ts). */
export const leaderCommand = z.strictObject({
  action: z.enum(["status", "raise-limit"]),
  run: key,
  designation: key,
  /** With raise-limit: the new limit, and why. */
  turnLimit: z.number().int().min(1).max(TURN_LIMIT_MAX).optional(),
  reason: z.string().trim().min(1).max(AUTONOMY_LIMITS.reasonChars).optional(),
});
export type LeaderCommand = z.infer<typeof leaderCommand>;

interface PolicyRow {
  run: string;
  revision: number;
  written_at: number;
  until: number;
  turn_ceiling: number | null;
  turn_step: number | null;
  workers: string;
  reviewers: ReviewerRule;
  standby: string;
  end_claims: number;
  grace_ms: number;
  acts_max: number;
  withdrawn_at: number | null;
}

const policyOf = (r: PolicyRow): AutonomyPolicy => ({
  run: r.run,
  revision: Number(r.revision),
  writtenAt: Number(r.written_at),
  until: Number(r.until),
  turnCeiling: r.turn_ceiling === null ? null : Number(r.turn_ceiling),
  turnStep: r.turn_step === null ? null : Number(r.turn_step),
  workers: JSON.parse(r.workers) as string[],
  reviewers: r.reviewers,
  standby: JSON.parse(r.standby) as string[],
  endGoneClaims: Number(r.end_claims) === 1,
  graceMs: Number(r.grace_ms),
  actsMax: Number(r.acts_max),
  withdrawnAt: r.withdrawn_at === null ? null : Number(r.withdrawn_at),
});

export interface TeamAutonomyDeps {
  runs: Pick<TeamRuns, "run" | "setLimit" | "setAgent" | "setReviewer" | "pausedAll">;
  claims: Pick<WorkClaims, "runTasks" | "candidates" | "reviewerStop" | "readForTask" | "designate" | "checkDesignation" | "revokeClaim">;
  wakes: { list(filter: { run?: string | null }): TeamWake[]; unsent(run: string): Array<{ recipient: string | null; cause: { at: number } }> };
  /**
   * Whether a session's own integration says, as a verdict, that it isn't there now: closed, or not one of its
   * sessions. False where that can't be told now: nobody is replaced on a guess.
   */
  gone: (session: string) => Promise<boolean>;
  /** Whose service a session's agent runs on, for "another provider's first". Default: the agent's id. */
  provider?: (agent: string) => string;
  onChange?: () => void;
  clock?: () => number;
}

const refuse = (code: string, message: string): never => {
  throw new ClaimError(code, message);
};
const agentOf = (s: string) => s.slice(0, s.indexOf(":"));

/** The words the engine records for its own acts. Fixed: no agent's text is ever a reason of the engine's. */
const ENGINE_REASONS = {
  workerGone: "The named worker's session is gone, and the task waited for it.",
  holderGone: "The session that holds the task is gone, and the task waited for it.",
  noReviewer: "A proposal waited for a review and the task named no reviewer.",
  reviewerCannot: "The named reviewer can't review this task now.",
  reviewerGone: "The named reviewer's session is gone, and a proposal waited for it.",
  reviewerStalled: "The named reviewer ended its turns without a verdict.",
  leaderGone: "The run's leader is gone, and something waited for it.",
} as const;

/** The listings a task has when its named worker stopped before holding it, or after its claim ended. */
const workerStopped = (listed: NonNullable<TeamTaskView["listed"]>) =>
  listed.reason === "unassignable" ||
  listed.reason === "worker-cannot-claim" ||
  listed.reason.startsWith("offer-") ||
  listed.reason.startsWith("claim-") ||
  (listed.reason === "stalled" && (listed.last === "task-offered" || listed.last === "work-open" || listed.last === "changes-requested"));

export class TeamAutonomy {
  private readonly db: Db;
  private readonly deps: TeamAutonomyDeps;
  private readonly clock: () => number;
  private passing = false;

  constructor(db: Db, deps: TeamAutonomyDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  // ---- reading ----

  private newest(run: string): PolicyRow | undefined {
    return this.db.prepare("SELECT * FROM team_autonomy WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run) as PolicyRow | undefined;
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

  private actsOf(run: string, limit = 200): AutonomyAct[] {
    return (
      this.db.prepare("SELECT * FROM team_autonomy_acts WHERE run = ? ORDER BY seq DESC LIMIT ?").all(run, limit) as unknown as Array<
        Omit<AutonomyAct, "detail"> & { detail: string }
      >
    )
      .map((a) => ({ ...a, seq: Number(a.seq), revision: Number(a.revision), at: Number(a.at), detail: JSON.parse(a.detail) as Record<string, unknown> }))
      .reverse();
  }

  view(run: string, now = this.clock()): AutonomyView {
    const row = this.newest(run);
    const why = this.stop(run, now);
    return {
      run,
      policy: row ? policyOf(row) : null,
      stands: why === null,
      why,
      actsUsed: row ? this.used(run, Number(row.revision)) : 0,
      acts: this.actsOf(run),
    };
  }

  // ---- the owner's decisions ----

  /** The owner writes a run's policy, or withdraws the one that stands. Anything else is refused as invalid. */
  owner(input: unknown): AutonomyView {
    const parsed = ownerCommand.safeParse(input);
    if (!parsed.success) return refuse("invalid", "Check the policy's limits: its time, the turn ceiling and step, and the sessions it names.");
    const command = parsed.data;
    const now = this.clock();
    askFirst(this.db);
    writeTransaction(this.db, () => {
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
      this.write(run, command.revision + 1, command, now);
    });
    this.deps.onChange?.();
    return this.view(command.run);
  }

  /**
   * The owner starts a run and says in the same act what it may do without asking: one decision, so a run never
   * starts without the policy the owner gave with its goal, and a policy that can't be written starts no run.
   * `begin` starts the run (TeamRuns.start) and joins this transaction.
   */
  start<R extends { id: string; turnLimit: number }>(begin: () => R, policy: unknown): R {
    const parsed = first.safeParse(policy);
    if (!parsed.success) return refuse("invalid", "Check the policy's limits: its time, the turn ceiling and step, and the sessions it names.");
    const now = this.clock();
    askFirst(this.db);
    const run = writeTransaction(this.db, () => {
      const started = begin();
      this.write(started, 1, parsed.data, now);
      return started;
    });
    this.deps.onChange?.();
    return run;
  }

  private write(run: { id: string; turnLimit: number }, revision: number, command: Written, now: number) {
    if ((command.turnCeiling === null) !== (command.turnStep === null))
      return refuse("invalid", "Set both the turn ceiling and the most turns added at once, or neither.");
    if (command.turnCeiling !== null && command.turnCeiling < run.turnLimit)
      return refuse("invalid", `The turn ceiling can't be below the run's limit now (${run.turnLimit}).`);
    if (new Set(command.workers).size !== command.workers.length || new Set(command.standby).size !== command.standby.length)
      return refuse("invalid", "Name each session once.");
    this.db
      .prepare(
        `INSERT INTO team_autonomy(run, revision, written_at, until, turn_ceiling, turn_step, workers, reviewers, standby, end_claims, grace_ms, acts_max)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        revision,
        now,
        now + command.minutes * 60_000,
        command.turnCeiling,
        command.turnStep,
        JSON.stringify(command.workers),
        command.reviewers,
        JSON.stringify(command.standby),
        command.endGoneClaims ? 1 : 0,
        command.graceMinutes * 60_000,
        command.actsMax,
      );
  }

  // ---- the leader's part ----

  /**
   * What the run's leader is told of its own run's allowance, and its one act: raising the turn limit. Refused with
   * the same words whatever the reason, except where the reason is the caller's own to fix.
   */
  leader(caller: AgentCaller, command: LeaderCommand): Record<string, unknown> {
    const now = this.clock();
    const me = sessionKey(caller.principal);
    askFirst(this.db);
    try {
      const answer = writeTransaction(this.db, () => {
        const run = this.deps.runs.run(command.run);
        if (
          !run ||
          run.state === "ended" ||
          run.leader !== command.designation ||
          run.leaderSession !== me ||
          (caller.current && !caller.current()) ||
          !meetsTrust(caller.principal.trust, "corroborated")
        )
          return refuse("not-leading", "This is for the session that leads the run, under the designation it leads by. Call list_tasks.");
        this.deps.claims.checkDesignation(caller, run.project, command.designation, "oversee");
        const policy = this.standing(run.id, now);
        const turns = {
          used: run.turnsUsed,
          limit: run.turnLimit,
          // What a raise could reach now. Null: this leader raises nothing.
          mayRaiseTo: policy?.turnCeiling != null && policy.turnStep != null ? Math.min(policy.turnCeiling, run.turnLimit + policy.turnStep) : null,
        };
        const allowance = policy && {
          revision: policy.revision,
          until: new Date(policy.until).toISOString(),
          turnCeiling: policy.turnCeiling,
          replacesWorkers: policy.workers.length > 0,
          appointsReviewers: policy.reviewers !== "off",
          failover: policy.standby.length > 0,
        };
        if (command.action === "status") return { ok: true, state: run.state, turns, allowance };
        if (command.turnLimit === undefined || !command.reason) return refuse("invalid", "Name the new turn limit and the reason for it.");
        if (!policy || turns.mayRaiseTo === null) return refuse("not-allowed", "The owner hasn't allowed this run's leader to raise its turn limit now.");
        if (command.turnLimit <= run.turnLimit) return refuse("invalid", `The run's limit is ${run.turnLimit} already.`);
        if (command.turnLimit > turns.mayRaiseTo) return refuse("over-ceiling", `The most this limit can be raised to now is ${turns.mayRaiseTo}.`);
        const allowed: Allowed = { policy: policy.revision, reason: command.reason, by: me };
        this.deps.runs.setLimit(run.id, command.turnLimit, allowed);
        this.record(run.id, policy.revision, "raise-limit", me, null, { from: run.turnLimit, to: command.turnLimit }, command.reason, now);
        return {
          ok: true,
          turns: { ...turns, limit: command.turnLimit, mayRaiseTo: Math.min(policy.turnCeiling as number, command.turnLimit + (policy.turnStep as number)) },
        };
      });
      if (command.action !== "status") this.deps.onChange?.();
      return answer;
    } catch (error) {
      if (error instanceof ClaimError) return { ok: false, code: error.code, refused: error.message };
      throw error;
    }
  }

  // ---- the engine's part ----

  private record(
    run: string,
    revision: number,
    kind: AutonomyActKind,
    actor: string,
    task: string | null,
    detail: Record<string, unknown>,
    reason: string,
    at: number,
  ) {
    this.db
      .prepare("INSERT INTO team_autonomy_acts(run, revision, kind, actor, task, detail, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(run, revision, kind, actor, task, JSON.stringify(detail), reason, at);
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
  async pass(now = this.clock()): Promise<number> {
    if (this.passing) return 0;
    this.passing = true;
    let acts = 0;
    try {
      for (const run of this.runs(now)) {
        try {
          acts += await this.passRun(run, now);
        } catch (error) {
          logOnce("team:autonomy", "[team] couldn't take a run's next allowed step: tried again at the next housekeeping pass", error);
        }
      }
    } finally {
      this.passing = false;
    }
    if (acts) this.deps.onChange?.();
    return acts;
  }

  private async passRun(runId: string, now: number): Promise<number> {
    const policy = this.standing(runId, now);
    const run = this.deps.runs.run(runId);
    if (!policy || !run) return 0;
    const wakes = this.deps.wakes.list({ run: runId });
    if (policy.standby.length && (await this.failover(run, policy, wakes, now))) return 1;
    let acts = 0;
    for (const shown of this.deps.claims.runTasks(runId)) {
      if (!shown.applies || shown.status !== "open" || shown.revision !== shown.approvedRevision) continue;
      if (policy.workers.length && (await this.replaceWorker(run, policy, shown, wakes, now))) acts++;
      else if (policy.reviewers !== "off" && (await this.nameReviewer(run, policy, shown, wakes, now))) acts++;
    }
    return acts;
  }

  /** The wake-up that waits for a session because it is closed or may not be written to, for this task or for any. */
  private heldFor(wakes: TeamWake[], recipient: string, task?: string): TeamWake | undefined {
    return wakes.find(
      (w) =>
        w.recipient === recipient &&
        w.state === "waiting" &&
        (w.hold === "closed" || w.hold === "not-permitted") &&
        (task === undefined || w.causes.some((c) => c.task === task)),
    );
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

  /** One act, decided again from the ledger as it is inside its own transaction. `decide` answers null to leave everything as it is. */
  private act(run: string, revision: number, now: number, decide: () => (() => void) | null): boolean {
    askFirst(this.db);
    return writeTransaction(this.db, () => {
      const policy = this.standing(run, now);
      if (!policy || policy.revision !== revision) return false;
      const apply = decide();
      if (!apply) return false;
      try {
        apply();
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

  private async replaceWorker(
    run: { id: string; project: string },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    wakes: TeamWake[],
    now: number,
  ): Promise<boolean> {
    const named = shown.reservedFor;
    if (shown.claim?.state === "active") return policy.endGoneClaims && this.endGoneClaim(run, policy, shown, shown.claim, wakes, now);
    if (!named) return false;
    const held = this.heldFor(wakes, named, shown.task);
    const stopped = shown.listed && workerStopped(shown.listed) ? shown.listed.at : null;
    const since = Math.min(stopped ?? Number.POSITIVE_INFINITY, held?.createdAt ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(since) || now - since < policy.graceMs || !(await this.deps.gone(named))) return false;
    const before = this.removed(run.id, shown.task, ["replace-worker"]);
    const listed = new Set((await this.deps.claims.candidates(run.project)).map((c) => c.session));
    let next: string | undefined;
    for (const candidate of policy.workers) {
      if (candidate === named || candidate === shown.reviewer || before.has(candidate) || !listed.has(candidate)) continue;
      if (await this.deps.gone(candidate)) continue;
      next = candidate;
      break;
    }
    if (!next) return false;
    const to = next;
    // How the session is listed now, so the transaction that names it also makes its offer.
    await this.deps.claims.readForTask(shown.task, to);
    return this.tried(() =>
      this.act(run.id, policy.revision, now, () => {
        const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
        if (!again || again.reservedFor !== named || again.claim?.state === "active" || again.status !== "open" || again.reviewer === to) return null;
        return () => {
          const reason = ENGINE_REASONS.workerGone;
          this.deps.runs.setAgent(shown.task, to, { policy: policy.revision, reason });
          this.record(run.id, policy.revision, "replace-worker", "engine", shown.task, { from: named, to, listed: shown.listed?.reason ?? null }, reason, now);
        };
      }),
    );
  }

  /**
   * Where the owner allowed it: the claim of a worker that is gone is ended, as the owner's page would end it, so the
   * next pass can name another session for the task. Only while the holder has something to do on it that it can't be
   * asked for: a proposal that waits for its review needs nothing of its worker, and is left alone.
   */
  private async endGoneClaim(
    run: { id: string },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    claim: NonNullable<TeamTaskView["claim"]>,
    wakes: TeamWake[],
    now: number,
  ): Promise<boolean> {
    const holder = claim.session;
    const held = this.heldFor(wakes, holder, shown.task);
    const cannot = shown.listed && (shown.listed.reason === "worker-cannot-report" || workerStopped(shown.listed)) ? shown.listed.at : null;
    const since = Math.min(cannot ?? Number.POSITIVE_INFINITY, held?.createdAt ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(since) || now - since < policy.graceMs || !(await this.deps.gone(holder))) return false;
    const reason = ENGINE_REASONS.holderGone;
    try {
      // The claims' own transaction, as for the owner's button. Inside it: the policy still stands and the task is as it was shown.
      const ended = this.deps.claims.revokeClaim(claim.id, {
        still: () => {
          const standing = this.standing(run.id, now);
          const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
          if (standing?.revision !== policy.revision || again?.claim?.id !== claim.id || again.claim.state !== "active" || again.status !== "open")
            return false;
          this.record(
            run.id,
            policy.revision,
            "end-claim",
            "engine",
            shown.task,
            { from: holder, claim: claim.id, listed: shown.listed?.reason ?? null },
            reason,
            now,
          );
          return true;
        },
      });
      return ended.state === "revoked";
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }

  /** Why a task's proposal needs another reviewer named now, or null. */
  private async reviewerNeed(policy: AutonomyPolicy, shown: TeamTaskView, wakes: TeamWake[], now: number): Promise<keyof typeof ENGINE_REASONS | null> {
    if (shown.proposal?.state !== "pending") return null;
    const listed = shown.listed;
    if (listed?.reason === "no-reviewer") return "noReviewer";
    const named = shown.reviewer;
    if (!named) return null;
    if (listed?.reason === "reviewer-cannot-review") return "reviewerCannot";
    if (listed?.reason === "stalled" && listed.last === "review-ready" && now - listed.at >= policy.graceMs) return "reviewerStalled";
    const held = this.heldFor(wakes, named, shown.task);
    if (held && now - held.createdAt >= policy.graceMs && (await this.deps.gone(named))) return "reviewerGone";
    return null;
  }

  private async nameReviewer(
    run: { id: string; project: string },
    policy: AutonomyPolicy,
    shown: TeamTaskView,
    wakes: TeamWake[],
    now: number,
  ): Promise<boolean> {
    const need = await this.reviewerNeed(policy, shown, wakes, now);
    if (!need) return false;
    const named = shown.reviewer;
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
      // The checks a review is taken by: its access, a role that reaches this task, and that it is apart from every holder.
      if (this.deps.claims.reviewerStop(d.session, shown.task) !== null) continue;
      if (await this.deps.gone(d.session)) continue;
      able.push({ session: d.session, cross: !!worker && provider(d.session) !== provider(worker), open: Number(d.open) });
    }
    const pool = policy.reviewers === "require-cross-provider" ? able.filter((c) => c.cross) : able;
    // Another provider's first where the owner prefers that, then whoever has the fewest reviews open. The sort is stable.
    if (policy.reviewers !== "any") pool.sort((a, b) => Number(b.cross) - Number(a.cross) || a.open - b.open);
    else pool.sort((a, b) => a.open - b.open);
    const next = pool[0];
    if (!next) return false;
    return this.tried(() =>
      this.act(run.id, policy.revision, now, () => {
        const again = this.deps.claims.runTasks(run.id).find((t) => t.task === shown.task);
        if (!again || again.reviewer !== named || again.proposal?.id !== shown.proposal?.id || again.proposal?.state !== "pending") return null;
        if (this.deps.claims.reviewerStop(next.session, shown.task) !== null) return null;
        return () => {
          const reason = ENGINE_REASONS[need];
          this.deps.runs.setReviewer(shown.task, next.session, { policy: policy.revision, reason });
          this.record(
            run.id,
            policy.revision,
            named ? "replace-reviewer" : "appoint-reviewer",
            "engine",
            shown.task,
            { from: named, to: next.session, crossProvider: next.cross, listed: shown.listed?.reason ?? null },
            reason,
            now,
          );
        };
      }),
    );
  }

  /**
   * A run whose leader is gone while something waits for it goes to the first standby that is there. The standby is
   * designated as the owner's own page would designate it, which ends the earlier leader's designation and hands the
   * run over in one transaction: the approved plan, every task, claim, review and the run's history stay as they are.
   * A plan the earlier leader proposed and the owner hasn't decided goes stale, as with any change of leader.
   */
  private async failover(
    run: { id: string; project: string; leader: string | null; leaderSession: string | null },
    policy: AutonomyPolicy,
    wakes: TeamWake[],
    now: number,
  ): Promise<boolean> {
    // A run for one workstream is led under a scoped grant, which the owner reviews in a preview of its own.
    const scope = (this.db.prepare("SELECT leader_scope FROM team_runs WHERE id = ?").get(run.id) as { leader_scope: string } | undefined)?.leader_scope;
    if (scope !== "") return false;
    const was = run.leaderSession;
    let since: number;
    if (was) {
      const held = this.heldFor(wakes, was);
      if (!held || !(await this.deps.gone(was))) return false;
      since = held.createdAt;
    } else {
      // Nobody leads it: what the leader would be told of waits with no recipient.
      const waiting = this.deps.wakes.unsent(run.id).filter((u) => u.recipient === null);
      if (!waiting.length) return false;
      since = Math.min(...waiting.map((u) => u.cause.at));
    }
    if (now - since < policy.graceMs) return false;
    const listed = new Set((await this.deps.claims.candidates(run.project)).map((c) => c.session));
    let next: string | undefined;
    for (const candidate of policy.standby) {
      if (candidate === was || !listed.has(candidate) || (await this.deps.gone(candidate))) continue;
      next = candidate;
      break;
    }
    if (!next) return false;
    const to = next;
    const reason = ENGINE_REASONS.leaderGone;
    try {
      const made = await this.deps.claims.designate(
        run.project,
        to,
        "leader-2",
        undefined,
        { id: run.id },
        {
          policy: policy.revision,
          reason,
          // Inside the designation's own transaction: the policy still stands, and the run is still led as it was.
          still: () => {
            const standing = this.standing(run.id, now);
            const current = this.deps.runs.run(run.id);
            if (!standing || standing.revision !== policy.revision || !current || current.leader !== run.leader)
              throw new ClaimError("stale", "The run changed.");
            this.record(run.id, policy.revision, "failover", "engine", null, { from: was, to, fromDesignation: run.leader }, reason, now);
          },
        },
      );
      return made.state === "live";
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }
}

/** An act the owner's own path refused: its transaction is undone, and the pass goes on. */
class Undone extends Error {}
