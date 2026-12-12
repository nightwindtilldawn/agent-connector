# Shared Working State, increment 3: roles, assignment, reports, review and guidelines

**Status: proposal, 12 December 2026. Nothing here is built. It needs independent review and the owner's decisions (marked **Owner decision**) before any implementation.** It builds on [task records and the planning board](working-state.md) and [claiming and progress](working-state-claiming.md), and moves toward [Stage 9, AI Coop](roadmap.md#stage-9-ai-coop).

- **Independent of other work.** It needs nothing from Stage 8B, Dreaming, model-assisted retrieval or Experiment R1, and changes none of them.
- **Review.** Not yet reviewed. Implementation, independent review and runtime acceptance will be reported separately for each milestone, as for increment 2.

## What already exists, and is reused

| Need | Existing piece | Where |
|---|---|---|
| Tasks, dependencies, acceptance criteria, evidence | Task records, the Ready rule and the board | `src/working-state.ts`, `web/src/Board.tsx` |
| Who may write, per project | Off, Ask and Allow; limits; policy decisions as owner events | `work_project_settings`, `work_policy_decisions` |
| Atomic, authorized agent writes | Authorization at every write, idempotent requests, rate budget, refusals that reveal nothing | `src/working-claims.ts` |
| Progress and completion | Notes, claim progress, completion proposals bound to a revision | `work_claim_notes`, `work_proposals` |
| How completion is decided | The acceptance policy per project. Its only value today is `owner` | `ACCEPTANCE_POLICIES` |
| Accountability | One ordered event per decision with its real actor | `work_events` |
| Identity, trust, revocation, project placement | The control plane | `src/messaging/` |
| Which sessions are independent of each other | Session hierarchy: a subordinate session is never a participant | `src/session-hierarchy.ts` |
| Tools by declaration | Each integration lists the tools it offers | `AgentIntegration.tools` |

No new store, scheduler or orchestration layer is added. Every new write goes through the same decision path as a claim.

## Principles carried over

