# Shared Working State, increment 2: claiming and progress

**Status: direction and all three fail-closed decisions approved by the owner on 11 December 2026. Design revised after independent review. Implemented (`src/working-claims.ts`, migration 18) approved by Codex at `8fb276d`, accepted at runtime on that revision, and merged on 12 December 2026.** The owner approved authorized task claiming and progress reporting, with Off, Ask and Allow as project-level settings. Claims are atomic, and authorization is rechecked at every write. The limits are configurable defaults, not permanent restrictions. This increment builds on [task records and the planning board](working-state.md).

- **Review.** A fresh Codex reviewer requested changes on 2cb40e6 again on b926dee and on 6211875, about authorization, concurrent claims, conflicting updates and accountability. This version answers each finding.
- **Owner decisions.** Three rules choose the fail-closed option where the approved direction left a choice open. They are marked **Owner decision** below. The owner confirmed all three on 11 December 2026:
  - turning a project Off ends its live claims;
  - each task has at most one live holder;
  - claims established under Allow end when the project leaves Allow.

  The owner also required that these rules be enforced transactionally, including against concurrent claims, authorization transitions and late updates from former holders, and that an ended claim never silently reactivates. Rule 15 states how.
- **Implementation, independent review of the code, and runtime acceptance** are reported separately. The implementation is in `src/working-claims.ts` (decisions), `src/working-claims-tools.ts` (the four tools) and migration 18 (storage); its tests are `test/working-claims.test.ts`. Codex approved `8fb276d`. [Runtime acceptance](../experiments/claiming-acceptance/README.md) ran on the same revision, with real Claude Code and Codex sessions and generated data.

## What it adds

Agents get four tools, available only through Agent Connector's authenticated tool boundary:

| Tool | What it does |
|---|---|
| `list_tasks` | The agent's view of the board: tasks in the caller's own project only |
| `claim_task` | Requests a claim on one Ready task for the calling session |
| `report_progress` | Adds a progress note to the caller's live claim. It can also set the claim's progress to `in_progress` or `blocked` (with a blocker), or propose completion with evidence links. |
| `release_task` | Gives the caller's live claim back, with a reason |

In the workbench, the owner sees claims, notes and completion proposals on the board's cards. There the owner can approve or decline a claim request, revoke a claim, and confirm or decline a completion proposal.

## Rules

### 1. A record still never authorizes

- A claim lets its session write notes, its claim's progress and completion proposals for that one task. It grants no access to files, memory, messaging, other agents or tools. Those stay with their existing grants.
- An assignee is still a description: naming a session as assignee doesn't let it claim.
- **Agent-writable fields** are exactly: a note's text, the claim's progress (`in_progress` or `blocked`), a blocker, a release reason, and a proposal's evidence links. Everything else is owner-only: title, objective, acceptance, dependencies, project, assignee, `cancelled`, `done`, and the task's accepted evidence.

### 2. Scope and the agent's view

- **The project.** A task gets an optional, owner-set `project`. The caller's project is the one the engine places the session in from its workspace, read at each call. A task without a project, or whose project isn't the caller's, is outside the caller's view.
- **An explicit projection.** `list_tasks` doesn't filter the owner's board; it builds the agent's own view from visible tasks only:
  - only visible tasks appear, and the column counts count only them;
  - dependency and dependent lists name only visible tasks;
  - dependencies outside the view are never named. If at least one of them isn't done, the task shows one opaque "waiting on a task outside your view", with no id, title or count; if all are done, nothing is shown, so the displayed Ready state matches claim eligibility;
  - a task outside the view that depends on a visible one isn't mentioned.
- **No probing.** A call naming a task outside the view gets the same result as one naming an unknown id.
- **Checked at each read.** The session's current access, placement and the project's setting are checked at every `list_tasks` call, not cached.

### 3. The owner's setting decides whether agents may write at all

It is per project, and Off by default:

| Setting | Effect |
|---|---|
| Off | Agents can list tasks, but can't claim. **Owner decision:** turning a project Off ends its live claims and closes its pending requests. |
| Ask | Each claim request appears as an approval card in the workbench. A claim takes effect only when the owner approves that card. |
| Allow | A claim request from a session with corroborated identity takes effect at once. A request from a session whose identity is only asserted still asks. |

### 4. What may be claimed

Only a task in the Ready column: open, with every dependency done, no live claim beyond the per-task cap, and in the caller's view.

### 5. Claim requests and approval cards

