// Shared Working State, increment 3 (docs/working-state-teams.md §2): what the owner can grant a session, as two
// registries. An action is one working-state operation a designation can grant, with the identity trust a call using
// it needs. A role is a template the owner designates from: a label and a fixed set of actions.
//
// A designation copies its template's actions and exclusive flag when it is made (src/working-claims.ts), and the
// engine decides every later question from that stored copy and from the action registry here. So this file is the
// only place a role id is read, and adding a role is one entry in ROLES. A role grants no access to files, memory,
// messaging, tools or other agents, and no rule here names an agent or an integration: an action needs a level of
// trust, whoever supplies the evidence for it.
import { ROLE_SCHEMA, type RoleTemplate } from "./api-types.ts";
import type { TrustLevel } from "./messaging/principal.ts";

export { ROLE_SCHEMA, type RoleTemplate };

/** Decode only the recorded actions. Callers still check that the designation is live and usable. */
export function grantedActions(d: { schema: string; actions: string }): string[] | null {
  if (d.schema !== ROLE_SCHEMA) return null;
  try {
    const actions: unknown = JSON.parse(d.actions);
    return Array.isArray(actions) && actions.every((a) => typeof a === "string" && a !== "") ? (actions as string[]) : null;
  } catch {
    return null;
  }
}

/** One working-state action a designation can grant. */
export interface DesignatedAction {
  id: string;
  /** The identity trust a call using it needs, read from the trust the engine derived for that call. */
  requiredTrust: TrustLevel;
  /**
   * Part of Team (docs/team.md): granted and usable only in a project whose Team setting isn't off. Where it is off,
   * a role that grants it can't be designated, and a designation that holds it is read without it.
   */
  team?: true;
}

const ACTIONS: readonly DesignatedAction[] = [
  // Offer a Ready task to a session. An offer affects other sessions, so it needs an identity the engine derived itself.
  { id: "offer", requiredTrust: "corroborated" },
  // Review a completion proposal. A review advises the owner; whether it counts toward a required review is a
  // project setting, not this level.
  { id: "review", requiredTrust: "routing" },
  // See the work of the tasks of the run a designation leads (docs/adr/0007-team-coordination-loop.md, "What the
  // leader sees"): who holds each, its reports and blockers. It shows other sessions' words, so it needs an identity
  // the engine derived itself.
  { id: "oversee", requiredTrust: "corroborated", team: true },
  // Propose a plan for the run a designation leads (docs/adr/0007-team-coordination-loop.md, "Plans"). A proposal
  // asks the owner for a decision and changes nothing itself, so any session the engine can route to may make one.
  // The tool that uses it comes with plans; the action is here now because a recorded role never changes.
  { id: "propose", requiredTrust: "routing", team: true },
  // Read the project's consolidated Team report across its workstreams (docs/team-coordinator.md). It shows what
  // every run's records hold, so it needs an identity the engine derived itself. It grants nothing in any run: no
  // offer, no plan, no view of a task's work.
  { id: "coordinate", requiredTrust: "corroborated", team: true },
  // Act for the owner across the project's workstreams (docs/adr/0012-project-coordinator-and-team-conversation.md).
  // The action by itself allows nothing: each act also needs an authority the owner wrote that stands, names this
  // exact designation and grants the power the act uses (src/team-coordination.ts). It changes what other sessions
  // do, so it needs an identity the engine derived itself.
  { id: "direct", requiredTrust: "corroborated", team: true },
  // Rule on a review dispute a run's leader asked about (docs/team-review-rounds.md). The action by itself allows
  // nothing: each ruling also needs an arbitration that names this session, on a task it had no part in, in a run it
  // neither leads nor coordinates. A ruling binds other sessions, so it needs an identity the engine derived itself.
  { id: "arbitrate", requiredTrust: "corroborated", team: true },
];

/** The action a ruling on a review dispute needs. Named here once, for the engine's checks. */
export const ARBITRATE_ACTION = "arbitrate";
/** The action that makes a session its project's coordinator, which an arbiter must not be. */
export const COORDINATE_ACTION = "coordinate";

