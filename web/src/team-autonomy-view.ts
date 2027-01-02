// What the Team page says of a run's autonomy (docs/team-autonomy.md): whether what the owner allowed stands, what it
// allows, and what was done under it. Nothing of the browser is in here. It reads the engine's own view and decides
// nothing: what a run may do is the engine's to check each time.
import type {
  AdoptionDispute,
  AutonomyAct,
  AutonomyPolicy,
  AutonomyView,
  LeaderAdoption,
  LeaderHandoff,
  LeadershipView,
  ReviewerRule,
} from "../../src/api-types.ts";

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
  /** Wake-ups of the project's coordinator a workstream's run pays for, where the owner lets it. */
  wakes: { min: 1, max: 20, default: 5 },
  /** Wake-ups of arbiters its leader asks that a run pays for, where the owner lets it. */
  arbiterWakes: { min: 1, max: 20, default: 3 },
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

/**
 * How it stands in a word or two, the same wherever it is said: over the panel before it is opened, by the run's own
 * numbers (`TeamRunRecord.autonomy`), and in it. One that is paused goes on once the run does, and one whose steps are
 * used or whose time passed is over: none of the three is "Off", which is what the owner never allowed or took back.
 * Undefined where the engine doesn't say.
 */
export function autonomyState(why: AutonomyView["why"] | undefined): { label: string; tone: "info" | "warning" | "neutral" } | null {
  if (why === undefined) return null;
  if (why === null) return { label: "Allowed", tone: "info" };
  if (why === "paused") return { label: "Paused", tone: "warning" };
  if (why === "acts-used") return { label: "Used up", tone: "warning" };
  if (why === "expired") return { label: "Time passed", tone: "warning" };
  return { label: why === "withdrawn" ? "Withdrawn" : why === "run-ended" ? "Run ended" : "Off", tone: "neutral" };
}

/** What the panel last read, when, and whether a read after it failed: then it may no longer be so. */
export interface AutonomyReading {
  view: AutonomyView | undefined;
  at: number;
  unread: boolean;
}
export const AUTONOMY_UNREAD: AutonomyReading = { view: undefined, at: 0, unread: false };

/** The reading after an answer, or after a read that failed (null): what was read before is kept, and marked. */
export const autonomyRead = (last: AutonomyReading, answer: { view: AutonomyView; at: number } | null): AutonomyReading =>
  answer ? { ...answer, unread: false } : { ...last, unread: last.view !== undefined };

/**
 * The words beside the panel's title, in view while it is closed, and the sentence over what it holds once a read of
 * it failed. Without one the panel would show a policy that was withdrawn or a leader that came back as it was.
 */
export const autonomyTitle = (state: ReturnType<typeof autonomyState>, reading: AutonomyReading) =>
  (state?.label ?? "Not read yet") + (reading.unread ? " · not updated" : "");
export const autonomyKept = (reading: AutonomyReading, time: (at: number) => string): string | null =>
  reading.unread ? `What is shown here was read at ${time(reading.at)} and may no longer be so. It is read again by itself.` : null;

/**
 * The sessions a run would pass to, in the order they are tried, each with why it would be passed over now, or null
 * where the engine gave no reading or it passes to nobody. The order is the engine's own, never the page's.
 */
export function successionLines(view: AutonomyView, name: (session: string) => string): string[] | null {
  const order = view.succession?.order;
  if (!order?.length) return null;
  return order.map((c) => {
    const why =
      c.lacks.map((l) => l.says).join(" ") ||
      (c.presence === "gone" ? "It is closed now." : c.presence === "unknown" ? "Whether it is open can't be told now." : "");
    return `${name(c.session)}${c.listed ? "" : " (knows the work)"}: ${why || "could lead now."}`;
  });
}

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

/** A workstream's run as the engine's view has it: the role a handoff of it would give. */
export type ScopedRun = NonNullable<AutonomyView["scoped"]>;