- **A card is one request, used once.** It is bound to the requesting session, the task, the project and the task's revision when requested. It isn't a standing permission: unlike first-contact approval, approving it authorizes that one claim and nothing later.
- **A pending request reserves nothing.** It holds no claim slot and doesn't stop other sessions from requesting.
- **Approval rechecks everything**, in one write transaction, then consumes the request:
  - the requester's current access, placement and identity;
  - the project's current setting, which must not be Off;
  - the task is still Ready, at the bound revision or one that changed no owner field the claim depends on (status, dependencies, project);
  - the per-task and per-session caps.

  If anything fails, the card is closed with a recorded outcome (stale, with its reason) and no claim is created.
- **A policy change never promotes a pending request.** Switching Ask to Allow leaves pending cards pending; the owner still decides each. Switching to Off closes them as stale.
- **Pending cards are capped and expire.** At most three pending requests per session, and each expires after 24 hours, recorded as expired.

### 6. Claims are atomic and capped

- **One serialized decision.** Creating a claim, by Allow or by an owner approval, happens in one `BEGIN IMMEDIATE` transaction that counts live claims for both the task and the session, and allocates the slot in the same transaction. Two sessions racing for one task, and one session racing for two tasks at its cap, each have exactly one winner.
- **Owner decision: one holder per task in this increment.** The approved defaults made the per-task cap configurable; this revision fixes it at 1. A configurable multi-holder cap is left for later, with its own rules for status, release and lapse.
- **Each acquisition is its own claim.** Every claim gets a fresh claim id. Release, lapse, revocation, notes and proposals all name that exact claim, so an old release can't end a newer claim by the same session.

### 7. Idempotency

- **Every agent write carries a request id.** The engine persists the session, request id, operation and a digest of the operation and payload with the write's outcome. A request id names one request per session, whatever its operation.
- **An identical retry** returns the stored outcome without a second card, write or charge to the rate budget. What is due is settled first, and the caller's access and view of the task are checked again; if either no longer holds, the retry is refused instead.
- **The same request id with a different operation or payload** is refused, recorded and charged.
- **Every refusal of an identified caller is recorded and charged**, including one made before the tool runs (access or eligibility) and one for a grant that has ended. Its request id keeps that refusal, so a retry with it gets the same answer instead of acting. A refusal is linked to the task it named only when the caller's grant and access hold at that moment, so its records never tell a hidden task from an unknown one. A request record never changes once written.
- **A fresh request id** is checked as new. It can't create a second pending request, or a second live claim, for the same session and task: it gets the existing one's outcome.

### 8. Authorization at every write

Acquiring a claim and acting as its holder have separate predicates, each checked inside the write's transaction:

| Operation | Requires |
|---|---|
| Claim request (acquiring) | Tool authority now; the session's access, the integration's and session's non-revocation, and engine placement in the task's project; the project not Off; the task Ready and in view; room under the caps; under Allow, corroborated identity now, else a card |
| Note, progress, proposal, release (holding) | Tool authority now; the session's access, non-revocation and placement in the task's project; the named claim live, held by the caller and not past its lapse time; and its **authorization basis** still holding. No cap or card check: holding a claim never needs room for another. |

- **The authorization basis.** Each claim records how it was authorized: `allow-corroborated` or `owner-approved`.
  - **Owner decision:** a claim authorized under Allow stays usable only while the project is still Allow and the session is still corroborated. When the project's setting leaves Allow, every Allow-basis claim in it ends at that transition (state `policy-ended`), so an Allow, Ask, Allow cycle can't leave an old automatic claim usable. If the session's trust drops, its next write is refused and the claim lapses. A claim the owner approved stays usable while the project isn't Off.
- **Revocation** of the session or its integration ends the claim, makes its pending proposal stale and closes its pending requests, in the revocation's own statement: a storage trigger does it however the revocation is recorded. What was already due for its subject (a lapse, an expiry) happens first, as the engine's act, and every change gets its event and audit entry. Restoring access later doesn't revive it; the session must request again.
- **What is due is settled first.** Every decision, the agent's or the owner's, first lapses claims past their lapse time and expires requests past their expiry, under the limits in force, in its own transaction. A later change of limits can't revive what was already due, and an owner's approval or confirmation of something that expired records only the attempt.
- **The current session.** Placement is read once per decision, uncached, and that one reading is used throughout the decision. It comes from the session's folder as its integration reports it at this call's admission check, and the call's grant must still be live when the transaction runs, checked before the call has any effect of its own. An owner's approval uses the requester's session as its integration reports it now; a requester no longer eligible makes the request stale. The task must not have changed status, dependencies or project at any revision since the request, even if a later edit restored them.
- **Refusals don't reveal** whether a task outside the view exists.

### 9. Status, revisions and conflicting updates

