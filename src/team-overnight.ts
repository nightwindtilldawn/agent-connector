// The readiness check for leaving a run unattended (docs/team-overnight.md): would this run go on by itself until its
// policy ends, and if not, what stops it first? One answer the owner reads before leaving, put together from each
// part's own read, as the morning report is (src/team-report.ts): the run and its turn limit, its policy and what
// that would find now, each task as the Team page shows it, review holds, worker delegations, background waits,
// wake-ups that wait, each session's presence and readiness, and the project's coordinator.
//
// It is a read. It records nothing, starts no turn, wakes nobody, opens no session and spends nothing. It decides
// nothing either: no rule is written here a second time. Each line is one reader's answer with a fixed sentence, and
// where a reader has no answer the line says that it couldn't be determined. A check that finds nothing allows
// nothing: every act of the night is still decided at the act, by the checks that act makes.
//
// The causes the morning report names (a paused run, a turn limit reached, a task that waits for the owner, a policy
// that doesn't stand) are said here with the report's own functions, so both read the same.
import {
  type CoordinationView,
  type LeadershipRequirement,
  OVERNIGHT_SCHEMA,
  OVERNIGHT_WHEN,
  type OvernightLine,
  type OvernightPart,
  type OvernightReadiness,
  type OvernightWhen,
  type SessionReadiness,
  type TeamRun,
  type TeamTaskView,
  type TeamWake,
  WAKE_LOOK_AFTER_MS,
  type WakeCause,
} from "./api-types.ts";
import type { ReadinessSubject } from "./messaging/readiness.ts";
import { ASKED_OF_WORKER, type Presence, type TeamAutonomy } from "./team-autonomy.ts";
import { PROVIDER_TRIES, type ProviderStop, type UsageWindow } from "./team-provider-stops.ts";
import { heldWords, ownerReasons, ownerWaitWords, policyWords, waitsForOwner, whereWords } from "./team-report.ts";
import type { Hold } from "./team-review-rounds.ts";
import type { Wait } from "./team-waits.ts";
import { LEADER_REASONS, readsTasks, STOPPED } from "./team-wakes.ts";
import type { WorkerDelegation } from "./team-workers.ts";

export interface OvernightDeps {
  run: (id: string) => TeamRun | null;
  /** The workstream a run is led for with its name (TeamRuns.record, TeamPlans.workstreams), or null for the whole project's run. */
  workstream: (run: string) => { id: string; name: string | null } | null;
  /** Whether the owner paused everything agents start (TeamRuns.pausedAll). */
  pausedAll: () => boolean;
  tasks: (run: string) => TeamTaskView[];
  /** Whether a plan of the run waits for the owner's approval (TeamPlans.waitingFor). */
  planWaits: (run: string) => boolean;
  autonomy: Pick<TeamAutonomy, "view" | "unattended">;
  /** The hold a task's review is under (standingHold), and the arbitration it waits for (openArbitration). */
  hold: (task: string) => Pick<Hold, "rounds" | "state"> | null;
  arbitration: (task: string) => { lapsesAt: number } | null;
  /** The sessions that could be asked to rule on a task now (ReviewRounds.arbiters). */
  arbiters: (run: string, task: string) => string[];
  /** How many wake-ups of an arbiter the run's policy has left (ArbiterWakes.room). Absent: none. */
  arbiterWakesLeft?: (run: string, now: number) => number;
  /** A run's worker delegations that stand, or null for a run that can have none (workerDelegations). */
  delegations: (run: string, now: number) => WorkerDelegation[] | null;
  /** Whether a session's own claim in the project waits for the owner as a request (WorkClaims.claimsAsk). */
  claimsAsk: (project: string) => boolean;
  /** A run's open background waits (runWaits). */
  waits: (run: string, now: number) => Array<Wait & { overdue: boolean }>;
  /** The project's development settings a wait on CI goes by (DevelopmentProjects.of), or null where that part isn't there. */
  development: (project: string) => { mode: string; wake: boolean; github: boolean } | null;
  wakes: (run: string) => TeamWake[];
  presence: (session: string) => Promise<Presence>;
  readiness: (sessions: ReadinessSubject[]) => Promise<Map<string, SessionReadiness>>;
  /**
   * Whether a session has the tools leading this run takes, by what its client is given and by the readiness it
   * reported (TeamLeadership.equipped): the reading the engine itself makes before it hands a run on. Null for a run
   * that is led by nobody any more.
   */
  equipped: (run: string, session: string, known: SessionReadiness) => Promise<Pick<LeadershipRequirement, "state" | "says"> | null>;
  /** The project's coordination as its owner reads it (TeamCoordination.view), or null where that part isn't there. */
  coordination?: (project: string) => CoordinationView | null;
  /** What the run's leader asked the coordinator (TeamAttention.of). */
  asking?: (run: string) => { requests?: Array<{ kind: string; state: string }> };
  /** Whether the owner lets agents be sent messages at all: a wake-up is one. Absent: it isn't asked. */
  messaging?: () => boolean;
  /** What a session's provider stopped it at last, in a row, or null (TeamWakes.providerStop). */
  stop?: (session: string) => ProviderStop | null;
  /** The usage windows an agent's account has, as its provider last said. None: nothing is known of it, which is no line. */
  usage?: (agent: string) => readonly UsageWindow[];
  clock: () => number;
}

