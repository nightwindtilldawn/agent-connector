// The Team rehearsal (docs/adr/0007-team-coordination-loop.md): the owner gives one goal and approves one plan, and
// a test leader, worker and reviewer do the rest through the engine. The test and the demo command run these same
// steps. finish() reads how a run ended, and problems() says in words what keeps it from being the end Team promises.
import "./homes.ts";
import { PLAN_SCHEMA, type PlanProposal, type TeamPlan, type TeamRun, type TeamTaskView } from "../../src/api-types.ts";
import { meetsTrust, type TrustLevel } from "../../src/messaging/principal.ts";
import type { PlanCard } from "../../src/team-plans.ts";
import type { Arrival } from "./agents.ts";
import { chain, SESSIONS } from "./baseline.ts";
import { type Harness, ROUTED, type ShownRun, STEADY } from "./harness.ts";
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

/** A plan of tasks that wait for nothing, each with the session named to do it. */
export const sideBySide = (goal: string, reviewer: string, agents: Readonly<Record<string, string>>): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { create: { name: "Rehearsal", purpose: goal } },
  tasks: Object.entries(agents).map(([key, agent]) => ({
    key,
    title: `Task ${key}`,
    objective: `Write ${key}.`,
    acceptance: [`${key} exists`],
    dependencies: [],
    agent,
    reviewer,
  })),
});

export interface TeamOptions {
  worker?: WorkerOptions;
  /** The plan the leader makes of the goal (default: teamPlan, three tasks in a chain). */
  plan?: typeof teamPlan;
  /** Whether the owner is asked before two agents first write to each other (default true, as in the product). */
  firstContactApproval?: boolean;
}

/** Opens the leader (as Claude Code), the worker (as Codex) and the reviewer (as Claude Code), and lets the engine read their logs. */
export async function openTeamSessions(h: Harness, { worker: options = {}, plan = teamPlan }: TeamOptions = {}): Promise<TeamSessions> {
  const sessions = {
    leader: `${STEADY.id}:${SESSIONS.leader}`,
    worker: `${ROUTED.id}:${SESSIONS.worker}`,
    reviewer: `${STEADY.id}:${SESSIONS.reviewer}`,
  };
  h.agents.open(STEADY.id, SESSIONS.leader, { workspace: h.project, title: "Leader", script: leader({ plan: (goal) => plan(goal, sessions) }) });
  // In a run the worker takes only what it is offered. Its first try at task b leaves a criterion out.
  h.agents.open(ROUTED.id, SESSIONS.worker, { workspace: h.project, title: "Worker", script: worker({ sloppyFirst: ["b"], ...options }) });
  h.agents.open(STEADY.id, SESSIONS.reviewer, { workspace: h.project, title: "Reviewer", script: reviewer() });
  await h.tick();
  return sessions;
}

/**
 * What the owner does once, before any run: Team on in the project, a Team leader and a reviewer, and agent messaging
 * on. A wake-up goes the way of any such message, so with it off nothing is woken.
 */
export async function setUpTeam(h: Harness, options: TeamOptions = {}): Promise<Team> {
  const { owner } = h;
  const project = await owner.registerProject();
  await owner.settings(project, { mode: "ask", acceptance: "owner-after-review", team: "ask" });
  const sessions = await openTeamSessions(h, options);
  const leads = await owner.designate(project, sessions.leader, TEAM_LEADER);
  await owner.designate(project, sessions.reviewer, "reviewer");
  await owner.messagingPolicy({ enabled: true, firstContactApproval: options.firstContactApproval ?? true });
  owner.phase = "run";
  return { ...sessions, project, leads };
}

