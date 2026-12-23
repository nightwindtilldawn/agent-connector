// The Team rehearsal (docs/adr/0007-team-coordination-loop.md): the owner gives one goal and approves one plan, and
// a test leader, worker and reviewer do the rest through the engine. The test and the demo command run these same
// steps. finish() reads how a run ended, and problems() says in words what keeps it from being the end Team promises.
import { PLAN_SCHEMA, type PlanProposal, type TeamPlan, type TeamRun } from "../../src/api-types.ts";
import { meetsTrust, type TrustLevel } from "../../src/messaging/principal.ts";
import type { PlanCard } from "../../src/team-plans.ts";
import { chain, SESSIONS } from "./baseline.ts";
import { type Harness, ROUTED, STEADY } from "./harness.ts";
import { leader, reviewer, worker, type WorkerOptions } from "./scripts.ts";

/** The role a team run's leader is appointed with (src/working-roles.ts). */
export const TEAM_LEADER = "leader-2";

export const GOAL = "Do a, then b, then c, each in a file of its own.";

export interface TeamSessions {
  leader: string;
  worker: string;
  reviewer: string;
}

export interface Team extends TeamSessions {
  project: string;
  /** The designation the leader's session holds, which leads the run. */
  leads: string;
}

/** The plan the test leader makes of a goal: the baseline's chain, with the worker and the reviewer named for each task. */
export const teamPlan = (goal: string, sessions: Pick<TeamSessions, "worker" | "reviewer">): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { create: { name: "Rehearsal", purpose: goal } },
  tasks: chain("").map((t) => ({
    key: t.id as string,
    title: t.title as string,
    objective: t.objective,
    acceptance: t.acceptance,
    dependencies: t.dependencies as string[],
    agent: sessions.worker,
    reviewer: sessions.reviewer,
  })),
});

/** Opens the leader (as Claude Code), the worker (as Codex) and the reviewer (as Claude Code), and lets the engine read their logs. */
export async function openTeamSessions(h: Harness, options: WorkerOptions = {}): Promise<TeamSessions> {
  const sessions = {
    leader: `${STEADY.id}:${SESSIONS.leader}`,
    worker: `${ROUTED.id}:${SESSIONS.worker}`,
    reviewer: `${STEADY.id}:${SESSIONS.reviewer}`,
  };
  h.agents.open(STEADY.id, SESSIONS.leader, { workspace: h.project, title: "Leader", script: leader({ plan: (goal) => teamPlan(goal, sessions) }) });
  // In a run the worker takes only what it is offered. Its first try at task b leaves a criterion out.
  h.agents.open(ROUTED.id, SESSIONS.worker, { workspace: h.project, title: "Worker", script: worker({ sloppyFirst: ["b"], ...options }) });
  h.agents.open(STEADY.id, SESSIONS.reviewer, { workspace: h.project, title: "Reviewer", script: reviewer() });
  await h.tick();
  return sessions;
}

/** What the owner does once for a project, before any run: Team on, a Team leader and a reviewer. */
export async function setUpTeam(h: Harness, options: WorkerOptions = {}): Promise<Team> {
  const { owner } = h;
  const project = await owner.registerProject();
  await owner.settings(project, { mode: "ask", acceptance: "owner-after-review", team: "ask" });
  const sessions = await openTeamSessions(h, options);
  const leads = await owner.designate(project, sessions.leader, TEAM_LEADER);
  await owner.designate(project, sessions.reviewer, "reviewer");
  owner.phase = "run";
  return { ...sessions, project, leads };
}

/**
 * The owner's first step, the goal, and the leader's answer to it: the plan that waits for the owner, with the card
 * the page shows. `ownerWakesLeader` is for an engine without wake-ups (milestone M6): nothing starts the leader's
 * turn there, so the owner writes to it, a third owner action. The rehearsal itself never uses it.
 */
export async function goalToPlan(
  h: Harness,
  team: Team,
  { ownerWakesLeader = false, turnLimit }: { ownerWakesLeader?: boolean; turnLimit?: number } = {},
): Promise<{ run: TeamRun; card: PlanCard }> {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, turnLimit);
  if (ownerWakesLeader) await h.owner.say(team.leader, "The run has a goal and waits for your plan.");
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  if (!card) throw new Error("No plan waits for the owner after the goal: the leader wasn't woken, or its proposal was refused.");
  return { run, card };
}

/** The owner's second and last step: approving exactly the plan shown. Then whatever the engine and the agents do by themselves. */
export async function approvePlan(h: Harness, card: PlanCard): Promise<TeamPlan> {
  const approved = await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 6 });
  return approved;
}

// ---- how a run ended ----