/** Who a check is put together for. */
export interface OvernightFor {
  /** Which sessions the reader may be told of. One it may not is named on no line. Absent: every one. */
  visible?: (session: string) => boolean;
  /**
   * The sessions with a prompt of their own client waiting for the owner (Requests.waitingSessions): the server's to
   * give, since only it holds them. Absent: no line says so.
   */
  prompting?: () => Set<string>;
}

export const OVERNIGHT_NOTE =
  "A reading of this moment, from the engine's own rules. It allows nothing and promises nothing: every act is decided when it is made, and what is so now may not be so later.";

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const agentOf = (session: string) => session.slice(0, session.indexOf(":"));
const subject = (session: string, listed: boolean): ReadinessSubject => ({
  agent: agentOf(session),
  sessionId: session.slice(agentOf(session).length + 1),
  workspace: null,
  listed,
});

/** What the owner can do about each reason a policy doesn't stand. A paused or ended run has its own line. */
const POLICY_CAN: Record<string, string> = {
  none: "Write a policy on the run's Autonomy panel, or stay with the run.",
  withdrawn: "Write a new revision on the run's Autonomy panel.",
  expired: "Write a new revision with a later end.",
  "acts-used": "Write a new revision: its steps are counted anew.",
};
/**
 * What the owner can do about a wake-up that waits, by why it waits. The why itself is said in the journal's words.
 * Only the holds that may last until somebody acts: one that waits for a turn to end or for the rest of what it is for
 * passes by itself and is no line. `not-permitted` is one word for several things, and some of them pass by themselves:
 * it is the owner's to look at once it has lasted as long as the Team page waits with it (WAKE_LOOK_AFTER_MS).
 */
const WAKE_CAN: Partial<Record<NonNullable<TeamWake["hold"]>, string>> = {
  closed: "Open the session, or name another for its work.",
  "not-ready": "Connect the session's client to Agent Connector.",
  billing: "Look at Usage & Billing for its provider.",
  "low-memory": "Free memory on this computer.",
  "low-disk": "Free space on this computer's drives.",
  "not-permitted": "It is tried again by itself. Look at the session in its agent and at its access on the Team page, or name another for its work.",
};
/** From what share of a usage window on the check says so: the rest may not last the night. */
const USAGE_NEAR = 80;
/** "a", "a and b", "a, b and c". */
const listed = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

/**
 * The check for one run, or null where there is no such run. `reader`: a browser's sessions. The lines are in the
 * order they would stop the run (OVERNIGHT_WHEN), and within one time in the order the parts are read.
 */