const ROLES: readonly RoleTemplate[] = [
  {
    schema: ROLE_SCHEMA,
    id: "leader",
    label: "Leader",
    summary: "Can offer a Ready task to a session. A project has at most one.",
    actions: ["offer"],
    exclusive: true,
  },
  // The leader of a team run (docs/adr/0007-team-coordination-loop.md). A recorded role never changes, so what Team
  // adds to leading is a role of its own, beside the one above: designations made from "leader" keep what they were
  // appointed with, and the owner appoints a session again from this one to give it the rest. Both grant "offer", an
  // exclusive action, so designating either replaces the other in the same project and scope: still one leader.
  // It is defined in full from the first milestone that records it, for the same reason: a ledger that recorded it
  // with fewer actions wouldn't start on the milestone that added one.
  {
    schema: ROLE_SCHEMA,
    id: "leader-2",
    label: "Team leader",
    summary:
      "Can offer a Ready task to a session, propose a plan for a team run it leads, and see the work on that run's tasks. The whole project has at most one leader, and so does each workstream.",
    actions: ["offer", "oversee", "propose"],
    exclusive: true,
  },
  {
    schema: ROLE_SCHEMA,
    id: "reviewer",
    label: "Reviewer",
    summary: "Can review a completion proposal. A review advises you; it decides nothing.",
    actions: ["review"],
    exclusive: false,
  },
  // The project's coordinator (docs/team-coordinator.md): one session that reads across the project's workstreams
  // and writes to their leaders and to the owner as any session may. It leads nothing and decides nothing.
  {
    schema: ROLE_SCHEMA,
    id: "coordinator",
    label: "Project coordinator",
    summary:
      "Can read one report across the project's team runs: each workstream's state, what waits, and where they touch. It leads no run, plans nothing, offers nothing and approves nothing. A project has at most one.",
    actions: ["coordinate"],
    exclusive: true,
  },
  // The coordinator with authority (docs/adr/0012-project-coordinator-and-team-conversation.md). A recorded role
  // never changes, so authority is a role of its own beside the one above. Both grant "coordinate", an exclusive
  // action, so designating either replaces the other: still one coordinator a project. What it may decide is never
  // this role's to say: the owner writes that, term by term, in an authority that names the designation.
  {
    schema: ROLE_SCHEMA,
    id: "coordinator-2",
    label: "Project coordinator with authority",
    summary:
      "Can read one report across the project's team runs, and decide what you allow it in writing: nothing until you do, and nothing outside those terms. It can't raise the project's turns, lead a workstream whose plan it approved, or approve anything for itself. A project has at most one.",
    actions: ["coordinate", "direct"],
    exclusive: true,
  },
  // An arbiter (docs/adr/0011-team-autonomy-decisions.md, decision 4): an independent third session a run's leader
  // may ask to rule on a review dispute, while the owner's policy for that run allows it. Several sessions can hold
  // it. It reviews nothing and leads nothing: a session that also has a part in a task can't arbitrate that task.
  {
    schema: ROLE_SCHEMA,
    id: "arbiter",
    label: "Arbiter",
    summary:
      "Can rule on a review dispute in a team run when its leader asks, on a task it had no part in. A ruling upholds or dismisses findings against the task's approved criteria. It approves nothing, completes nothing and changes no criterion.",
    actions: ["arbitrate"],
    exclusive: false,
  },
];

/**
 * Whether an action has one holder in a project belongs to the action, not to a role's name: every role that grants
 * an action, in this registry and among those a ledger ever recorded, carries the same exclusive flag as every other
 * role that grants it. So "one leader" means one session that may offer, whatever its role is called, and a role can't
 * mix an exclusive action with one that isn't. Returns the first disagreement among `roles`, in words, or null.
 */
export function exclusivityConflict(roles: ReadonlyArray<{ id: string; actions: readonly string[]; exclusive: boolean }>): string | null {
  const first = new Map<string, { id: string; exclusive: boolean }>();
  for (const role of roles)
    for (const action of role.actions) {
      const earlier = first.get(action);
      if (!earlier) first.set(action, role);
      else if (earlier.exclusive !== role.exclusive)
        return `The roles "${earlier.id}" and "${role.id}" both grant "${action}", and only one of them is exclusive. Every role that grants an action agrees on whether it is exclusive.`;
    }
  return null;
}

// A template that names an action the registry doesn't define would grant something no check can ever pass.
for (const role of ROLES)
  for (const action of role.actions) if (!ACTIONS.some((a) => a.id === action)) throw new Error(`Role ${role.id} grants an unknown action: ${action}.`);
{
  const conflict = exclusivityConflict(ROLES);
  if (conflict) throw new Error(conflict);
}

/** Whether an action is part of Team: usable only where the project's Team setting isn't off. Read from the registry, never from a role. */
export const teamAction = (action: string): boolean => ACTIONS.some((a) => a.id === action && a.team === true);

// A role is part of Team when it grants a Team action: said by its actions, and marked on every copy handed out.
const copy = (role: RoleTemplate): RoleTemplate => ({ ...role, actions: [...role.actions], ...(role.actions.some(teamAction) && { team: true as const }) });

/**
 * The role templates. Copies: a caller can't change the registry. Each one that is part of Team is marked `team`:
 * the owner's picker offers it only for a project whose Team setting isn't off, and the engine refuses it elsewhere.
 */
export const roleTemplates = (): RoleTemplate[] => ROLES.map(copy);

/** The template with this id, or null. The one lookup of a role id. */
export function roleTemplate(id: unknown): RoleTemplate | null {
  const role = typeof id === "string" ? ROLES.find((r) => r.id === id) : undefined;
  return role ? copy(role) : null;
}

/** The trust a call using this action needs, or null when the engine defines no such action. */
export function actionTrust(action: string): TrustLevel | null {
  return ACTIONS.find((a) => a.id === action)?.requiredTrust ?? null;
}