/** Whether what a policy says of handing a workstream's run on is for the role its leader holds now. */
const handoffStands = (policy: AutonomyPolicy, scoped: ScopedRun | undefined) =>
  !!policy.workstreamHandoff &&
  !!scoped &&
  policy.workstreamHandoff.role === scoped.role &&
  policy.workstreamHandoff.actions.length === scoped.actions.length &&
  policy.workstreamHandoff.actions.every((a) => scoped.actions.includes(a));

/**
 * What a policy allows, a line for each thing, in the owner's words. `name` writes a session as the page does.
 * `scoped` is given for a workstream's run: such a run is handed on only where the policy says so for it.
 */
export function autonomyAllows(policy: AutonomyPolicy, name: (session: string) => string, scoped?: ScopedRun): string[] {
  const list = (sessions: string[]) => sessions.map(name).join(", ");
  const passes = policy.standby.length > 0 || policy.succession === "familiar";
  const handoff = policy.workstreamHandoff;
  /** Whether anybody at all may take a place under it: with nobody, what counts as gone changes nothing. */
  const followed = policy.workers.length > 0 || (passes && (!scoped || handoffStands(policy, scoped)));
  return [
    policy.workers.length
      ? `A worker that is gone can be replaced by: ${list(policy.workers)}.${policy.endGoneClaims ? " Its claim is ended first." : " Not while it still holds the task."}`
      : "A worker that is gone isn't replaced.",
    `Reviewers appointed without asking: ${REVIEWER_RULE[policy.reviewers].toLowerCase()}.`,
    scoped && passes && !handoff
      ? "If the leader is gone, the run waits for you: you haven't allowed handing this workstream's run on."
      : policy.standby.length
        ? `If the leader is gone, leading passes to: ${list(policy.standby)}${policy.succession === "familiar" ? ", then to a session that knows the run's work" : ""}.`
        : policy.succession === "familiar"
          ? "If the leader is gone, leading passes to a session that knows the run's work."
          : "If the leader is gone, the run waits for you.",
    ...(scoped && passes && handoff
      ? [
          handoffStands(policy, scoped)
            ? `Its successor leads this workstream as ${scoped.label}, and the gone leader's role for it ends. ${
                handoff.endOpen
                  ? "The offers and undecided reviews open under that leader end with it."
                  : "While offers or undecided reviews are open under that leader, the run waits for you instead."
              }`
            : "The leader's role has changed since you allowed handing this run on, so it waits for you until you allow it again.",
        ]
      : []),
    policy.reviewRounds
      ? `The leader manages review rounds. After ${policy.reviewRounds} in a row without progress a task is held, and the leader may ask an arbiter.`
      : "Two change requests in a row wait for you.",
    // Only a run whose leader manages review rounds asks an arbiter.
    ...(policy.reviewRounds
      ? [
          policy.arbiterWakes
            ? `An arbiter the leader asks is woken for it: at most ${policy.arbiterWakes} ${policy.arbiterWakes === 1 ? "time" : "times"}, each for one of this run's turns.`
            : "An arbiter the leader asks isn't woken for it. The request waits until the arbiter works next.",
        ]
      : []),
    // Only a workstream's run has a coordinator to wake.
    ...(scoped
      ? [
          policy.coordinatorWakes
            ? `The project's coordinator is woken for this run when something waits for its decision: at most ${policy.coordinatorWakes} ${policy.coordinatorWakes === 1 ? "time" : "times"}, each for one of this run's turns.`
            : "The project's coordinator isn't woken for this run. What waits for its decision waits until it works next.",
        ]
      : []),
    policy.replaceStopped
      ? followed
        ? "A worker or leader that is there but has stopped counts as gone: a usage limit or its provider's errors keep it from working, it left the same work twice, or it gives no sign of life with a message that may not have reached it. A task its worker turned down is offered to it again once it has nothing else, if nobody else can take it."
        : "A worker or leader that has stopped would count as gone, but you allowed no session to take its place, so none does."
      : "A session that is there but has stopped keeps its place: after a usage limit or its provider's errors it is asked again by itself.",
    policy.adoption
      ? "The leader can bring a task that is already under way into the run, as it is. You confirm its completion, and a disputed task waits for you."
      : "The leader adopts no task: work under way outside the run stays outside it.",
    `A session counts as gone after ${Math.round(policy.graceMs / 60_000)} minutes. At most ${policy.actsMax} steps are taken without asking.`,
  ];
}

