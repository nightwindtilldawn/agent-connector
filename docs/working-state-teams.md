# Shared Working State, increment 3: roles, assignment, reports, review and guidelines

**Status: proposal, 12 December 2026. Nothing here is built. It needs the owner's decisions (marked **Owner decision**) before any implementation.** It builds on [task records and the planning board](working-state.md) and [claiming and progress](working-state-claiming.md), and moves toward [Stage 9, AI Coop](roadmap.md#stage-9-ai-coop).

- **Independent of other work.** It needs nothing from Stage 8B, Dreaming, model-assisted retrieval or Experiment R1, and changes none of them.
- **Review.** Two fresh Codex reviewers requested changes: ten blocking findings on `3b46993`, then three on `cc433b3`. A third approved `dfb9fb4` as sound to put before the owner, with five notes for the milestones' own specifications. This version settles those five and changes nothing else. Implementation, independent review of the code and runtime acceptance will be reported separately for each milestone, as for increment 2.

## What already exists, and is reused

| Need | Existing piece | Where |
|---|---|---|
| Tasks, dependencies, acceptance criteria, evidence | Task records, the Ready rule and the board | `src/working-state.ts`, `web/src/Board.tsx` |
| Who may write, per project | Off, Ask and Allow; limits; policy decisions as owner events | `work_project_settings`, `work_policy_decisions` |
| Atomic, authorized agent writes | Authorization at every write, idempotent requests, rate budget, refusals that reveal nothing | `src/working-claims.ts` |
| Progress and completion | Notes, claim progress, completion proposals bound to a revision | `work_claim_notes`, `work_proposals` |
| How completion is decided | The acceptance policy per project. Its only value today is `owner` | `ACCEPTANCE_POLICIES` |
| Accountability | One ordered event per decision with its real actor | `work_events` |
| Identity, trust, revocation, project placement, who may message whom | The control plane | `src/messaging/` |
| Which sessions work for another | Session hierarchy | `src/session-hierarchy.ts` |
| Tools by declaration | Each integration lists the tools it offers | `AgentIntegration.tools` |

No new store, scheduler or orchestration layer is added. Every new write goes through the same decision path as a claim.

## Principles carried over