export interface Completion {
  task: string;
  /** The kind of actor the history names as its decider. */
  by: string;
  /** Every session that ever held the task. */
  holders: string[];
  /** The verdicts on the completed proposal that count under the project's review trust, in the order they were given. */
  counting: Array<{ session: string; verdict: string }>;
}

export interface Finish {
  ownerActions: string[];
  tasks: Array<{ id: string; status: string; dependencies: string[] }>;
  /** In the order the ledger's history has them. */
  completions: Completion[];
  /** Turns of any session, and those of them the owner's own message started. */
  turns: number;
  turnsFromOwner: number;
  run: Pick<TeamRun, "state" | "reason" | "turnsUsed" | "turnLimit"> | null;
}

/** Reads how the project's work stands, from the owner's routes and the ledger's history. */
export async function finish(h: Harness, project: string): Promise<Finish> {
  const { db, workClaims } = h.parts;
  const rows = <T>(sql: string, ...args: string[]) => db.prepare(sql).all(...args) as T[];
  const { reviewTrust } = workClaims.settings(project);
  const [run] = await h.owner.runs(project);
  return {
    ownerActions: h.owner.runActions,
    tasks: ((await h.owner.board()).tasks as any[]).map((t) => ({ id: t.id, status: t.status, dependencies: t.dependencies })),
    completions: rows<{ task: string; proposal: string; by: string }>(
      "SELECT task, proposal, json_extract(actor, '$.kind') AS by FROM work_events WHERE action = 'proposal-close' AND outcome = 'confirmed' ORDER BY seq",
    ).map(({ task, proposal, by }) => ({
      task,
      by,
      holders: rows<{ session: string }>("SELECT DISTINCT session FROM work_claims WHERE task = ? ORDER BY session", task).map((c) => c.session),
      counting: rows<{ session: string; state: string; trust: TrustLevel }>(
        "SELECT session, state, trust FROM work_reviews WHERE proposal = ? AND verdict_seq IS NOT NULL ORDER BY verdict_seq",
        proposal,
      )
        .filter((v) => meetsTrust(v.trust, reviewTrust))
        .map((v) => ({ session: v.session, verdict: v.state })),
    })),
    turns: h.agents.trace.length,
    turnsFromOwner: h.agents.trace.filter((t) => t.woken.includes("owner")).length,
    run: run ? { state: run.state, reason: run.reason, turnsUsed: run.turnsUsed, turnLimit: run.turnLimit } : null,
  };
}

/** The owner's part of a run, whole: one goal and one approval. */
const OWNER_STEPS = ["start-run", "approve-plan"];

/**
 * What keeps an end from being the one Team promises, in words; empty when nothing does. The owner acted twice, every
 * task is done after those it depends on, each was approved by a session that never held it and with a verdict that
 * counts, the owner decided and started nothing, and the run completed under its turn limit.
 */
export function problems(f: Finish): string[] {
  const out: string[] = [];
  if (f.ownerActions.join() !== OWNER_STEPS.join())
    out.push(`the owner acted ${f.ownerActions.length} time(s) where ${OWNER_STEPS.length} are enough (${OWNER_STEPS.join(", ")})`);
  if (!f.tasks.length) out.push("there are no tasks");
  const order = f.completions.map((c) => c.task);
  for (const t of f.tasks) {
    if (t.status !== "done") out.push(`${t.id} is ${t.status}`);
    const at = order.indexOf(t.id);
    if (at < 0) out.push(`${t.id} has no confirmed completion`);
    else if (order.lastIndexOf(t.id) !== at) out.push(`${t.id} was completed more than once`);
    for (const d of t.dependencies)
      if (at >= 0 && !(order.indexOf(d) >= 0 && order.indexOf(d) < at)) out.push(`${t.id} was completed before ${d}, which it depends on`);
  }
  for (const c of f.completions) {
    if (c.by === "owner") out.push(`${c.task} was completed by the owner`);
    const last = c.counting.at(-1);
    if (last?.verdict !== "approved") out.push(`${c.task} was completed without a counting approval`);
    else if (c.holders.includes(last.session)) out.push(`${c.task} was approved by a session that held it`);
  }
  if (f.turnsFromOwner) out.push(`the owner's messages started ${f.turnsFromOwner} of ${f.turns} turns`);
  if (!f.run) out.push("there is no run");
  else {
    if (f.run.state !== "ended" || f.run.reason !== "completed") out.push(`the run is ${f.run.reason ?? f.run.state}, not completed`);
    if (f.run.turnsUsed >= f.run.turnLimit) out.push(`the run used ${f.run.turnsUsed} of ${f.run.turnLimit} turns`);
    if (f.run.turnsUsed < f.turns - f.turnsFromOwner) out.push(`${f.turns - f.turnsFromOwner} turns ran by themselves and ${f.run.turnsUsed} were counted`);
  }
  return out;
}