- **One effective status.** The task record keeps the owner's status. A live claim adds its progress, starting at `in_progress` when the claim is acquired. The effective status is the owner's status, unless that is `open` and a claim is live, in which case it is the claim's progress. So an owner's `blocked` or `in_progress` is never hidden, whether or not a claim exists. The board, `list_tasks` and Ready all use it.
- **The owner sets `blocked` or `in_progress` on a claimed task.** The claim stays, and the holder may still write notes. Its progress changes are refused while the owner's status isn't `open`; the owner's status shows.
- **Two progress reports on one claim** are applied in commit order. Each gets the claim's next sequence, so the history shows the order.
- **Owner edits win, and end what they invalidate.** In the same transaction as the owner's edit:
  - `cancelled`, a project change, or a dependency edit that adds a prerequisite not yet done, ends the live claim (state `superseded`) and marks its pending proposal stale. The guard is on the dependency list itself, not on the Ready column, which a claimed task has already left;
  - a direct owner `done` ends the live claim (state `completed`, the same in its history and audit) and marks its pending proposal stale;
  - an edit to other fields (title, objective, acceptance) keeps the claim, but marks a pending proposal stale, because it was made against different criteria.
- **Agent progress changes are conditional.** A progress change names the claim; it succeeds only if that claim is live and the task's owner status is still `open`. It can't overwrite cancellation, a project move or `done`.
- **The owner's update API** keeps `expectedRevision`. A claim's progress isn't part of the owner's record, so the owner's revision isn't moved by agent notes, and the owner's whole-record update can't silently erase a claim: ending one is always one of the explicit effects above.
- **Dependencies reopened after a claim** don't end the claim: the work may continue. They do block completion (rule 11) until they're done again.
- **Notes are append-only.** Each gets a server-assigned sequence under its claim. No writer predicts a revision.

### 10. Lapse and release

- **Lapse time.** Inactivity is measured on the engine's clock: from acquisition until the first committed note, then from the latest committed note. A write at or after the lapse time is refused and lapses the claim, even if no cleanup has run.
- **Serialized against the claim.** Renewal by a note, release, revocation, lapse and owner effects each take the same write lock and name the exact claim id; the first to commit wins, and the others see the claim's final state.
- **What a claim's end does.** Release, lapse, revocation or a policy end closes the claim and marks every outstanding proposal on it stale. The task's owner status is untouched: an owner's `cancelled` or `done` stays, and an `open` task returns to Ready if its dependencies are done. The claim's blocker and release reason stay in its history.

### 11. Completion

- **Only the owner sets `done`.** Either by confirming an agent's completion proposal, or directly, as increment 1 allows. A direct owner `done` on a claimed task ends the claim (state `completed`) and marks its pending proposal stale. Owner-only tasks are completed as in increment 1.
- **A proposal carries the revision the agent saw.** `list_tasks` shows each task's owner revision, and a proposal must name it. It is refused at insertion if the task has moved on, so evidence written against revision 7 can't be filed against revision 8.
- **A proposal is bound** to its claim id, that observed revision, and the evidence the owner sees.
- **One pending proposal per claim.** A new proposal from the holder supersedes its pending one in the same transaction, which is recorded as superseded; the owner can only confirm the latest.
- **Confirmation is one transaction:** the proposal must still be pending, its claim live, the task at the bound revision, and every dependency done. Then the evidence is recorded on the task, the task becomes `done`, and the claim is closed as `completed`. If a release, lapse or owner edit committed first, the proposal is already stale, and confirming it does nothing but record the attempt.
- **An agent's proposal** is an observation it reports, as with `publish_plan`. It records nothing as verified.
- **Designed for autonomous acceptance later.** Completion is decided by an acceptance policy, not by a hard-coded owner check. This increment's only policy is owner confirmation.
  - A later increment can add a policy that accepts a proposal on its own, through independent review and verification criteria defined before the work. Examples are named checks that must pass, or an approving review from a session that didn't do the work.
  - Adding such a policy needs no change to the claim, note or proposal records. The owner chooses the policy per project.

### 12. Accountability

- **Every decision is an event with its real actor.** Each claim request, approval, decline, expiry, claim, note, progress change, proposal, confirmation, release, lapse, revocation, supersession and refusal is recorded with:
  - an ordered event id and the engine time;
  - the action and its outcome, with a reason code;
  - the request id, task, revision, claim and proposal ids that apply;
  - the actor: the requesting session, with its admitting integration and the trust observed at that moment; or the owner; or the engine component, for expiry and lapse.

  An owner's approval is the owner's event, and an engine lapse is the engine's. A request and its decision are separate events, so the requester and the decider are both kept.
