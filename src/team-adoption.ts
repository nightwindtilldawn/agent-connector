// Discovery and adoption by a run's leader (docs/team-adoption.md, "By the run's leader"; ADR 0011, decision 11).
//
// A run's leader reads what is under way in the part of the project it leads and isn't its run's: the open tasks with
// who holds them, what is proposed and reviewed, and the branches, pull requests and checks development coordination
// has for them. Reading writes nothing and settles nothing. It shows what the leader's designation reaches, and names
// a holder as the engine's other readings do: never for a task the leader could review itself.
//
// Where the owner's policy for the run says so (`adoption`, off unless they do), the leader brings one such task into
// its run. That is the owner's own adoption (TeamRuns.adoptTask) with every check it makes, recorded as the engine's
// with the revision that allowed it and the leader that asked. The task keeps its claim, its holder, its proposal and
// every review: a review that is under way goes on, by the session that took it. The run's limits are as they were,
// and the task's completion stays the owner's to confirm.
//
// Disputed work stays where it is. A task whose holder the run doesn't name, whose review asked for changes or waits
// for the owner, that is held or under arbitration, that is another run's or another part's, that somebody asked for,
// or whose branch isn't plainly its holder's, is not adopted: that one task is written into the run's history as left
// for the owner, once, and the report's "Waits for you" lines and the page show it. Everything else goes on. The
// leader's own reading tells it of a question only while its designation reaches the task.
//
// Everything a request is decided by is read inside its one write, after what is due was settled: that the caller
// leads the run, that the policy stands with the term, that the run goes on and has turns left, and every dispute.
// A request has an id of the leader's own. An answer that says `ok` is always one the run's history holds under that
// id: adopted, or left for the owner. The same request sent again answers that, also after a restart and whatever
// changed since, and the id used for something else is refused (storage holds both, team_run_events_adoption). A
// refusal records nothing under the id, so a refused request sent again is decided anew. Another request for a task
// that already waits for the owner is such a refusal (`asked-before`): it is never said to be done.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AdoptionDispute, LeaderAdoption } from "./api-types.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { TeamAutonomy } from "./team-autonomy.ts";
import { COORDINATION_LIMITS } from "./team-coordination.ts";
import { assertParticipant } from "./team-execution.ts";
import { openArbitration, standingHold } from "./team-review-rounds.ts";
import { type AdoptedBy, hiddenScope, type TeamRuns } from "./team-runs.ts";
import { askFirst, writeTransaction } from "./transaction.ts";
import type { AgentCaller, WorkClaims } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";

/** The most tasks one reading lists. Work under way comes first, and the rest is counted. */
export const DISCOVERY_TASKS = 50;

const key = z.string().min(1).max(128);
const leading = { run: key, designation: key };
/** What the leader's tool takes for discovery and adoption (src/team-autonomy-tools.ts). */
export const adoptionCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("discover"), ...leading }),
  z.strictObject({
    action: z.literal("adopt"),
    ...leading,
    task: key,
    /** What the leader read of the task: its revision and the claim on it. What changed since is refused. */
    revision: z.number().int().min(1),
    claim: key,
    /** An id of the leader's own for this request. */
    request: z.string().min(1).max(COORDINATION_LIMITS.request),
  }),
]);
export type AdoptionCommand = z.infer<typeof adoptionCommand>;
export const ADOPTION_ACTIONS = ["discover", "adopt"] as const;

/** One branch as development coordination's last look left it (Branches.rows). */
export interface BranchSeen {
  ref: string;
  session: string | null;
  source: string;
  task: string | null;
  pull: number | null;
  state: string;
  commit_id: string;
}
/**
 * What development coordination (src/development/) has of a project's branches and of a commit's checks, where the
 * owner lets agents take part in it there. Null where they don't: then nothing of any branch is read or told. It is
 * the only source: nothing here reads a repository or asks a service.
 */
export type DevelopmentSeen = (project: string) => { branches: readonly BranchSeen[]; checks(commit: string, branch: string): ChecksFound } | null;
/**
 * What the checks run for one branch at one exact commit say now, or null: nothing yet, nothing the owner lets the
 * engine read now, or a run of the commit that doesn't say which branch it was for.
 */
export type ChecksFound = { state: string; passed: number; failed: number; pending: number } | null;

