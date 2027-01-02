// The fault-injection harness for proactive reassignment (docs/team-reassignment.md; ADR 0011, decision 5): what the
// rehearsals of a handoff share. A real engine on a real ledger (test/team/harness.ts) that is told the behaviour is
// qualified, which no engine an owner starts is; test workers that write real files in the rehearsal's own temporary
// folder and stamp every line with who wrote it, under which claim, and when; the named steps of a handoff with the
// faults a test can inject at each; and one set of invariants read from the ledger and from the files.
import "./homes.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PLAN_SCHEMA, type PlanProposal, type TaskHandoff, type TeamTaskView } from "../../src/api-types.ts";
import type { HandoffStep } from "../../src/team-handoffs.ts";
import { handoffCommand } from "../../src/team-handoffs-command.ts";
import type { AgentTask } from "../../src/working-claims.ts";
import type { Script, ToolAnswer, TurnContext } from "./agents.ts";
import { SECOND } from "./checks.ts";
import { type Harness, type HarnessOptions, ROUTED, STEADY, WORK_MS } from "./harness.ts";
import { leader, onlooker, reviewer, workFile } from "./scripts.ts";
import { GOAL, setUpTeam, shown, type Team } from "./team.ts";

export const THIRD = "eeeeeeee-0000-4000-8000-000000000005";
export const FOURTH = "ffffffff-0000-4000-8000-000000000006";

// ---- the engine, told that the behaviour is qualified ----

/** What a test does at a step of a handoff. Inside the write a step can't wait: there, time can pass and the engine can stop, and nothing else. */
export interface Probes {
  at?: (step: HandoffStep, of: { run: string; task: string; request: string }) => void | Promise<void>;
  /** Every step the engine reached, in order, for a test that asserts how far a handoff got. */
  seen: string[];
}
export const probes = (): Probes => ({ seen: [] });

/** The options of a rehearsal whose engine carries proactive reassignment. The probes outlive a restart of the engine. */
export const qualified = (p: Probes = probes()): HarnessOptions => ({
  qualified: {
    proactiveReassignment: true,
    handoffProbe: (step, of) => {
      p.seen.push(step);
      return p.at?.(step, of);
    },
  },
});

/** The engine stopping at a step: thrown by a probe. Inside the write it undoes the write, as a process that ends there does. */
export class EngineStops extends Error {
  constructor(step: string) {
    super(`The engine stops at ${step}.`);
  }
}

// ---- the team ----

/** The plan of a handoff rehearsal: tasks that wait for nothing, each with as many criteria as it takes turns to do. */
export const stepsPlan =
  (tasks: Readonly<Record<string, number>>, named?: Readonly<Record<string, string>>) =>
  (goal: string, sessions: { worker: string; reviewer: string }): PlanProposal => ({
    schema: PLAN_SCHEMA,
    workstream: { create: { name: "Rehearsal", purpose: goal } },
    tasks: Object.entries(tasks).map(([key, steps]) => ({
      key,
      title: `Task ${key}`,
      objective: `Write ${key}, a part at a time.`,
      acceptance: Array.from({ length: steps }, (_, i) => `${key} has part ${i + 1}`),
      dependencies: [],
      agent: named?.[key] ?? sessions.worker,
      reviewer: sessions.reviewer,
    })),
  });

export interface Handed extends Team {
  /** Sessions the owner listed as workers a task may go to: the second is another agent's than the first. */
  spare: string;
  other: string;
  run: { id: string };
  /** Every line a test worker wrote, as it wrote it. The files say the same, and the invariants read the files. */
  stamps: Stamp[];
  /** Calls a careful worker made on a claim and was refused, so it wrote nothing. */
  refused: Array<{ session: string; claim: string; code: string }>;
  /** The session the owner listed to lead the run if its leader is gone (HandedOptions.standby). */
  standby?: string;
}

export interface HandedOptions {
  /** The tasks by key, each with the turns it takes (default: x, three turns). */
  tasks?: Readonly<Record<string, number>>;
  /** The run's policy beside the list of workers (default: two handoffs, for ten hours). */
  policy?: Record<string, unknown>;
  turnLimit?: number;
  /** The first worker's script (default: a careful stamping worker). */
  worker?: (stamps: Stamp[], refused: Handed["refused"]) => Script;
  /** The reviewer's script (default: a careful reviewer). */
  reviewer?: Script;
  /** With a session the owner listed to lead the run if its leader is gone for a minute (`Handed.standby`). */
  standby?: true;
}