1. **A record still never authorizes.** A role, an offer, a report, a review or a guideline grants no access to files, memory, messaging, tools or other agents.
2. **The grant is what the engine enforces.** The owner's designation stores a fixed set of working-state actions for one session in one project. A role's name is only its label. A leader gains no system privilege ([architecture §4](architecture.md#4-concepts-kept-apart)).
3. **Nothing is tied to a provider.** No rule reads an integration's name. Sessions, not agents or vendors, hold designations.
4. **The owner decides.** Agreement between agents, an agent's review, or an approval one agent reports for the owner, is never an authoritative decision.
5. **Nothing starts a turn.** Agents learn of offers and reviews when they call a tool in their own turn. Agent Connector dispatches nothing, so this increment works whatever the billing settings allow.
6. **Increment 2 is unchanged for a member.** Every rule of [claiming and progress](working-state-claiming.md) holds as written, including the card for a session whose identity is only at routing level.

## 1. The team and membership

- **The team is the project's sessions.** A team is the set of sessions the engine places in one project. There is no separate team record. **Owner decision D1.**
- **Membership is a description, not a grant.** A session that increment 2 lets list and claim in a project is a member, with no record and no new authority. **Owner decision D2:** the alternative is that only sessions the owner names may claim.

## 2. Designations: what the owner grants

- **A designation** is the owner's grant, to one session in one project, of a fixed set of working-state actions. It has its own id. It records the role label it was made from and the exact actions granted, so a later change to a role's definition never changes an existing grant.
- **Roles are templates in a registry** (`role/1`: id, label, actions). The workbench offers them when the owner designates. The engine checks the designation's stored actions and never a role id, so adding a role is one entry.

  | Role | Actions granted |
  |---|---|
  | `leader` | `offer`: offer a Ready task to a session (section 4) |
  | `reviewer` | `review`: review a completion proposal (section 7) |

- **A designation belongs to one session.** A new chat is a new session and holds none until the owner designates it. **Owner decision D3:** seats that pass from one session to the next are left for later.
- **The caller names the designation it is acting under.** Every designated call carries the designation id the caller saw in `list_tasks`. The engine never looks up "the caller's current designation": a call made under one designation can't run under its replacement. A stale id is refused, and the caller reads `list_tasks` again.
- **Using a designation** needs, inside the write's transaction: tool authority now; the session's access and its integration's and its own non-revocation; engine placement in the designation's project, read once for the decision; the project not Off; and the named designation live, the caller's own, and granting that action. The write records the id.
- **Identity.** A leader's actions need corroborated identity at each write, because an offer affects other sessions. A reviewer's identity is two separate questions, D8a and D8b (section 7).
- **A designation ends** when:
  - the owner removes it;
  - the session or its integration is revoked, in the revocation's own statement, as claims end;
  - the project is turned Off, in the same transaction as the setting, as owner-approved claims end;
  - the owner designates another leader for the project: the earlier leader's designation ends in that transaction.
- **Ended is final.** A storage trigger refuses any change to an ended designation. The owner designates again, which is a new id, so nothing addressed to the old one can be used under the new.
- **What doesn't end one.** The engine can't tell a session that is closed for now from one that is gone for good, so neither ends a designation:
  - a session with no turn running, or whose app is closed, keeps it, and can use it again when that same session next calls;
  - a session placed in another project keeps it but can't use it there, and can again if it returns;
  - a session that never comes back holds an unused designation until the owner removes it. The board shows when each designated session was last seen.

## 3. Leaders

- **At most one leader per project,** enforced by a unique index on live leader designations.
- **What a leader can do in this increment:** offer a Ready task to a session, and withdraw its own offer. Nothing else.
- **What a leader can't do:** approve a claim, confirm or decline completion, change a task, a setting or the guidelines, see tasks outside its project's view, or reach a session that messaging doesn't already let it reach. A leader's instructions to others are ordinary messages, and bind no one.
- **When a leader's designation ends,** its pending offers end in the same transaction. Claims that came from its offers stay: a claim stands on its own authorization.

## 4. Offers

Today `assignee` is the owner's description and gives no one anything. That stays. This adds a structured **offer**.

- **An offer** names one Ready task, one session and the task's revision. It has its own id and carries no text. It is made by the owner on the board, or by the leader with `assign_task`. The maker gives the revision it saw, and an offer against a revision the task has moved on from is refused.
- **Valid for one revision.** Any owner edit of the task ends its pending offer, in the edit's transaction. So a pending offer always names the task's current revision, and the owner or leader offers again after an edit.
- **An offer authorizes nothing.** It is never an approval. Under Ask, every claim still gets its own card, whoever made the offer. Under Allow, a claim still needs corroborated identity, or it asks. **Owner decision D4b:** letting the owner's own offer stand as approval for that one claim is not proposed. It would be a new kind of authorization and needs its own design.
- **An offer reserves the task. Owner decision D4a.** While an offer is pending:
  - a claim on that task can be created only for the offer's session;
  - a task has at most one pending offer, enforced by a partial unique index. A second offer is refused; the owner can withdraw any offer first.
- **One predicate, both paths.** The reservation is checked where a claim is created, in the same `BEGIN IMMEDIATE` transaction that counts caps and allocates the slot. That one place serves both an Allow claim and the owner's approval of a card.
- **Cards that were already pending.** A pending request reserves nothing (rule 5 of increment 2), and an offer doesn't close it. If the owner approves it while another session's offer is pending, the card closes as stale with the reason `reserved`, and no claim is created.
- **Accepting names the offer.** The session calls `claim_task` with the offer's id. Every check increment 2 makes still runs, and the named offer must be pending, made to the caller, and for the task the call names. When the claim is created, that offer ends as `accepted` in the same transaction, and the claim records it.
  - Under Ask, the call produces a card bound to that offer id. The owner's approval creates the claim and accepts the offer together.
  - **If the named offer ends first,** for any reason, the card closes as stale with the reason `offer-ended`, in the same transaction. A later offer, even to the same session for the same task, is never accepted by an earlier request.
- **Claiming without naming it.** A session may still claim a task offered to it the ordinary way, or hold a card from before the offer. The reservation allows it, since it is the offered session. When that claim is created, the pending offer ends as `ended` with the reason `claimed`. It is not recorded as accepted.
  - A session that already has a pending card for the task, and then calls `claim_task` naming the offer, gets its existing card back unchanged. The answer says the card isn't bound to the offer.
- **Declining and withdrawing name the offer too.** `release_task` and `assign_task` take the exact offer id.
- **An offer's expiry is fixed when it is made** (24 hours by default). No request, card or retry extends it. What is due is settled first, as in increment 2.
- **An offer ends** as `accepted`, `declined` (the session, with `release_task`), `withdrawn` (its maker or the owner), `expired`, or `ended`. `ended` covers, each in the same transaction as its cause:
  - the offered session or its integration being revoked;
  - the maker's designation ending;
  - the project turned Off, or its setting for who may offer changed to `owner`, which ends offers a leader made;
  - any owner edit of the task;
  - a claim on the task created without naming it.

  Every end state is final, enforced in storage.
- **Who may offer** is a project setting: `owner` (the default) or `leader`. Under Off, no offer can be made.
- **Whom a leader may offer to. Owner decision D9.** An offer is a signal one session sends another, so a leader's offer is allowed only where the leader could message that session now: the same pair and project rules as messaging, including first-contact approval. The offered session must also be placed in the task's project and not revoked. A refusal reads the same for an unknown session, a hidden one and an ineligible one. The owner's own offers need only the placement and revocation checks. The alternative is that sharing a project is enough.
- **Limits.** A leader has at most ten pending offers.

## 5. Dependency coordination

- **Dependencies stay the owner's.** The dependency list is an owner field. Agents don't edit it in this increment.
- **A structured blocker.** A holder reporting `blocked` may name the task it waits on. The task must be another task in the holder's view when written. It changes no dependency and unblocks nothing.
- **Shown through each reader's own view.** The link is shown only to a reader who can see the named task at that read. Anyone else gets the same opaque "waiting on a task outside your view" that increment 2 uses.
- **The snapshot stays the interface.** `list_tasks` returns the caller's current view, now with the offers pending for it and the proposals it may review. A feed of changes since an earlier call is not proposed: the event history doesn't record task creation or edits, and its numbering would reveal activity outside the view.
- **No dispatch.** A task becoming Ready starts no session and sends no message.

## 6. Structured progress and completion reports

Notes stay free text. A note or a completion proposal may also carry a **report** (`report/1`), validated by the engine and stored unchanged with it.

- **A report names the task revision it was written against.** A criterion is identified by its position in that revision's acceptance list, never by its text, since two criteria may read the same. A report naming a revision the task has moved on from is refused.

| Report | Fields |
|---|---|
| Progress | `summary`; any criteria touched, each `in-progress` or `met`; `next`; the blocking task, if any |
| Completion | Every criterion exactly once, each `met` or `not-applicable`. `met` lists the evidence that supports it, by position in the proposal's own evidence links. `not-applicable` needs a reason. `verification`: what was run, and `passed`, `failed` or `not-run`. `limitations` |

- **Completion covers everything or is refused.** A missing or repeated criterion is refused. There is no value for an unmet criterion: the holder reports progress instead.
- **Evidence is the proposal's evidence.** A report adds no links of its own. It points into the list increment 2 already validates.
- **Bounded.** Summary and limitations 500 characters each; a reason 300; up to ten verification entries of 200 characters; 8 KiB for a whole report.
- **Increment 2's rules still decide.** A report on a note is accepted where a note is. A progress change is still refused while the owner's status isn't `open`. A proposal is still bound to its claim and revision.
- **Reports are what the agent says.** Nothing in one is recorded as verified. The board frames it as agent-reported.

## 7. Peer review

- **A review advises the owner.** It is a verdict on one completion proposal, `approved` or `changes-requested`, with findings (`review/1`). A review closes nothing and completes nothing.
- **Findings are bounded and checked.** Up to 20, each blocking or not, with up to 500 characters of text, and 8 KiB for a whole review. A finding may name a criterion by its position in the proposal's revision, which must exist. `approved` with a blocking finding is refused.
- **What "independent" means here: session-level separation.** The engine can show that the reviewer is a different session from every session that held the task. It can't show who contributed outside a claim, or that two sessions don't share context: a fork is a separate session. The design claims no more than that.
- **Who may review.** A session with a live `reviewer` designation in the task's project that:
  - is a different session from every session that has ever held a claim on that task;
  - is in no known owning or subordinate relation with any of them. If that can't be told now, the review is refused;
  - where the project's setting asks for it, runs under a different integration than every holder. This is a stricter separation the owner may want, not proof of independent authorship.

  **Owner decision D5:** whether the session that made the offer may review. Recommended: yes, since offering a task is not doing it.
- **Taking a review** names the caller's designation id and the proposal id, and is one transaction. It checks the proposal is pending, its claim live and the task at the proposal's revision; the named designation and the eligibility above; and that the proposal has no other active review, enforced by a partial unique index. It creates the review with its own id, bound to that designation, and a lapse time (24 hours by default).
- **Giving a verdict** names that review id. One transaction checks again: the review active, held by the caller and not past its lapse; the proposal still pending; the claim live; the revision unchanged; the review's own designation live; eligibility. Then the verdict is recorded with the identity trust observed at that moment, and is final.
- **What ends an active review.** When its proposal leaves `pending` for any reason (superseded, stale, declined, confirmed), every active review on it ends as `stale` in the same transaction. Owner edits, the claim's end and revocation already make a proposal stale, so they end its reviews too. Revoking the reviewer or ending its designation ends its active reviews.
- **A review that lapses.** A review past its lapse time ends as `lapsed` when what is due is settled, which every decision does first. That frees the proposal for another review. A lapsed review counts toward no limit.
- **More than one review.** After a verdict, another eligible session may take a further review. A proposal takes up to three verdicts given at the identity its project requires of a counting verdict, and separately up to three given below it. So advisory reviews can't use up the reviews a project requires.
- **How far a reviewer's identity is trusted.** Two questions:
  - **Owner decision D8a:** may a session whose identity is only at routing level give a review at all? Recommended: yes. Under the `owner` policy a review has no effect on any decision, and its card shows the trust observed.
  - **Owner decision D8b:** may such a verdict count toward a review the project requires? Under `owner-after-review` a verdict does have an effect: it can supply, or take away, a condition of the owner's confirmation. Recommended: a verdict counts only if it was given with corroborated identity, unless the owner sets that project to accept routing-level verdicts. The setting says what it accepts: an identity the client asserted, cross-checked but not derived by the engine.
  - **What this means today.** Codex and the ordinary Grok client are identified at routing level. Without the owner's setting, their reviews would advise but not count.
- **Under the `owner` policy, nothing changes.** The owner sees the reviews and confirms or declines as today.
- **A new policy, `owner-after-review`.** The owner's confirmation needs, in the confirming transaction, all of rule 11's checks and also:
  - the proposal carries a completion report;
  - among the verdicts that count under the project's trust setting, the latest is `approved`. A verdict that doesn't count is shown to the owner and can't replace one that does;
  - that reviewer's session and integration are not revoked now;
  - the review meets the project's separation setting as it is now.

  Removing a reviewer's designation later doesn't undo a verdict it gave while designated.
- **Completion stays the owner's. Owner decision D6.** The owner can still decline any proposal, reviewed or not: the conditions above apply to confirming only. The owner can still set `done` directly, which is recorded as the owner's own act. A `changes-requested` verdict never closes a proposal by itself: the holder may replace its proposal, or the owner may decline it. Acceptance without the owner's confirmation is not proposed.
- **Disagreement goes to the owner.** When two proposals in a row on one claim each end with a `changes-requested` verdict, the card is flagged. No agent settles it.
- **A reviewer gets no access.** It sees the task, the report and the evidence links as inert text, through its own project view.

## 8. Guidelines, kept apart from policy

| | Guidelines | Policy |
|---|---|---|
| What it is | The owner's advice to agents, in the owner's words | What the engine enforces |
| Form | Versioned text per project, up to 4,000 characters | Settings with fixed values: Off, Ask or Allow; the acceptance policy; who may offer; review separation; limits |
| Who changes it | The owner, in the workbench | The owner, in the workbench |
| Who reads it | Agents, through `get_guidelines` | The engine, at every write |
| Effect | None on any decision | Decides every write |

- **Guidelines change nothing the engine does.** No authorization code reads them. Tests hold every decision identical with guidelines absent, changed, and written to look like settings, and forbid the dependency.
- **Reading them is checked like any read.** `get_guidelines` applies the caller's current access and placement, and returns only its own project's text.
- **Versions are numbered and never reused.** Each records when it was first and last served to an agent, never that anyone read it. Tracking per session is left out.
- **Shown as the owner's guidance, and as data.** An agent's instructions to another agent are messages, never guidelines. No agent writes guidelines. **Owner decision D7:** one text per project, with no global default.

## Storage and records

- **Settings.** The acceptance policy's stored constraint allows only `owner` today, so the settings table is rebuilt to admit `owner-after-review`, who may offer, review separation, and the identity a counting verdict needs.
- **Policy history.** A policy decision records only the old and new mode today. It is extended to record every setting changed, with its old and new value. What a change ends links to that decision.
- **New tables** for designations, offers and reviews, apart from the owner's record. Each has ids that can't be reused, final end states, and the storage triggers increment 2 uses, including the ones that act on revocation.
- **Events.** Each new decision is an event with its real actor, and links to the designation, offer and review ids that apply.
- **Idempotency and rate.** The new agent writes use the same request ids, rate budget and refusal records. The designation, offer and review ids a call names are part of what its request id is bound to, so a retry naming different ids is a conflict.
- **Retention.** Offers and reviews are kept and deleted with their task. A live designation and a project's current guidelines are never removed by housekeeping. Ended designations and earlier guideline versions are kept as policy decisions are: while a kept task's history refers to them, and otherwise for 90 days.
- **Refusals before the tool runs.** Today a call refused for insufficient identity is answered before the tool's refusal record is written (`src/messaging/agent-api.ts`). For the new tools that refusal is recorded and charged like any other, and tested.

## Tools

| Tool | Change |
|---|---|
| `list_tasks` | Adds the caller's designations, offers pending for it, proposals it may review, and the guidelines version |
| `claim_task` | Existing calls are unchanged. May name an offer to accept it. Honours reservations |
| `report_progress` | May carry a report, and a blocker's task |
| `release_task` | May name an offer made to the caller, by its id, to decline it |
| `assign_task` (new) | A leader, naming its designation, offers a Ready task to a session, or withdraws its own offer by id |
| `review_task` (new) | A reviewer, naming its designation, takes a review of a proposal, or gives its verdict on a review by id |
| `get_guidelines` (new) | Returns the project's current guidelines and their version |

Each new tool is declared per integration and available only through the authenticated tool boundary.

## Configurable defaults

| Setting | Default |
|---|---|
| Who may offer | `owner` |
| An offer expires after | 24 hours |
| Pending offers per leader | 10 |
| Review separation | Different session |
| A review lapses after | 24 hours |
| Verdicts per proposal | 3 that can count toward a required review, and 3 that can't |
| A verdict counts toward a required review | With corroborated identity |
| Findings per review | 20 |
| Guidelines length | 4,000 characters |

## Milestones

Each is one reviewed pull request with at most one migration, useful without the next.

| | Delivers | Depends on |
|---|---|---|
| M1 | Designations, the role templates and the owner's controls on the board. `list_tasks` shows the caller's designations. No new agent write | — |
| M2 | Guidelines: versions, the owner's editor, `get_guidelines` | — |
| M3 | Reports on notes and proposals, shown on the cards | — |
| M4 | Offers and reservations, `assign_task`, structured blockers | M1 |
| M5 | Reviews, `review_task`, the `owner-after-review` policy | M1 and M3; M4 too if D5 is answered no |

For each: implementation, independent review of the code by a session that didn't write it, and runtime acceptance with real sessions on generated data, reported apart. Runtime acceptance needs agent turns, so it waits on what the owner allows for billing at that time.

## Working alongside billing and R1

- **Files this will touch when implemented:** `src/working-claims.ts`, `src/working-claims-tools.ts`, `src/working-state.ts`, `src/api-types.ts`, `src/migrations.ts`, `src/messaging/agent-api.ts`, the `tools` lists in `src/messaging/integrations/`, `src/server.ts`, `web/src/Board.tsx`, and the documents.
- **Billing.** The billing branch also edits the integration files, `src/server.ts` and `src/migrations.ts`, and uses migration 20. Each milestone here takes the next free migration number when it is integrated. This work changes no billing code, guard or setting.
- **R1.** Nothing under `experiments/delivery-experiment/` changes, and none of the receiver sources its decisions pin is touched.

## Left for later, each needing its own approval

- An owner's offer that also approves the claim.
- A feed of changes since an earlier call.
- A leader proposing new tasks or dependency edits for the owner to confirm.
- Acceptance without the owner's confirmation; a review that closes a proposal.
- More than one holder per task; task and team budgets; pause and cancel across a team.
- Roles the owner defines; seats that outlive a session; more than one team in a project.
- Automatic dispatch, orchestration strategies and Team Reflection.

## Decisions for the owner

| | Question | Recommended |
|---|---|---|
| D1 | Is the team the project's sessions, with no separate team record? | Yes |
| D2 | Is every eligible session a member without being named? | Yes, so increment 2 keeps working |
| D3 | Does a designation belong to one session, so a new chat needs the owner to designate again? | Yes, for now |
| D4a | Does a pending offer reserve its task for the offered session? | Yes |
| D4b | Should the owner's own offer count as approval of that claim under Ask? | No, not in this increment |
| D5 | May the session that offered a task review it? | Yes |
| D6 | Does completion stay with the owner, with reviews advisory, and an approving review required only where the project's policy says so? | Yes |
| D7 | One guidelines text per project, with no global default? | Yes |
| D8a | May a session whose identity is at routing level, such as a Codex session today, give an advisory review? | Yes. A leader must be corroborated |
| D8b | May such a verdict count toward a review the project requires? | Only where the owner sets that project to accept it |
| D9 | Must a leader's offer satisfy the messaging rules between the two sessions, including first-contact approval? | Yes |