const ACT: Record<AutonomyAct["kind"], string> = {
  "end-claim": "A gone worker's claim ended",
  "replace-worker": "Worker replaced",
  "offer-again": "Task offered again",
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

/**
 * What a list that shows only its newest lines leaves out, as one sentence: how many, and where they are. One "is"
 * there and several "are", so the sentence reads right when a single line is left out.
 */
export const leftOut = (count: number, one: string, several: string, where: string) => `${count} ${count === 1 ? `${one} is` : `${several} are`} ${where}.`;

/** Why a task the leader asked to adopt stays where it is, in the owner's words. The engine's fixed reasons, never an agent's text. */
const DISPUTE: Record<AdoptionDispute, string> = {
  scope: "it isn't in the part of the project this run is for",
  "other-run": "it is or was another run's task",
  "holder-outside": "its holder isn't a session this run names",
  "holder-elsewhere": "its holder has work in another run",
  "own-task": "the leader holds it itself",
  "changes-requested": "a review asked for changes",
  "awaits-confirmation": "an approved proposal waits for you to confirm",
  held: "it is held after review rounds without progress",
  arbitration: "an arbiter is asked about it",
  "request-open": "an offer of it or a request to hold it is open",
  "reviewer-outside": "its reviewer isn't a session this run names",
  "several-reviewers": "more than one session is reviewing it",
  "several-branches": "more than one open branch is recorded for it",
  "branch-of-another": "a branch for it is another session's than its holder's",
};

export interface AdoptionLine {
  task: string;
  /** The task's title in the owner's words, or its id where the task is gone. */
  title: string;
  at: number;
  /** Who asked, when under which revision of what the owner allowed, or why it stays where it is. */
  says: string;
}

/**
 * What the run's leader adopted, newest first, and the tasks it asked for that wait for the owner. One that was left
 * and doesn't wait any more (it joined a run, isn't open, or the run ended) is in neither list.
 */
export function leaderAdoptions(
  adoptions: readonly LeaderAdoption[] | undefined,
  name: (session: string) => string,
  time: (at: number) => string,
): { adopted: AdoptionLine[]; waiting: AdoptionLine[] } {
  const line = (a: LeaderAdoption, says: string): AdoptionLine => ({ task: a.task, title: a.title ?? a.task, at: a.at, says });
  const by = (a: LeaderAdoption) => (a.session ? name(a.session) : "The run's leader");
  const newest = [...(adoptions ?? [])].sort((a, b) => b.at - a.at);
  return {
    adopted: newest
      .filter((a) => a.outcome === "adopted")
      .map((a) => line(a, `${by(a)} adopted it at ${time(a.at)}, under what you allowed as revision ${a.revision}. It kept its holder and its reviews.`)),
    waiting: newest
      .filter((a) => a.outcome === "left" && a.waits)
      .map((a) =>
        line(a, `${by(a)} asked to adopt it at ${time(a.at)}. It stays where it is: ${a.reasons.map((r) => DISPUTE[r] ?? r).join("; ") || "it is disputed"}.`),
      ),
  };
}

/**
 * A handoff that waits, in the owner's words: who is gone, whether the grace time still runs, and for each session
 * that was passed over what it lacks, in the engine's own sentences. Nothing here is an agent's text.
 */
export function handoffLines(handoff: LeaderHandoff, name: (session: string) => string, time: (at: number) => string): { title: string; lines: string[] } {
  const since = `${name(handoff.leader)} leads and ${handoff.stopped ? "has stopped" : "has been gone"} since ${time(handoff.since)}.`;
  if (handoff.state === "grace")
    return {
      title: since,
      lines: ["Nobody is named in its place before the time you set has passed."],
    };
  // Held whoever would be named: nobody was considered, so there is nobody to list.
  if (handoff.held)
    return {
      title: `${since} The run waits for you.`,
      lines: [
        handoff.held === "open-work"
          ? "Offers or undecided reviews are open under it. Handing the run on would end them, and you didn't allow that."
          : "Its role isn't the one you allowed handing this run on for. Allow it again, or name a leader yourself.",
      ],
    };
  return {
    title: `${since} Nobody could be named in its place: the run waits for you.`,
    lines: [
      ...handoff.passedOver.map(
        (p) =>
          `${name(p.session)}${p.listed ? "" : " (knows the work)"}: ${p.lacks.map((l) => l.says).join(" ") || "Naming it was refused, as it would be if you named it now."}`,
      ),
      "Agent Connector doesn't create a session to lead. Name a leader yourself, or wait for this one to return.",
    ],
  };
}

/**
 * What to say of a session the owner is about to name to lead, or nothing where it meets everything leading asks.
 * What is missing is a warning. What only can't be told is a note: the owner may name it, and it is checked then.
 * With it, the sessions that could lead now, those that know the run's work marked. The sentences are the engine's.
 */
export function leadershipSays(view: LeadershipView, name: (session: string) => string): { tone: "warning" | "info"; text: string } | null {
  const asked = view.asked;
  if (!asked || asked.eligible) return null;
  const lacks = asked.requirements.filter((r) => r.state === "missing");
  const untold = asked.requirements.filter((r) => r.state === "unknown");
  const others = view.alternatives.map((a) => `${name(a.session)}${a.familiar ? " (knows the work)" : ""}`);
  const instead = others.length ? `Could lead now: ${others.join(", ")}.` : "No other session in this project could lead now.";
  return lacks.length
    ? { tone: "warning", text: `${name(asked.session)} couldn't lead this now. ${lacks.map((r) => r.says).join(" ")} ${instead}` }
    : {
        tone: "info",
        text: `Agent Connector can't tell whether ${name(asked.session)} could lead this now. ${untold.map((r) => r.says).join(" ")} ${instead}`,
      };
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
  /** Whether a session that knows the run's work may lead after the listed ones (the policy's `succession`). */
  familiar: boolean;
  /** For a workstream's run: that it may be handed on at all (the policy's `workstreamHandoff`). Never on by default. */
  handOn: boolean;
  /** With it: that the handoff may end the offers and undecided reviews open under the leader it replaces. */
  endOpen: boolean;
  endGoneClaims: boolean;
  /** Whether a session that is there but has stopped is replaced as one that is gone is. Never on by default. */
  replaceStopped: boolean;
  /** Minutes a session must be gone before another is named in its place. */
  grace: string;
  /** The most steps taken without asking. */
  acts: string;
  /** Whether the leader manages review rounds, and after how many in a row without progress a task is held for it. */
  leaderRounds: boolean;
  rounds: string;
  /** With it: whether the run pays for waking an arbiter its leader asks, and for how many wake-ups at most. */
  wakeArbiter: boolean;
  arbiterWakes: string;
  /** For a workstream's run: whether it pays for waking the project's coordinator, and for how many wake-ups at most. */
  wakeCoordinator: boolean;
  wakes: string;
  /** Whether the leader may bring a task that is already under way into the run (the policy's `adoption`). Never on by default. */
  adoption: boolean;
}

/** A form that allows nothing but the time, with the engine's own limits. */
export const NOTHING_ALLOWED: AutonomyDraft = {
  hours: String(AUTONOMY_FORM.hours.default),
  reviewers: "off",
  workers: [],
  standby: [],
  familiar: false,
  handOn: false,
  endOpen: false,
  endGoneClaims: false,
  replaceStopped: false,
  grace: String(AUTONOMY_FORM.grace.default),
  acts: String(AUTONOMY_FORM.acts.default),
  leaderRounds: false,
  rounds: String(AUTONOMY_FORM.rounds.default),
  wakeArbiter: false,
  arbiterWakes: String(AUTONOMY_FORM.arbiterWakes.default),
  wakeCoordinator: false,
  wakes: String(AUTONOMY_FORM.wakes.default),
  adoption: false,
};

/** Whether the policy itself stands: written, not withdrawn, its time not passed. What a form was opened over. */
export const policyStands = (policy: AutonomyPolicy | null, now: number) => !!policy && policy.withdrawnAt === null && policy.until > now;

/** Whether the form showed the same role to hand a workstream's run on with, before and after. */
const sameRole = (a: ScopedRun | undefined, b: ScopedRun | undefined) =>
  a?.workstream === b?.workstream &&
  a?.role === b?.role &&
  a?.label === b?.label &&
  a?.actions.length === b?.actions.length &&
  (a?.actions.every((action) => b?.actions.includes(action)) ?? true);

/**
 * Whether what the owner chose and hasn't saved stays when the policy is read again. It does while the policy and its
 * authority are as they were. It doesn't once the run's leader holds another role than the form showed: "may be handed
 * on" was ticked for that role, and is never carried over to one the owner wasn't shown.
 */
export const draftStays = (before: AutonomyView | null | undefined, after: AutonomyView): boolean =>
  after.policy?.revision === before?.policy?.revision && after.stands === before?.stands && after.why === before?.why && sameRole(before?.scoped, after.scoped);

/**
 * The form as it opens. Over a policy that is in force by its own terms (not withdrawn, its time not passed) it shows
 * everything that policy says, its two limits included, so that changing one thing changes nothing else: the hours are
 * empty, which keeps the end it has. Over one the owner withdrew or whose time passed, and where there was none, it
 * allows nothing: what was withdrawn is never offered back as if it were still chosen. Handing a workstream's run on
 * is shown as allowed only for the role the run's leader holds now (`scoped`): allowed for another role, it opens
 * unticked, so saving anything else never allows it for a role the owner wasn't shown.
 */
export function draftOf(policy: AutonomyPolicy | null, now: number, scoped?: ScopedRun): AutonomyDraft {
  if (!policyStands(policy, now) || !policy) return NOTHING_ALLOWED;
  const handOn = handoffStands(policy, scoped);
  return {
    hours: "",
    reviewers: policy.reviewers,
    workers: policy.workers,
    standby: policy.standby,
    familiar: policy.succession === "familiar",
    handOn,
    endOpen: handOn && !!policy.workstreamHandoff?.endOpen,
    endGoneClaims: policy.endGoneClaims,
    // An engine that says nothing of it replaces no session that is there: off.
    replaceStopped: !!policy.replaceStopped,
    grace: String(Math.round(policy.graceMs / 60_000)),
    acts: String(policy.actsMax),
    // An engine that says nothing of review rounds doesn't manage them: off.
    leaderRounds: !!policy.reviewRounds,
    rounds: String(policy.reviewRounds || AUTONOMY_FORM.rounds.default),
    wakeArbiter: !!policy.arbiterWakes,
    arbiterWakes: String(policy.arbiterWakes || AUTONOMY_FORM.arbiterWakes.default),
    // Nor does one that says nothing of the coordinator wake it.
    wakeCoordinator: !!policy.coordinatorWakes,
    wakes: String(policy.coordinatorWakes || AUTONOMY_FORM.wakes.default),
    // An engine that says nothing of adoption allows none: off.
    adoption: !!policy.adoption,
  };
}

/** The terms that are a number, each with a field of its own, which says what is wrong with it. */
export type NumberTerm = "hours" | "rounds" | "arbiterWakes" | "wakes" | "grace" | "acts";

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
  /** For a workstream's run, the role the form showed. Without it nothing is said of handing a run on. */
  scoped?: ScopedRun,
): { body: Record<string, unknown> } | { error: string; field?: NumberTerm } {
  const keep = standing && draft.hours.trim() === "";
  const hours = Number(draft.hours);
  if (!keep && (draft.hours.trim() === "" || !Number.isInteger(hours) || hours < AUTONOMY_FORM.hours.min || hours > AUTONOMY_FORM.hours.max))
    return { error: `Allow it for ${AUTONOMY_FORM.hours.min} to ${AUTONOMY_FORM.hours.max} whole hours.`, field: "hours" };
  if (draft.workers.length > AUTONOMY_FORM.workers) return { error: `At most ${AUTONOMY_FORM.workers} sessions can stand in for a worker.` };
  if (draft.standby.length > AUTONOMY_FORM.standby) return { error: `At most ${AUTONOMY_FORM.standby} sessions can stand by to lead.` };
  // Both limits are always sent as the form shows them: one left out would be written as the engine's default.
  const grace = Number(draft.grace);
  if (draft.grace.trim() === "" || !Number.isInteger(grace) || grace < AUTONOMY_FORM.grace.min || grace > AUTONOMY_FORM.grace.max)
    return { error: `A session counts as gone after ${AUTONOMY_FORM.grace.min} to ${AUTONOMY_FORM.grace.max} whole minutes.`, field: "grace" };
  const acts = Number(draft.acts);
  if (draft.acts.trim() === "" || !Number.isInteger(acts) || acts < AUTONOMY_FORM.acts.min || acts > AUTONOMY_FORM.acts.max)
    return { error: `Allow ${AUTONOMY_FORM.acts.min} to ${AUTONOMY_FORM.acts.max} steps without asking.`, field: "acts" };
  const rounds = Number(draft.rounds);
  if (draft.leaderRounds && (draft.rounds.trim() === "" || !Number.isInteger(rounds) || rounds < AUTONOMY_FORM.rounds.min || rounds > AUTONOMY_FORM.rounds.max))
    return { error: `Hold a task after ${AUTONOMY_FORM.rounds.min} to ${AUTONOMY_FORM.rounds.max} review rounds without progress.`, field: "rounds" };
  const ruled = Number(draft.arbiterWakes);
  const ruling = draft.wakeArbiter && draft.leaderRounds;
  const { min, max } = AUTONOMY_FORM.arbiterWakes;
  if (ruling && (draft.arbiterWakes.trim() === "" || !Number.isInteger(ruled) || ruled < min || ruled > max))
    return { error: `Allow ${min} to ${max} wake-ups of an arbiter.`, field: "arbiterWakes" };
  const wakes = Number(draft.wakes);
  const waking = draft.wakeCoordinator && !!scoped;
  if (waking && (draft.wakes.trim() === "" || !Number.isInteger(wakes) || wakes < AUTONOMY_FORM.wakes.min || wakes > AUTONOMY_FORM.wakes.max))
    return { error: `Allow ${AUTONOMY_FORM.wakes.min} to ${AUTONOMY_FORM.wakes.max} wake-ups of the coordinator.`, field: "wakes" };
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
      // Always sent as the form shows it: left out, it would be written as the listed sessions alone.
      succession: draft.familiar ? "familiar" : "listed",
      // Only what the owner ticked, for the role the form named: the engine refuses it where the leader's role is another.
      workstreamHandoff: draft.handOn && scoped ? { role: scoped.role, endOpen: draft.endOpen } : null,
      endGoneClaims: draft.endGoneClaims && draft.workers.length > 0,
      // Always sent: left out, the engine writes it off.
      replaceStopped: draft.replaceStopped,
      graceMinutes: grace,
      actsMax: acts,
      // Always sent: left out, the engine writes it off.
      reviewRounds: draft.leaderRounds ? rounds : 0,
      coordinatorWakes: waking ? wakes : 0,
      arbiterWakes: ruling ? ruled : 0,
      // Always sent: left out, the engine writes it off.
      adoption: draft.adoption,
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
