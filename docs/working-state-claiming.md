# Shared Working State, increment 2: claiming and progress

**Status: approved by the owner on 11 December 2026.** The owner approved authorized task claiming and progress reporting, with Off, Ask and Allow as project-level settings. Claims are atomic, and authorization is rechecked at every write. The limits are configurable defaults, not permanent restrictions. This increment builds on [task records and the planning board](working-state.md) and changes neither.

## What it adds

Agents get four tools, available only through Agent Connector's authenticated tool boundary:

| Tool | What it does |
|---|---|
| `list_tasks` | The board, limited to tasks in the caller's own project |
| `claim_task` | Claims one ready task for the calling session |
| `report_progress` | Adds a progress note to a task the session holds. It can also move the task to `in_progress` or `blocked` (with a blocker), or propose completion with evidence links. |
| `release_task` | Gives a claim back, with a reason |

In the workbench, the owner sees claims, notes and completion proposals on the board's cards. There the owner can approve or decline a pending claim, revoke a claim, and confirm or decline a completion proposal.

## Rules

1. **A record still never authorizes.**
   - A claim lets a session write progress notes and its own task's status. It grants no access to files, memory, other agents or tools. Those stay with their existing grants.
   - An assignee is still a description: naming a session as assignee doesn't let it claim.
2. **Scope.**
   - A task gets an optional, owner-set `project`. Agents see and claim only tasks whose project is the caller's own, as placed by the engine from the session's workspace.
   - A task without a project stays owner-only.
3. **The owner's setting decides whether agents may write at all.** It is per project, and off by default:

   | Setting | Effect |
   |---|---|
   | Off | Agents can list tasks, but can't claim |
   | Ask | Each claim appears as an approval card in the workbench, like first contact. The claim takes effect only when the owner approves. |
   | Allow | A claim by a session with corroborated identity takes effect at once. A claim from a session whose identity is only asserted still asks. |

4. **What may be claimed.** Only a task in the Ready column: open, with every dependency done.
5. **Claims are atomic.** A claim is decided in one write transaction. Two sessions claiming the same task can't both succeed: the second is refused, and the same session's retry under the same request id replays its result.
6. **Authorization is rechecked at every write.** Every claim, note, status change, proposal and release rechecks all of these, inside the write's transaction:
   - the caller's identity and trust;
   - the project's setting;
   - the task's project and the caller's project;
   - the claim's holder and that the claim is still live;
   - the session's access.

   A change after an earlier write, such as a project turned to Off or a session revoked, refuses the next write.
7. **Claims lapse.** A claim lapses when its session is revoked, when its project authorization or setting no longer allows it, and after a period without a progress note. A lapsed claim returns the task to open.
8. **Completion.**
   - **In this increment,** only the owner can set `done`, by confirming a completion proposal. The confirmation records the proposal's evidence links on the task.
   - **An agent's proposal** is an observation it reports, as with `publish_plan`. It records nothing as verified.
   - **`cancelled` and every owner-authored field** stay owner-only: title, objective, acceptance, dependencies and project.
   - **Designed for autonomous acceptance later.** Completion is decided by an acceptance policy, not by a hard-coded owner check. This increment's only policy is owner confirmation.
     - A later increment can add a policy that accepts a proposal on its own, through independent review and verification criteria defined before the work. Examples are named checks that must pass, or an approving review from a session that didn't do the work.
     - Adding such a policy needs no change to the claim, note or proposal records. The owner chooses the policy per project, so the owner needn't confirm every task.
9. **Writes are attributed.**
   - Every claim, note, status change and proposal records the authenticated principal and its trust level.
   - Each also goes to the audit log as that agent session, never as the owner.
   - The task's history keeps owner revisions and agent writes apart.
10. **Agent text is data.** A note is text an agent wrote, so the board and other agents show it framed as agent-reported, never as an instruction.

## Configurable defaults

These are defaults, set per project, and can be changed without a change of design.

| Setting | Default |
|---|---|
| Active claims per task | 1 |
| Claims per session | 3 |
| A claim lapses after this long without a progress note | 24 hours |
| Progress note length | 1,000 characters |
| Notes per claim | 50 |
| Evidence links per proposal | 20 |
| Agent writes per session per minute | 10 |

## Storage

- A new `task/2` schema adds the optional `project`. Records written as `task/1` read as having no project.
- Claims, notes and proposals are kept in their own tables, apart from the owner-authored record, so an agent write never replaces an owner field.
- Per-project settings hold the Off, Ask or Allow setting, the acceptance policy, and any changed defaults.

## What it leaves for later

- **Coordination between agents**, such as one agent handing a task to another, or asking for a review, comes in a later increment.
- **Autonomous acceptance policies.**
- **No automatic dispatch.** Agent Connector doesn't start sessions for ready tasks.
- **Memory delivery and the R1 experiment** don't depend on this increment. This increment doesn't depend on them either.
