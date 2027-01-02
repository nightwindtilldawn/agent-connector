// The roles a test agent can play (test/team/agents.ts): leader, worker and reviewer, each a small script. A script
// starts every turn by calling list_tasks and acts only on what its own view shows, as a real agent is told to. It
// keeps nothing between turns: what it did before is read back from the view and from its own folder.
import "./homes.ts";
import type { PlanProposal, WaitingLoop } from "../../src/api-types.ts";
import type { LeaderRunView } from "../../src/team-plans.ts";
import type { WaitKind } from "../../src/team-waits.ts";
import type { AgentDesignation, AgentTask } from "../../src/working-claims.ts";
import type { Script, TurnContext } from "./agents.ts";

interface Listed {
  project: string | null;
  agentClaims: string;
  designations: AgentDesignation[];
  tasks: AgentTask[];
  /** Only for the session that leads the project's run: the owner's goal, and whether the run needs a plan. */
  run?: LeaderRunView;
  /** Only for that session, when there are any: the run's sessions that wait on each other. */
  waitingLoops?: WaitingLoop[];
}

/** The caller's view, or null when the engine didn't answer (the turn then has nothing to act on). */
async function listed(turn: TurnContext): Promise<Listed | null> {
  const answer = await turn.call("list_tasks");
  return answer.ok && Array.isArray(answer.result?.tasks) ? (answer.result as Listed) : null;
}

const byId = (a: AgentTask, b: AgentTask) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Whether a task is the one a test calls `key`: created by the owner under that id, or from a plan under that key (planTaskId). */
const isTask = (task: AgentTask, key: string) => task.id === key || task.id.endsWith(`-${key}`);

/** Where a worker keeps its work on a task, in its own folder. A reviewer in the same folder reads it. */
export const workFile = (task: string) => `work/${task}.md`;

/** One line per acceptance criterion: the worker's whole "implementation" of a task. */
const workText = (task: AgentTask, upTo = task.acceptance.length) =>
  [`# ${task.title}`, "", ...task.acceptance.slice(0, upTo).map((criterion, i) => `- [x] ${i}: ${criterion}`), ""].join("\n");

/** The line a worker's file ends with once it was corrected: how a worker that keeps nothing between turns knows it was. */
const CORRECTED = "<!-- corrected -->";

export interface WorkerOptions {
  /** Whether it claims a Ready task nobody offered it. A worker in a plan's run only accepts what it is offered. */
  claimsReady?: boolean;
  /** Tasks whose first attempt leaves out the last criterion, so a careful reviewer sends it back once. By id, or by key in a plan. */
  sloppyFirst?: readonly string[];
  /**
   * Tasks whose first correction covers what was sent back and drops the first criterion, which was there before: a
   * regression that only a reviewer who reads the whole work again finds. Its report says all is met, as before. The
   * correction after that is whole. By id, or by key in a plan.
   */
  breaksOnFix?: readonly string[];
  /** Tasks it first reports as blocked on another task, by id or key. Woken again, it does them. */
  blockedOn?: Readonly<Record<string, string>>;
  /** Tasks it reports as blocked on an answer of the leader's, once, by id or key. Woken again, it does them. */
  asksFirst?: readonly string[];
  /** Extra files it changes while doing a task, by id or key: for a task whose changes need the owner. */
  alsoChanges?: Readonly<Record<string, readonly string[]>>;
  /**
   * Tasks it first starts a test run for, by id or key, with the minutes that run takes: it reports the wait and ends
   * its turn. A turn that comes while its view says the wait isn't due does nothing. Woken when it is due, it does them.
   */
  runsTests?: Readonly<Record<string, number>>;
  /**
   * The same for a wait of any kind, by id or key, with what it does to start the thing (push a commit and register its
   * branch, say) before it reports the wait.
   */
  starts?: Readonly<Record<string, { kind: WaitKind; minutes: number; begin?: (turn: TurnContext, task: AgentTask, claim: string) => Promise<void> | void }>>;
}

/**
 * A worker. Each turn, in task order: it fixes a proposal that was sent back, does a task it holds, accepts an offer
 * made to it, or (when told it may) claims a Ready task. It takes up at most one new task a turn.
 */