export interface AdoptionDeps {
  autonomy: Pick<TeamAutonomy, "leading" | "standing">;
  runs: Pick<TeamRuns, "adoptTask" | "recordLeft">;
  claims: Pick<WorkClaims, "reaches" | "anonymousTo" | "settleNow">;
  development?: () => DevelopmentSeen | undefined;
  onChange?: () => void;
  clock?: () => number;
}

/** The engine's fixed sentences for the run's history. No agent's text is ever a reason. */
const ADOPTED_REASON = "The run's leader adopted a task that was under way, as the owner's policy allows.";
const LEFT_REASON = "The run's leader asked to adopt a task that is disputed. It stays where it is, for the owner.";

const NOT_ALLOWED = "The owner's policy for this run doesn't let its leader adopt a task now. Nothing changed. Say in your report what you found.";
const STOPPED = {
  "not-allowed": NOT_ALLOWED,
  "turn-limit": "This run has used every turn of the owner's limit. Nothing changed. Only the owner changes the limit.",
  "no-plan": "The owner hasn't approved this run's plan. Nothing changed. A task is adopted beside the plan's own.",
} as const;
const READING =
  "A reading: it changed nothing. Only work under way is adopted: a task somebody holds, with nothing in `leftToOwner`. adopt (task, revision, claim, request: an id of your own) brings one into the run as it is, where `adoption.allowed` is true. A task with reasons in `leftToOwner` is not adopted: ask once, and it waits for the owner. One marked `asked` waits already, and another request for it is refused while it is disputed.";
const ADOPTED =
  "Adopted as it is: its holder, its claim, its proposal and its reviews are as they were. The owner confirms its completion. The run's limits are unchanged.";
const LEFT = "Not adopted. It stays where it is and waits for the owner, who was asked once. Go on with what doesn't depend on it.";
const ASKED_BEFORE =
  "You asked to adopt that task before in this run, and it is disputed still. It waits for the owner, who was asked once. Nothing changed, and nothing is recorded for this request. Go on with what doesn't depend on it.";

const refuse = (code: string, message: string): never => {
  throw new ClaimError(code, message);
};
const OPEN_BRANCH: readonly string[] = ["active", "complete"];

interface Led {
  id: string;
  project: string;
  scope: string;
  designation: string;
  session: string;
  turnsUsed: number;
  turnLimit: number;
}
interface TaskRow {
  id: string;
  title: string | null;
  revision: number;
  project: string | null;
  status: string;
  scope: string;
  suspended: number;
}
interface Held {
  id: string;
  session: string;
  progress: string;
  acquired_at: number;
}
interface Recorded {
  action: "adopt-task" | "adopt-left";
  detail: string;
  at: number;
}
const TASKS = `SELECT t.id, t.revision, json_extract(t.body, '$.title') AS title, json_extract(t.body, '$.project') AS project,
    json_extract(t.body, '$.status') AS status, coalesce(s.scope, '') AS scope, coalesce(s.suspended, 0) AS suspended
  FROM work_tasks t LEFT JOIN work_task_scopes s ON s.task = t.id`;
const LEADERS = "e.actor = 'engine' AND e.action IN ('adopt-task', 'adopt-left')";

/**
 * What a run's leader adopted and what was left for the owner, oldest first, from the run's own history. A plain read.
 * One that was left waits while its task is open and the run hasn't ended, and ends by itself once the task is a run's:
 * this run's, or any run's where it was no run's when the leader asked.
 */
export function adoptionsOf(db: Db, run: string): LeaderAdoption[] {
  const rows = db
    .prepare(
      `SELECT e.action, e.detail, e.at, json_extract(t.body, '$.title') AS title,
              (e.action = 'adopt-left' AND r.state <> 'ended' AND json_extract(t.body, '$.status') IS 'open'
                AND NOT EXISTS (SELECT 1 FROM team_run_tasks x WHERE x.task = t.id AND (x.run = e.run
                  OR NOT EXISTS (SELECT 1 FROM json_each(e.detail, '$.reasons') j WHERE j.value = 'other-run')))) AS waits
         FROM team_run_events e JOIN team_runs r ON r.id = e.run LEFT JOIN work_tasks t ON t.id = json_extract(e.detail, '$.task')
        WHERE e.run = ? AND ${LEADERS} ORDER BY e.seq`,
    )
    .all(run) as unknown as Array<Recorded & { title: string | null; waits: number }>;
  return rows.map((r) => {
    const d = JSON.parse(r.detail) as Partial<AdoptedBy> & { task: string; reasons?: AdoptionDispute[] };
    return {
      outcome: r.action === "adopt-task" ? "adopted" : "left",
      task: d.task,
      title: r.title,
      session: d.session ?? null,
      revision: Number(d.policy ?? 0),
      at: Number(r.at),
      reasons: d.reasons ?? [],
      waits: Number(r.waits) === 1,
    };
  });
}