- **Atomic.** A successful write, its history event and its audit entry commit in one transaction.
- **Refusals are atomic too.** For an authenticated request, the decision, its idempotency record, the rate charge and the audit event commit in one transaction. Any attempted task change runs inside a savepoint that is rolled back on refusal, so the refusal and its records survive while the change doesn't. An identical retry then replays the recorded refusal; a crash can't lose it. Agent text is never copied into a refusal or the audit log.
- **Policy changes are owner events.** Each change of a project's setting records the owner, the project, the old and new setting, the time and a decision id, even when the project has no tasks. The claims and cards it ends or closes link to that decision.
- **Kept apart.** Owner revisions, agent writes and engine actions are kept in separate history, and the board shows which is which.
- **Retention.** Task history, notes, proposals, decision events and idempotency records are kept as long as their task, and deleted with it, independent of the messaging audit log's retention. Refusals with no matching task (an unknown or hidden id) are kept for 90 days. A policy decision is kept for at least 90 days, and for as long as any retained task event links to it. The owner can reconstruct who did what, and when, for every retained task.

### 13. Rate limits

- **Every attempt counts,** successful or refused, against the session's write budget: ten per minute by default. Identical retries that replay a stored outcome don't count.
- **Enforced atomically** across all of a session's relays. The charge commits with the decision, including a refusal (rule 12).

### 14. Agent text is data

Every agent-authored field is shown framed as agent-reported, never as an instruction: notes, blockers, release reasons, evidence labels and references, in cards, tool results and history, including evidence copied onto a completed task. References are shown as inert text; the workbench links only schemes it explicitly supports.

### 15. Ended claims stay ended

- **Terminal states are final.** `released`, `lapsed`, `revoked`, `policy-ended`, `superseded` and `completed` never change again. No write, setting change or restored access moves a claim out of them; the session must request a new claim, which gets a new claim id.
- **Enforced in storage, not only in code.** A database trigger refuses any update that changes a terminal claim's state, and a partial unique index allows at most one live claim per task. A concurrent second claim, or a bug that skips a check, fails at commit instead of creating a second holder or reviving an old one.
- **Late writes from a former holder** name the ended claim id, so they're refused inside the write's transaction and recorded, and change nothing.
- **Transitions end claims in the same transaction.** A project turned Off, or leaving Allow, ends its claims in the same transaction that changes the setting, so no write can commit between the change and the end.

## Configurable defaults

These are defaults, set per project, and can be changed without a change of design.

| Setting | Default |
|---|---|
| Claims per session | 3 |
| Pending claim requests per session | 3 |
| A pending request expires after | 24 hours |
| A claim lapses after this long without a progress note | 24 hours |
| Progress note length | 1,000 characters |
| Notes per claim | 50, and after them 5 reports of how the claim stands (a completion proposal, a blocker, the return from one, the end of a background wait) and 5 more of a completion proposal alone |
| Evidence links per proposal | 1 to 20, as increment 1's schema allows |
| Agent write attempts per session per minute | 10 |

The per-task cap is fixed at 1 in this increment (rule 6).

## Storage

- A new `task/2` schema adds the optional `project`. Records written as `task/1` read as having no project.
- Claims, notes, proposals, claim requests, decision events and idempotency records are kept in their own tables, apart from the owner-authored record, so an agent write never replaces an owner field.
- Per-project settings hold the Off, Ask or Allow setting, the acceptance policy, and any changed defaults.
- **Migration 18** creates these tables. A partial unique index allows one active claim per task. Triggers refuse any change to an ended claim, a decided request or a decided proposal; refuse notes or proposals on a claim that isn't active; refuse reusing a claim, request or proposal id, so a replacing insert can't recreate one; keep notes and events append-only; and keep a task's records as long as the task, deleting them, its owner history included, with it. The ledger turns on SQLite's `recursive_triggers`, so a replacing write's implicit deletes meet these guards too.
- **History and provenance.** The board shows a task's recent ended claims with their notes and the holder's reasons. Evidence that came from a proposal the owner confirmed keeps its reporter, on the board and in agents' views. The attribution is tied to the revision the confirmation wrote: an entry removed and added again later, or added by the owner, isn't attributed.
- **Request ids.** An agent write's request id is the relay's idempotency key for the call, so a relay's retry replays the stored outcome.
- **Project ids.** A task's `project` is the id the engine places sessions in: the project's canonical root. The workbench canonicalizes a folder the owner names to it on a task. A project's setting is changed by its exact stored id, never resolved again.

## What it leaves for later

- **Coordination between agents**, such as one agent handing a task to another, or asking for a review, comes in a later increment.
- **Autonomous acceptance policies.**
- **More than one holder per task.**
- **No automatic dispatch.** Agent Connector doesn't start sessions for ready tasks.
- **Memory delivery and the R1 experiment** don't depend on this increment. This increment doesn't depend on them either.