/** A reviewer that sends everything back for its last criterion, whatever the work shows: the same finding every time. */
export const insisting: Script = async (turn) => {
  const view = (await turn.call("list_tasks")).result;
  const designation = (view?.designations ?? []).find((d: any) => d.actions.some((a: any) => a.action === "review" && a.usable));
  for (const task of view?.tasks ?? []) {
    const review = task.review;
    if (!designation || !review || review.underReview || review.myVerdict) continue;
    const took = review.mine?.id ?? (await turn.call("review_task", { designation: designation.id, proposal: review.proposal.id })).result?.review;
    await turn.call("review_task", {
      review: took,
      verdict: "changes-requested",
      findings: [{ blocking: true, criterion: task.acceptance.length - 1, text: "I don't accept this part." }],
      summary: "Not accepted.",
    });
  }
};

/**
 * A team with a run under way: a leader, a worker that holds task x after its first turn on it, a reviewer, and two
 * more sessions the owner listed as workers. The run's policy lets its leader make handoffs.
 */
export async function handed(h: Harness, options: HandedOptions = {}): Promise<Handed> {
  const stamps: Stamp[] = [];
  const refused: Handed["refused"] = [];
  const plan = stepsPlan(options.tasks ?? { x: 3 });
  const team = await setUpTeam(h, { firstContactApproval: false, plan });
  play(h, team.leader, leader({ plan: (goal) => plan(goal, team) }));
  play(h, team.worker, options.worker?.(stamps, refused) ?? stamping(stamps, refused));
  play(h, team.reviewer, options.reviewer ?? reviewer());
  const spare = h.agents.open(ROUTED.id, SECOND, { workspace: h.project, title: "Spare worker", script: onlooker });
  const other = h.agents.open(STEADY.id, THIRD, { workspace: h.project, title: "Other worker", script: onlooker });
  play(h, spare, stamping(stamps, refused));
  play(h, other, stamping(stamps, refused));
  const standby = options.standby ? h.agents.open(STEADY.id, FOURTH, { workspace: h.project, title: "Standby leader", script: onlooker }) : undefined;
  if (standby) play(h, standby, leader({ plan: (goal) => plan(goal, team) }));
  await h.tick();
  const run = await h.owner.startRun(team.project, GOAL, team.leads, options.turnLimit ?? 200, {
    minutes: 600,
    workers: [spare, other],
    reassignments: 2,
    ...(standby && { standby: [standby], graceMinutes: 1 }),
    ...options.policy,
  });
  await h.settle();
  const { card } = await h.owner.plans(run.id);
  assert.ok(card, "the leader's plan waits for the owner");
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return { ...team, spare, other, run, stamps, refused, ...(standby && { standby }) };
}

/** Who leads the run now, and under which designation: after a failover, the standby under the one the engine made for it. */
export function leading(h: Harness, team: Handed): { session: string; designation: string } {
  const run = h.parts.teamRuns.run(team.run.id);
  return { session: run?.leaderSession ?? team.leader, designation: run?.leader ?? team.leads };
}

/** Lets time pass in the engine, a minute at a time, with its timers run after each. */
export async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(60_000);
    await h.settle({ idleAdvances: 0 });
  }
}

/** What a session's tool call came to: `ok`, the code of a refusal, or that the call didn't come back from the engine. */
export const came = (answer: ToolAnswer | undefined): string =>
  !answer?.ok ? "no-answer" : answer.result?.ok === true ? "ok" : String(answer.result?.code ?? "refused");

/**
 * One turn of a session in which it makes these calls and nothing else, begun by the owner's own message. Then it is
 * itself again. A call the engine didn't answer is `ok: false`.
 */
export async function asks(h: Harness, session: string, calls: ReadonlyArray<[tool: string, args: Record<string, unknown>]>): Promise<ToolAnswer[]> {
  const answers: ToolAnswer[] = [];
  const itself = scriptOf(h, session);
  let done = false;
  h.agents.script(session, async (turn) => {
    if (done) return itself(turn);
    done = true;
    for (const [tool, args] of calls) {
      try {
        answers.push(await turn.call(tool, args));
      } catch (error) {
        answers.push({ ok: false, result: { thrown: String(error) } });
      }
    }
  });
  await h.owner.say(session, "Please look at this now.");
  await h.settle({ idleAdvances: 0 });
  h.agents.script(session, itself);
  return answers;
}

