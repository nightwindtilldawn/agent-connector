// What the Team page says of a run's autonomy (docs/team-autonomy.md): whether what the owner allowed stands, what it
// allows, and what was done under it. Nothing of the browser is in here. It reads the engine's own view and decides
// nothing: what a run may do is the engine's to check each time.
import type { AutonomyAct, AutonomyPolicy, AutonomyView, ReviewerRule } from "../../src/api-types.ts";

/** The limits of the form, which are the engine's own (src/team-autonomy.ts, AUTONOMY_LIMITS). */
export const AUTONOMY_FORM = {
  hours: { min: 1, max: 24, default: 10 },
  /** The most turns a run's limit can be, as the engine has it (TURN_LIMIT_MAX in src/team-runs.ts; a test holds the two together). */
  turns: { max: 1000 },
  workers: 12,
  standby: 4,
  /** How long a session must be gone before another is named in its place, in minutes. */
  grace: { min: 1, max: 60, default: 10 },
  /** The most steps taken without asking under what the owner allowed once. */
  acts: { min: 1, max: 200, default: 40 },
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
    policy.turnCeiling === null
      ? "The leader can't raise the turn limit."
      : `The leader can raise the turn limit to ${policy.turnCeiling} at most${policy.turnStep === null ? "" : `, by up to ${policy.turnStep} at a time`}, and says why each time.`,
    policy.workers.length
      ? `A worker that is gone can be replaced by: ${list(policy.workers)}.${policy.endGoneClaims ? " Its claim is ended first." : " Not while it still holds the task."}`
      : "A worker that is gone isn't replaced.",
    `Reviewers appointed without asking: ${REVIEWER_RULE[policy.reviewers].toLowerCase()}.`,
    policy.standby.length ? `If the leader is gone, leading passes to: ${list(policy.standby)}.` : "If the leader is gone, the run waits for you.",
    `A session counts as gone after ${Math.round(policy.graceMs / 60_000)} minutes. At most ${policy.actsMax} steps are taken without asking.`,
  ];
}

const ACT: Record<AutonomyAct["kind"], string> = {
  "raise-limit": "Turn limit raised",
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
  /** Who did it: Agent Connector by its own rule, or the leader by its own call. */
  /** Whose act it was: the engine's own, or the run's leader's. As the report says it (TeamReportRun.acts). */
  by: "engine" | "run-leader";
  /** The engine's reason is its own fixed words. A leader's is what the leader wrote: shown as that, and never followed. */
  reason: string;
}

/** What was done without asking, newest first. */
export function autonomyActs(acts: readonly AutonomyAct[]): ActLine[] {
  return [...acts]
    .sort((a, b) => b.seq - a.seq)
    .map((a) => {
      const { from, to } = a.detail as { from?: unknown; to?: unknown };
      const change = a.kind === "raise-limit" && typeof from === "number" && typeof to === "number" ? `: ${from} to ${to} turns` : "";
      return { seq: a.seq, what: `${ACT[a.kind] ?? a.kind}${change}`, at: a.at, by: a.actor === "engine" ? "engine" : "run-leader", reason: a.reason };
    });
}

export interface AutonomyDraft {
  hours: string;
  ceiling: string;
  step: string;
  reviewers: ReviewerRule;
  workers: string[];
  standby: string[];
  endGoneClaims: boolean;
  /** Minutes a session must be gone before another is named in its place. */
  grace: string;
  /** The most steps taken without asking. */
  acts: string;
}

/** A form that allows nothing but the time, with the engine's own limits. */
export const NOTHING_ALLOWED: AutonomyDraft = {
  hours: String(AUTONOMY_FORM.hours.default),
  ceiling: "",
  step: "",
  reviewers: "off",
  workers: [],
  standby: [],
  endGoneClaims: false,
  grace: String(AUTONOMY_FORM.grace.default),
  acts: String(AUTONOMY_FORM.acts.default),
};

/**
 * The form as it opens. Over a policy that is in force by its own terms (not withdrawn, its time not passed) it shows
 * everything that policy says, its two limits included, so that changing one thing changes nothing else. Over one the
 * owner withdrew or whose time passed, and where there was none, it allows nothing: what was withdrawn is never
 * offered back as if it were still chosen.
 */
/** Whether the policy itself stands: written, not withdrawn, its time not passed. What a form was opened over. */
export const policyStands = (policy: AutonomyPolicy | null, now: number) => !!policy && policy.withdrawnAt === null && policy.until > now;

