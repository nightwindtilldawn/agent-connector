# Shared Working State, increment 3: specifications for M4 and M5

**Status: specifications, 12 December 2026. M4 is built on `claude/ws-m4-offers` and waits for independent review, runtime acceptance and the owner's merge approval; [what building it changed](#corrections-made-while-building-m4) is recorded below. M5 is built on `claude/ws-m5-reviews`, on top of M4, and waits for the same three; [what building it changed](#corrections-made-while-building-m5) is recorded below too.** They turn sections 4, 5 and 7 of [the approved design](working-state-teams.md) into rules precise enough to implement and test. Where this document and the design differ, the design wins and this document is wrong.

- **M4** delivers offers, reservations, `assign_task` and structured blockers. It needs M1 (designations).
- **M5** delivers reviews, `review_task` and the `owner-after-review` policy. It needs M1 and M3 (reports).
- **Each** is its own pull request, with independent review of the code, tests, and runtime acceptance, reported apart. No merge without the owner's separate approval.
- **Unchanged limits.** Nothing here starts a turn, sends a message, calls a model or reads billing state. Nothing depends on Stage 8B, Dreaming or R1.

## What M1 to M3 provide

| From | What M4 and M5 use |
|---|---|
| M1 | `checkDesignation(caller, project, designationId, action)`: the one check for a designated write, made inside that write's transaction. Storage ends a designation when its session or integration is revoked. `work_events.designation` |
| M3 | The completion report stored with a proposal (`work_proposals.report`), and its position-based criteria |
| Increment 2 | `agentWrite` (identity, idempotency, rate, refusal records), `settleDue`, the claim-creation path, the owner's card decisions, `ownerEdited` |

## How the milestones share files

