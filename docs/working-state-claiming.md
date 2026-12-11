# Shared Working State, increment 2: claiming and progress (proposal)

**Status: proposal for owner decision, 11 December 2026.** The owner approved working toward authorized task claiming, progress updates and autonomous coordination. [Memory delivery](memory-delivery-recommendation.md) This increment lets agents write to Shared Working State for the first time, so its authorization rules need the owner's approval before any code. It builds on [task records and the planning board](working-state.md) and changes neither.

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

4. **What may be claimed.** Only a task in the Ready column: open, with every dependency done. Each task has at most one active claim, and a session holds at most three claims.
5. **Claims expire.** A claim lapses after 24 hours without a progress note, and when its session is revoked or its project authorization ends. A lapsed claim returns the task to open.
6. **Agents can't finish work.** Only the owner can set `done`, by confirming a completion proposal. The confirmation records the proposal's evidence links on the task.
   - An agent's proposal is an observation it reports, as with `publish_plan`. It records nothing as verified.
   - `cancelled` and every owner-authored field stay owner-only: title, objective, acceptance, dependencies and project.
7. **Writes are attributed.**
   - Every claim, note, status change and proposal records the authenticated principal and its trust level.
   - Each also goes to the audit log as that agent session, never as the owner.
   - The task's history keeps owner revisions and agent writes apart.
8. **Limits on agent writes.**
   - A progress note is at most 1,000 characters.
   - There are at most 50 notes per claim, and at most 20 evidence links per proposal.
   - Calls are rate-limited per session.
   - A note is text an agent wrote, so the board and other agents show it framed as agent-reported, never as an instruction.

## Storage

- A new `task/2` schema adds the optional `project`. Records written as `task/1` read as having no project.
- Claims, notes and proposals are kept in their own tables, apart from the owner-authored record, so an agent write never replaces an owner field.

## What it leaves for later

- **Coordination between agents**, such as one agent handing a task to another, or asking for a review, comes in a later increment.
- **No automatic dispatch.** Agent Connector doesn't start sessions for ready tasks.
- **Memory delivery and the R1 experiment** don't depend on this increment. This increment doesn't depend on them either.

## Owner decisions

1. Agents may claim tasks and write progress, under the rules above.
2. The per-project setting, defaulting to Off, with Ask and Allow as above.
3. Only the owner confirms completion.
4. The limits: one active claim per task, three claims per session, a 24-hour lapse, and the note limits.