export function draftOf(policy: AutonomyPolicy | null, now: number): AutonomyDraft {
  if (!policyStands(policy, now) || !policy) return NOTHING_ALLOWED;
  const left = Math.ceil((policy.until - now) / 3_600_000);
  return {
    hours: String(Math.min(AUTONOMY_FORM.hours.max, Math.max(AUTONOMY_FORM.hours.min, left))),
    ceiling: policy.turnCeiling ? String(policy.turnCeiling) : "",
    step: policy.turnStep ? String(policy.turnStep) : "",
    reviewers: policy.reviewers,
    workers: policy.workers,
    standby: policy.standby,
    endGoneClaims: policy.endGoneClaims,
    grace: String(Math.round(policy.graceMs / 60_000)),
    acts: String(policy.actsMax),
  };
}

/**
 * The write the form asks for, or why it can't be asked yet. An empty ceiling allows no raise. A ceiling must be over
 * the run's limit now, or it would allow nothing while reading as if it did.
 */
export function writeOf(
  draft: AutonomyDraft,
  run: { id: string; turnLimit: number },
  revision: number,
  /** Whether the policy the form was opened over stood. The engine refuses the write where that is no longer so. */
  standing = false,
): { body: Record<string, unknown> } | { error: string } {
  const hours = Number(draft.hours);
  if (!Number.isInteger(hours) || hours < AUTONOMY_FORM.hours.min || hours > AUTONOMY_FORM.hours.max)
    return { error: `Allow it for ${AUTONOMY_FORM.hours.min} to ${AUTONOMY_FORM.hours.max} whole hours.` };
  const ceiling = draft.ceiling.trim() === "" ? null : Number(draft.ceiling);
  const given = draft.step.trim() === "" ? null : Number(draft.step);
  if (ceiling !== null && (!Number.isInteger(ceiling) || ceiling <= run.turnLimit))
    return { error: `The run's turn limit is ${run.turnLimit} now. A ceiling is a whole number above it, or left empty to allow no raise.` };
  if (ceiling !== null && ceiling > AUTONOMY_FORM.turns.max) return { error: `A run's turn limit is ${AUTONOMY_FORM.turns.max} at most.` };
  if (given !== null && (!Number.isInteger(given) || given < 1 || given > AUTONOMY_FORM.turns.max))
    return { error: "A step is a whole number of turns, or left empty." };
  if (given !== null && ceiling === null) return { error: "A step needs a ceiling." };
  // The engine takes a ceiling and a step together. With no step given, one raise may reach the ceiling: the ceiling
  // is the bound the owner chose.
  const step = ceiling === null ? null : (given ?? ceiling - run.turnLimit);
  if (draft.workers.length > AUTONOMY_FORM.workers) return { error: `At most ${AUTONOMY_FORM.workers} sessions can stand in for a worker.` };
  if (draft.standby.length > AUTONOMY_FORM.standby) return { error: `At most ${AUTONOMY_FORM.standby} sessions can stand by to lead.` };
  // Both limits are always sent as the form shows them: one left out would be written as the engine's default.
  const grace = Number(draft.grace);
  if (draft.grace.trim() === "" || !Number.isInteger(grace) || grace < AUTONOMY_FORM.grace.min || grace > AUTONOMY_FORM.grace.max)
    return { error: `A session counts as gone after ${AUTONOMY_FORM.grace.min} to ${AUTONOMY_FORM.grace.max} whole minutes.` };
  const acts = Number(draft.acts);
  if (draft.acts.trim() === "" || !Number.isInteger(acts) || acts < AUTONOMY_FORM.acts.min || acts > AUTONOMY_FORM.acts.max)
    return { error: `Allow ${AUTONOMY_FORM.acts.min} to ${AUTONOMY_FORM.acts.max} steps without asking.` };
  return {
    body: {
      action: "set",
      run: run.id,
      revision,
      standing,
      minutes: hours * 60,
      turnCeiling: ceiling,
      turnStep: step,
      workers: draft.workers,
      reviewers: draft.reviewers,
      standby: draft.standby,
      endGoneClaims: draft.endGoneClaims && draft.workers.length > 0,
      graceMinutes: grace,
      actsMax: acts,
    },
  };
}

/** The same policy for a run that doesn't exist yet: what a start carries with its goal, as one decision. */
export function firstPolicy(body: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, run: _run, revision: _revision, standing: _standing, ...policy } = body;
  return policy;
}