| | Branch | Migration | Own files | Shared files it edits |
|---|---|---|---|---|
| M1 | `claude/ws-m1-designations` | 20 | `src/working-roles.ts` | `working-claims.ts` (designations, `view`, `board`, `setSettings`), `api-types.ts`, `server.ts`, `Board.tsx` |
| M2 | `claude/ws-m2-guidelines` | 21 | `src/working-guidelines.ts`, its tool file | `working-claims-tools.ts` (`list_tasks`), the integrations' `tools` lists, `main.ts`, `server.ts`, `api-types.ts`, `Board.tsx` |
| M3 | `claude/ws-m3-reports` | 22 | `src/working-reports.ts` | `working-claims.ts` (`report`), `working-claims-tools.ts` (`report_progress`), `api-types.ts`, `Board.tsx` |
| M4 | `claude/ws-m4-offers` | 24 | `src/working-offers.ts`, `src/messaging/contact.ts`, `src/working-errors.ts`, `web/src/BoardOffers.tsx` | `working-claims.ts` (claim creation, `report`, `release`, `setSettings`, `view`, `board`), `working-claims-tools.ts`, the integrations' `tools` lists, `agent-api.ts` (the refusal hook), `main.ts`, `server.ts`, `api-types.ts`, `Board.tsx` |
| M5 | `claude/ws-m5-reviews`, on M4 | 25 | `src/working-reviews.ts`, `web/src/BoardReviews.tsx` | `working-claims.ts` (`decideProposal`, `agentWrite`'s hook before the savepoint, `setSettings`, `view`, `board`, the ends of a proposal and a designation), `working-claims-tools.ts`, the integrations' `tools` lists, `main.ts`, `server.ts`, `api-types.ts`, `Board.tsx` |

- **Migration numbers are provisional.** `migrate()` skips any version at or below the database's, so a migration merged later must carry a higher number than every one already merged. Each branch renumbers when it is integrated. The billing branch, not yet merged, also uses 20: whichever merges second renumbers.
- **M1 to M3 are built side by side and integrated as a stack** (M1, then M2 on it, then M3), so each pull request is reviewed at the tree it would merge as.
- **One web component per milestone,** each in its own file, mounted from `Board.tsx`.

## M4: offers, reservations and structured blockers

### Storage

- **`work_offers`.** One row per offer: its id; task, project and the task revision it was made against; the offered session and what matches a revocation of it; the maker (`owner`, or a leader's session with the **designation id** it acted under); state; reason; the claim that accepted it; created time; when it became pending; its fixed expiry; ended time; the policy decision that ended it, if one did.
- **States.** `held` (waiting for the owner, first contact only), `pending`, and five final ones: `accepted`, `declined`, `withdrawn`, `expired`, `ended`.
- **Enforced in storage,** as migration 18 does for claims:
  - an id is never reused, identity columns never change, and a final state never changes;
  - at most one `pending` offer per task (a partial unique index). Held offers are not limited per task: they reserve nothing;
  - an offer is kept as long as its task and deleted with it;
  - revoking the offered session or its integration ends its open offers in the revocation's own statement;
  - when a designation ends, the open offers made under it end in that statement (a trigger on the designation);
  - when a `pending` offer ends in any state but `accepted`, every pending card bound to it closes as stale with the reason `offer-ended` in that statement.
- **Links.** `work_claim_requests.offer` (the offer a card is bound to), `work_claims.offer` (the offer a claim accepted), `work_events.offer`.
- **Settings.** `work_project_settings` gains `offers`, `owner` (the default) or `designated`. The limits gain `offerExpiresAfterMs` (24 hours), `pendingOffersPerLeader` (10) and `heldOffersPerLeader` (3, the owner's decision recorded at the end). Held offers are also bounded by the write rate, by one open offer per leader, task and session, and by their expiry.
- **Policy history.** `work_policy_decisions` gains `changes`: every setting the decision changed, with its old and new value. `old_mode` and `new_mode` stay. M5 needs this column too: whichever of M4 and M5 is integrated first adds it.

### The reservation

- **One predicate.** `reservedFor(task)` returns the session of the task's `pending` offer, or nothing. A `held` offer reserves nothing.
- **One place.** It is checked where a claim row is created, inside the transaction that counts the caps. That place serves the Allow path of `claim_task` and the owner's approval of a card.
  - Creating a claim for any session but the reserved one is refused: `reserved` for an agent's call, and a card closed as stale with the reason `reserved` for an approval.
- **Released by every end.** No query treats an ended offer as reserving.

### Loss of eligibility

The design: a reservation holds only while the offered session could still claim.

- **Three answers, never two.** The engine reads a session's eligibility as *eligible* (with its folder now), *not eligible*, or *can't be told now*. The existing `sessionNow` dependency folds the last two together (`src/main.ts`); M4 replaces that use with the three-way result.
- **When it is read.** Reading it means asking the session's integration, which can't happen inside a transaction. So:
  1. before the transaction, the engine notes the task's pending offer id, if it is for another session, and reads that session's eligibility;
  2. inside the transaction it reads the pending offer again. **Only if it is the same offer id** does the earlier reading apply. A different id means the reservation was replaced meanwhile, and it stands;
  3. *not eligible*, or its access revoked, or its folder now placed outside the task's project: the offer ends as `ended` with the reason `ineligible`, and the decision goes on unreserved. Ending it is part of settling what is due, before the call's own operation begins, so it stays ended even if that call is then refused for another reason (a refused agent write rolls back only its own operation);
  4. *can't be told now*: the offer stands, and the call is refused as `reserved`.
- **Housekeeping** does the same for every pending offer, on the engine's existing timer, with the same same-id rule.
- **The upper bound** is the offer's fixed expiry. Nothing extends it.

### Making an offer

**The owner**, on the board: a Ready task and a session. Checks: the project isn't Off; the task is Ready, at the revision the board showed, with no pending offer; the session is listed by its integration now, not revoked, and placed in the task's project. *Can't be told now* refuses the offer and says so. The offer is `pending` at once.

**A leader**, with `assign_task`: `{ designation, task, revision, to }`. Inside one agent write, in this order:

1. the checks every agent write makes (identity, request id, rate);
2. `checkDesignation(caller, project, designation, "offer")`;
3. the project's `offers` setting is `designated`, else refused as `owner-only`;
4. the task is in the caller's view (else `not-in-view`) and at `revision` (else `stale-revision`). A call naming an earlier revision is refused here, whatever offers exist;
5. **an open offer of this task to this session under this designation already exists:** the call returns that offer, marked as existing, and stops here. An open offer always names the task's current revision, since any owner edit ends it, so this returns only an offer made against the revision the call names. It comes before the next check, so a repeated call isn't refused as `reserved` by its own earlier offer;
6. the task is Ready, with no pending offer (else `reserved`);
7. **contact**: the checks a message from the leader to that session would pass now, below;
8. room under that designation: for an offer that will be `pending`, fewer than `pendingOffersPerLeader` pending offers; for an offer that will be `held`, fewer than `heldOffersPerLeader` held offers. A pending offer is counted when it becomes pending, whichever way it gets there. A held offer is counted while it is held, takes no pending room, and frees its own room when it is approved or ends;
9. the offer is recorded: `pending`, or `held` when contact says the owner is asked first.

### Contact: messaging's own rules, read from records

- **The same guard objects.** A small function in the messaging layer runs messaging's existing guards for identity, messaging being enabled, not addressing oneself, the recipient being visible and not revoked, project authorization, and pair approval, in messaging's order, against the same records. The guards that concern a message's text, delivery, reply or exchange are not run: an offer has none of those. `src/messaging/guards.ts` is not edited.
- **The last word is inside the transaction.** Messaging reads both participants' place in the session hierarchy again, synchronously, in the transaction that writes its decision (`placeNow` in `src/messaging/messenger.ts`), because a session can become subordinate while eligibility is being read. An offer does the same, in the transaction that records it and in the one that releases a held offer: neither session may be subordinate, and if either can't be classified now the call is refused for now: no offer is created or changed. The refusal of an identified caller is still recorded, charged and replayed for its request id, as every agent write's is. The leader's own eligibility is the one its call was admitted with, and its placement is read uncached, as for every agent write.
- **It reads `pairApproved` and never calls `approvePair`.** Releasing a held message approves the pair (`src/messaging/messenger.ts`); letting an offer through does not.
- **Three outcomes.**
  - *Allow*: the offer is `pending`.
  - *Hold* (only pair approval can hold): the offer is `held`. The leader is told it waits for the owner.
  - *Deny*, for any reason: one identical refusal, `no-such-session`. It is the same for an unknown session, a hidden one, a revoked one, one in another project, the leader itself, and messaging being turned off.
- **Also required, whatever messaging allows:** the offered session is placed in the task's project, read **uncached** for both sessions as every working-state decision reads placement (`placeUncached`, `src/main.ts`). Messaging's project guard reads the cached placement, so it is not relied on for this. Same refusal. A direction the owner allowed for messages between two projects never allows an offer across them.
- **With first-contact approval turned off** in the owner's messaging policy, no offer is held, as no message would be.
- **No message, turn, model call or billing read** happens on any path. Tests assert that the messenger's dispatch and every delivery are never called.

### A held offer

- **The offered session can't see it or act on it.** Until the owner lets it through, a held offer appears in nothing that session reads, and it can't accept or decline it: its id gets the same `no-offer` refusal as an unknown one. Otherwise an offer would reach a session before the owner approved the contact.
- It reserves nothing. Its maker sees it as held. Other offers for the task can be made while it waits.
- **The owner approves or declines** on the board.
  - Approving makes every check again, with nothing carried over from when it was made: the designation live; the project's `offers` setting; the task Ready at the offer's revision with no pending offer; room under `pendingOffersPerLeader`, the held offer itself not counted; the leader's session and the offered session each eligible now (read as three answers), not revoked, placed in the task's project and not subordinate; and contact apart from pair approval. The leader makes no new call, so the identity its offer was made with stands, and the designation must still be live.
  - If all hold, the offer becomes `pending` and its expiry runs from that moment.
  - If a check fails, the offer ends as `ended` with that reason (`reserved` when another offer for the task is pending). If a session's eligibility can't be told now, nothing changes and the owner is told to try again.
  - Declining ends it as `declined`.
- **Unanswered,** it ends as `expired` after the project's claim-request expiry.

### Accepting, declining, withdrawing

- **`claim_task`** takes an optional `offer`. With it: the offer must be `pending`, made to the caller, and for the task the call names; else refused as `no-offer`, the same for an unknown id, another session's, and an ended one. Every increment 2 check still runs.
  - Allow, corroborated: the claim is created and the offer ends as `accepted`, together.
  - Otherwise: a card bound to that offer. Approving it creates the claim and accepts the offer together.
- **An existing unbound card stays unbound.** If the caller already has a pending card for the task that names no offer, the call returns that card unchanged and says it isn't bound to the offer. If its existing card is already bound to this offer, the call returns it as it is.
- **A claim created without naming the pending offer** (an ordinary call, or an unbound card approved) ends that offer as `ended` with the reason `claimed`.
- **Any claim created on a task ends every other open offer on it,** held ones too, as `ended` with the reason `claimed`, in the same transaction. A claimed task has no open offer.
- **`release_task`** takes exactly one of `claim` or `offer`. With `offer`: a `pending` offer made to the caller ends as `declined`. Any other id, a held offer among them, gets `no-offer`.
- **`assign_task`** with `{ designation, withdraw }`: the leader's own open offer ends as `withdrawn`. The owner can withdraw any open offer on the board.

### What else ends an offer

Each in the transaction of its cause: any owner edit of the task (`task-edited`); the project turned Off (`project-off`); `offers` changed to `owner`, for offers a leader made (`owner-only`); the maker's designation ending (`designation-ended`); revocation (`revoked`); expiry (`expired`).

### What agents see

- `list_tasks`, per task: a **pending** offer made to the caller (`{ id, from: "owner" | "designated", expiresAt }`); `reservedForAnotherSession: true` when it is reserved for someone else; nothing otherwise. A held offer shows nothing to the session it names.
- For a caller with a usable `offer` designation: its own open offers, held or pending, with the session it named.
- A leader finds sessions through `list_sessions`, as for messages. `list_tasks` lists no sessions.

### Structured blockers

- `report_progress` takes `blockedOn`, a task id, only together with `progress: "blocked"`. It must name another task in the caller's view at that write, else the same `not-in-view` refusal as any hidden task.
- It is stored on the note and the claim, and cleared when progress returns to `in_progress`, as the blocker text is.
- **Shown through each reader's view.** The holder sees the id if that task is in its view at that read, and otherwise "waiting on a task outside your view". No other session sees another's blocker. The owner's board shows the link on both cards.
- It changes no dependency, no readiness and no status.

### Tests M4 must have

- The reservation on both claim paths; a card from before the offer; approval of another session's card while reserved; two leaders, two offers, one task.
- Every end releases: acceptance, decline, withdrawal, expiry, revocation, loss of eligibility, owner edit, Off, `offers` to `owner`, designation ended or replaced.
- Loss of eligibility with each of the three answers, and a replacement offer made between the reading and the transaction.
- Contact: messaging off; an offer to oneself; first-contact approval on and off; a pair already approved; a hidden, unknown, revoked and other-project session, all with the identical refusal; no dispatch on any path; `approvePair` never called.
- A held offer: reserves nothing; is absent from the offered session's `list_tasks` and can't be accepted or declined by it; approval makes the checks again; never approves the pair; expires. Limits: the tenth pending offer by approval of a held one succeeds and the eleventh is refused; a held offer takes no pending room. The third held offer under a designation is recorded and the fourth is refused; a held offer that is approved, declined, withdrawn or expired frees its room; held offers under another designation don't count. A repeated offer of the same task to the same session returns the earlier one, held or pending, and is not refused as reserved. A repeated call naming an earlier revision is refused as stale, for a held and for a pending earlier offer.
- Competing offers: the owner offers a task that has a held offer; a held offer approved while another is pending; every open offer on a task ending when a claim is created.
- Contact inside the transaction: a session that becomes subordinate between the eligibility reading and the write, on creation and on a held offer's approval; a hierarchy that can't be read; a cross-project messaging direction the owner allowed, which must still refuse the offer.
- Settlement survives refusal: an ineligible offer stays ended when the competing claim is then refused by its session cap.
- The owner's offers under Ask, and under Allow to a session at routing level: each still needs its card. A fresh request that meets a card already bound to the offer.
- A leader call refused for insufficient identity before the tool runs is recorded, charged, and replayed for the same request id (`src/messaging/agent-api.ts`).
- Stale ids: a call under an ended designation while the session holds a new one; an earlier request never accepts a later offer; ids in the request digest.
- Identity: a caller at routing level, from each kind of integration including one that sometimes corroborates and sometimes doesn't, is refused as leader whatever it is designated. A designation alone never satisfies the trust check.
- Blockers: in view, out of view, cleared; the holder's own view and another session's.
- Storage triggers, and upgrade of a database that has M1 to M3's rows.

## M5: reviews and the `owner-after-review` policy

### Storage

- **`work_reviews`.** One row per review: its id; proposal, claim, task, project and revision; the reviewer's session, integration and principal as stored for claims; the **designation id** it was taken under; state; the verdict's findings (`review/1`); the identity trust observed when the verdict was given; taken time, lapse time, verdict time.
- **States.** `active`, and five final ones: `approved`, `changes-requested`, `lapsed`, `stale`, `ended`.
- **Enforced in storage:**
  - an id is never reused, identity columns never change, a final state never changes, and a verdict's findings and trust never change;
  - at most one `active` review per proposal (a partial unique index);
  - a review is kept as long as its task and deleted with it;
  - revoking the reviewer's session or integration ends its active reviews in the revocation's own statement;
  - when a designation ends, the active reviews taken under it end in that statement;
  - when a proposal leaves `pending`, its active reviews become `stale` in that statement.
- **Links.** `work_events.review`.
- **Settings.** `work_project_settings` is rebuilt, since the acceptance policy's stored constraint admits only `owner`. It then admits `owner-after-review`, and gains `review_separation` (`session`, the default, or `integration`) and `review_trust` (`corroborated`, the default, or `routing`). The limits gain `reviewLapsesAfterMs` (24 hours) and `verdictsPerClass` (3). Recording these changes needs the `changes` column of the policy history (see M4's storage): M5 adds it if M4 hasn't.

### `review/1`

| Field | Rule |
|---|---|
| `verdict` | `approved` or `changes-requested` |
| `findings` | Up to 20. Each: `blocking` (true or false), `text` (1 to 500 characters), and optionally `criterion`, a position in the proposal's revision that must exist |
| `summary` | Optional, up to 500 characters |
| Whole review | At most 8 KiB. Unknown fields are refused. `approved` with a blocking finding is refused |

Everything in a review is what the reviewer says. It is stored and shown as inert text.

### Who may review

Checked when a review is taken, and again when its verdict is given, inside each transaction:

1. `checkDesignation(caller, project, designation, "review")`;
2. the caller's session has never held a claim on the task, in any state;
3. the caller is in no known owning or subordinate relation with any session that has. The session hierarchy answers this from the ledger; if it can't answer now, the call is refused as `separation-unknown`;
4. where `review_separation` is `integration`: the caller's integration differs from every holder's, compared for equality only.

The session that offered the task may review it, under the same four conditions.

### Taking a review

`review_task` with `{ designation, proposal }`. One agent write:

- the proposal is `pending`, in the caller's view, its claim active, and its task at the proposal's revision; else `no-proposal`, the same for an unknown or hidden one;
- the four conditions above;
- no `active` review on the proposal, after settling lapses; else `under-review`;
- **an early check of room,** so a reviewer isn't set to work that can't be recorded: the class the caller's trust falls in now (below) has fewer than `verdictsPerClass` verdicts; else `review-limit`. The binding check is made when the verdict is given.
- The review is created `active`, bound to the designation id, with its lapse time.

### Giving a verdict

`review_task` with `{ review, verdict, findings, summary }`. One agent write, checking again: the review is `active`, the caller's, and not past its lapse; the proposal still `pending`; its claim active; the revision unchanged; the review's own designation live; the four conditions. Then room is checked for the class this verdict falls in (below), and the verdict, its findings and the trust observed at this call are recorded, and are final.

### What a verdict does, and doesn't

- It closes nothing. The proposal stays `pending`.
- The holder sees the verdicts and findings on its own proposal in `list_tasks`, as reviewer-reported text.
- A reviewer with a usable `review` designation sees, for each task it could review: the proposal's id and revision, its report and evidence links, and its own active review. It never sees who holds the task.
- **Two in a row.** When two successive proposals on one claim each ended with their latest verdict `changes-requested`, the board flags the card. It is worked out when the board is read, and nothing is stored.

### Classes, room and counting

- **A verdict's class.** *Counting* if the trust recorded with the verdict meets the project's `review_trust` as it is **now**; else *advisory*. A verdict keeps its recorded trust for good, and its class is worked out from it whenever it is asked.
- **Room is enforced when the verdict is given,** in that transaction, from the caller's trust at that call and the project's setting then: the class this verdict would fall in must hold fewer than `verdictsPerClass` verdicts. So:
  - three reviews taken with corroborated identity but decided at routing level are three advisory verdicts, and leave all the counting room;
  - three counting verdicts, then a review taken at routing level and decided with corroborated identity: that fourth counting verdict is refused.
- **A verdict refused for room ends its review.** This settlement is narrow. It applies only to the review the call names, and only on a fresh verdict call that would otherwise be accepted: after the replay, request-conflict and rate checks, and after the checks of "Giving a verdict" have been found to hold, but before the operation's own savepoint (`agentWrite` in `src/working-claims.ts`). If the class the verdict would fall in is full, the review ends as `ended` with the reason `review-limit`, and the call is refused with that reason. A replayed call, a conflicting one, a rate-limited one, or one refused for any other reason ends nothing. Ending it outside the refused operation means it stays ended and the proposal is free for another reviewer. Lapsed, stale and ended reviews are in no class.
- **Advisory verdicts can't use up counting room,** since each class has its own.
- **When the owner changes `review_trust`,** every verdict's class follows at once from its recorded trust. A class may then hold more than `verdictsPerClass`. None is discarded, and no further verdict is recorded in a class that is full. A review that is active at that moment is judged by the rule above when its verdict is given.
- **When an integration's identity is later qualified at a higher level,** that affects verdicts given afterwards only.
- **Counting for the owner's confirmation** uses the same class, worked out when the owner confirms.
- **Separation is checked at confirmation as it is then.**

### The owner's decision on a proposal

- **Declining is never conditional.** The policy check that today comes before the decline branch (`decideProposal` in `src/working-claims.ts`) moves after it. Under either policy the owner can decline any pending proposal.
- **Under `owner`:** unchanged. Reviews are shown and decide nothing.
- **Under `owner-after-review`,** confirming needs, in the confirming transaction, every check rule 11 makes, and:
  1. the proposal has a completion report (`needs-report`);
  2. among its verdicts that count now, the latest is `approved` (`needs-approving-review`). A verdict that doesn't count is shown and can't replace one that does;
  3. that reviewer's session and integration are not revoked now (`reviewer-revoked`);
  4. conditions 2 to 4 of "Who may review" hold for that reviewer now (`separation`).

  A confirmation that fails records the owner's attempt with its reason, as today, and changes nothing.
- **The owner's direct `done`** is unchanged, and is recorded as the owner's own act.
- **Removing a reviewer's designation later** doesn't undo a verdict it gave while designated.

### Tests M5 must have

- Eligibility: a past holder in every claim state; a session related by hierarchy; hierarchy unavailable; the integration setting; the offering leader as reviewer.
- Taking and deciding: two reviewers racing for one proposal; a verdict after the lapse; after the proposal was superseded, declined, confirmed or made stale by an owner edit; after the claim ended; after the designation ended or was replaced; under a stale designation id.
- Lapse frees the proposal and is in no class. Room by class at verdict time: three reviews taken with corroborated identity and decided at routing level leave the counting room whole; three counting verdicts then a review taken at routing level and decided with corroborated identity is refused, its review ended and staying ended, and the proposal free for another reviewer; three advisory verdicts leave room for a counting one. `review_trust` changed in each direction while a review is active and after verdicts exist: classes follow the recorded trust, nothing is discarded, a full class takes no more. Earlier verdicts keep their recorded trust after a later identity qualification.
- `review/1`: every bound; a criterion position that doesn't exist; `approved` with a blocking finding.
- The owner's decision: decline with no review under both policies; confirm under `owner-after-review` with no report, no verdict, a latest `changes-requested`, an approving verdict that doesn't count, a later non-counting `changes-requested` after a counting `approved`, a revoked reviewer, a separation setting tightened after the verdict; direct `done`. A successful confirmation under each policy, and every rule 11 failure unchanged under each. Confirmation after the reviewer's designation was removed.
- A routing-level reviewer advises and doesn't count by default, and counts only after the owner's project setting, recorded as a policy decision.
- A reviewer's view never names the holder. A verdict's text is returned and shown as data.
- Storage triggers, and upgrade of a database that has M1 to M4's rows, including the settings rebuild keeping every project's settings.

## Corrections to the design made with these specifications

Three small ones, found while specifying and by the last design review. None changes a decision.

| Where | Was | Now |
|---|---|---|
| §6, the progress report's fields | Listed "the blocking task, if any" | Removed. The blocking task is §5's own argument to `report_progress`, delivered by M4, so it isn't stored twice |
| §7, what a routing-level verdict means | Said later qualification lets verdicts count | Says it applies to verdicts given after the qualification. Earlier ones keep their recorded trust |
| Milestones, M5's dependencies | "M1 and M3; M4 too if D5 is answered no" | "M1 and M3". D5 was answered yes |
| §4, limits, and the defaults | A leader has at most ten pending offers | And at most three held offers: the owner's decision of 12 December, after this specification asked |

## Corrections made while building M4

None changes a decision. Each is where the code differs from a literal reading of the text above, and why.

| Where | The text said | Built as |
|---|---|---|
| The `offers` setting, an offer's maker, and `from` in `list_tasks` | The value `leader` | The value `designated`. M1's rule, kept by a test, is that no source file but the role registry names a role: the engine decides from the actions a designation grants. The setting means "the owner, and a session whose designation grants `offer`", whatever that role is called. The limits keep their names (`pendingOffersPerLeader`, `heldOffersPerLeader`) |
| A task edit ending its offers | "In the transaction of its cause" | Done by a storage trigger on the task's revision alone, so no code path that edits a task can skip it. The event is the owner's |
| Declining an offer with `release_task` | Says nothing of a reason | Takes none: `reason` beside `offer` is refused as `invalid`. A reason is a claim's, and an offered session's free text has no reader here |
| A claim request while the task is reserved for another session | The reservation is checked where a claim row is created | So under Ask such a request can still be made and wait: approving it while the reservation stands closes it as stale with the reason `reserved`, and after the offer ends it can be approved as any other |
| Contact | "The same checks, read from the same records, not a copy" | `src/messaging/contact.ts` runs messaging's own guard objects (`identified-sender`, `enabled`, `not-self`, `recipient-visible`, `project-authorization`, `pair-approval`) with no message, and reads the session hierarchy through the same registry. Messaging's files are unchanged. It reads whether a pair is approved and never approves one |
| The tools lists | "The integrations' `tools` lists" | `assign_task` is declared for all four integrations that have the other task tools, Grok's two among them. Declaring it grants nothing: the call still needs a live designation that grants `offer`, a corroborated identity on that call, and the project's setting |
| An offer's id | "An id is never reused" | Kept for good in `work_offer_ids`, as a designation's is: an offer is deleted with its task, and a later offer can't take its id (found by the independent review) |
| A refused owner offer | Settling what is due "stays ended even if that call is then refused" | The owner's own offer, and the owner's decision on a held offer, now keep that settlement too: a refusal undoes only the new offer's writes and is reported once the rest is committed (found by the independent review) |
| Revoking the offered session | Two rules could each close a request bound to its offer | The revocation's statement ends the session's offers before its remaining requests, so a request bound to an offer closes as stale for `offer-ended`, on the offer's record, and its other requests close as `access-revoked` (found by the independent review) |
| A project's setting deleted | — | Storage refuses it while a task in the project is offered, as it does while a session is designated there. One statement that turns a project Off and returns offers to the owner ends its offers as `project-off` only (found by the independent review) |
| The ledger opened for a test | — | `openDb` takes an optional list of migrations, so a test can make a ledger as an earlier version left it. The billing upgrade test now builds a real version 22 ledger this way instead of lowering the version number of a current one, which no longer works once a migration follows billing's |

## Corrections made while building M5

None changes a decision. Each is where the code differs from a literal reading of the text above, where the text left a choice open, or what the owner should know the engine does and doesn't show.

| Where | The text said | Built as |
|---|---|---|
| Same-provider and cross-provider review | The design separates reviewers by session, and by integration where the owner asks | The board labels each review `cross-integration`, `same-integration`, `none` or `unknown`, worked out when the board is read, beside the reviewer's integration. It doesn't say "provider": two integrations can run one provider's models (Grok's command-line client and Managed Grok do), and the only provider an integration is recorded with is billing's, which this work must not read. A review labelled `same-integration` is a same-provider review; one labelled `cross-integration` is a cross-provider review only where the two integrations use different providers, which the owner tells from their names |
| Sessions under one owner | "No known owning or subordinate relation with any holder" | Exactly that: a session is refused when it is among a holder's owners, however far up, or a holder is among its own. Two sessions that share an owner and neither of which owns the other are not related by this rule. Widening it to any common owner would be a change of policy, and is the owner's to ask for |
| The hierarchy can't answer | "The call is refused as `separation-unknown`" | Also for a session whose recorded owner isn't known, a chain longer than 32 or one that loops, a lookup that throws, and an engine started without the lookup. An owning relation that is known is refused as `separation` whatever else isn't known |
| A reviewer that isn't separate | Three conditions | One refusal, `separation`, with one text, whichever condition failed, so it says nothing of who held the task. Such a task shows the reviewer no proposal in `list_tasks` either |
| What the holder sees | "The verdicts and findings on its own proposal" | The verdict, findings, summary and time of each. Not who reviewed, at what trust, or whether it counts: the holder needs what was said |
| Two in a row | "Two successive proposals on one claim each ended with their latest verdict `changes-requested`" | The claim's newest proposal that has a verdict, and the proposal just before it. A newer proposal nobody has reviewed yet doesn't clear the flag; its first verdict decides. A proposal that was never reviewed, between two that were, breaks the run |
| Calls to `review_task` | Two forms | A call that mixes them, or carries a field the tool doesn't define, is refused as `invalid` and recorded as a refused write. The refusal repeats neither the field's name nor its value |
| Order of a proposal's verdicts | "The latest" | Each verdict is numbered within its proposal when it is given (`verdict_seq`), and storage refuses a verdict that isn't the next. Two verdicts in one millisecond still have an order |
| What ends a review | "In the same transaction" | The engine ends them with the actor of the cause (the owner's decline, the holder's newer proposal), and storage triggers end any still active when a proposal leaves `pending`, a designation ends or a reviewer is revoked, so no code path can skip it. The combined revocation trigger of M4 is replaced by one that also ends reviews |
| The settings table | — | Rebuilt by migration 25, because its stored constraint admitted only the `owner` policy. It is dropped and created again under its own name, with every row copied and its five triggers recreated from their stored text. Nothing is renamed, so no trigger elsewhere is rewritten. The upgrade test compares every trigger in the ledger before and after |
| The limits | `verdictsPerClass`, `reviewLapsesAfterMs` | Settings like the others, 3 and 24 hours by default, bounded at 1 to 20 and one minute to 30 days |
| Reading reviews | The board | The board carries each task's reviews on its pending proposal and on the claim's earlier ones. The owner's pages can also read the reviews of one task, or those one session took, at `GET /api/v1/working-state/reviews` with `task` or `session`: the same record either way, each with its task, proposal, claim, reviewer and designation ids. It settles what is due first, as the board does, and returns the newest 200 with whether there are more. It is the owner's route, read-only, and no agent tool reads it |
| A stored verdict | "The verdict, its findings and the trust observed are recorded, and are final" | Storage also holds the stored `review/1` to the row's state: the same verdict in both, findings that each say whether they block, and no blocking finding on an approval. When the owner confirms, the latest counting verdict is read from both: a row whose stored review doesn't say the approval its state claims is no approval, and an earlier approval never stands in for it. The stored body is held to every rule a verdict is given under, for the criteria of the revision it was given against: its fields, its lengths, and each finding's criterion in range. Storage checks only part of that; the engine checks all of it when it reads (found by the independent review, in two rounds) |
| A review's id | An id of its own | Kept for good in `work_review_ids`, as a designation's is: a review is deleted with its task, and a later review can't take its id, so a call that names an old review can never speak for a new one (found by the independent review) |
| Whose review it is | "The caller's" | The session's, under the integration that took it. The same session presenting another integration gets `no-review`, so the separation judged when the verdict is given is the one judged when the owner confirms. Under another integration it isn't listed among the session's own reviews either (found by the independent review) |
| What a reviewer sees of evidence | "Its report and evidence links … never who holds the task" | A caller that can review now is not shown which other session reported a task's confirmed evidence (`reportedBy` in `list_tasks`): after a task is reopened, that session may hold it again. A session that can't review reads it as before, and the owner's board keeps it (found by the independent review) |
| The tools lists | "Integrations' `tools` lists" | `review_task` is declared for all four integrations that have the other task tools. Declaring it grants nothing: a call needs a live designation that grants `review`, and whether its verdict counts is the owner's project setting |

## Decided after the first review: a limit on held offers

- **A leader has at most three held offers.** (Decided by the owner, 12 December 2026.) The design limited a leader to ten pending offers and said nothing of held ones, which exist only where first-contact approval is on and the owner hasn't approved the pair. This specification first left them without a limit of their own and asked. The limit is `heldOffersPerLeader`, 3 by default: the same number as a session's waiting claim requests, so a leader can't fill the owner's board with offers that wait for approval. It is counted under the designation, as the pending limit is, and is written into the settings, check 8 and the tests above, and into the design's section 4 and its defaults.
