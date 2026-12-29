// What the Team page says of a run's autonomy (docs/team-autonomy.md): whether what the owner allowed stands, what it
// allows, and what was done under it. Nothing of the browser is in here. It reads the engine's own view and decides
// nothing: what a run may do is the engine's to check each time.
import type { AutonomyAct, AutonomyPolicy, AutonomyView, ReviewerRule } from "../../src/api-types.ts";

/** The limits of the form, which are the engine's own (src/team-autonomy.ts, AUTONOMY_LIMITS). */
export const AUTONOMY_FORM = {
  hours: { min: 1, max: 24, default: 10 },
  workers: 12,
  standby: 4,
  /** How long a session must be gone before another is named in its place, in minutes. */
  grace: { min: 1, max: 60, default: 10 },
  /** The most steps taken without asking under what the owner allowed once. */
  acts: { min: 1, max: 200, default: 40 },
  /** Review rounds in a row without progress before a task is held for its leader, where the owner lets the leader manage rounds. */
  rounds: { min: 2, max: 5, default: 2 },
} as const;

export const REVIEWER_RULE: Record<ReviewerRule, string> = {
  off: "Nobody: a task without a reviewer waits for you",
  any: "Any session you made a reviewer",
  "prefer-cross-provider": "A reviewer from another provider where there is one",
  "require-cross-provider": "Only a reviewer from another provider",
};

const WHY: Record<Exclude<AutonomyView["why"], null>, string> = {
  none: "Nothing is allowed without asking. The run waits for you at every such step.",
  withdrawn: "You withdrew what you allowed. The run waits for you again.",
  expired: "The time you allowed has passed. The run waits for you again.",
  "run-ended": "The run has ended.",
  paused: "The run is paused, so nothing is done without asking until you resume it.",
  "acts-used": "Everything you allowed has been used. The run waits for you again.",
};

/** One line on how it stands now. `time` writes a moment as the page does. */
export function autonomyStatus(view: AutonomyView, time: (at: number) => string): { tone: "info" | "warning" | "neutral"; text: string } {
  if (view.stands && view.policy)
    return {
      tone: "info",
      text: `Allowed until ${time(view.policy.until)}. ${view.actsUsed} of ${view.policy.actsMax} steps taken without asking.`,
    };
  const why = view.why ?? "none";
  return { tone: why === "none" || why === "run-ended" ? "neutral" : "warning", text: WHY[why] };
}

/** What a policy allows, a line for each thing, in the owner's words. `name` writes a session as the page does. */
export function autonomyAllows(policy: AutonomyPolicy, name: (session: string) => string): string[] {
  const list = (sessions: string[]) => sessions.map(name).join(", ");
  return [
    policy.workers.length
      ? `A worker that is gone can be replaced by: ${list(policy.workers)}.${policy.endGoneClaims ? " Its claim is ended first." : " Not while it still holds the task."}`
      : "A worker that is gone isn't replaced.",
    `Reviewers appointed without asking: ${REVIEWER_RULE[policy.reviewers].toLowerCase()}.`,
    policy.standby.length ? `If the leader is gone, leading passes to: ${list(policy.standby)}.` : "If the leader is gone, the run waits for you.",
    policy.reviewRounds
      ? `The leader manages review rounds. After ${policy.reviewRounds} in a row without progress a task is held, and the leader may ask an arbiter.`
      : "Two change requests in a row wait for you.",
    `A session counts as gone after ${Math.round(policy.graceMs / 60_000)} minutes. At most ${policy.actsMax} steps are taken without asking.`,
  ];
}

const ACT: Record<AutonomyAct["kind"], string> = {
  "end-claim": "A gone worker's claim ended",
  "replace-worker": "Worker replaced",
  "appoint-reviewer": "Reviewer appointed",
  "replace-reviewer": "Reviewer replaced",
  failover: "Leader replaced",
};

export interface ActLine {
  seq: number;
  what: string;
  at: number;
  /** Why, in Agent Connector's own fixed words: every step is its own, and none carries an agent's text. */
  reason: string;
}

/** What was done without asking, newest first. */
export function autonomyActs(acts: readonly AutonomyAct[]): ActLine[] {
  return [...acts].sort((a, b) => b.seq - a.seq).map((a) => ({ seq: a.seq, what: ACT[a.kind] ?? a.kind, at: a.at, reason: a.reason }));
}

export interface AutonomyDraft {
  /**
   * For how many hours from the moment it is saved. Empty over a policy that stands: its end stays where it is, and
   * a change to anything else never lengthens it.
   */
  hours: string;
  reviewers: ReviewerRule;
  workers: string[];
  standby: string[];
  endGoneClaims: boolean;
  /** Minutes a session must be gone before another is named in its place. */
  grace: string;
  /** The most steps taken without asking. */
  acts: string;
  /** Whether the leader manages review rounds, and after how many in a row without progress a task is held for it. */
  leaderRounds: boolean;
  rounds: string;
}

/** A form that allows nothing but the time, with the engine's own limits. */
export const NOTHING_ALLOWED: AutonomyDraft = {
  hours: String(AUTONOMY_FORM.hours.default),
  reviewers: "off",
  workers: [],
  standby: [],
  endGoneClaims: false,
  grace: String(AUTONOMY_FORM.grace.default),
  acts: String(AUTONOMY_FORM.acts.default),
  leaderRounds: false,
  rounds: String(AUTONOMY_FORM.rounds.default),
};

/** Whether the policy itself stands: written, not withdrawn, its time not passed. What a form was opened over. */
export const policyStands = (policy: AutonomyPolicy | null, now: number) => !!policy && policy.withdrawnAt === null && policy.until > now;