const scripts = new WeakMap<Harness, Map<string, Script>>();
/** The script a session plays when a test isn't making it do something else. */
export function play(h: Harness, session: string, script: Script) {
  const known = scripts.get(h) ?? new Map<string, Script>();
  scripts.set(h, known);
  known.set(session, script);
  h.agents.script(session, script);
}
const scriptOf = (h: Harness, session: string): Script => scripts.get(h)?.get(session) ?? onlooker;

/** One turn of a session as itself, begun by the owner's message: for a worker that goes on with its task. */
export async function nudge(h: Harness, session: string) {
  await h.owner.say(session, "Go on.");
  await h.settle({ idleAdvances: 0 });
}

/** Where the task the plan calls `key` stands, as the owner's page shows it. */
export const taskOf = async (h: Harness, team: Team, key: string): Promise<TeamTaskView> => (await shown(h, team)).work(key);

/** The arguments of the leader's request to hand task `key` to `to`, by what the owner's page shows of the task now. */
export async function request(h: Harness, team: Handed, key: string, to: string, more: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const task = await taskOf(h, team, key);
  return {
    action: "reassign",
    run: team.run.id,
    designation: team.leads,
    task: task.task,
    from: task.reservedFor,
    ...(task.claim?.state === "active" && { claim: task.claim.id }),
    to,
    reason: "It has made no progress for a while.",
    request: `r-${key}-1`,
    ...more,
  };
}

/** The leader asks, in a turn of its own. Answers what it was told: `ok`, a refusal's code, or `no-answer`. */
export async function reassign(h: Harness, team: Handed, args: Record<string, unknown>, by = team.leader): Promise<{ how: string; result: any }> {
  const [answer] = await asks(h, by, [["team_run", args]]);
  return { how: came(answer), result: answer?.result };
}

/**
 * The same request made straight to the engine's part, with the identity the leader's relay gives its calls: no turn
 * of the leader. For a rehearsal that makes many, and for one that asks in the middle of another session's turn.
 * `stopped`: the engine stopped at a step (EngineStops), so nobody was answered.
 */
export async function directly(h: Harness, session: string, args: Record<string, unknown>): Promise<{ how: string; result: any }> {
  const split = session.indexOf(":");
  const agent = session.slice(0, split);
  const caller = {
    principal: {
      kind: "agent-session" as const,
      agent,
      sessionId: session.slice(split + 1),
      workspace: h.project,
      evidence: [],
      trust: "corroborated" as const,
    },
    integration: agent,
    request: "",
  };
  const command = handoffCommand.safeParse(args);
  if (!command.success) return { how: "invalid", result: null };
  try {
    const result = await h.parts.teamHandoffs.call(caller, command.data);
    return { how: result.ok === true ? "ok" : String(result.code), result };
  } catch (error) {
    if (error instanceof EngineStops) return { how: "stopped", result: null };
    throw error;
  }
}

/**
 * What a refusal must leave as it was: every claim, every task's names, every offer, review, handoff and act, and the
 * histories of the runs and of the work. Compared before and after.
 */
export function ledger(h: Harness): string {
  const { db } = h.parts;
  const rows = (sql: string) => db.prepare(sql).all();
  return JSON.stringify({
    claims: rows("SELECT id, task, session, state, reason, ended_at FROM work_claims ORDER BY id"),
    tasks: rows("SELECT task, run, agent, reviewer FROM team_run_tasks ORDER BY task"),
    offers: rows("SELECT id, task, session, state FROM work_offers ORDER BY id"),
    proposals: rows("SELECT id, claim, state FROM work_proposals ORDER BY id"),
    reviews: rows("SELECT id, session, state FROM work_reviews ORDER BY id"),
    handoffs: rows("SELECT * FROM team_handoffs ORDER BY id"),
    acts: rows("SELECT count(*) AS n FROM team_autonomy_acts"),
    runEvents: rows("SELECT count(*) AS n FROM team_run_events"),
    workEvents: rows("SELECT count(*) AS n FROM work_events"),
    runs: rows("SELECT id, state, turn_limit FROM team_runs ORDER BY id"),
  });
}