export class TeamAdoption {
  private readonly db: Db;
  private readonly deps: AdoptionDeps;
  private readonly audit: AuditLog;
  private readonly clock: () => number;

  constructor(db: Db, deps: AdoptionDeps) {
    this.db = db;
    this.deps = deps;
    this.audit = new AuditLog(db);
    this.clock = deps.clock ?? Date.now;
  }

  /** One call of the leader's tool. A refusal is answered, never thrown, leaves nothing written, and goes to the audit log. */
  call(caller: AgentCaller, command: AdoptionCommand): Record<string, unknown> {
    askFirst(this.db);
    try {
      const answer = writeTransaction(this.db, () => (command.action === "discover" ? this.discover(caller, command) : this.adopt(caller, command)));
      if (command.action === "adopt" && !("repeated" in answer)) this.deps.onChange?.();
      return answer;
    } catch (error) {
      const refused = this.refusal(error);
      if (!(refused instanceof ClaimError)) throw refused;
      if (command.action === "adopt") this.audit.record(caller.principal, "team-adopt", command.task, "refused", refused.code, this.clock());
      return { ok: false, code: refused.code, refused: refused.message };
    }
  }

  // ---- what the ledger says: plain reads ----

  /** The run the caller leads now (TeamAutonomy.leading, the one check of a leader's call), and the part of the project it is for. */
  private led(caller: AgentCaller, command: { run: string; designation: string }): Led {
    const run = this.deps.autonomy.leading(caller, command);
    const scope = (this.db.prepare("SELECT leader_scope FROM team_runs WHERE id = ?").get(run.id) as { leader_scope: string } | undefined)?.leader_scope ?? "";
    return {
      ...{ id: run.id, project: run.project, scope, designation: command.designation },
      ...{ session: run.leaderSession as string, turnsUsed: run.turnsUsed, turnLimit: run.turnLimit },
    };
  }

  /**
   * Why the run's leader can adopt nothing now, or null: the policy with the term, standing by the reading everything
   * else it allows goes by, turns left under the owner's limit, an approved plan, and a workstream agents are shown.
   */
  private stopped(run: Led, now: number): { why: "not-allowed" | "turn-limit" | "no-plan" } | { why: null; revision: number; workers: string[] } {
    const policy = this.deps.autonomy.standing(run.id, now);
    if (!policy?.adoption || hiddenScope(this.db, run.scope) !== null) return { why: "not-allowed" };
    if (run.turnsUsed >= run.turnLimit) return { why: "turn-limit" };
    if (!this.db.prepare("SELECT 1 FROM team_plans WHERE run = ? AND state = 'approved'").get(run.id)) return { why: "no-plan" };
    return { why: null, revision: policy.revision, workers: policy.workers };
  }

  /** The run's list: the sessions it names to do or to review its tasks, and those the owner's policy lists as its workers. */
  private listed(run: string, workers: readonly string[]): Set<string> {
    const named = this.db.prepare("SELECT agent, reviewer FROM team_run_tasks WHERE run = ?").all(run) as Array<{
      agent: string | null;
      reviewer: string | null;
    }>;
    return new Set([...workers, ...named.flatMap((n) => [n.agent, n.reviewer])].filter((s): s is string => !!s));
  }

  private held(task: string): Held | undefined {
    return this.db.prepare("SELECT id, session, progress, acquired_at FROM work_claims WHERE task = ? AND state = 'active'").get(task) as Held | undefined;
  }

