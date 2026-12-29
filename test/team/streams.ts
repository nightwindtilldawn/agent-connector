// Two workstreams of one project, each run by itself (docs/adr/0009-team-workstream-independence.md): what the owner
// sets up before any run, through the owner's own routes, and the night's own loop. For the rehearsals that need
// more than one run at a time.
import "./homes.ts";
import { PLAN_SCHEMA, type PlanProposal, type TeamRun } from "../../src/api-types.ts";
import type { Script } from "./agents.ts";
import { type Harness, ROUTED, type ShownRun, STEADY } from "./harness.ts";
import { reviewer, worker } from "./scripts.ts";
import { TEAM_LEADER } from "./team.ts";

const MINUTE = 60_000;
const SIX = ["1", "2", "3", "4", "5", "6"].map((n) => `f${n}f${n}f${n}f${n}-0000-4000-8000-00000000000${n}`);

/**
 * The night goes on for so many minutes: whoever has a turn takes it, the engine's timers run, and a minute passes
 * when nobody has anything to do. An engine that was stopped under it is started again, as the desktop app would.
 */
export async function night(h: Harness, minutes: number, until?: () => Promise<boolean>) {
  for (let passed = 0; passed < minutes; ) {
    const ran = await h.agents.run({ turns: 1 });
    if (!h.running) await h.start();
    await h.tick();
    if (!h.running) await h.start();
    if (ran || h.agents.queued().length) continue;
    if (until && (await until())) return;
    h.advance(MINUTE);
    passed++;
  }
}

/** A plan for a workstream that is there already: these tasks in a chain, with who does and who reviews each. */
export const chainIn = (scope: string, keys: string[], agent: string, by: string): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { existing: scope },
  tasks: keys.map((key, i) => ({
    key,
    title: `Task ${key}`,
    objective: `Write ${key}.`,
    acceptance: [`${key} exists`],
    dependencies: i ? [keys[i - 1]] : [],
    agent,
    reviewer: by,
  })),
});

export interface TwoStreams {
  project: string;
  /** The workstreams' ids. */
  search: string;
  billing: string;
  leadA: string;
  leadB: string;
  workA: string;
  workB: string;
  seesA: string;
  seesB: string;
  /** The owner gives a role in one workstream. */
  grant(scope: string, session: string, role: string): Promise<void>;
  /** The owner starts a workstream's run, with what it may do without asking if any. */
  start(scope: string, goal: string, turnLimit: number, autonomy?: Record<string, unknown>): Promise<TeamRun>;
  /** The project's runs as the page shows them. */
  runs(): Promise<ShownRun[]>;
}

/**
 * Search and Billing, each with a leader, a worker and a reviewer of its own. The leaders only look until the test
 * gives them a script. Ends with the owner in the "run" phase. `inProject`: a project that is there already, such as
 * the rehearsal's folder as a repository. Without one the owner registers the folder.
 */
export async function twoStreams(h: Harness, inProject?: string): Promise<TwoStreams> {
  const { owner } = h;
  const project = inProject ?? (await owner.registerProject());
  await owner.settings(project, { mode: "ask", acceptance: "owner-after-review", team: "ask" });
  const open = (agent: { id: string }, id: string, title: string, script: Script) => h.agents.open(agent.id, id, { workspace: h.project, title, script });
  const idle: Script = async (turn) => void (await turn.call("list_tasks"));
  const [leadA, leadB] = [open(STEADY, SIX[0], "Search leader", idle), open(STEADY, SIX[1], "Billing leader", idle)];
  const [workA, workB] = [open(ROUTED, SIX[2], "Search worker", worker()), open(ROUTED, SIX[3], "Billing worker", worker())];
  const [seesA, seesB] = [open(STEADY, SIX[4], "Search reviewer", reviewer()), open(STEADY, SIX[5], "Billing reviewer", reviewer())];
  await h.tick();
  await owner.messagingPolicy({ enabled: true, firstContactApproval: false });

  const scoped = (action: string, body: Record<string, unknown>) => owner.act(action, "POST", "/api/v1/working-state/runs/scoped", { project, ...body });
  const page = () => owner.read(`/api/v1/working-state/runs?project=${encodeURIComponent(project)}&scoped=1`);
  const stream = async (name: string) => {
    const { revision } = await owner.read("/api/v1/workbench/workstreams");
    return (await owner.act("create-workstream", "POST", "/api/v1/workbench/workstreams", { action: "create", expectedRevision: revision, project, name }))
      .workstream as string;
  };
  const [search, billing] = [await stream("Search"), await stream("Billing")];
  await scoped("set-execution", { action: "execution", mode: "workstreams", revision: 0 });
  const target = async (scope: string) =>
    ((await page()).execution.targets as Array<{ scope: string | null; epoch: number; designation: string | null }>).find((t) => t.scope === scope)!;
  // A role in a workstream reaches that workstream's work only: each has its own leader and its own reviewer.
  const grant = async (scope: string, session: string, role: string) => {
    const request = { kind: "grant", project, scope, role, session, ...(role === TEAM_LEADER && { epoch: (await target(scope)).epoch }) };
    const preview = await owner.act(`preview-${role}`, "POST", "/api/v1/working-state/designations", { action: "scope-preview", project, request });
    await owner.act(`designate-${role}`, "POST", "/api/v1/working-state/designations", { action: "scope-apply", project, token: preview.result.token });
  };
  await grant(search, leadA, TEAM_LEADER);
  await grant(billing, leadB, TEAM_LEADER);
  await grant(search, seesA, "reviewer");
  await grant(billing, seesB, "reviewer");
  owner.phase = "run";
  return {
    project,
    search,
    billing,
    leadA,
    leadB,
    workA,
    workB,
    seesA,
    seesB,
    grant,
    start: async (scope, goal, turnLimit, autonomy) => {
      const { designation, epoch } = await target(scope);
      return (await scoped("start-run", { action: "start", goal, scope, leader: designation, epoch, turnLimit, ...(autonomy && { autonomy }) })).result;
    },
    runs: async () => (await page()).runs as ShownRun[],
  };
}