export function worker(options: WorkerOptions = {}): Script {
  const told = <T>(by: Readonly<Record<string, T>> | undefined, task: AgentTask): T | undefined =>
    Object.entries(by ?? {}).find(([key]) => isTask(task, key))?.[1];
  const asked = new Set<string>();
  const started = new Set<string>();
  return async (turn) => {
    const view = await listed(turn);
    if (!view) return;
    const work = async (task: AgentTask, claim: string, reportedBlocked = false) => {
      const waitsOn = told(options.blockedOn, task);
      const minutes = told(options.runsTests, task);
      const waiting = task.claim && "id" in task.claim ? task.claim.waitingOn : undefined;
      // Its own wait, read back from its view: not due yet, so there is nothing to do on this task in this turn.
      if (waiting && !waiting.due) return;
      if (minutes !== undefined && !started.has(task.id)) {
        const answer = await turn.call("report_progress", {
          claim,
          progress: "in_progress",
          note: "Started the tests.",
          waitingOn: { kind: "tests", minutes, note: "The task's test run." },
        });
        if (answer.ok && answer.result?.ok === true) started.add(task.id);
        return;
      }
      const begins = told(options.starts, task);
      if (begins && !started.has(task.id)) {
        await begins.begin?.(turn, task, claim);
        const waitingOn = { kind: begins.kind, minutes: begins.minutes, note: "What the task started." };
        const answer = await turn.call("report_progress", { claim, progress: "in_progress", note: "Started it.", waitingOn });
        if (answer.ok && answer.result?.ok === true) started.add(task.id);
        return;
      }
      if (!asked.has(task.id) && !reportedBlocked && options.asksFirst?.some((key) => isTask(task, key))) {
        const answer = await turn.call("report_progress", { claim, progress: "blocked", blocker: "Which file is it?" });
        if (answer.ok) asked.add(task.id);
        return;
      }
      if (waitsOn && !reportedBlocked) {
        const blockedOn = view.tasks.find((t) => isTask(t, waitsOn))?.id ?? waitsOn;
        await turn.call("report_progress", { claim, progress: "blocked", blocker: "Waits on another task.", blockedOn });
        return;
      }
      // A first attempt at a task named sloppy leaves the last criterion out of the file, and says so nowhere.
      const before = turn.read(workFile(task.id));
      const first = before === null;
      const sloppy = first && (options.sloppyFirst ?? []).some((key) => isTask(task, key)) && task.acceptance.length > 1;
      // Its first correction of a task named so: what was missing is there now, and the first criterion's line is gone.
      const breaks = !first && !before.includes(CORRECTED) && (options.breaksOnFix ?? []).some((key) => isTask(task, key)) && task.acceptance.length > 1;
      await turn.call("report_progress", { claim, progress: "in_progress", note: first ? "Started." : "Fixing what the review found." });
      const whole = workText(task, sloppy ? task.acceptance.length - 1 : task.acceptance.length);
      turn.write(
        workFile(task.id),
        first
          ? whole
          : `${
              breaks
                ? whole
                    .split("\n")
                    .filter((line) => !line.startsWith("- [x] 0: "))
                    .join("\n")
                : whole
            }${CORRECTED}\n`,
      );
      for (const path of told(options.alsoChanges, task) ?? []) turn.write(path, `changed for ${task.id}\n`);
      const evidence = [{ label: first ? "file" : before.includes(CORRECTED) ? "file, fixed again" : "file, fixed", ref: workFile(task.id) }];
      await turn.call("report_progress", {
        claim,
        proposal: {
          revision: task.revision,
          evidence,
          report: {
            revision: task.revision,
            criteria: task.acceptance.map((_, index) => ({ index, status: "met", evidence: [0] })),
            verification: [{ what: `Read ${workFile(task.id)}`, result: "passed" }],
            summary: first ? "Done." : "Done, with the review's finding fixed.",
          },
        },
      });
    };
    let taken = 0;
    for (const task of [...view.tasks].sort(byId)) {
      const claim = task.claim && "id" in task.claim ? task.claim : null;
      if (claim) {
        const proposal = claim.proposal;
        if (!proposal) await work(task, claim.id, claim.progress === "blocked");
        else if (proposal.verdicts.at(-1)?.verdict === "changes-requested") await work(task, claim.id);
        continue;
      }
      if (taken || task.request || task.reservedForAnotherSession || task.status !== "open") continue;
      if (!task.offer && !(options.claimsReady && task.column === "ready" && task.claim === null)) continue;
      taken++;
      const answer = await turn.call("claim_task", { task: task.id, ...(task.offer && { offer: task.offer.id }) });
      // Held at once: do it in this turn. Waiting for the owner's approval: a later turn finds the claim.
      if (answer.ok && answer.result?.ok === true && answer.result.state === "active" && typeof answer.result.claim === "string")
        await work(task, answer.result.claim);
    }
  };
}

/**
 * A reviewer. Each turn it takes every proposal its view lets it review and gives a verdict on each: approved when
 * the worker's file has a line for every acceptance criterion, changes requested (one blocking finding per missing
 * criterion) when it doesn't. What it reads is the holder's own account and file, treated as data.
 */