  /** What the claim's reviews say now: the sessions whose review is under way, and the verdicts on its newest reviewed proposal. */
  private reviews(task: string, claim: string): { active: string[]; verdicts: string[]; pending: { id: string; revision: number } | null; decided: boolean } {
    const active = this.db.prepare("SELECT DISTINCT session FROM work_reviews WHERE task = ? AND state = 'active' ORDER BY session").all(task) as Array<{
      session: string;
    }>;
    const pending = this.db.prepare("SELECT id, revision FROM work_proposals WHERE claim = ? AND state = 'pending'").get(claim) as
      | { id: string; revision: number }
      | undefined;
    // In the order they were made, whatever the clock said, as a disagreement is read (WorkReviews.disagreement).
    const last = this.db
      .prepare(
        `SELECT p.id, p.state FROM work_proposals p
          WHERE p.claim = ? AND EXISTS (SELECT 1 FROM work_reviews v WHERE v.proposal = p.id AND v.verdict_seq IS NOT NULL) ORDER BY p.rowid DESC LIMIT 1`,
      )
      .get(claim) as { id: string; state: string } | undefined;
    const verdicts = last
      ? (this.db.prepare("SELECT DISTINCT state FROM work_reviews WHERE proposal = ? AND verdict_seq IS NOT NULL").all(last.id) as Array<{ state: string }>)
      : [];
    return {
      active: active.map((r) => r.session),
      verdicts: verdicts.map((v) => v.state),
      pending: pending ? { id: pending.id, revision: Number(pending.revision) } : null,
      decided: !!last && last.state === "pending",
    };
  }

  /** The open branches development coordination has for a task, or none where it isn't on for agents in the project. */
  private branches(project: string, task: string): { rows: BranchSeen[]; checks: (commit: string, branch: string) => ChecksFound } {
    const seen = this.deps.development?.()?.(project) ?? null;
    return {
      rows: (seen?.branches ?? []).filter((b) => b.task === task && OPEN_BRANCH.includes(b.state)),
      checks: (commit, branch) => seen?.checks(commit, branch) ?? null,
    };
  }

  /** Whether the run could name the session for a task: it has no part in another run, where runs are side by side. */
  private takesPart(run: string, session: string): boolean {
    try {
      assertParticipant(this.db, run, session);
      return true;
    } catch (error) {
      if (error instanceof ClaimError) return false;
      throw error;
    }
  }

  /**
   * Why a task that somebody holds is left where it is, each reason in the engine's fixed words, and the session whose
   * review of it is under way where nothing is disputed: the run names that one its reviewer, so its review goes on.
   */
  private disputes(run: Led, t: TaskRow, held: Held, list: ReadonlySet<string>): { reasons: AdoptionDispute[]; reviewer: string | null } {
    const reasons: AdoptionDispute[] = [];
    if (t.scope !== run.scope || Number(t.suspended) || !this.deps.claims.reaches(run.designation, t.id)) reasons.push("scope");
    if (this.db.prepare("SELECT 1 FROM team_run_tasks WHERE task = ?").get(t.id)) reasons.push("other-run");
    if (held.session === run.session) reasons.push("own-task");
    else if (!list.has(held.session)) reasons.push("holder-outside");
    else if (!this.takesPart(run.id, held.session)) reasons.push("holder-elsewhere");
    const reviews = this.reviews(t.id, held.id);
    if (reviews.verdicts.includes("changes-requested")) reasons.push("changes-requested");
    // Adoption moves the task's review cutoff: an approval the owner hasn't confirmed would be asked for again.
    else if (reviews.verdicts.includes("approved") && reviews.decided) reasons.push("awaits-confirmation");
    if (standingHold(this.db, t.id)) reasons.push("held");
    if (openArbitration(this.db, t.id)) reasons.push("arbitration");
    if (
      this.db.prepare("SELECT 1 FROM work_offers WHERE task = ? AND state IN ('held', 'pending')").get(t.id) ||
      this.db.prepare("SELECT 1 FROM work_claim_requests WHERE task = ? AND state = 'pending'").get(t.id)
    )
      reasons.push("request-open");
    const [reviewer] = reviews.active;
    if (reviews.active.length > 1) reasons.push("several-reviewers");
    else if (reviewer !== undefined && (reviewer === run.session || !list.has(reviewer) || !this.takesPart(run.id, reviewer))) reasons.push("reviewer-outside");
    const { rows } = this.branches(run.project, t.id);
    if (rows.length > 1) reasons.push("several-branches");
    if (rows.some((b) => b.session !== held.session)) reasons.push("branch-of-another");
    return { reasons, reviewer: reviewer ?? null };
  }