/** Every handoff of the run as its leader's tool lists them. */
export async function handoffs(h: Harness, team: Handed): Promise<{ allowed: { max: number; used: number; left: number }; handoffs: TaskHandoff[] }> {
  const [answer] = await asks(h, team.leader, [["team_run", { action: "handoffs", run: team.run.id, designation: team.leads }]]);
  assert.equal(came(answer), "ok", JSON.stringify(answer));
  return answer.result;
}

// ---- workers that write real files ----

/** One line a test worker wrote in a task's file. The line itself says all of it. */
export interface Stamp {
  session: string;
  task: string;
  claim: string;
  /** The criterion the line covers, from 0. */
  part: number;
  /** The rehearsal's clock when the line was written. */
  at: number;
}

const STAMP = /^- \[x\] (\d+): .* <!-- by (\S+) under (\S+) at (\d+) -->$/;
const stampLine = (task: AgentTask, s: Stamp) => `- [x] ${s.part}: ${task.acceptance[s.part]} <!-- by ${s.session} under ${s.claim} at ${s.at} -->`;

/** The stamped lines of a task's file as it is on disk now. */
export function stampsIn(h: Harness, task: string): Stamp[] {
  const file = join(h.project, workFile(task));
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      const m = STAMP.exec(line);
      return m ? [{ task, part: Number(m[1]), session: m[2], claim: m[3], at: Number(m[4]) }] : [];
    });
}

/** Whether two stamps are of one and the same write. */
const same = (a: Stamp, b: Stamp) => a.task === b.task && a.part === b.part && a.session === b.session && a.claim === b.claim && a.at === b.at;

export interface StampingOptions {
  /** How many parts it writes in a turn (default 1): a faster worker writes more. */
  perTurn?: number;
  /**
   * A session that doesn't ask whether its claim still stands before it writes, and writes the whole file as it last
   * knew it: what a client does that goes on with a stale plan. Its calls are refused all the same.
   */
  rogue?: boolean;
  /** Called in a turn right before it writes a line, after its report was accepted. */
  beforeWrite?: (turn: TurnContext, task: AgentTask, claim: string) => Promise<void> | void;
  /**
   * How many parts it writes in its n-th turn of work on a task, counted from 0, in place of `perTurn`: 0 is a turn in
   * which it works and writes nothing yet. For the evaluation's workers, which work at a pace of their own.
   */
  pace?: (turn: number) => number;
  /**
   * Where it counts, by session, the turns it worked since it last wrote a part: work that is in no file yet, and
   * that is lost if the task goes to another session then.
   */
  unwritten?: Map<string, number>;
}

/**
 * A worker that does a task a part at a time: each turn it reports that it goes on, and only where that report was
 * accepted it adds the next parts to the task's file, each line stamped with its session, its claim and the time. With
 * every part there it proposes completion. It keeps nothing between turns: it goes on from the file as it is, so a
 * session that takes a task over goes on from what the one before it wrote.
 */