export async function teamOvernight(deps: OvernightDeps, runId: string, reader: OvernightFor = {}): Promise<OvernightReadiness | null> {
  const run = deps.run(runId);
  if (!run) return null;
  const now = deps.clock();
  const lines: OvernightLine[] = [];
  const line = (part: OvernightPart, when: OvernightWhen, id: string, says: string, can: string, more: Partial<OvernightLine> = {}) =>
    void lines.push({ id, part, when, says, can, leader: false, ...more });
  const answer = (window: number | null, open: number): OvernightReadiness => {
    const order = (l: OvernightLine) => OVERNIGHT_WHEN.indexOf(l.when);
    // A stable sort: lines of one time stay in the order the parts were read.
    const sorted = [...lines].sort((a, b) => order(a) - order(b) || (a.when === "at" ? (a.at ?? 0) - (b.at ?? 0) : 0));
    const told = sorted.map(({ session, ...l }) => (session && (reader.visible?.(session) ?? true) ? { ...l, session } : l));
    return {
      schema: OVERNIGHT_SCHEMA,
      run: run.id,
      at: now,
      window,
      open,
      goesOn: told.some((l) => l.when === "now") ? "no" : told.some((l) => l.when === "unknown") ? "unknown" : "yes",
      first: told.find((l) => l.when === "now" || l.when === "at") ?? null,
      lines: told,
      note: OVERNIGHT_NOTE,
    };
  };

  const tasks = deps.tasks(run.id).filter((t) => t.applies);
  const open = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
  if (run.state === "ended") {
    line("run", "now", "run-ended", "The run has ended.", "Start a new run for what is left.");
    return answer(null, open.length);
  }
  const workstream = deps.workstream(run.id);
  const scope = workstream?.id ?? "";
  const where = whereWords(workstream);
  const view = deps.autonomy.view(run.id);
  const policy = view.stands ? view.policy : null;
  const turns = { used: run.turnsUsed, limit: run.turnLimit };
  const keyOf = new Map(tasks.map((t) => [t.task, t.key]));
  const openKey = new Map(open.map((t) => [t.task, t.key]));

  // ---- the run ----
  if (deps.pausedAll())
    line("run", "now", "everything-paused", "You paused everything agents start: nothing is sent in any run.", "It goes on when you resume everything.");
  if (deps.messaging && !deps.messaging())
    line("run", "now", "messaging-off", "Messages between agents are off: no session of the run can be woken.", "Turn agent messaging on in Settings.");
  if (run.state === "paused") line("run", "now", "run-paused", heldWords(where, "paused", turns).says, heldWords(where, "paused", turns).can);
  if (deps.planWaits(run.id)) line("run", "now", "plan-waits", "A plan of the run waits for your approval.", "Approve it, change it or decline it.");
  if (!open.length) line("run", "holds", "nothing-open", "No task of the run is open.", "");

  // ---- its turn limit: one ceiling, the owner's alone ----
  const left = Math.max(0, turns.limit - turns.used);
  const coordination = scope ? (deps.coordination?.(run.project) ?? null) : null;
  const authority = coordination?.stands ? coordination.authority : null;
  const covers = !!authority?.scope.some((s) => s.workstream === scope);
  if (run.state === "running" && left === 0)
    line("turns", "now", "turn-limit", heldWords(where, "turn-limit", turns).says, heldWords(where, "turn-limit", turns).can, { leader: true });
  else
    line(
      "turns",
      "if",
      "turns-run-out",
      `${left} of ${plural(turns.limit, "turn")} are left. When they are used the run stops: nobody but you raises its limit.` +
        (authority?.powers.turns && covers ? ` The project's coordinator may move turns to it from another workstream until ${iso(authority.until)}.` : ""),
      "Raise the limit if the work that is left needs more.",
      { leader: true },
    );

  // ---- its policy ----
  if (!view.stands && view.why !== "paused" && view.why !== "run-ended") {
    const why = view.why ?? "none";
    line(
      "policy",
      "now",
      `policy-${why}`,
      view.policy ? policyWords(view) : "No policy was written for this run: the engine does nothing for it without asking.",
      POLICY_CAN[why] ?? POLICY_CAN.none!,
    );
  }
  if (policy) {
    const keys = open.map((t) => t.key);
    line(
      "policy",
      "at",
      "policy-ends",
      `The policy ends by itself. ${open.length ? `${plural(open.length, "task")} ${open.length === 1 ? "is" : "are"} open now` : "No task is open now"}: whether the work ends before it does isn't known.`,
      "Write a new revision with a later end if the night is longer.",
      { at: policy.until, leader: true, ...(keys.length && { keys }) },
    );
    line(
      "policy",
      "if",
      "policy-steps",
      `${Math.max(0, policy.actsMax - view.actsUsed)} of ${plural(policy.actsMax, "step")} are left under this revision. When they are used the engine does no more by itself.`,
      "Write a new revision: its steps are counted anew.",
    );
  }

  // ---- its leader, and who would be handed the run ----
  const asked = new Map<string, Promise<Presence>>();
  const presence = (session: string) =>
    asked.get(session) ??
    asked
      .set(
        session,
        deps.presence(session).catch((): Presence => "unknown"),
      )
      .get(session)!;
  const unattended = policy ? await deps.autonomy.unattended(run.id) : null;
  if (!run.leaderSession) line("leading", "now", "leader-none", "Nobody leads this run.", "Name a leader for it.");
  else {
    const there = await presence(run.leaderSession);
    if (there === "gone")
      line("leading", "now", "leader-gone", "The run's leader isn't there now.", "Open its session, or name another leader.", { session: run.leaderSession });
    else if (there === "unknown")
      line("leading", "unknown", "leader-unknown", "Whether the run's leader is there couldn't be determined.", "Look at its session before you leave.", {
        session: run.leaderSession,
      });
  }
  if (unattended) {
    const s = unattended.succession;
    const IF_GONE = "If the leader goes away, the run waits for you";
    if (s.off === "nobody-named")
      line(
        "leading",
        "if",
        "succession-off",
        `${IF_GONE}: the policy names no standby and doesn't let a session that knows the work take over.`,
        "Name a standby in the policy, or allow succession to a session that knows the work.",
      );
    else if (s.off === "workstream-word")
      line(
        "leading",
        "if",
        "succession-workstream",
        `${IF_GONE}: this is a workstream's run, and the policy doesn't say it may be handed on.`,
        "Allow the handoff for this workstream's run in the policy.",
      );
    else if (s.held)
      line(
        "leading",
        "if",
        "succession-held",
        s.held === "role-changed"
          ? `${IF_GONE}: the leader's role is no longer the one you allowed the handoff with.`
          : `${IF_GONE}: something is open under the leader, and the policy doesn't allow ending it.`,
        s.held === "role-changed"
          ? "Write the handoff again in the policy, for the role the leader has now."
          : "Allow ending what is open in the policy, or let it end first.",
      );
    else {
      const next = s.candidates.find((c) => c.presence === "here" && !c.lacks.length);
      // What can't be told of a candidate is no "no": it is said as not determined.
      const untold = s.candidates.find((c) => c.presence === "unknown" || (c.presence === "here" && c.lacks.every((r) => r.state === "unknown")));
      const lacking = s.candidates.find((c) => c.presence === "here" && c.lacks.length);
      const why = lacking ? ` ${lacking.lacks.map((r) => r.says).join(" ")}` : "";
      if (next)
        line(
          "leading",
          "holds",
          "succession-ready",
          `If the leader goes away, the run would pass to ${next.listed ? "a standby you listed" : "a session that knows its work"}, which meets every requirement of leading it today.`,
          "",
          { session: next.session },
        );
      else if (untold)
        line(
          "leading",
          "unknown",
          "succession-unknown",
          `Whether anybody could take over if the leader goes away couldn't be determined${untold.presence === "unknown" ? ": whether the session that would be tried is there can't be told." : `.${why}`}`,
          "Open the standby's session and let its client connect, then check again.",
          { session: untold.session },
        );
      else
        line(
          "leading",
          "if",
          "succession-nobody",
          s.candidates.length
            ? `${IF_GONE}: none of the ${plural(s.candidates.length, "session")} that would be tried would pass today.${why}`
            : `${IF_GONE}: no session knows the run's work yet, and the policy lists no standby.`,
          "Name a standby that is open, connected and free to lead this run.",
          lacking ? { session: lacking.session } : {},
        );
    }
  }

  // ---- its tasks: what waits for the owner already, and what would if a session went away ----
  /** The tasks said as held by a gone session whose claim is kept: said once, there. */
  const keptGone = new Set<string>();
  for (const t of open)
    if (waitsForOwner({ ...t, heldWith: t.hold?.with }))
      line("tasks", "now", "task-waits", ownerWaitWords({ key: t.key, title: t.title, reasons: ownerReasons(t) }), "Decide it on the task's card.", {
        keys: [t.key],
      });
  if (unattended && policy) {
    const named = unattended.tasks.filter((t) => t.worker);
    if (!policy.workers.length && named.length)
      line(
        "tasks",
        "if",
        "workers-off",
        "If a worker goes away, its task waits for you: the policy lists no session that may stand in.",
        "List the sessions that may stand in for a worker in the policy.",
      );
    else {
      const none = named.filter((t) => !t.replacements.length).map((t) => t.key);
      if (none.length)
        line(
          "tasks",
          "if",
          "worker-no-replacement",
          "If its worker goes away, none of the sessions you listed could stand in now.",
          "List a session that is open and placed in this project.",
          { keys: none },
        );
    }
    // A claim the engine doesn't end under this policy (Unattended.kept): whoever is listed, nobody is named for its
    // task while it stands. With its holder gone now that is so already, for that task and no other of the session's.
    const kept = policy.workers.length ? named.filter((t) => t.kept) : [];
    const goneNow = new Map<string, string[]>();
    for (const t of kept) if ((await presence(t.worker!)) === "gone") goneNow.set(t.worker!, [...(goneNow.get(t.worker!) ?? []), t.key]);
    for (const [session, keys] of goneNow) {
      for (const k of keys) keptGone.add(k);
      line(
        "tasks",
        "now",
        "claim-kept-gone",
        "The session that holds this isn't there now, and the policy doesn't allow ending a gone worker's claim: nobody is named in its place. It waits for you, or until the claim lapses.",
        "Open the session, or allow ending a gone worker's claim in the policy.",
        { session, keys },
      );
    }
    const stillHeld = kept.filter((t) => !keptGone.has(t.key)).map((t) => t.key);
    if (stillHeld.length)
      line(
        "tasks",
        "if",
        "claims-kept",
        "A task a gone worker still holds waits for you, or until its claim lapses: the policy doesn't allow ending a gone worker's claim.",
        "Allow ending a gone worker's claim in the policy.",
        { keys: stillHeld },
      );
    if (policy.reviewers === "off") {
      if (unattended.tasks.length)
        line(
          "reviews",
          "if",
          "reviewers-off",
          "If a reviewer goes away or can't review, its task waits for you: the policy doesn't let the engine name reviewers.",
          "Choose a reviewer rule in the policy.",
        );
    } else {
      const none = unattended.tasks.filter((t) => !t.reviewers.length).map((t) => t.key);
      if (none.length)
        line(
          "reviews",
          "if",
          "reviewer-none",
          `If its reviewer goes away or can't review, no other session could be named to review it now${policy.reviewers === "require-cross-provider" ? ", since the policy requires one of another provider" : ""}.`,
          "Give another session a reviewer's role in this project.",
          { keys: none },
        );
    }
  }

  // ---- review rounds its leader manages ----
  if (policy) {
    if (policy.reviewRounds === 0) {
      if (open.length)
        line(
          "reviews",
          "if",
          "rounds-off",
          "A second request for changes in a row on a task waits for you: the policy doesn't let the leader manage review rounds.",
          "Turn on review rounds in the policy.",
        );
    } else {
      const reviewed = (unattended?.tasks ?? []).filter((t) => t.reviewer);
      const none = reviewed.filter((t) => !deps.arbiters(run.id, t.task).length).map((t) => t.key);
      // An arbiter is woken only where the policy lets the run pay for it (docs/team-autonomy.md, "Waking an arbiter"):
      // said wherever one could be asked.
      const left = policy.arbiterWakes > 0 ? (deps.arbiterWakesLeft?.(run.id, now) ?? 0) : 0;
      const keys = reviewed.filter((t) => !none.includes(t.key)).map((t) => t.key);
      if (keys.length && left > 0)
        line(
          "reviews",
          "holds",
          "arbiter-woken",
          `An arbiter the leader asks to rule is woken for it on one of this run's turns, while it is open and has no part in another run: ${left} of ${plural(policy.arbiterWakes, "such wake-up")} ${left === 1 ? "is" : "are"} left.`,
          "",
          { keys },
        );
      else if (keys.length)
        line(
          "reviews",
          "if",
          policy.arbiterWakes > 0 ? "arbiter-wakes-used" : "arbiter-own-turn",
          `If a review is held and the leader asks an arbiter, the ruling waits for the arbiter's own next turn: ${policy.arbiterWakes > 0 ? "the run used every wake-up of an arbiter the policy allows it" : "the policy doesn't let the run wake an arbiter"}. A request nobody rules on in its time comes back to the leader.`,
          policy.arbiterWakes > 0
            ? "Allow more in the policy, give the arbiter a turn when a review waits for its ruling, or decide the task yourself."
            : "Let the run wake an arbiter in the policy, give the arbiter a turn when a review waits for its ruling, or decide the task yourself.",
          { keys },
        );
      if (none.length)
        line(
          "reviews",
          "if",
          "arbiter-none",
          "If its review goes round without progress, no independent session could be asked to rule now: the leader could only hand it to you.",
          "Give the Arbiter role to a session that has no part in the run.",
          { keys: none, leader: true },
        );
    }
  }
  for (const t of open) {
    const hold = deps.hold(t.task);
    // One that is the owner's, handed over or with nothing that lets the leader manage it, is among what waits for the owner.
    if (!hold || hold.state !== "held" || t.hold?.with === "with-owner") continue;
    const asks = deps.arbitration(t.task);
    line(
      "reviews",
      "if",
      "review-held",
      `Its review is held for the run's leader after ${plural(hold.rounds, "round")} without progress${asks ? `, and an arbiter was asked to rule by ${iso(asks.lapsesAt)}` : ""}. It comes to you if the leader hands it over.`,
      "Nothing now: the leader lets it go on, asks an arbiter or hands it to you.",
      { keys: [t.key], leader: true },
    );
  }

  // ---- worker delegations ----
  const delegations = deps.delegations(run.id, now);
  if (delegations && !delegations.length)
    line(
      "workers",
      "if",
      "delegation-none",
      "The leader can ask for no worker: no worker delegation stands for this run.",
      "Give one on the run's Workers panel if the work may need more workers.",
      {
        leader: true,
      },
    );
  for (const d of delegations ?? []) {
    const keys = keyOf.has(d.task) ? { keys: [keyOf.get(d.task)!] } : {};
    const room = Math.max(0, d.total - d.started);
    // A delegation is the leader's it was given to, and goes on with no other but one the run's own policy names, where
    // the owner said so in it (docs/team-workers.md, "When the leader changes").
    if (!d.current) {
      line(
        "workers",
        "now",
        "delegation-earlier-leader",
        "A worker delegation was given to a leader that leads the run no more. The leader of now can take no worker under it.",
        "Give the delegation again on the run's Workers panel, to the leader of now.",
        { leader: true, ...keys },
      );
      continue;
    }
    if (d.continues && policy?.workstreamHandoff)
      line(
        "workers",
        "holds",
        "delegation-goes-on",
        "If a session this run's own policy names takes over as the leader, the worker delegation goes on with it, with the same limits and end.",
        "",
        { leader: true, ...keys },
      );
    else
      line(
        "workers",
        "if",
        "delegation-leaders",
        "If another session takes over as the leader, the worker delegation doesn't pass to it, and an offer the leader of now made under it that the worker hasn't taken ends.",
        "Give the delegation again to the new leader, or let it go on with the leader the policy names when you give it.",
        { leader: true, ...keys },
      );
    if (deps.claimsAsk(run.project))
      line(
        "workers",
        "if",
        "delegation-asks",
        "A worker the leader takes under the delegation asks you for its task: the project has every session's own claim wait for you.",
        "Approve the request when it comes, or let trusted sessions claim without asking in the project's settings.",
        { leader: true, ...keys },
      );
    if (policy && d.expires < policy.until)
      line(
        "workers",
        "at",
        "delegation-ends",
        "The worker delegation ends before the policy does. After that the leader can ask for no more workers under it.",
        "Give it again with a later end.",
        {
          at: d.expires,
          leader: true,
          ...keys,
        },
      );
    if (room === 0 && d.choices > 0)
      line(
        "workers",
        "if",
        "delegation-used",
        `Every worker the delegation allows was created (${d.started} of ${d.total}): the leader can create no more.`,
        "Give a delegation with more room.",
        { leader: true, ...keys },
      );
    else
      line(
        "workers",
        "holds",
        "delegation-stands",
        `A worker delegation stands until ${iso(d.expires)}: ${d.choices ? `${room} of ${plural(d.total, "creation")} left, ${d.simultaneous} at a time` : "no creation"}, ${plural(d.reuse, "listed session")} to reuse.`,
        "",
        { leader: true, ...keys },
      );
    for (const c of d.refused)
      line(
        "workers",
        "if",
        "delegation-choice-refused",
        c.reason === "model-differs"
          ? `A choice of the delegation is used no more: a worker created on it (${c.id}, ${c.model}) ran another model than you approved.`
          : `A choice of the delegation is used no more: after a restart it (${c.id}, ${c.model}) was no longer what you reviewed (${c.reason}).`,
        "Give the delegation again with the choices you want.",
        { leader: true, ...keys },
      );
  }

  // ---- background waits, and what a wait on CI goes by ----
  const waits = deps.waits(run.id, now);
  for (const w of waits.filter((w) => w.overdue))
    line(
      "waits",
      "if",
      "wait-overdue",
      `What its worker waited for (${w.kind}) was due at ${iso(w.until)}, and the worker hasn't reported since. It is listed for you if nobody acts on it.`,
      "Look at the task if it stays so.",
      {
        keys: keyOf.has(w.task) ? [keyOf.get(w.task)!] : [],
        leader: true,
      },
    );
  const development = deps.development(run.project);
  if (development) {
    const off = [
      ...(development.mode === "coordinate" ? [] : ['"Coordinate"']),
      ...(development.wake ? [] : ['"Wake sessions for this"']),
      ...(development.github ? [] : ["reading GitHub Actions"]),
    ];
    const ci = waits.filter((w) => w.kind === "ci" && !w.overdue).map((w) => keyOf.get(w.task) ?? w.task);
    line(
      "waits",
      "holds",
      off.length ? "ci-by-time" : "ci-by-result",
      off.length
        ? `A wait on CI ends only at the time its worker gave, not at the result: ${listed(off)} ${off.length === 1 ? "is" : "are"} off for the project's development coordination.`
        : "A wait on CI can end at its result: development coordination may wake sessions and read GitHub Actions in this project.",
      off.length ? "Turn them on in the project's development settings if results should end a wait early." : "",
      ci.length ? { keys: ci } : {},
    );
  }

  // ---- the sessions that have a part ----
  const parts = new Map<string, { worker: string[]; reviewer: string[] }>();
  const part = (session: string | null | undefined, reviews: boolean, key: string) => {
    if (!session) return;
    const p = parts.get(session) ?? parts.set(session, { worker: [], reviewer: [] }).get(session)!;
    (reviews ? p.reviewer : p.worker).push(key);
  };
  for (const t of open) {
    part(t.claim?.state === "active" ? t.claim.session : t.reservedFor, false, t.key);
    part(t.reviewer, true, t.key);
  }
  const covered = new Map((unattended?.tasks ?? []).map((t) => [t.key, t]));
  for (const [session, p] of parts) {
    if (session === run.leaderSession) continue; // said as the leader
    const there = await presence(session);
    const keys = [...new Set([...p.worker, ...p.reviewer])];
    if (there === "unknown")
      line("sessions", "unknown", "session-unknown", "Whether this session is there couldn't be determined.", "Look at the session before you leave.", {
        session,
        keys,
      });
    else if (there === "gone") {
      // A task it holds under a claim that is kept was said above, as what stops now. The rest of what it has a part in:
      // whether the policy has somebody for each of those now, by the same reading as above. A claim that is kept has
      // nobody while it stands, whoever is listed.
      const works = p.worker.filter((k) => !keptGone.has(k));
      const keys = [...new Set([...works, ...p.reviewer])];
      if (!keys.length) continue;
      const helped =
        works.every((k) => covered.get(k)?.replacements.length && !covered.get(k)?.kept) && p.reviewer.every((k) => covered.get(k)?.reviewers.length);
      line(
        "sessions",
        helped ? "if" : "now",
        "session-gone",
        helped
          ? "This session isn't there now. The policy lets the engine name another for its tasks once it has been gone long enough and something waits for it."
          : "This session isn't there now, and nobody could be named in its place as things are.",
        "Open the session, or name another for its tasks.",
        { session, keys },
      );
    }
  }
  const everyone = [...new Set([...(run.leaderSession ? [run.leaderSession] : []), ...parts.keys()])];
  // Each session's tools, of those that are there: one that is gone, or of which nothing can be told, was said above.
  const here: string[] = [];
  for (const session of everyone) if ((await presence(session)) === "here") here.push(session);
  let readiness = new Map<string, SessionReadiness>();
  let read = true;
  try {
    readiness = await deps.readiness(here.map((s) => subject(s, true)));
  } catch {
    read = false;
  }
  if (!read && here.length) line("sessions", "unknown", "readiness-unread", "The sessions' tool readiness couldn't be read.", "Check again.");
  for (const session of read ? here : []) {
    const r = readiness.get(session);
    const keys = [...new Set([...(parts.get(session)?.worker ?? []), ...(parts.get(session)?.reviewer ?? [])])];
    const more = { session, ...(keys.length && { keys }) };
    // Whether it has its tools is the engine's own two readings of what its client reported: for the run's leader what
    // leading this run takes (TeamLeadership.equipped), for anybody else the one tool a wake-up asks it to call
    // (readsTasks). A known no stops now. No report for the session, or one that went stale, is not determined: a
    // wake-up is sent all the same, and nobody can say whether its client can answer it.
    const unread = { state: "unknown" as const, says: "What leading this run takes couldn't be read." };
    const led = r && session === run.leaderSession ? await deps.equipped(run.id, session, r).catch(() => unread) : null;
    const tools: { state: "met" | "missing" | "unknown"; says: string } = led ?? readsTasks(r);
    if (!r)
      line(
        "sessions",
        "unknown",
        "session-tools-unknown",
        "Nothing is reported of this session's tools, so whether it can use them isn't known.",
        "Open the session and let its client connect, then check again.",
        more,
      );
    else if (r.supported.state === false)
      line(
        "sessions",
        "now",
        "session-unsupported",
        `This session can't use Agent Connector's tools. ${r.supported.reason ?? ""}`.trim(),
        "Name another session for its part.",
        more,
      );
    else if (r.authorized.state === false)
      line(
        "sessions",
        "now",
        "session-access",
        `This session isn't allowed its tools now. ${r.authorized.reason ?? ""}`.trim(),
        "Look at its access on the Team page.",
        more,
      );
    else if (tools.state === "missing")
      line("sessions", "now", "session-tools", `This session doesn't have its tools now. ${tools.says}`.trim(), "Reconnect its client.", more);
    else if (r.authorized.state === "unknown")
      line(
        "sessions",
        "unknown",
        "session-access-unknown",
        `Whether this session is allowed its tools couldn't be determined. ${r.authorized.reason ?? ""}`.trim(),
        "Open the session and let its client connect, then check again.",
        more,
      );
    else if (tools.state === "unknown")
      line(
        "sessions",
        "unknown",
        "session-tools-unknown",
        `Whether this session has its tools now isn't known. ${tools.says}`.trim(),
        "Open the session and let its client connect, then check again.",
        more,
      );
  }
  // ---- what their providers let them use: a limit stops a session, not the run, and passes by itself ----
  const kept = policy && !policy.replaceStopped;
  const replace = "Allow replacing a session that has stopped in the policy, with sessions of another provider listed.";
  const stopped = new Set<string>();
  if (kept && open.length)
    line(
      "tasks",
      "if",
      "stopped-kept",
      "If a worker or the leader reaches a usage limit, or leaves the same work twice, its work waits for it: the policy replaces only a session that is gone.",
      replace,
    );
  for (const session of everyone) {
    const stop = deps.stop?.(session);
    if (!stop) continue;
    stopped.add(agentOf(session));
    const why = stop.why === "usage-limit" ? "a usage limit" : "an error of its provider";
    const EITHER = "a usage limit or an error of its provider";
    if (stop.turns >= PROVIDER_TRIES) {
      const other = policy?.replaceStopped;
      line(
        "sessions",
        other ? "if" : "now",
        "session-tries-spent",
        `This session's last ${stop.turns} turns all ended at ${stop.mixed ? EITHER : why}. It isn't asked again by itself, and what it was asked for is listed as stalled.${other ? " Its work goes on only where the policy lists a session that may take its place." : ""}`,
        `Once its provider lets it work again, open the session and tell it to go on.${other ? "" : " Or name another session for its task."}`,
        { session },
      );
      continue;
    }
    line(
      "sessions",
      "if",
      "session-stopped",
      `This session's last turn ended at ${why}${stop.turns > 1 ? (stop.mixed ? `. The last ${stop.turns} in a row ended at ${EITHER}` : `, as ${stop.turns} in a row did`) : ""}. It is asked again by itself, at ${iso(stop.last + stop.wait)} at the earliest.${kept ? " Until then its work waits: the policy replaces only a session that is gone." : ""}`,
      kept ? replace : "",
      { session },
    );
  }
  for (const agent of new Set(everyone.map(agentOf))) {
    // A window whose reset isn't known, or has passed, was read some time ago: nothing is said of now on it.
    const near = (deps.usage?.(agent) ?? []).filter((w) => w.usedPercent >= USAGE_NEAR && w.resetAt !== null && w.resetAt > now);
    // What stopped its session is said already, with when it is asked again.
    if (!near.length || stopped.has(agent)) continue;
    const words = near.map((w) => `${Math.floor(w.usedPercent)}% of its ${w.label} limit, which resets at ${iso(w.resetAt!)}`);
    line(
      "sessions",
      "if",
      "usage-near",
      `The account of ${agent} has used ${listed(words)}. A session that reaches a limit is asked again once it may go on${kept ? ", and its work waits until then" : ""}.`,
      kept ? replace : "",
    );
  }

  const prompting = reader.prompting?.();
  for (const session of everyone)
    if (prompting?.has(session))
      line("sessions", "now", "prompt-waits", "This session's own client waits for your answer to a prompt.", "Answer it in Requests.", { session });
  // The run's wake-ups that aren't settled, and with them an earlier run's to a session that this run's wake-up waits
  // behind (TeamWakes.list). What is settled is history: answered, unanswered, refused, cancelled, or dismissed by you.
  const unsettled = deps.wakes(run.id).filter((w) => w.settledAt === null);
  const waiting = unsettled.filter((w) => w.run === run.id && w.state === "waiting");
  for (const w of waiting) {
    if (!w.hold || !(w.hold in WAKE_CAN)) continue;
    // While messaging is off every wake-up is held so, and why was said above, once.
    // A young one is no line either: a run that goes well holds wake-ups so for a moment.
    if (w.hold === "not-permitted" && (deps.messaging?.() === false || now - w.createdAt < WAKE_LOOK_AFTER_MS)) continue;
    line("sessions", "now", `wake-${w.hold}`, `A wake-up for this session waits: ${STOPPED[w.hold]}.`, WAKE_CAN[w.hold]!, { session: w.recipient });
  }
  // A wake-up that may or may not have arrived is never sent again, and a session gets one at a time: nothing more is
  // sent to it, for any run, until it reads its tasks or you dismiss that one (src/team-wakes.ts). One that was sent
  // and taken is no line: it ends by itself, answered or not. Said once for a session, and of another run's nothing
  // but that there is one.
  const uncertain = new Map<string, TeamWake>();
  for (const w of unsettled.filter((x) => x.state === "uncertain" && x.run === run.id)) uncertain.set(w.recipient, w);
  for (const w of unsettled.filter((x) => x.state === "uncertain" && x.run !== run.id))
    if (!uncertain.has(w.recipient) && waiting.some((x) => x.recipient === w.recipient)) uncertain.set(w.recipient, w);
  // Whether the policy gives all that is asked of a session here to others once it has been silent long enough
  // (TeamAutonomy.silentSince), and for each part somebody is there who could take it today. Nobody takes the part of the
  // project's coordinator or of an arbiter.
  const passedOn = (causes: readonly WakeCause[]) =>
    !!policy &&
    !!unattended &&
    causes.length > 0 &&
    causes.every((c) => {
      const t = unattended.tasks.find((x) => x.task === c.task);
      if (c.reason === "review-ready") return !!t?.reviewers.length;
      if (!policy.replaceStopped) return false;
      if (ASKED_OF_WORKER.includes(c.reason)) return !!t && !t.kept && t.replacements.length > 0;
      if (!LEADER_REASONS.includes(c.reason)) return false;
      const s = unattended.succession;
      return !s.off && !s.held && s.candidates.some((x) => x.presence === "here" && !x.lacks.length);
    });
  for (const [session, w] of uncertain) {
    const own = w.run === run.id;
    // What it is needed for now: something of this run waits behind it, or what it was sent for is still open.
    const behind = waiting.some((x) => x.recipient === session);
    const keys = own ? [...new Set(w.causes.map((c) => (c.task ? openKey.get(c.task) : undefined)).filter((k): k is string => !!k))] : [];
    const needed = behind || keys.length > 0 || (own && session === run.leaderSession && open.length > 0);
    const asks = [
      ...(own ? w.causes.filter((c) => !c.task || openKey.has(c.task)) : []),
      ...waiting.filter((x) => x.recipient === session).flatMap((x) => x.causes),
    ];
    const passes = needed && passedOn(asks);
    const what = own
      ? "A wake-up for this session may or may not have arrived"
      : "An earlier wake-up for this session, for another run, may or may not have arrived";
    line(
      "sessions",
      passes ? "if" : needed ? "now" : "unknown",
      own ? "wake-uncertain" : "wake-earlier-uncertain",
      needed
        ? `${what}. Nothing more is sent to the session until it reads its tasks or you dismiss that wake-up${behind ? ", and a wake-up of this run waits behind it" : ""}.${passes ? " If it stays silent for half an hour, and for the policy's grace time, another session takes its part." : ""}`
        : `${what}, and whether anything of this run still waits for it isn't known. Nothing more is sent to the session until it reads its tasks or you dismiss that wake-up.`,
      "Dismiss it on the Team page, where it is under what needs you, or open the session so that it reads its tasks.",
      { session, ...(keys.length && { keys }) },
    );
  }

  // ---- the project's coordinator ----
  if (scope && coordination) {
    const mine = coordination.escalations.filter((e) => e.state === "open" && (e.run === run.id || e.run === null));
    for (const e of mine)
      line(
        "coordination",
        "now",
        e.kind === "turns" ? "coordinator-asks-turns" : "coordinator-asks-decision",
        e.kind === "turns"
          ? `The project's coordinator asks you to raise this run's turn limit from ${e.seenLimit} to ${e.askedLimit}.`
          : "The project's coordinator asks you for a decision.",
        "Accept or decline it on the Coordination panel.",
      );
    const waiting = (deps.asking?.(run.id).requests ?? []).filter((q) => q.state === "open");
    if (waiting.length)
      line(
        "coordination",
        covers && authority?.powers.attention ? "if" : "now",
        "coordinator-request",
        `${plural(waiting.length, "request")} of the run's leader ${waiting.length === 1 ? "waits" : "wait"} for the project's coordinator (${[...new Set(waiting.map((q) => q.kind))].join(", ")})${
          covers && authority?.powers.attention
            ? ". It comes to you if the coordinator hands it over"
            : ", and no authority of a coordinator covers this workstream now"
        }.`,
        covers && authority?.powers.attention
          ? "Nothing now: the coordinator answers it at its next turn."
          : "Give the coordinator authority for this workstream, or decide it yourself.",
        { leader: true },
      );
    if (authority && covers && policy && authority.until < policy.until)
      line(
        "coordination",
        "at",
        "coordinator-ends",
        "The coordinator's authority ends before this run's policy does. After that nobody answers its leader's requests or moves turns to it.",
        "Write it again with a later end on the Coordination panel.",
        {
          at: authority.until,
          leader: true,
        },
      );
  }
  return answer(policy?.until ?? null, open.length);
}