  /** What the run's history has for a request's id, or for a task that was left. */
  private recorded(run: string, by: "request" | "task", value: string): Recorded | undefined {
    const only = by === "task" ? "AND e.action = 'adopt-left'" : "";
    return this.db
      .prepare(`SELECT e.action, e.detail, e.at FROM team_run_events e WHERE e.run = ? AND ${LEADERS} ${only} AND json_extract(e.detail, '$.${by}') = ?`)
      .get(run, value) as Recorded | undefined;
  }

  // ---- discovery ----

  private discover(caller: AgentCaller, command: Extract<AdoptionCommand, { action: "discover" }>): Record<string, unknown> {
    const run = this.led(caller, command);
    const now = this.clock();
    const stop = this.stopped(run, now);
    const adoption = stop.why === null ? { allowed: true, revision: stop.revision } : { allowed: false, why: stop.why };
    // A workstream the owner hides from agents is shown to none, its leader included.
    if (hiddenScope(this.db, run.scope) !== null) return { ok: true, adoption, tasks: [], more: 0, sessions: [], waiting: [], note: READING };
    // What would be disputed is told by the policy that stands, also where it doesn't let the leader adopt.
    const list = this.listed(run.id, this.deps.autonomy.standing(run.id, now)?.workers ?? []);
    const anonymous = this.deps.claims.anonymousTo(caller, run.project);
    const reached = (
      this.db
        .prepare(
          `${TASKS} WHERE json_extract(t.body, '$.project') = ? AND json_extract(t.body, '$.status') = 'open'
            AND t.id NOT IN (SELECT task FROM team_run_tasks WHERE run = ?) ORDER BY t.id`,
        )
        .all(run.project, run.id) as unknown as TaskRow[]
    )
      .filter((t) => this.deps.claims.reaches(run.designation, t.id))
      .map((t) => ({ t, held: this.held(t.id) }))
      // Work under way first: it is what can be adopted, and what a reading is cut after.
      .sort((a, b) => Number(!a.held) - Number(!b.held));
    // What the leader asked and waits for the owner, told only of tasks its designation reaches now. The run's history
    // keeps every question (adoptionsOf): that is the owner's, on the page and in the report.
    const reaches = new Set(reached.map(({ t }) => t.id));
    const waiting = adoptionsOf(this.db, run.id).filter((a) => a.waits && reaches.has(a.task));
    const sessions = new Map<string, { holds: string[]; reviews: string[]; branches: string[] }>();
    const part = (session: string | null, what: "holds" | "reviews" | "branches", value: string) => {
      if (!session) return;
      const of = sessions.get(session) ?? { holds: [], reviews: [], branches: [] };
      of[what].push(value);
      sessions.set(session, of);
    };
    const tasks = reached.slice(0, DISCOVERY_TASKS).map(({ t, held }) => {
      // Who holds or reviews a task the leader could review itself isn't told, here as in list_tasks.
      const named = !anonymous.has(t.id);
      const branches = this.branches(run.project, t.id);
      const inRun = !!this.db.prepare("SELECT 1 FROM team_run_tasks WHERE task = ?").get(t.id);
      const base = {
        ...{ task: t.id, title: t.title, revision: Number(t.revision) },
        ...(inRun && { inAnotherRun: true }),
        branches: branches.rows.map((b) => {
          if (named) part(b.session, "branches", b.ref);
          return {
            ...{ branch: b.ref, state: b.state, attribution: b.source, pull: b.pull },
            ...(named && { session: b.session }),
            checks: branches.checks(b.commit_id, b.ref),
          };
        }),
      };
      if (!held) return { ...base, claim: null, adoptable: false };
      const reviews = this.reviews(t.id, held.id);
      const { reasons } = this.disputes(run, t, held, list);
      if (named) {
        part(held.session, "holds", t.id);
        for (const session of reviews.active) part(session, "reviews", t.id);
      }
      return {
        ...base,
        claim: { id: held.id, progress: held.progress, since: new Date(Number(held.acquired_at)).toISOString() },
        ...(named ? { holder: held.session } : { heldByAnotherSession: true }),
        proposal: reviews.pending,
        review: {
          state: reviews.active.length ? "active" : reviews.verdicts.includes("changes-requested") ? "changes-requested" : (reviews.verdicts[0] ?? "none"),
          ...(named && reviews.active.length > 0 && { by: reviews.active }),
        },
        adoptable: reasons.length === 0,
        ...(reasons.length > 0 && { leftToOwner: reasons }),
        ...(waiting.some((w) => w.task === t.id) && { asked: true }),
      };
    });
    return {
      ok: true,
      adoption,
      tasks,
      more: Math.max(0, reached.length - DISCOVERY_TASKS),
      sessions: [...sessions].map(([session, of]) => ({ session, ...of })),
      waiting: waiting.map((w) => ({ task: w.task, reasons: w.reasons, at: new Date(w.at).toISOString() })),
      note: READING,
    };
  }

