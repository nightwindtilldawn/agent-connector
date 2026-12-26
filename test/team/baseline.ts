// The rehearsal's "before": three dependent tasks done under today's rules, with Team off, by a test worker and a
// test reviewer. The owner does every step those rules leave to the owner, and each one is counted. The Team
// rehearsal (docs/adr/0007-team-coordination-loop.md) must reach the same end with two: the goal, and one approval.
import "./homes.ts";
import { type Harness, ROUTED, STEADY } from "./harness.ts";
import { reviewer, worker } from "./scripts.ts";

/** The sessions of every rehearsal. Fixed ids, so a run reads the same each time. */
export const SESSIONS = {
  leader: "aaaaaaaa-0000-4000-8000-000000000001",
  worker: "bbbbbbbb-0000-4000-8000-000000000002",
  reviewer: "cccccccc-0000-4000-8000-000000000003",
} as const;

/** Three tasks in a chain: b needs a, c needs b. Two acceptance criteria each. */
export const chain = (project: string) =>
  [
    ["a", []],
    ["b", ["a"]],
    ["c", ["b"]],
  ].map(([id, dependencies]) => ({
    id,
    title: `Task ${id}`,
    objective: `Do ${id}.`,
    acceptance: [`${id} works`, `${id} is documented`],
    project,
    dependencies,
  }));

export interface Baseline {
  project: string;
  worker: string;
  reviewer: string;
}

export interface BaselineResult extends Baseline {
  /** The owner's actions from creating the tasks on, by name, in order. */
  ownerActions: string[];
  done: string[];
}

/** Opens the baseline's two sessions, and lets the engine read their logs. The owner does nothing here. */
export async function openBaselineSessions(h: Harness, options: Parameters<typeof worker>[0] = {}): Promise<{ worker: string; reviewer: string }> {
  const workerKey = h.agents.open(ROUTED.id, SESSIONS.worker, {
    workspace: h.project,
    title: "Worker",
    script: worker({ claimsReady: true, sloppyFirst: ["b"], ...options }),
  });
  const reviewerKey = h.agents.open(STEADY.id, SESSIONS.reviewer, { workspace: h.project, title: "Reviewer", script: reviewer() });
  await h.tick();
  return { worker: workerKey, reviewer: reviewerKey };
}

/**
 * Sets the baseline up on an open harness and creates its tasks. The worker is a routing-trust agent (as Codex) that
 * claims Ready tasks, and its first try at task b leaves a criterion out. The reviewer is a corroborated agent (as
 * Claude Code) the owner designates. The project asks the owner before each claim, and completes a task on the
 * owner's confirmation after an approving review.
 */
export async function setUpBaseline(h: Harness, options: Parameters<typeof worker>[0] = {}): Promise<Baseline> {
  const { owner } = h;
  const project = await owner.registerProject();
  await owner.settings(project, { mode: "ask", acceptance: "owner-after-review" });
  const { worker: workerKey, reviewer: reviewerKey } = await openBaselineSessions(h, options);
  await owner.designate(project, reviewerKey, "reviewer");
  owner.phase = "run";
  await owner.createTasks(chain(project));
  return { project, worker: workerKey, reviewer: reviewerKey };
}

/**
 * The owner follows the board, one decision at a time, until every task is done or `stopAfter` owner actions were
 * made in the run: approve a claim request, confirm a completion an approving review covers, or write to the session
 * whose move it is. With Team off nothing else starts a turn.
 */
export async function followBoard(h: Harness, b: Baseline, { stopAfter = Number.POSITIVE_INFINITY }: { stopAfter?: number } = {}): Promise<BaselineResult> {
  const { owner } = h;
  for (let step = 0; step < 60; step++) {
    const tasks = (await owner.board()).tasks as any[];
    const done = tasks.filter((t) => t.status === "done").map((t) => t.id as string);
    if (done.length === tasks.length || owner.runActions.length >= stopAfter) return { ...b, ownerActions: owner.runActions, done };
    const asked = tasks.find((t) => t.requests.length);
    const proposed = tasks.find((t) => t.proposal);
    if (asked) await owner.approveRequest(asked.requests[0].id);
    else if (proposed && proposed.proposal.confirmationNeeds === null) await owner.confirm(proposed.proposal.id);
    else if (proposed) {
      // Sent back by the review: the worker's move. Not reviewed yet: the reviewer's.
      const sentBack = (proposed.proposal.reviews as any[]).some((r) => r.state === "changes-requested");
      await owner.say(sentBack ? b.worker : b.reviewer, sentBack ? "The review asked for changes." : "A completion is waiting for your review.");
    } else await owner.say(b.worker, "There is work for you on the board.");
    await h.settle();
    // A test stopped the engine during that turn: the owner has nothing to read until it starts again.
    if (!h.running) return { ...b, ownerActions: owner.runActions, done };
  }
  throw new Error("The baseline didn't finish: the owner ran out of steps.");
}

/** The whole baseline, start to end. */
export async function runBaseline(h: Harness): Promise<BaselineResult> {
  return followBoard(h, await setUpBaseline(h));
}