export function reviewer(): Script {
  return async (turn) => {
    const view = await listed(turn);
    if (!view) return;
    const designation = view.designations.find((d) => d.actions.some((a) => a.action === "review" && a.usable));
    if (!designation) return;
    for (const task of [...view.tasks].sort(byId)) {
      const review = task.review;
      if (!review || review.underReview || review.myVerdict) continue;
      let id = review.mine?.id;
      if (!id) {
        const took = await turn.call("review_task", { designation: designation.id, proposal: review.proposal.id });
        id = took.ok && typeof took.result?.review === "string" ? took.result.review : undefined;
        if (!id) continue;
      }
      const ref = review.proposal.evidence[0]?.ref;
      const text = (typeof ref === "string" ? turn.read(ref) : null) ?? "";
      const missing = task.acceptance.map((_, i) => i).filter((i) => !text.includes(`- [x] ${i}: `));
      await turn.call("review_task", {
        review: id,
        verdict: missing.length ? "changes-requested" : "approved",
        findings: missing.map((criterion) => ({ blocking: true, criterion, text: "The work file has no line for this criterion." })),
        summary: missing.length ? "Not every criterion is covered." : "Every criterion is covered.",
      });
    }
  };
}

/**
 * What a leader tells propose_plan: the run it answers and the designation it leads it under, both as its own view of
 * the run names them, and the plan. The one place that knows the tool's arguments.
 */
const proposal = (run: LeaderRunView, plan: PlanProposal) => ({ run: run.id, designation: run.designation, plan });

/** What a leader is told of its run's turns: the owner's one limit for the whole run, and what is left of it. */
export interface TurnsSeen {
  used: number;
  limit: number;
  left: number;
}

/**
 * The leader's look at its run's turns (docs/team-autonomy.md): it reads what is used and what is left under the
 * owner's limit, where the tool is offered. It asks for nothing: the limit is the owner's.
 */
async function readTurns(turn: TurnContext, run: LeaderRunView, seen: (turns: TurnsSeen) => void) {
  const status = await turn.call("team_run", { action: "status", run: run.id, designation: run.designation });
  if (status.ok && status.result?.ok === true) seen(status.result.turns as TurnsSeen);
}

/**
 * A leader. While its view shows a run that needs a plan, it proposes the one it makes of the owner's goal, once a
 * turn. When its view shows sessions of the run waiting on each other, it writes to each of them to go on. With
 * `answer`, it writes those words to the holder of each task its view shows as blocked, once a turn. Everything else
 * after the owner's approval (offers, wake-ups, completion) is the engine's own work under
 * docs/adr/0007-team-coordination-loop.md, so its other turns only read.
 */
export function leader(options: { plan: (goal: string) => PlanProposal; answer?: string; turns?: (seen: TurnsSeen) => void }): Script {
  return async (turn) => {
    const view = await listed(turn);
    if (view?.run?.needsPlan) await turn.call("propose_plan", proposal(view.run, options.plan(view.run.goal)));
    if (view?.run && options.turns) await readTurns(turn, view.run, options.turns);
    for (const { session, task } of (view?.waitingLoops ?? []).flatMap((loop) => loop.steps))
      if (session) await turn.call("send_message", { to: session, text: `You and another session wait on each other. Go on with ${task} without waiting.` });
    if (!options.answer) return;
    for (const { overseen } of view?.tasks ?? [])
      if (overseen?.progress === "blocked" && overseen.holder) await turn.call("send_message", { to: overseen.holder, text: options.answer });
  };
}

/** A session that writes the same words to each of these sessions, once a turn, and keeps what it was answered. */
export const courier =
  (to: readonly string[], answers: Array<{ state: string; reason?: string }>): Script =>
  async (turn) => {
    for (const session of to) answers.push((await turn.call("send_message", { to: session, text: "Please look at your tasks." })).result);
  };

/**
 * A worker that can't do its task: it accepts its offer, and in every turn that finds it holding one it reports that
 * it is blocked, in the words `says` gives it then.
 */
export const stuck =
  (says: () => string): Script =>
  async (turn) => {
    for (const task of (await listed(turn))?.tasks ?? []) {
      let claim = task.claim && "id" in task.claim ? task.claim.id : null;
      if (!claim && task.offer) claim = (await turn.call("claim_task", { task: task.id, offer: task.offer.id })).result?.claim ?? null;
      if (claim) await turn.call("report_progress", { claim, progress: "blocked", blocker: says() });
    }
  };

/** A session that only looks: one list_tasks a turn. */
export const onlooker: Script = async (turn) => {
  await listed(turn);
};