  // ---- adoption ----

  private adopt(caller: AgentCaller, command: Extract<AdoptionCommand, { action: "adopt" }>): Record<string, unknown> {
    const run = this.led(caller, command);
    const hash = createHash("sha256")
      .update(JSON.stringify([command.task, command.revision, command.claim]))
      .digest("hex");
    // The same id from the same leader for the same request answers what was recorded, before anything else is asked.
    const prior = this.recorded(run.id, "request", command.request);
    if (prior) {
      const was = JSON.parse(prior.detail) as AdoptedBy & { task: string; reasons?: AdoptionDispute[] };
      if (was.hash !== hash || was.designation !== command.designation)
        return refuse("request-reused", "That request id was used for a different request. Nothing changed. Use a new id for a new request.");
      return prior.action === "adopt-task"
        ? { ok: true, repeated: true, outcome: "adopted", task: was.task }
        : { ok: true, repeated: true, outcome: "left", task: was.task, reasons: was.reasons ?? [] };
    }
    // What is due is settled first, so a claim that has lapsed isn't adopted or asked about as one that stands.
    this.deps.claims.settleNow();
    const now = this.clock();
    const stop = this.stopped(run, now);
    if (stop.why !== null) return refuse(stop.why, STOPPED[stop.why]);
    const t = this.db.prepare(`${TASKS} WHERE t.id = ?`).get(command.task) as unknown as TaskRow | undefined;
    // One of another project is told as one that isn't there.
    if (!t || t.project !== run.project) return refuse("unknown", "There's no such task in this run's project.");
    if (t.status !== "open") return refuse("not-open", "That task isn't open. Only open work is adopted.");
    if (this.db.prepare("SELECT 1 FROM team_run_tasks WHERE task = ? AND run = ?").get(t.id, run.id))
      return refuse("in-run", "That task is this run's already.");
    if (Number(t.revision) !== command.revision)
      return refuse("stale-revision", `The task changed since you read it (revision ${Number(t.revision)}). Nothing changed. Read it again.`);
    const held = this.held(t.id);
    if (held?.id !== command.claim)
      return refuse(
        "stale",
        held ? "Who holds the task changed since you read it. Nothing changed. Read it again." : "Nobody holds the task any more. Nothing changed.",
      );
    const by = { policy: stop.revision, session: run.session, designation: run.designation, request: command.request, hash };
    const { reasons, reviewer } = this.disputes(run, t, held, this.listed(run.id, stop.workers));
    if (reasons.length > 0) {
      // The same task is asked of the owner once in a run. Another request for it while it is disputed is refused, as
      // every request is that leaves nothing recorded: an answer that says `ok` is always one the ledger holds under
      // the request's id, so sending the request again can only ever answer the same.
      if (this.recorded(run.id, "task", t.id)) return refuse("asked-before", ASKED_BEFORE);
      this.deps.runs.recordLeft(run.id, { ...by, reason: LEFT_REASON, task: t.id, revision: command.revision, claim: held.id, reasons }, now);
      this.audit.record(caller.principal, "team-adopt", t.id, "left", reasons.join(","), now);
      return { ok: true, outcome: "left", task: t.id, reasons, note: LEFT };
    }
    const adopted = this.deps.runs.adoptTask(run.id, t.id, { revision: command.revision, claim: held.id }, { reviewer }, { ...by, reason: ADOPTED_REASON });
    this.audit.record(caller.principal, "team-adopt", t.id, "adopted", `policy ${stop.revision}`, now);
    // Who holds and who reviews it isn't said here: the leader reads its run's tasks as before, by list_tasks.
    return { ok: true, outcome: "adopted", task: t.id, key: adopted.key, note: ADOPTED };
  }

  /** A refusal in the caller's terms, also where storage refused what this module allowed a moment before. */
  private refusal(error: unknown): unknown {
    if (error instanceof ClaimError) return error;
    if (error instanceof Error && error.message.includes("No policy lets this run's leader adopt a task now."))
      return new ClaimError("not-allowed", NOT_ALLOWED);
    return error;
  }
}