/** The owner's first step, the goal, and the leader's answer to it: the plan that waits for the owner, with the card the page shows. */
export async function goalToPlan(h: Harness, team: Team, { turnLimit }: { turnLimit?: number } = {}): Promise<{ run: TeamRun; card: PlanCard }> {
  const run = await h.owner.startRun(team.project, GOAL, team.leads, turnLimit);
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

/** The project's latest run as the owner's page shows it, and where the task the plan calls `key` stands. */
export async function shown(h: Harness, team: Team): Promise<{ run: ShownRun; work: (key: string) => TeamTaskView }> {
  const [run] = await h.owner.runs(team.project);
  return {
    run,
    work: (key) => {
      const found = run.work.find((w) => w.key === key);
      if (!found) throw new Error(`The run has no task ${key}.`);
      return found;
    },
  };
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
  /** Turns of any session, and those of them the owner's own message and a delivery started. */
  turns: number;
  turnsFromOwner: number;
  turnsFromDeliveries: number;
  run: Pick<TeamRun, "state" | "reason" | "turnsUsed" | "turnLimit"> | null;
}

/** Reads how the project's work stands, from the owner's routes and the ledger's history. */
export async function finish(h: Harness, project: string): Promise<Finish> {
  const { db, workClaims } = h.parts;
  const rows = <T>(sql: string, ...args: string[]) => db.prepare(sql).all(...args) as T[];
  const { reviewTrust } = workClaims.settings(project);
  const [run] = await h.owner.runs(project);
  const turnsFrom = (via: Arrival["via"]) => h.agents.trace.filter((t) => t.woken.includes(via)).length;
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
    turnsFromOwner: turnsFrom("owner"),
    turnsFromDeliveries: turnsFrom("delivery"),
    run: run ? { state: run.state, reason: run.reason, turnsUsed: run.turnsUsed, turnLimit: run.turnLimit } : null,
  };
}

/** A session's id cut to its first part, for a line someone reads. */
const short = (session: string) => session.replace(/-.{4}-.{4}-.{4}-.{12}$/, "");

/**
 * A run's end in a few lines someone can read: what the owner did, the turns used, and for each task who did it, who
 * reviewed it with which verdicts, and who completed it. Who held a task and every verdict on it are the ledger's
 * records (the owner's page shows the latest proposal's only), how many turns ran is the test agents' own, and the rest
 * is what the owner's page shows.
 */
export async function account(h: Harness, team: Team): Promise<string[]> {
  const end = await finish(h, team.project);
  const { run } = await shown(h, team);
  const woken = (await h.owner.wakes(run.id)).filter((w) => w.state === "answered").length;
  return [
    `Goal: "${run.goal}"`,
    `The owner acted ${end.ownerActions.length} times: ${end.ownerActions.join(", ")}.`,
    `${run.turnsUsed} of ${run.turnLimit} turns used. ${end.turns} turns ran, and ${woken} wake-ups were answered.`,
    ...run.work.map((w) => {
      const workers = end.completions.find((c) => c.task === w.task)?.holders ?? (w.claim ? [w.claim.session] : []);
      const verdicts = h.parts.db
        .prepare("SELECT session, state FROM work_reviews WHERE task = ? AND verdict_at IS NOT NULL ORDER BY verdict_at, verdict_seq")
        .all(w.task) as Array<{ session: string; state: string }>;
      const reviewers = [...new Set(verdicts.map((v) => v.session))];
      return [
        `Task ${w.key}: worker ${workers.map(short).join(", ") || "none"}`,
        `reviewer ${reviewers.map(short).join(", ") || "none"}`,
        `verdicts ${verdicts.map((v) => v.state).join(", then ") || "none"}`,
        w.completed ? `completed by ${w.completed.by === "rule" ? "the project's rule" : "the owner"}.` : "not completed.",
      ].join("; ");
    }),
    run.state === "ended" ? `The run ended: ${run.reason}.` : `The run is ${run.state}.`,
  ];
}

/** The owner's part of a run, whole: one goal and one approval. */
const OWNER_STEPS = ["start-run", "approve-plan"];

/**
 * What keeps an end from being the one Team promises, in words; empty when nothing does. The owner acted twice, every
 * task is done after those it depends on, each was approved by a session that never held it and with a verdict that
 * counts, the owner decided and started nothing, and the run completed under its turn limit with every delivery counted.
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
    if (f.run.turnsUsed < f.turnsFromDeliveries) out.push(`${f.turnsFromDeliveries} turns were started by deliveries and ${f.run.turnsUsed} were counted`);
  }
  return out;
}