export function stamping(stamps: Stamp[], refused: Handed["refused"], options: StampingOptions = {}): Script {
  /** What a rogue session believes each file holds: its own last copy. */
  const believed = new Map<string, string>();
  /** How many turns it worked on each task so far. */
  const worked = new Map<string, number>();
  return async (turn) => {
    const me = turn.session.key;
    const view = (await turn.call("list_tasks")).result as { tasks?: AgentTask[] } | undefined;
    let taken = 0;
    for (const task of [...(view?.tasks ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      let claim = task.claim && "id" in task.claim ? task.claim.id : null;
      const proposal = task.claim && "id" in task.claim ? task.claim.proposal : undefined;
      if (!claim) {
        if (taken || !task.offer || task.status !== "open") continue;
        taken++;
        const answer = await turn.call("claim_task", { task: task.id, offer: task.offer.id });
        if (!(answer.ok && answer.result?.ok === true && answer.result.state === "active")) continue;
        claim = String(answer.result.claim);
      }
      if (proposal && proposal.verdicts.at(-1)?.verdict !== "changes-requested") continue;
      await work(turn, task, claim, me);
    }
    // A rogue session goes on with what it held, whatever its view says now.
    if (options.rogue)
      for (const [task, text] of believed) if (!(view?.tasks ?? []).some((t) => t.id === task && t.claim && "id" in t.claim)) turn.write(workFile(task), text);
  };

  async function work(turn: TurnContext, task: AgentTask, claim: string, me: string) {
    const path = workFile(task.id);
    const answer = await turn.call("report_progress", { claim, progress: "in_progress", note: "Going on with the next part." });
    if (!(answer.ok && answer.result?.ok === true)) {
      refused.push({ session: me, claim, code: String(answer.result?.code ?? "no-answer") });
      return;
    }
    await options.beforeWrite?.(turn, task, claim);
    const before = turn.read(path) ?? `# ${task.title}\n\n`;
    const have = new Set(before.split("\n").flatMap((line) => (STAMP.test(line) ? [Number(STAMP.exec(line)?.[1])] : [])));
    const missing = task.acceptance.map((_, i) => i).filter((i) => !have.has(i));
    const lines: string[] = [];
    const wrote: Stamp[] = [];
    const nth = worked.get(task.id) ?? 0;
    worked.set(task.id, nth + 1);
    const writes = options.pace ? options.pace(nth) : (options.perTurn ?? 1);
    const thinks = writes <= 0 && missing.length > 0;
    options.unwritten?.set(me, thinks ? (options.unwritten.get(me) ?? 0) + 1 : 0);
    if (thinks) return;
    for (const part of missing.slice(0, writes)) {
      // The moment the line is in the file: writing takes the harness's time for a file, and nothing happens meanwhile.
      const stamp = { session: me, task: task.id, claim, part, at: Date.now() + WORK_MS };
      wrote.push(stamp);
      lines.push(stampLine(task, stamp));
    }
    const text = `${before}${lines.map((l) => `${l}\n`).join("")}`;
    turn.write(path, text);
    // On record once it is in the file: a write that failed wrote nothing.
    stamps.push(...wrote);
    believed.set(task.id, text);
    if (missing.length > lines.length) return;
    const proposed = await turn.call("report_progress", {
      claim,
      proposal: {
        revision: task.revision,
        evidence: [{ label: "file", ref: path }],
        report: {
          revision: task.revision,
          criteria: task.acceptance.map((_, index) => ({ index, status: "met", evidence: [0] })),
          verification: [{ what: `Read ${path}`, result: "passed" }],
          summary: "Every part is there.",
        },
      },
    });
    if (!(proposed.ok && proposed.result?.ok === true)) refused.push({ session: me, claim, code: String(proposed.result?.code ?? "no-answer") });
  }
}

// ---- the invariants ----

interface ClaimRow {
  id: string;
  task: string;
  session: string;
  state: string;
  reason: string | null;
  acquired_at: number;
  ended_at: number | null;
}

/** What a run's numbers were, to hold later that a handoff moved none of them. */
export interface Counts {
  turnsUsed: number;
  turnLimit: number;
  until: number | null;
  revision: number | null;
  acts: number;
}
export function counts(h: Harness, run: string): Counts {
  const { db } = h.parts;
  const r = db.prepare("SELECT turns_used, turn_limit FROM team_runs WHERE id = ?").get(run) as { turns_used: number; turn_limit: number };
  const p = db.prepare("SELECT revision, until FROM team_autonomy WHERE run = ? ORDER BY revision DESC LIMIT 1").get(run) as
    | { revision: number; until: number }
    | undefined;
  // The engine's own acts about tasks. Handing the run to the owner's standby is one about the run's leader.
  const acts = Number((db.prepare("SELECT count(*) AS n FROM team_autonomy_acts WHERE run = ? AND kind <> 'failover'").get(run) as { n: number }).n);
  return { turnsUsed: Number(r.turns_used), turnLimit: Number(r.turn_limit), until: p ? Number(p.until) : null, revision: p ? Number(p.revision) : null, acts };
}

/**
 * What is wrong in the ledger and in the files, in words: empty when nothing is. Read from the records themselves and
 * from the files as they are on disk, so a passing check of a claim can't hide that two sessions wrote one file.
 *
 *  - a task never had two holders at once, by the order of the ledger's own events;
 *  - a task was completed at most once, and by the claim that was active then;
 *  - every handoff on record ended exactly the claim it names, in the same moment, named exactly its successor, and
 *    every claim that ended as reassigned has its one handoff; no more handoffs than the owner allowed a revision;
 *  - every line in a task's file was written by the session that held the task's active claim at that moment, and
 *    under that claim: nothing of a former worker's was written after its claim ended;
 *  - nobody reviewed a task it ever held, and the task's reviewer never held it;
 *  - every task of a run that isn't done names a session;
 *  - the files hold exactly what the workers are on record as writing (`stamps`): every line that was written is still
 *    there, once, no other line is, and no part was written twice. The lines that survive can't show that: a part that
 *    was lost and done again leaves a whole file, one completion and claims in order;
 *  - the file of a task that is done has each of its parts, once.
 *
 * `overwritten`: the writes a test itself had another process destroy, each named by the test. They must be gone from
 * the file, and the parts they were may be written once more. Nothing else may be missing.
 */
export function wrong(h: Harness, stamps: readonly Stamp[], overwritten: readonly Stamp[] = []): string[] {
  const { db } = h.parts;
  const out: string[] = [];
  const all = <T>(sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as T[];
  const short = (id: string | null) => (id ?? "nobody").split(":").at(-1)?.slice(0, 8) ?? "";
  const claims = new Map(all<ClaimRow>("SELECT id, task, session, state, reason, acquired_at, ended_at FROM work_claims").map((c) => [c.id, c]));

  const active = new Map<string, string>();
  for (const e of all<{ seq: number; action: string; outcome: string; claim: string | null; task: string | null }>(
    "SELECT seq, action, outcome, claim, task FROM work_events WHERE action IN ('claim', 'claim-end') AND claim IS NOT NULL ORDER BY seq",
  )) {
    if (!e.task || !e.claim) continue;
    if (e.action === "claim" && e.outcome === "active") {
      const other = active.get(e.task);
      if (other && other !== e.claim) out.push(`task ${short(e.task)} had two holders at once: ${short(other)} and ${short(e.claim)} (event ${e.seq})`);
      active.set(e.task, e.claim);
    } else if (e.action === "claim-end" && active.get(e.task) === e.claim) active.delete(e.task);
  }
  for (const { task, n } of all<{ task: string; n: number }>("SELECT task, count(*) AS n FROM work_claims WHERE state = 'active' GROUP BY task"))
    if (Number(n) > 1) out.push(`task ${short(task)} has ${n} active claims`);

  for (const { task, n } of all<{ task: string; n: number }>(
    "SELECT task, count(*) AS n FROM work_events WHERE action = 'proposal-close' AND outcome = 'confirmed' GROUP BY task",
  ))
    if (Number(n) > 1) out.push(`task ${short(task)} was completed ${n} times`);
  for (const c of all<{ task: string; claim: string; state: string; reason: string | null }>(
    `SELECT e.task, p.claim, c.state, c.reason FROM work_events e JOIN work_proposals p ON p.id = e.proposal JOIN work_claims c ON c.id = p.claim
      WHERE e.action = 'proposal-close' AND e.outcome = 'confirmed'`,
  ))
    if (c.reason === "reassigned" || c.state === "revoked") out.push(`task ${short(c.task)} was completed by a claim that had been taken away`);

  const handoffs = all<{
    id: string;
    run: string;
    task: string;
    policy: number;
    from_session: string;
    from_claim: string | null;
    to_session: string;
    at: number;
  }>("SELECT id, run, task, policy, from_session, from_claim, to_session, at FROM team_handoffs ORDER BY events");
  for (const m of handoffs) {
    const ended = m.from_claim ? claims.get(m.from_claim) : undefined;
    if (
      m.from_claim &&
      !(ended?.state === "revoked" && ended.reason === "reassigned" && Number(ended.ended_at) === Number(m.at) && ended.session === m.from_session)
    )
      out.push(`handoff ${short(m.id)} didn't end the claim it names in its own moment`);
    const named = all<{ detail: string }>("SELECT detail FROM team_run_events WHERE run = ? AND action = 'set-agent' AND at >= ?", m.run, m.at).map(
      (e) => JSON.parse(e.detail) as { task?: string; to?: string; from?: string },
    );
    if (!named.some((d) => d.task === m.task && d.to === m.to_session)) out.push(`handoff ${short(m.id)} has no change of worker in the run's history`);
  }
  for (const c of claims.values())
    if (c.reason === "reassigned" && handoffs.filter((m) => m.from_claim === c.id).length !== 1)
      out.push(`claim ${short(c.id)} ended as reassigned without its one handoff`);
  for (const p of all<{ run: string; revision: number; reassignments: number; n: number }>(
    `SELECT p.run, p.revision, p.reassignments, (SELECT count(*) FROM team_handoffs m WHERE m.run = p.run AND m.policy = p.revision) AS n FROM team_autonomy p`,
  ))
    if (Number(p.n) > Number(p.reassignments)) out.push(`${p.n} handoffs under a revision that allows ${p.reassignments}`);

  const tasks = all<{ task: string; run: string; agent: string | null; reviewer: string | null; status: string; parts: number }>(
    `SELECT t.task, t.run, t.agent, t.reviewer, json_extract(w.body, '$.status') AS status, json_array_length(w.body, '$.acceptance') AS parts
      FROM team_run_tasks t JOIN work_tasks w ON w.id = t.task`,
  );
  const line = (s: Stamp) => `part ${s.part} of ${short(s.task)}, written by ${short(s.session)} at ${s.at},`;
  for (const s of overwritten) if (!stamps.some((x) => same(x, s))) out.push(`${line(s)} is said to be overwritten and isn't on record as written`);
  for (const s of stamps) if (!tasks.some((t) => t.task === s.task)) out.push(`${line(s)} is of no run's task`);
  for (const t of tasks) {
    const there = stampsIn(h, t.task);
    const written = stamps.filter((s) => s.task === t.task);
    const destroyed = (s: Stamp) => overwritten.some((x) => same(x, s));
    for (const s of written) {
      const n = there.filter((x) => same(x, s)).length;
      if (destroyed(s) ? n > 0 : n !== 1) out.push(`${line(s)} is in its file ${n} times${destroyed(s) ? ", though it was overwritten" : ""}`);
    }
    for (const s of there) if (!written.some((x) => same(x, s))) out.push(`${line(s)} is in its file, and nobody is on record as writing it`);
    for (let part = 0; part < Number(t.parts); part++) {
      const times = written.filter((s) => s.part === part && !destroyed(s)).length;
      if (times > 1) out.push(`part ${part} of ${short(t.task)} was written ${times} times`);
      const n = there.filter((s) => s.part === part).length;
      if (t.status === "done" && n !== 1) out.push(`${short(t.task)} is done, and part ${part} is in its file ${n} times`);
    }
    for (const s of there) {
      const c = claims.get(s.claim);
      if (!c || c.session !== s.session || c.task !== t.task)
        out.push(`a line of ${short(t.task)} says it was written by ${short(s.session)} under a claim that isn't its own`);
      else if (s.at < Number(c.acquired_at) || (c.ended_at !== null && s.at > Number(c.ended_at)))
        out.push(`a line of ${short(t.task)} was written by ${short(s.session)} at ${s.at}, outside its claim (${c.acquired_at} to ${c.ended_at})`);
    }
    const held = new Set([...claims.values()].filter((c) => c.task === t.task).map((c) => c.session));
    if (t.reviewer && held.has(t.reviewer)) out.push(`the reviewer of ${short(t.task)} held it`);
    for (const v of all<{ session: string }>("SELECT DISTINCT session FROM work_reviews WHERE task = ?", t.task))
      if (held.has(v.session)) out.push(`${short(v.session)} reviewed ${short(t.task)}, which it held`);
    if (t.status === "open" && !t.agent) out.push(`task ${short(t.task)} names nobody`);
  }
  return out;
}

/**
 * Whether a handoff moved a number it mustn't: nothing but the owner moves the limit or the policy, and a leader's
 * handoff is no act of the engine's own. `act`: the two readings are from right before and right after the act
 * itself, which is no turn: the turns used are then the same. (Over a longer time they go up with every wake-up, and
 * a wake-up that never arrived gives its turn back.)
 */
export function moved(before: Counts, after: Counts, ownerChanged: { limit?: boolean; policy?: boolean; act?: boolean } = {}): string[] {
  const out: string[] = [];
  if (ownerChanged.act && after.turnsUsed !== before.turnsUsed)
    out.push(`the turns used went from ${before.turnsUsed} to ${after.turnsUsed} by the act itself`);
  if (!ownerChanged.limit && after.turnLimit !== before.turnLimit) out.push(`the turn limit went from ${before.turnLimit} to ${after.turnLimit}`);
  if (!ownerChanged.policy && (after.until !== before.until || after.revision !== before.revision)) out.push("the policy's end or revision changed");
  if (after.acts !== before.acts) out.push("an engine's own act on a task was recorded beside a leader's handoff");
  return out;
}