/**
 * The same for the run's leader, in its own status (src/team-autonomy-tools.ts): only what a leader can do something
 * about, and no session named. The read is of one run, so nothing of another workstream is in it.
 */
export function leadersPart(check: OvernightReadiness): Record<string, unknown> {
  const stops = check.lines.filter((l) => l.leader && l.when !== "holds");
  return {
    at: check.at,
    window: check.window,
    open: check.open,
    lines: stops.map(({ id, when, says, at, keys }) => ({ id, when, says, ...(at !== undefined && { at }), ...(keys && { keys }) })),
    note: OVERNIGHT_NOTE,
  };
}

/** The check as text, in fixed wording: what an agent or a file reads. */
export function overnightText(check: OvernightReadiness): string {
  const head: Record<OvernightReadiness["goesOn"], string> = {
    no: "Something stops this run now.",
    unknown: "Nothing stops this run now, and not everything could be determined.",
    yes: "Nothing stops this run now.",
  };
  const titles: Record<OvernightWhen, string> = {
    now: "Stops it now",
    at: "At a known time",
    if: "Would stop it",
    unknown: "Couldn't be determined",
    holds: "Looked at",
  };
  const out = [`# Unattended check, ${iso(check.at)}`, "", head[check.goesOn], ""];
  for (const when of OVERNIGHT_WHEN) {
    const of = check.lines.filter((l) => l.when === when);
    if (!of.length) continue;
    out.push(`## ${titles[when]}`, "");
    for (const l of of)
      out.push(`- ${l.keys?.length ? `${l.keys.join(", ")}: ` : ""}${l.at !== undefined ? `${iso(l.at)}: ` : ""}${l.says}${l.can ? ` ${l.can}` : ""}`);
    out.push("");
  }
  out.push(check.note);
  return out.join("\n");
}