/**
 * The form as it opens. Over a policy that is in force by its own terms (not withdrawn, its time not passed) it shows
 * everything that policy says, its two limits included, so that changing one thing changes nothing else: the hours are
 * empty, which keeps the end it has. Over one the owner withdrew or whose time passed, and where there was none, it
 * allows nothing: what was withdrawn is never offered back as if it were still chosen.
 */
export function draftOf(policy: AutonomyPolicy | null, now: number): AutonomyDraft {
  if (!policyStands(policy, now) || !policy) return NOTHING_ALLOWED;
  return {
    hours: "",
    reviewers: policy.reviewers,
    workers: policy.workers,
    standby: policy.standby,
    endGoneClaims: policy.endGoneClaims,
    grace: String(Math.round(policy.graceMs / 60_000)),
    acts: String(policy.actsMax),
    // An engine that says nothing of review rounds doesn't manage them: off.
    leaderRounds: !!policy.reviewRounds,
    rounds: String(policy.reviewRounds || AUTONOMY_FORM.rounds.default),
  };
}

/**
 * The write the form asks for, or why it can't be asked yet. Empty hours over a policy that stands keep its end
 * (`minutes: null`): only hours the owner typed set a new one, counted from the save.
 */
export function writeOf(
  draft: AutonomyDraft,
  run: { id: string },
  revision: number,
  /** Whether the policy the form was opened over stood. The engine refuses the write where that is no longer so. */
  standing = false,
): { body: Record<string, unknown> } | { error: string } {
  const keep = standing && draft.hours.trim() === "";
  const hours = Number(draft.hours);
  if (!keep && (draft.hours.trim() === "" || !Number.isInteger(hours) || hours < AUTONOMY_FORM.hours.min || hours > AUTONOMY_FORM.hours.max))
    return { error: `Allow it for ${AUTONOMY_FORM.hours.min} to ${AUTONOMY_FORM.hours.max} whole hours.` };
  if (draft.workers.length > AUTONOMY_FORM.workers) return { error: `At most ${AUTONOMY_FORM.workers} sessions can stand in for a worker.` };
  if (draft.standby.length > AUTONOMY_FORM.standby) return { error: `At most ${AUTONOMY_FORM.standby} sessions can stand by to lead.` };
  // Both limits are always sent as the form shows them: one left out would be written as the engine's default.
  const grace = Number(draft.grace);
  if (draft.grace.trim() === "" || !Number.isInteger(grace) || grace < AUTONOMY_FORM.grace.min || grace > AUTONOMY_FORM.grace.max)
    return { error: `A session counts as gone after ${AUTONOMY_FORM.grace.min} to ${AUTONOMY_FORM.grace.max} whole minutes.` };
  const acts = Number(draft.acts);
  if (draft.acts.trim() === "" || !Number.isInteger(acts) || acts < AUTONOMY_FORM.acts.min || acts > AUTONOMY_FORM.acts.max)
    return { error: `Allow ${AUTONOMY_FORM.acts.min} to ${AUTONOMY_FORM.acts.max} steps without asking.` };
  const rounds = Number(draft.rounds);
  if (draft.leaderRounds && (draft.rounds.trim() === "" || !Number.isInteger(rounds) || rounds < AUTONOMY_FORM.rounds.min || rounds > AUTONOMY_FORM.rounds.max))
    return { error: `Hold a task after ${AUTONOMY_FORM.rounds.min} to ${AUTONOMY_FORM.rounds.max} review rounds without progress.` };
  return {
    body: {
      action: "set",
      run: run.id,
      revision,
      standing,
      minutes: keep ? null : hours * 60,
      workers: draft.workers,
      reviewers: draft.reviewers,
      standby: draft.standby,
      endGoneClaims: draft.endGoneClaims && draft.workers.length > 0,
      graceMinutes: grace,
      actsMax: acts,
      // Always sent: left out, the engine writes it off.
      reviewRounds: draft.leaderRounds ? rounds : 0,
    },
  };
}

/**
 * What the owner allowed in the start form, with the goal and the leader it was allowed for. It stands for that goal
 * and that leader only: a goal put in its place (another message's, or an earlier one put back) or another leader
 * starts with nothing allowed until the owner ticks it again, so nothing prepared for one run starts with another.
 */
export interface AllowedFor {
  goal: string;
  leader: string;
}
export const allowedForStands = (allowed: AllowedFor | undefined, goal: string, leader: string) =>
  !!allowed && goal.trim() !== "" && allowed.goal === goal && allowed.leader === leader;

/**
 * What is allowed once the owner has ticked it or edited the goal it was ticked for: it goes along with their own
 * edit, and ends when the goal is emptied. With no goal there is nothing it could be for, so whatever is written
 * next, now or after the form was put away, is another goal and starts with nothing allowed.
 */
export const allowedForGoal = (goal: string, leader: string): AllowedFor | undefined => (goal.trim() ? { goal, leader } : undefined);

/** What was allowed for another goal or leader: it stands for nothing, and is kept only so the form can say so. */
export const ALLOWED_FOR_ANOTHER: AllowedFor = { goal: "", leader: "" };

/**
 * What the form keeps of what the owner allowed, once it has this goal and this leader. Allowed for exactly these, it
 * is kept. For anything else it is over for good, the moment the form has it: choosing the first leader again, or
 * writing the first goal again, brings nothing back without another tick. With no goal nothing is kept at all.
 */
export const allowedKept = (allowed: AllowedFor | undefined, goal: string, leader: string): AllowedFor | undefined =>
  !allowed || !goal.trim() ? undefined : allowedForStands(allowed, goal, leader) ? allowed : ALLOWED_FOR_ANOTHER;

/** The same policy for a run that doesn't exist yet: what a start carries with its goal, as one decision. */
export function firstPolicy(body: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, run: _run, revision: _revision, standing: _standing, ...policy } = body;
  return policy;
}