1. **A record still never authorizes.** A role, an assignment, a report, a review or a guideline grants no access to files, memory, messaging, tools or other agents.
2. **A role is a label on a grant.** The owner's designation grants a session a fixed set of working-state actions in one project. The engine enforces the grant, not the role's name. A leader gains no system privilege ([architecture §4](architecture.md#4-concepts-kept-apart)).
3. **Nothing is tied to a provider.** No rule reads an integration's name. Sessions, not agents or vendors, hold roles.
4. **The owner decides.** Agreement between agents, or an approval one agent reports for the owner, is never an authoritative decision.
5. **Nothing starts a turn.** Agents learn of assignments and reviews when they call a tool in their own turn. Agent Connector dispatches nothing, so this increment works whatever the billing settings allow.

## 1. The team, roles and membership

- **The team is the project's sessions.** A team is the set of sessions the engine places in one project. There is no separate team record. **Owner decision D1.**
- **Roles come from a registry.** A role entry (`role/1`) has an id, a label and the working-state actions it permits. The engine checks the action, never the role id, so adding a role is one entry.

  | Role | Actions it permits |
  |---|---|
  | `member` | `claim`, `report`, `release`: what increment 2 already allows |
  | `leader` | The member's actions, and `assign` |
  | `reviewer` | `review` |

- **Every eligible session is a member.** A session that increment 2 lets list and claim in a project keeps doing so with no designation, so nothing that works today stops. **Owner decision D2:** the alternative is that only sessions the owner names are members.
- **The owner designates `leader` and `reviewer`.** In the workbench, per project and per session. A session may hold both. A designation is an owner event, bound to the session, the project and the registry entry's version.
- **Designations follow the session.** A new chat is a new session and holds no role until the owner designates it. **Owner decision D3:** durable seats that outlive a session are left for later.
- **A designation ends** when the owner removes it, when the session or its integration is revoked, or when the project is turned Off. An ended designation never revives: the owner designates again. This is rule 15 of increment 2, applied to designations.
- **Checked at every write.** A role's action needs, in the write's transaction: everything increment 2 requires of the caller, the designation live, and corroborated identity now. A session whose identity is only asserted can't act as leader or reviewer.

## 2. Leaders

- **At most one leader per project.** The owner chooses it and can reassign at any time. Reassigning ends the previous designation in the same transaction.
- **What a leader can do in this increment:** offer a Ready task to a member (section 3). Nothing else.
- **What a leader can't do:** approve a claim, confirm completion, change a task, a setting or the guidelines, see tasks outside its project's view, or reach a session that messaging doesn't already allow. A leader's instructions to members are ordinary messages, and bind no one.
- **When a leader's designation ends,** its pending offers are withdrawn. Claims that came from its offers stay: a claim stands on its own authorization.

## 3. Assignment

Today `assignee` is the owner's description and gives no one anything. That stays. This adds a structured **offer**.

- **An offer** names one Ready task, one member session and the task's revision. It is made by the owner on the board, or by the leader with `assign_task`.
- **An offer reserves the task.** While it is pending, only the named session may claim that task. A task has at most one pending offer. An offer expires after 24 hours by default.
- **An offer is not a claim.** The assignee accepts by calling `claim_task`, which runs every check increment 2 already makes: the project's setting, the caps, Ready, placement and identity. Declining is `release_task` naming the offer.
- **Under Ask, an owner's offer is the owner's approval for that one claim.** It is bound to the session, the task and the revision, and used once, exactly as a claim card is. A leader's offer under Ask still produces a card for the owner. **Owner decision D4.**
- **Who may offer** is a project setting: `owner` (the default) or `leader`. With `owner`, a leader's `assign_task` is refused. Under Off, no offer can be made.
- **Owner edits win.** An edit that would end a claim (cancel, project change, a new unmet dependency, a direct `done`) also ends a pending offer.

## 4. Dependency coordination

- **Dependencies stay the owner's.** The dependency list is an owner field. Agents don't edit it in this increment.
- **A structured blocker.** A holder reporting `blocked` may name the task it waits on, from its own view. The board shows the link on both cards. It changes no dependency and unblocks nothing by itself.
- **What changed since.** `list_tasks` takes the last event number the caller saw, and returns what changed in its view after it: a task that became Ready, an offer made to the caller, a review waiting for it, a proposal sent back. It reads the existing event history through the same projection, so it reveals nothing outside the view.
- **No dispatch.** A task becoming Ready starts no session and sends no message.

## 5. Structured progress and completion reports

Notes stay free text. A note or a completion proposal may also carry a **report** (`report/1`), which the engine validates and stores unchanged with it.

| Report | Fields |
|---|---|
| Progress | `summary`; for each acceptance criterion the holder has touched, `not-started`, `in-progress` or `met`; `next`; the task it is blocked on, if any |
| Completion | For every acceptance criterion at the bound revision, exactly once: `met` or `not-applicable`, the evidence links that support it, and a note. `verification`: what was run and whether it passed, failed or wasn't run. `limitations` |

- **A completion report must cover every criterion.** One that is missing, repeated or not met is refused: the holder reports progress instead.
- **Reports are what the agent says.** Nothing in one is recorded as verified. The board frames it as agent-reported, as it does notes.
- **Existing calls keep working.** A report is optional until a project's acceptance policy requires it (section 6).

## 6. Independent peer review

- **A review** is a verdict on one completion proposal: `approved` or `changes-requested`, with findings (`review/1`). Each finding is blocking or not, may name a criterion, and has text. A review is bound to the proposal and the task revision, so it can't be carried to another.
- **Who may review.** A session with the `reviewer` designation in the task's project that:
  - has never held a claim on that task;
  - is not the holder's owning or subordinate session;
  - where the project requires it, runs under a different integration than the holder (compared for equality only).

  **Owner decision D5:** whether the session that made the offer may review. Recommended: yes, since offering a task is not doing it.
- **One live review per proposal.** A reviewer takes it and has 24 hours by default; it lapses like a claim. Its states are final once ended.
- **What a review does.**
  - `approved`: the proposal shows the approving review. Nothing becomes `done`.
  - `changes-requested`: the proposal is closed as sent back. The claim stays live, and the holder may propose again, which needs a new review.
- **Completion stays the owner's.** A new acceptance policy, `owner-after-review`, lets the owner confirm a proposal only when it carries a report and an approving review at its revision. The owner can still set `done` directly, as today, and that is recorded as the owner's own act. **Owner decision D6:** acceptance by review alone, with no owner confirmation, is not proposed here.
- **Disagreement goes to the owner.** A proposal sent back twice is flagged on its card. No agent settles it.
- **A reviewer gets no access.** It sees the task, the report and the evidence links as inert text, through its own project view.

## 7. Guidelines, kept apart from policy

| | Guidelines | Policy |
|---|---|---|
| What it is | The owner's advice to agents, in the owner's words | What the engine enforces |
| Form | Versioned text per project, up to 4,000 characters | Settings with fixed values: Off, Ask or Allow; the acceptance policy; who may offer; review independence; limits |
| Who changes it | The owner, in the workbench | The owner, in the workbench |
| Who reads it | Agents, through `get_guidelines` | The engine, at every write |
| Effect | None on any decision | Decides every write |

- **Guidelines change nothing the engine does.** No authorization code reads them, and a test forbids that dependency. Text in a guideline that reads like a setting is still only text.
- **Every version is kept.** The engine records which version it last served to each session, so a card can show that a holder read version 3 while version 4 is current.
- **Shown as the owner's guidance, and as data.** An agent's instructions to another agent are messages, never guidelines. No agent writes guidelines. **Owner decision D7:** one text per project, with no global default, in this increment.
- **Each policy change stays an owner event,** recorded as increment 2 records a change of setting.

## Tools

| Tool | Change |
|---|---|
| `list_tasks` | Adds the caller's roles, pending offers to it, proposals it may review, the guidelines version, and changes since an event number |
| `claim_task` | Unchanged for the caller. Honours reservations |
| `report_progress` | May carry a report, and a blocker's task |
| `release_task` | May name a pending offer in place of a claim |
| `assign_task` (new) | A leader offers a Ready task to a member, or withdraws its offer |
| `review_task` (new) | A reviewer takes a review, or gives its verdict |
| `get_guidelines` (new) | Returns the project's current guidelines and their version |

Each new tool is declared per integration and available only through the authenticated tool boundary. All three new write paths use the existing request ids, rate budget and refusal records.

## Milestones

Each is one reviewed pull request with at most one migration, useful without the next.

| | Delivers | Depends on |
|---|---|---|
| M1 | The role registry, designations and the owner's controls on the board. `list_tasks` shows the caller's roles. No new agent write | — |
| M2 | Guidelines: versions, the owner's editor, `get_guidelines`, served-version records | — |
| M3 | Reports on notes and proposals, shown on the cards | — |
| M4 | Offers and reservations, `assign_task`, structured blockers, changes since | M1 |
| M5 | Reviews, `review_task`, the `owner-after-review` policy | M1, M3 |

For each: implementation, independent review of the code by a session that didn't write it, and runtime acceptance with real sessions on generated data, reported apart. Runtime acceptance needs agent turns, so it waits on what the owner allows for billing at that time.

## Working alongside billing and R1

- **Files this will touch when implemented:** `src/working-claims.ts`, `src/working-claims-tools.ts`, `src/working-state.ts`, `src/api-types.ts`, `src/migrations.ts`, the `tools` lists in `src/messaging/integrations/`, `src/server.ts`, `web/src/Board.tsx`, and the documents.
- **Billing.** The billing branch also edits the integration files, `src/server.ts` and `src/migrations.ts`, and uses migration 20. Each milestone here takes the next free migration number when it is integrated. This work changes no billing code, guard or setting.
- **R1.** Nothing under `experiments/delivery-experiment/` changes, and none of the receiver sources its decisions pin is touched.

## Left for later, each needing its own approval

- A leader proposing new tasks or dependency edits for the owner to confirm.
- Acceptance without the owner's confirmation.
- More than one holder per task; task and team budgets; pause and cancel across a team.
- Roles the owner defines; seats that outlive a session; more than one team in a project.
- Automatic dispatch, orchestration strategies and Team Reflection.

## Decisions for the owner

| | Question | Recommended |
|---|---|---|
| D1 | Is the team the project's sessions, with no separate team record? | Yes |
| D2 | Is every eligible session a member without being named? | Yes, so increment 2 keeps working |
| D3 | Do roles end with the session? | Yes, for now |
| D4 | Does an offer reserve the task, and does the owner's own offer count as approval for that one claim under Ask? | Yes to both |
| D5 | May the session that offered a task review it? | Yes |
| D6 | Does completion stay with the owner, with review as a required input where the project says so? | Yes |
| D7 | One guidelines text per project, with no global default? | Yes |
