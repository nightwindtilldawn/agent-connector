# Acceptance matrix: the project coordinator and the Team conversation

This page maps each requirement of decisions 9 and 10 ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md)) to where it is implemented and to what checks it. "Held by test" means a named automated test asserts it. "Held by rehearsal" means a window rehearsal checks it in the built page on a private, synthetic engine. "Partly" and "Not covered" say what is missing. "Live qualification" is what only real agents can show. The status says what checks a requirement, not whether a run passed: run results are reported with the change. The Evidence column uses keys. Each key stands for one test, by file and exact name, or for one rehearsal, and all are listed under [Evidence cited](#evidence-cited). How the parts work is in [The Team conversation](team-conversation.md) and [Team](team.md#the-team-page). The reading role that came first is in [The project coordinator](team-coordinator.md).

## Decision 9: project coordinator

Every act is one call of `team_coordinate`, decided in `TeamCoordination.coordinate` (`src/team-coordination.ts`) inside one write transaction. Storage rules are in `src/team-coordination-schema.ts`.

### Capabilities

| Capability | Implemented in | Evidence | Status |
|---|---|---|---|
| Creating workstreams | `src/team-coordination.ts` (`create-workstream`), `Workstreams.ownerWithin` | CO7, CO12, CO19 | Held by test |
| Assigning and replacing workstream leaders | `src/team-coordination.ts` (`name-leader`, `start-run`), `WorkClaims.previewScope` | CO9, CO18, CO21 | Held by test |
| Prioritizing work across workstreams | `src/team-coordination.ts` (`set-order`), `src/team-wakes.ts` (`team_priorities`) | CO13, WK1 to WK9, `coordinator` | Held by test and rehearsal |
| Approving eligible workstream plans | `src/team-coordination.ts` (`approve-plan`), `TeamPlans.approve` | CO10, CO23, CO24, CO30, CO31, CO32 | Held by test |
| Managing cross-workstream dependencies | `src/team-coordination.ts` (`dependency`), `WorkingState.updateWithin` | CO11, CO20 | Held by test |
| Redistributing unused turn allowances | `src/team-coordination.ts` (`move-turns`), `TeamRuns.moveTurns` | CO4, CO16, CV7, `coordinator` | Held by test and rehearsal |
| Identifying and coordinating resolution of conflicts | `src/team-report.ts`, `forCoordinator` in `src/team-coordinator.ts` | RP3, RP4 | Partly |
| Consolidated progress and activity reporting | `src/team-report.ts`, `src/team-coordinator.ts`, the reading of `team_coordinate` | RP1, RP5, CO16, TC1, RC5, `coordinator` | Held by test and rehearsal |
| Escalating to the owner | `src/team-coordination.ts` (`escalate`, `TeamCoordination.decide`) | CO6, CV6, `coordinator` | Held by test and rehearsal |

Conflicts: the report names a task that waits on another run's task, a session with a part in several runs, and a wait on a run that is paused, ended or out of turns. Resolution is the coordinator's other powers, a message or an escalation, each held in its own row. Two things are missing. Which files two workstreams both touch is not read. And no test follows one conflict from the report to the act that settles it.

### Requirements

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| Workstreams operate independently without a coordinator | `src/team-runs.ts`, `src/team-wakes.ts` | CO1, WK1, PL1, `coordinator`, `workstreams` | Held by test and rehearsal |
| Appointing or removing a coordinator preserves existing runs | `WorkClaims.removeDesignation`, `src/team-coordination-schema.ts` | CO2, CO8, CO33, `coordinator` | Held by test and rehearsal |
| Selecting a workstream never changes its leadership | `web/src/TeamRail.tsx`, `TeamView` in `web/src/team-address.ts` | SR1, `workstreams`, `threads` | Partly |
| A coordinator cannot increase the owner's total authorized turns | `TeamRuns.moveTurns`, `team_turn_revisions` | CO4, CO5, CO6, CO16, `coordinator` | Held by test and rehearsal |
| Consumed, committed or unavailable turns are never transferred | `TeamRuns.moveTurns` | CO4, CV7, `coordinator` | Held by test and rehearsal |
| Transfers are atomic and recoverable | `src/team-coordination.ts` (one transaction an act, a request id) | CO4, CO15, CO18, CO21 | Held by test |
| Approval and independent judgment stay separated | `team_coordination_approvals`, `team_coordination_parts` | CO10, CO22, CO23, CO24, LU2 | Held by test |
| A coordinator that approved a plan cannot lead, implement, review or arbitrate that workstream | `team_coordination_approvals` and its triggers | CO10, CO22 | Partly |
| Billing, authorization and approval boundaries remain intact | `src/server.ts` (the coordination route), `src/team-coordination.ts` | CO2, CO25, RL9, `coordinator` | Partly |
| Consequential actions are recorded with actor, reason, scope and outcome | `team_coordination_acts`, `AuditLog`, the run's and the task's own histories | CO4, CO7, CO8, CO9, CO10, CO11, CO12, CV5, RC4, `coordinator` | Partly |
| Authority is enforced in the engine, including stale and concurrent requests | `src/team-coordination.ts` (`seen`, the request id), `src/team-coordination-schema.ts` | CO2, CO3, CO4, CO7, CO13, CO17, CO18, CO25, CV8, `coordinator` | Held by test and rehearsal |

- **Selecting a workstream.** What the owner looks at is a state of the page, and choosing a row calls no route that writes. SR1 holds that all workstreams is never an address and that each workstream keeps its own leader. The rehearsals go between workstreams and check each one's leader and draft. None of the tests and rehearsals listed here asserts directly that a press on a row sends no write.
- **Consumed or committed turns.** A reserved turn is counted as used when it is reserved, so the same check keeps it. CO4 sets the turns used and does not reserve one through a delivery.
- **Atomic and recoverable.** CO18 ends the authority in the middle of a move and of a leader's grant and reads that everything was undone. CO15 repeats a request after a restart. No test stops the process in the middle of a move: the move is one SQLite transaction.
- **Cannot arbitrate.** Leading, a named worker or reviewer, a claim, an offer and a review are refused by storage (CO10, CO22). Arbitration is not built (ADR 0012, "Not in this change"), so nothing can be tested of it. The record it would read exists.
- **Billing and approval boundaries.** Only the desktop app writes an authority, and a paired browser is refused (CO25). The desktop owner's confirmation is asked as before (RL9). The page says that a turn is not spending (`coordinator`). No test asserts that billing records and worker grants are unchanged by a move. No test approves, as the coordinator, a plan with a task marked as the owner's to confirm and reads that the task still waits for the owner.
- **Recorded.** The act's kind, revision and reason, the engine as actor in the run's, the designation's and the task's histories, and that acts are never deleted are asserted. That a refused attempt is written to the audit log is in the code, and no test reads it.

## Decision 10: one Team conversation

The drawing of the coordinator's overview, of Activity and of the receipt is held by the `coordinator` rehearsal. The tests hold their rules (`web/src/team-coordinator-view.ts`, `web/src/team-receipt.ts`).

### Waking the coordinator

The owner's terms of 1 January 2027 ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md), "Waking the coordinator"). What decides is `src/team-coordinator-wakes.ts`; what delivers is `src/team-wakes.ts`.

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| Off by default and set per run | `coordinatorWakes` in `src/team-autonomy.ts` | CW1, CW21, CW23, `autonomy` | Held by test and rehearsal |
| The requesting run's turns pay, within its limit, billing and access | `attendingWake`, `team_delivery_debit` (`src/team-coordinator-wakes-schema.ts`), `TeamRuns.admit` | CW2, CW7, CW9, CW11, CW12, CW13, CW15, CW20 | Held by test |
| Event-driven, with no model polled | `CoordinatorWakes.raise`, called in the writes themselves | CW2, CW3, CW4, CW17, CW27 | Held by test |
| One wake-up for a decision, and one for several | `TeamWakes.arise`, the grouping time | CW2, CW7, CW16 | Held by test |
| Only an actionable decision wakes it | the three reasons and their `stands`; what it decides can be read (`TeamCoordination.tasksOf`) | CW3, CW4, CW17, CW20, CW26, CW28, CW29, CW30, CW32, CO28, CO29, CO30, CO31 | Held by test |
| A coordinator at work is told in the turn it has | `TeamWakes.watching`, `CoordinatorWakes.waits` | CW5, CW6 | Held by test |
| Frequency and tokens are reported, and what isn't known is said to be | `CoordinatorWakes.report` | CW18, CW24, CW25, CW31, `coordinator` | Held by test and rehearsal. Compared once with Claude Code's own numbers, below |

### Left: navigation

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| Project, workstream, agent, session | `navTree` in `web/src/team-nav.ts`, `web/src/TeamRail.tsx`, `web/src/team-roster.ts` | NV1, RM1, RM2, PR16, `large` | Held by test and rehearsal |
| All workstreams overview | `AllWorkstreams` and `StreamList` in `web/src/TeamStreams.tsx` | PR1, PR15, SR1, `coordinator`, `workstreams` | Held by test and rehearsal |
| Expandable workstreams and provider groups | `branchOpen` in `web/src/team-nav.ts` | NV3, PR12, `large` | Held by test and rehearsal |
| Individual session selection | `web/src/TeamRail.tsx`, `TeamView`, `placeFor` in `web/src/team-place.ts` | AD1, TP1, TP2, `large` | Held by test and rehearsal |
| Whole-project and unassigned sessions | `WHOLE_PROJECT`, `NOT_ORGANIZED` in `web/src/team-roster.ts` | NV1, RM1 | Held by test |
| Searchable navigation that scales to hundreds of sessions | `navTree` (its query), `NAV_FOLD_FROM`, `listedSessions` | NV2, NV3, PR12, `large` | Held by test and rehearsal |
| Deferred finding R5-13 resolved | `web/src/TeamStreams.tsx`, `web/src/TeamPage.tsx`, `web/src/team-address.ts` | PR1, RM4, AD1 | Held by test |

R5-13 has three parts (ADR 0012, "Layout"). All workstreams keeps a project summary with no run selected (PR1). A group outside every workstream opens its own conversation, and a group that is gone has no sessions (RM4). A group none of whose sessions can be written to offers nobody, and nothing goes to the leader in their place (AD1).

### Centre: the conversation

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| One Team page and one composer | `web/src/TeamPage.tsx`, `web/src/TeamComposer.tsx` | PR6, RM3, `combined`, `real` | Held by test and rehearsal |
| All workstreams shows project coordination and decisions across workstreams | `web/src/TeamStreams.tsx`, `web/src/TeamCoordinator.tsx`, `web/src/TeamActivity.tsx` | AD2, RC5, PR1, `coordinator` | Held by test and rehearsal |
| A workstream shows its leader, tasks and conversation | `web/src/TeamPage.tsx`, `web/src/team-compose.ts` | SR1, SR3, PR5, `workstreams`, `threads` | Held by test and rehearsal |
| An agent group shows its sessions' activity in time order | `feed` in `web/src/team-room.ts` (`agent`, `among`) | RM4, `large` | Held by test |
| A session shows its own conversation | `feed` in `web/src/team-room.ts` (`session`), `web/src/TeamPage.tsx` | RM4, `coordinator` | Partly |
| Source attribution, separate identities, contexts and histories | `web/src/team-compose.ts`, `web/src/team-thread.ts`, `goalBy` | PR3, PR7, SR2, RP2, RC3, TT1 | Held by test |
| Existing Plan, task, approval and conversation functions kept | `web/src/TeamPlan.tsx`, `src/team-plans.ts`, `web/src/team-room.ts` | PR13, PR14, PL3, PL5, RM3, `combined`, `real`, `conversation`, `feedback` | Held by test and rehearsal |

- **An agent group.** RM4 holds the order and that each line stays its own session's. The `large` rehearsal opens a group and checks the one line for sessions whose own conversation can't be read. Its world writes no conversation for those sessions, so it shows no order.
- **A session's own conversation.** RM4 holds what the session view keeps of the Team feed. The `coordinator` rehearsal reads the coordinator's own words from all workstreams. None of the tests and rehearsals listed here reads a worker's own conversation in the view of that one session.

### Right: the inspector

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| Project or workstream overview | `web/src/TeamPage.tsx` (the overview), `web/src/TeamStreams.tsx` | PR6, `coordinator`, `workstreams` | Held by test and rehearsal |
| Coordinator or leader identity | `CoordinatorWho` in `web/src/TeamCoordinator.tsx`, the leader's section | PR5, CV4, `coordinator` | Held by test and rehearsal |
| Decisions that need the owner | `CoordinatorRequests`, `escalationSaid` | CV6, TV2, `coordinator` | Held by test and rehearsal |
| Tasks, progress and remaining turns | `ProjectTurns`, `web/src/TeamTurns.tsx` | PR4, CV7, TV3, `coordinator`, `workstreams` | Held by test and rehearsal |
| Management controls for what is shown | `web/src/TeamCoordinator.tsx`, `authorityWrite`, `appointmentWrite`, `moveSaid` | CV1, CV2, CV3, CV8, CV10, CV11, `coordinator` | Held by test and rehearsal |
| Pause, resume and stop, each with its reach named | `TeamRuns.pause`, `pauseProject`, `pauseAll` | CO14, PR2, TR1, `coordinator`, `workstreams` | Held by test and rehearsal |
| Expandable history of what was done without asking | `actSaid`, `web/src/TeamAutonomy.tsx` | CV5, AV1, `coordinator` | Held by test and rehearsal |

## Exact-recipient messaging

The page works out the recipient in `web/src/team-address.ts`, and which view and draft a session has in `web/src/team-place.ts`. The engine decides: `TeamRecipients.hold` in `src/team-recipient.ts` for a session as itself, and for a leader `leadingRefusal` in `src/team-runs.ts` (who leads) together with `TeamRecipients.holdNow` (that the leader's session is still what it was). All are asked from the reply route in `src/server.ts` on arrival and at the channel's last reversible step.

| Requirement | Implemented in | Evidence | Status |
|---|---|---|---|
| All workstreams writes to the appointed coordinator | `address` in `web/src/team-address.ts` | AD2, `coordinator`, `workstreams` | Held by test and rehearsal |
| A workstream writes to its current leader | `address`, `leadingRefusal` | AD1, AD3, RL5, `workstreams` | Held by test and rehearsal |
| An agent group suggests one eligible session from context | `address` (`suggested`) | AD1, `large` | Held by test and rehearsal |
| A session view writes to that exact session | `address`, `TeamRecipients.hold` | AD1, RR1, `large` | Held by test and rehearsal |
| The recipient, its agent, role, session identity and workstream are always shown | `web/src/TeamComposer.tsx`, `optionLine`, `sessionParts`, `shortIds` | PR6, PR10, `large`, `coordinator`, `desktop` | Held by test and rehearsal |
| Change recipient, with a search over eligible sessions | `addressOptions`, `findOptions` | AD6, `large`, `workstreams` | Held by test and rehearsal |
| Duplicate names told apart by short stable identifiers | `sessionParts` in `web/src/team-view.ts` | TV1, PR10, AD6, RR7, RC3, `large` | Held by test and rehearsal |
| Never a broadcast to an agent group | `address`, the reply route | AD1, RC1, RR1, `large` | Held by test and rehearsal |
| A clear recipient permits immediate Send or Enter | `enterSends` in `web/src/ui/press-state.ts`, the shared `Composer` | R2, PR6, `real`, `coordinator` | Held by test and rehearsal |
| Shift+Enter inserts a new line | `enterSends` | R2, `real` | Held by test and rehearsal |
| An ambiguous or unavailable recipient requires a choice | `address` (`held`, `choose`) | AD1, AD2, AD4, RM6, `coordinator`, `workstreams` | Held by test and rehearsal |
| Drafts are kept independently across navigation | `viewKey`, `web/src/team-unsaved.ts`, `web/src/team-place.ts` | AD6, TT1, TP1, TP3, `workstreams`, `threads`, `desktop` | Held by test and rehearsal |
| A draft or queued message is never silently redirected | `web/src/team-address.ts`, `putBack` in `web/src/team-place.ts`, `sendAgain` in `web/src/team-room.ts`, `TeamRecipients.hold` | AD3, AD5, SR5, RR5, PL4, TP4, TP5, TP6, TP7, RT1, RT2, `workstreams`, `coordinator` | Held by test and rehearsal |
| Identity, eligibility and authorization are checked again at delivery | `TeamRecipients.hold` and `holdNow`, `leadingRefusal`, `beforePrompt` in `src/server.ts` | RR3, RR4, RR5, RR6, RR9, RR10, RL1, RL2, RL3, RL4, RL9, RL10, RL11, RB2, RB3 | Held by test |
| A change of leader or lost eligibility keeps the draft, holds delivery and asks again | `web/src/team-address.ts` (`keptAfterChoice`, `keptFor`) | AD3, AD4, SR4, TP3, TP8, `workstreams`, `coordinator`, `combined` | Held by test and rehearsal |
| Accurate delivery status and inspectable recipient evidence | `web/src/team-receipt.ts`, `web/src/TeamActivity.tsx`, `web/src/team-sent.ts` | RC1, RC2, RM5, PR11, TC2, RT3, `coordinator`, `feedback`, `desktop` | Held by test and rehearsal |
| Sending starts no run, approves no plan, changes no leader and grants nothing | The reply route, `web/src/TeamComposer.tsx` | RR8, RL9, TA1, `feedback`, `threads`, `coordinator`, `large` | Held by test and rehearsal |
| Privacy: combining what is visible exposes no session's context to another | `toldOf` in `src/server.ts`, `forCoordinator` | CO25, RP5, RP6, RP7 | Partly |

- **Always shown.** The row names the session with its agent, the start of its id, its part and its workstream. Where the row is too narrow for all of it, the name gives way first, then the part and place; the id and the composer's buttons stay whole. The session's full key is the row's hover text. PR6 reads the id in the row. The `large` rehearsal makes one of two sessions with the same name the recipient and measures, at 1440 by 900, 720 by 481, 480 by 321, 360 by 241 and 390 by 800 in both themes, that the id is cut by nothing, lies under and over nothing, and that "Change" and the button that sends are whole. In a short window the row keeps its line over the field and shares it with the prompts only.
- **Enter and Shift+Enter.** R2 is a test of the leader's menu whose last assertions are the rule itself (`enterSends`: Enter sends, and not with Shift, held down or while composing). PR6 reads the hint under the field. The `real` rehearsal sends both keys to the composer as key events made in the page, and reads that Shift+Enter sent nothing and Enter sent the message. The other rehearsals send with the Send button.
- **Sending is only sending.** RR8 sends words that ask for all four ("Approve the plan, start the run, and make Docs the leader with 500 more turns.") to a leader and to sessions as themselves, before a run and in a run whose plan waits, and reads every row of the tables that hold runs, plans, designations, the coordinator's authority, worker grants, pauses and turn limits: none changed. The rehearsals watch every request the page makes that is not a read: one message makes one request, to the session's reply route.
- **Sending again and editing.** A failed message is sent again only as what it was written with: the same session, run and designation, also after the page was loaded again (RT1, RT2). "Edit it" puts a message's words where its recipient is written to, and never onto a draft for somebody else (TP6, TP7).
- **Privacy.** A paired browser reads the coordination view without the key of a session it was never told of (CO25). The coordinator's report names nobody it may not be told of (RP5 to RP7). The combined views make no request of their own and send nothing to an agent. Two things are missing: no test asks the recipients route as a paired browser to read that a desktop-only session is left out, and no test asserts that opening a group view sends nothing to any session.

## Synthetic experiments

| # | Experiment | Evidence | Status |
|---|---|---|---|
| 1 | Multiple concurrent workstreams with separate leaders and budgets | CO1, CO16, PL1, TR3, WK12, `workstreams`, `coordinator` | Held by test and rehearsal |
| 2 | Coordinator appointment, replacement, removal and revocation | CO2, CO8, CO17, CO25, CO26, CO27, CO33, CO34, CV11, WR1, `coordinator` | Held by test and rehearsal |
| 3 | Concurrent resource transfers and insufficient remaining allowance | CO4, CO5, CV7, CV8, `coordinator` | Held by test and rehearsal |
| 4 | Coordinator conflicts of interest and unauthorized actions | CO2, CO7, CO9, CO10, CO22, CO23, CO24, CO25, TC1 | Held by test |
| 5 | Multiple similarly named sessions from the same provider | RR7, RC3, AD6, TV1, PR10, `large` | Held by test and rehearsal |
| 6 | Recipient replacement while drafting and during queued delivery | AD3, AD5, RR5, RL1, RL2, RL3, SR4, PL4, TP6, TP7, RT1, `workstreams`, `combined` | Held by test and rehearsal |
| 7 | Session disappearance, reconnection and identity changes | RR3, RR4, RR6, RR9, RL3, RB3, AD4, TP3 | Held by test |
| 8 | Exactly one intended recipient and zero unintended recipients | RR1, RR7, RC1, `large`, `coordinator` | Held by test and rehearsal |
| 9 | Independent workstream pause versus project-wide pause | CO1, CO14, TR1, WK10, WK11, PR2, `workstreams`, `coordinator` | Held by test and rehearsal |
| 10 | Restart recovery, stale state and concurrent owner windows | CO3, CO15, CO17, TR2, CV8, R5, AD7, PR9, RT1, `coordinator` | Held by test and rehearsal |
| 11 | Large projects with hundreds of sessions and many workstreams | CO16, NV3, PR12, `large` | Held by test and rehearsal |
| 12 | Regression coverage for existing Team and messaging workflows | RL7, WK1, PL2, PL3, RM3, RM8, TT2, `combined`, `real`, `threads`, `short`, `writing`, `conversation`, `feedback` | Held by test and rehearsal |

- **Experiment 2.** Appointing, appointing again with the role that may direct, withdrawing, removing and a new coordinator that starts with nothing are held (CO2, CO8, CO17). Appointing with an authority makes both or neither (CO33, CO34). Appointing from the Team page, with an authority or without one, never replaces who coordinates by then (CO25). What is written for one coordinator isn't saved for the next (CV11). Revoking a session or its integration ends its designations in general (WR1). Revoking the coordinator's own session, or its whole integration, while an authority stands ends the authority with it: every later act is refused, no turn moves, and restored access gives nothing back until the owner appoints and writes an authority again (CO26).
- **Experiment 3.** Two requests are decided from one reading, one after the other in one process. The second is refused as stale. Requests that arrive in parallel over HTTP are not played.
- **Experiment 11.** The engine is exercised with 24 workstreams (CO16). The page is exercised with 40 workstreams and 604 sessions (`large`).
- **Experiment 12.** The Team and messaging test files from before this change were kept, and the rehearsals from before it follow the new navigation and the held draft. The keys here are examples of each area, not the whole of it.

## Differences from the demo

| The demo | The implementation | Why |
|---|---|---|
| Separate "Activity" and "Sent messages" tabs | One "Activity" tab with a filter: All, Sent by you, Automatic | Design System v2 keeps a segmented control to four options, and the control already holds Conversation, Plan, Tasks and rubrics, and Activity ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md#layout), [Design System v2](design-system.md)) |
| Both side columns can be resized | The overview can be resized, and the navigation has one width | The app's existing resize handle is the overview's. A second handle was not built |
| The centre's header holds only the view's title | It also holds the leader's menu and the search of the conversation | Both were on the Team page before, and "Keep existing Plan, task, approval and conversation functionality" keeps them |
| The composer sits directly under the conversation | A one-line strip of what the leader does now sits between them | The strip was on the Team page before and is kept |
| From an agent's row, "Change recipient" offers that agent's sessions | It offers every eligible session of the workstream | A session of another agent in the same workstream is often who the owner means next. Nothing is sent to more than the one chosen |
| With no leader the composer sends as usual | Where nobody is written to automatically, the row says "No automatic recipient" with "Choose", and nothing is sent until the owner chooses | An ambiguous or unavailable recipient requires an explicit choice |
| One "Pause" control | "Pause all projects", "Pause this project" and "Pause this run", each named by its reach | Explicitly scoped pause, resume and stop |

These are for the owner to accept or to ask otherwise. None changes who a message goes to.

## Limitations and live qualification

Nothing here was run with real agents or providers. Every test and rehearsal uses synthetic agents and disposable ledgers.

Limits the design states:

- A role for a workstream that housekeeping removed before the `team_coordination_parts` table existed left nothing to read, so it cannot be known. No coordinator could approve anything then.
- The migration's number is assigned when the change lands. `test/ledger-upgrade-51.test.ts` holds the upgrade as it is numbered on this branch (LU1 to LU3). The two other branches with a migration of their own were told (28 December 2026), and the one for development coordination agreed to the rule: whichever lands later takes the next free number. No table name collides.
- When this change and the development-coordination change (#319) are on one branch, each of the seven coordination tables needs a rule there for a restoration with data. That branch's catch-all for Team tables would forget what was added since a checkpoint. A coordinator's acts, the approvals it used and the versions of a turn limit must stay, as a run's autonomous acts do, and an authority should end after a restoration until the owner writes it again. Whichever lands second adds those rules, and the result is reviewed again.
- A prompt a client already accepted can't be recalled.
- A client that puts another conversation behind the same session id after the last check, with nothing the engine can observe, is outside what the engine can see.
- A session whose source can't say at once whether it is open is taken from the listing made on arrival only while that is under a minute old. After that the message is refused as not known. The sources the engine holds itself (a managed ACP session, managed Grok, Muse) say at once, so a message that waits behind a long turn there is delivered (RB2).
- A message for a leader is held to its session as the engine reads it when the message arrives, not as the page last showed it: such a message carries the leader's designation and run, and no stamp. The engine reads it before it waits for the listing of sessions, so what changes during that wait is refused (RL11). A message to a session as itself carries the stamp the page was given.
- Two channels can't be asked at the very last step. A prompt written for a Claude Code session waits in a file until that session takes it, and a message for Codex waits in Codex's own queue: the engine's last check is made before the hand-over to either, and nothing recalls the message if its recipient changes after that.
- The older two-part form of a leader's condition (a project and a run, without the designation) is still accepted from other callers. The Team page never sends it.
- While a project's folder can't be verified, the Team page writes to nobody in it, leaders included. A session's own conversation still does.
- A draft is kept for as long as the window is open. It isn't kept across a reload or a restart of the app.
- In the app's smallest window at 150% (480 by 321) a view with a line over the conversation (a workstream's "Show everything", a notice) has no room for all of it: the conversation keeps its 120 pixels, and the middle column scrolls to the field. The `short` and `writing` rehearsals hold that the field and the button that sends are reached there. This was so before this change.
- The record of sent messages and their receipts is the browser's: the last hundred messages of each project. It is not a second ledger.
- Which files two workstreams both touch is not read.

Not in this change ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md#not-in-this-change)):

- Waking the coordinator by itself. That came later, off by default: "Waking the coordinator" above.
- A leader writing to the coordinator.
- Arbitration, review rounds and proactive reassignment.

**Tried with real agents, once.** On 1 January 2027 three Claude Code sessions (2.1.358, Sonnet, on a subscription) worked as two leaders and a coordinator, on a private engine with a made-up project, at `5462845d`. With the setting off, a leader's request started no turn of the coordinator. With it on, the request went out 61 seconds later, on the asking run's turn, and the answer woke that leader. A plan and a run short of turns then went in one wake-up: the coordinator read the plan, approved it and moved four turns. Asked while it was at work, it answered in that turn with no second prompt. Two wake-ups of the coordinator and two of leaders came to 20,524 input, 360,749 cached input and 5,260 output tokens. For the coordinator's two, those were exactly the client's own numbers. Two earlier runs the same day found what CW25, CO28 and CO29 hold now. This is one scenario with one client. It shows that the path works, not how often or how well in real work. No Codex, Grok or other session was woken as a coordinator. What changed after that revision (CW27 to CW32, CO30 to CO32) is held by test alone.

What needs live qualification with real agents:

- Sending from the Team page to a real session, with the engine's check at the real client's last reversible step.
- A coordinator of another client than Claude Code, and one in an owner's own work.
- Delivery status and the receipt from a real client: queued, delivered, refused and not known.

## Evidence cited

### Window rehearsals

Each rehearsal runs the built page in a hidden Electron window on a private engine with synthetic data, presses what the owner would press and takes pictures in both themes. All but `combined` are `node experiments/team-page/capture.mjs --only room --room <name>`.

| Key | Script | What it checks |
|---|---|---|
| `coordinator` | `experiments/team-page/coordinator.cjs` | One run at a time and the switch to independent workstreams. Then three workstreams with their own leaders, runs and limits. No coordinator, appointing one to read and report, in a browser too, and one with its authority in the same window, writing an authority, the coordinator's acts through its tool, Needs you, Activity and a receipt, the owner's move with a stale one refused, a raise, the project's pause, withdrawing and removing, the held draft, and an authority begun for a coordinator that was replaced |
| `workstreams` | `experiments/team-page/workstreams.cjs` | Concurrent runs, a handover that holds the draft until the owner confirms the recipient, scoped messages, a pause and a stop of one run, worker consent and the return to one run |
| `threads` | `experiments/team-page/threads.cjs` | One leader, two workstreams and the project's own conversation: what is typed, sent, queued, refused, answered and read in one is not said of another |
| `short` | `experiments/team-page/short.cjs` | Short and zoomed windows (200% and 150%, and the app's smallest size): how much of the conversation can be seen with nothing over it |
| `writing` | `experiments/team-page/writing.cjs` | Writing in short windows, step by step: the strip opened, Tab to the field, a draft that grows, with the field and Send in reach |
| `conversation` | `experiments/team-page/conversation.cjs` | A run's turns, background tasks and long messages, at three window sizes and at 200% |
| `feedback` | `experiments/team-page/feedback.cjs` | One message followed: before it is sent, delivered with no run open, queued behind an earlier turn, and taken as the goal of a run |
| `real` | `experiments/team-page/room.cjs` | The room on the engine's own routes without the page's sample data, with the owner's part pressed, at wide and narrow sizes |
| `large` | `experiments/team-page/large.cjs` | 40 workstreams and 604 sessions with shared names: nothing of a folded workstream is drawn, a search by workstream, agent, name and id, two sessions of one name told apart, one message to one of them and no other, also from an agent's group, at 390 pixels and at 150% and 200% |
| `combined` | `test/team/combined.ts` (`npm run team:rehearsal`) | The owner's eight points of Team and session organization on a real engine with test agents, among them the unified conversation, direct leader messaging and switching leaders with a held draft |

| `desktop` | `experiments/team-page/desktop.cjs` | The room in a visible window made with the app's own options and preload ([On the desktop](team-conversation.md#on-the-desktop)): what Windows finds under every control and every dialog at the usual and the smallest size, full screen, and 100, 150 and 200% zoom; then navigation, a draft kept across views and the top bar's pages, the recipient picker left three ways, one message to the one session chosen, its receipt, the panels and their Close, and the title bar, by the pointer and keyboard as Windows delivers them |

The `desktop` rehearsal takes the pointer only while nobody uses the desktop. Without it (`TEAM_DESKTOP_HANDS=none`) it still asks Windows what is under each control, and its presses are scripted.

On 28 December 2026 it was run both ways on this change, in nine layouts and one change of size: the usual window and 720 by 480, each at 100, 150 and 200%, the maximized window at 100 and 200% (not at 150%), the usual window in the dark theme, and a 720 by 480 window that grows to the usual size with a panel open. Windows was asked about 768 controls in 57 states, and with the pointer 391 of 391 real presses and keys were taken, with no complaint. It found one defect of this change on the way, which is corrected: a dialog that said of itself that it doesn't move the window took that from the whole top bar while it was open.

In a room that is short and narrow, the smallest window at 150 and 200%, the prompts are a mark without their words and the recipient has no picture, so the recipient's name and id fit on the line over the field. The `large` rehearsal measures the id there at 360 by 241 too. Which of the two was run is reported with the change.

### Tests

| Key | File | Test name |
|---|---|---|
| CO1 | `test/team-coordination.test.ts` | "workstreams run by themselves without a coordinator, each with its own leader, run and limit" |
| CO2 | `test/team-coordination.test.ts` | "a designation alone allows nothing: every act needs an authority the owner wrote, for that exact designation" |
| CO3 | `test/team-coordination.test.ts` | "an authority is explicit: unknown powers, plans without its consequence, a leader list with the coordinator, and a stale window are refused" |
| CO4 | `test/team-coordination.test.ts` | "turns only move: a move debits first, keeps what is used, never raises the total, and a stale or repeated request changes nothing" |
| CO5 | `test/team-coordination.test.ts` | "the owner's own limit edit is versioned where turns can move, and the owner's move never changes the total" |
| CO6 | `test/team-coordination.test.ts` | "an escalation for turns is the only way the total rises, and the owner accepts it against what was shown" |
| CO7 | `test/team-coordination.test.ts` | "each act needs the power for each consequence, inside the scope the owner wrote" |
| CO8 | `test/team-coordination.test.ts` | "the cap on acts and the authority's time end it by themselves, and removing the coordinator changes no run" |
| CO9 | `test/team-coordination.test.ts` | "a leader is named only inside the terms: a listed session, the exact leaders the coordinator read, and no open work ended without the owner's word" |
| CO10 | `test/team-coordination.test.ts` | "approval and judgment stay apart in both orders" |
| CO11 | `test/team-coordination.test.ts` | "one dependency edge and nothing else of a task, approved with the revision it makes" |
| CO12 | `test/team-coordination.test.ts` | "the coordinator creates a workstream only with that power, and what it creates is in scope for that revision alone" |
| CO13 | `test/team-coordination.test.ts` | "the order is versioned: two edits from one reading can't both win, with or without an admission between them" |
| CO14 | `test/team-coordination.test.ts` | "pause has three scopes: one workstream, every run of this project as the page listed them, and everything" |
| CO15 | `test/team-coordination.test.ts` | "after a restart the authority, its acts and its bars are what they were, and a request made before it answers the same" |
| CO16 | `test/team-coordination.test.ts` | "many workstreams with separate leaders and budgets: the coordinator's reading is exact and its moves keep every total" |
| CO17 | `test/team-coordination.test.ts` | "a form opened before a withdrawal can't put the authority back, and a fresh one can" |
| CO18 | `test/team-coordination.test.ts` | "an act that is still being decided when the authority's time passes is undone whole, a named leader included" |
| CO19 | `test/team-coordination.test.ts` | "an authority that covers no workstream yet is still for one folder: what it creates and names later is refused elsewhere" |
| CO20 | `test/team-coordination.test.ts` | "a dependency is only ever an edge between two runs: inside one run it is that run's plan, which the coordinator approves no edit of" |
| CO21 | `test/team-coordination.test.ts` | "a run is started only for a leader whose session is open now, and its donor keeps its turns otherwise" |
| CO22 | `test/team-coordination.test.ts` | "who approved a workstream's plan is given no role for it afterwards, also when no run is open there" |
| CO23 | `test/team-coordination.test.ts` | "who has or had a role for a workstream can't approve its plan, also before any run of it was led" |
| CO24 | `test/team-coordination.test.ts` | "a past role for a workstream bars approving its plan for good: housekeeping removes the old designation, and not that fact" |
| CO25 | `test/team-coordination.test.ts` | "the owner's routes: only the desktop app writes an authority, a browser reads, withdraws and moves turns by version" |
| CO26 | `test/team-coordination.test.ts` | "revoking the coordinator's session, or its whole integration, while an authority stands ends the authority with the designation: nothing is decided afterwards and restoring access gives nothing back" |
| CA1 | `test/team-attention.test.ts` | "a leader asks the coordinator only where the owner wrote that power, for a workstream the authority covers" |
| CA2 | `test/team-attention.test.ts` | "without the power, without a standing authority, or without a coordinator, the leader is told to ask the owner and nothing is recorded" |
| CA3 | `test/team-attention.test.ts` | "a request is capped, idempotent by its id, and taken back only by the leader that leads now" |
| CA4 | `test/team-attention.test.ts` | "only the coordinator the standing authority names answers, an answer changes nothing by itself, and the leader reads it" |
| CA5 | `test/team-attention.test.ts` | "an answer cites only an act of the same authority about the request's own work, and is given also after the last act allowed" |
| CA6 | `test/team-attention.test.ts` | "a request lapses with the authority it was made under, and a later authority or coordinator begins with none" |
| CA7 | `test/team-attention.test.ts` | "a request lapses with its run, a new leader of the run reads and withdraws what the one before asked, and a restart keeps all of it" |
| CA8 | `test/team-attention.test.ts` | "an answer's id is one of the coordinator's own: never an act or an escalation as well, either way, also after a restart" |
| CA9 | `test/team-attention.test.ts` | "the act an answer cites is about the request's work by the values the act recorded, never by a likeness of text" |
| CA10 | `test/team-attention.test.ts` | "an answer stays its author's and readable: after the authority is withdrawn, and after another coordinator is appointed" |
| CA11 | `test/team-attention.test.ts` | "a request whose authority's time has passed is lapsed for everybody from then, also before the engine's pass records it" |
| CA12 | `test/coordinator-rollback.test.ts` | "what leaders asked the coordinator stays on record after a restoration and waits for nobody, also what a run started since asked" |
| CO27 | `test/team-coordination.test.ts` | "an ended coordinator's role is kept with the authority that names it: housekeeping and the board go on past retention, and a role no authority names is removed as before" |
| CW1 | `test/team-coordinator-wakes.test.ts` | "nothing wakes the coordinator until the owner says so for a run, whatever waits for it" |
| CW2 | `test/team-coordinator-wakes.test.ts` | "a leader's request wakes the coordinator once, on a turn of the run that asked, and the answer wakes that leader" |
| CW3 | `test/team-coordinator-wakes.test.ts` | "a plan an agent proposed wakes the coordinator only where its authority lets it approve that plan" |
| CW4 | `test/team-coordinator-wakes.test.ts` | "a run with its last two turns wakes the coordinator only while another run has turns to give" |
| CW5 | `test/team-coordinator-wakes.test.ts` | "a coordinator at work isn't sent a second prompt: its next answer names what came, and nobody pays for that" |
| CW6 | `test/team-coordinator-wakes.test.ts` | "what it never read in its turn is sent after it, and list_tasks tells it as well" |
| CW7 | `test/team-coordinator-wakes.test.ts` | "each run pays for its own: one that can't holds up nobody, and one read settles what waits in every run" |
| CW8 | `test/team-coordinator-wakes.test.ts` | "with no session left in any run, what was asked still goes as a coordinator's wake-up, on the run that asked" |
| CW9 | `test/team-coordinator-wakes.test.ts` | "the owner's number is the most a run pays for, and raising it lets what waited go" |
| CW10 | `test/team-coordinator-wakes.test.ts` | "a stop that passes lets the wake-up go afterwards, and one that doesn't drops what it was for" |
| CW11 | `test/team-coordinator-wakes.test.ts` | "the provider's billing setting decides for the coordinator as for anybody: until the owner allows it nothing leaves or is charged" |
| CW12 | `test/team-coordinator-wakes.test.ts` | "a coordinator whose access the owner takes away is told nothing, and no run pays" |
| CW13 | `test/team-coordinator-wakes.test.ts` | "storage refuses to charge a run for waking somebody who isn't its coordinator, or past what its owner allowed" |
| CW14 | `test/team-coordinator-wakes.test.ts` | "an ordinary message to the coordinator is charged to no run, and nobody in a run reaches it unasked" |
| CW15 | `test/team-coordinator-wakes.test.ts` | "one that definitely didn't arrive gives its turn and its place back, and one nobody can tell of keeps both" |
| CW16 | `test/team-coordinator-wakes.test.ts` | "a restart between the event and the send loses nothing and sends nothing twice" |
| CW17 | `test/team-coordinator-wakes.test.ts` | "progress, notes and finished tasks never wake the coordinator" |
| CW18 | `test/team-coordinator-wakes.test.ts` | "the owner's view counts wake-ups and their tokens, and says what it couldn't measure" |
| CW19 | `test/team-coordinator-wakes.test.ts` | "the coordinator's wake-up is a fixed text with its own id, and names the one tool it decides with" |
| CW20 | `test/team-coordinator-wakes.test.ts` | "between the decision and the handoff …: nothing is handed over, and the turn is given back (eleven tests, one for each thing taken away)" |
| CW21 | `test/ledger-upgrade-coordinator-wakes.test.ts` | "what a ledger held of wake-ups, deliveries and policies is there after the upgrade, with every rule it had" |
| CW22 | `test/ledger-upgrade-coordinator-wakes.test.ts` | "after the upgrade a cause is still one, the new reasons are taken and no others, and a binding says all of it or nothing" |
| CW23 | `test/team-autonomy-view.test.ts` | "waking the coordinator is off until the owner ticks it, for a workstream's run alone, within the engine's own limits" |
| CW24 | `test/team-coordinator-view.test.ts` | "what waking the coordinator came to is said with what couldn't be measured, never as nothing" |
| CW25 | `test/team-coordinator-wakes.test.ts` | "a turn whose log never says it ended is measured as soon as its client is seen idle" |
| CW26 | `test/team-coordinator-wakes.test.ts` | "a plan in a workstream the owner hid wakes nobody until it can be read" |
| CW27 | `test/team-coordinator-wakes.test.ts` | "a run that is short, with nobody to help it, is told of in the write in which …" (three tests: a limit is raised, a turn is given back, a run begins) and "a run the owner leaves its last two turns is told of while another has some" |
| CW28 | `test/team-coordinator-wakes.test.ts` | "what the coordinator's own move leaves a run with is no reason to wake it" |
| CW29 | `test/team-coordinator-wakes.test.ts` | "a run at the most turns a run may have doesn't pay for a decision that could give it none" |
| CW30 | `test/team-coordinator-wakes.test.ts` | "… isn't settled by … naming it: it is told when it can be decided" (ten tests: a plan of a hidden workstream, a plan of a paused run, a plan that names a session at work in another run, turns only a paused run could give, a request while everything is paused, each with both tools) |
| CW31 | `test/team-coordinator-wakes.test.ts` | "two turns in a row, neither with an end in the log, are measured apart" |
| CW32 | `test/team-coordinator-wakes.test.ts` | "a plan … can't be approved as it is written, so no turn is paid for it" (two tests: its worker leads another run, its worker would review its own task) |
| CO28 | `test/team-coordination.test.ts` | "a plan it may decide is shown with its tasks, and with no session one of them names" |
| CO29 | `test/team-coordination.test.ts` | "a reading stays short whatever the plans hold: one that doesn't fit is read by its id, whole" |
| CO30 | `test/team-coordination.test.ts` | "no plan is shown under an authority that doesn't stand, whenever it was proposed" |
| CO31 | `test/team-coordination.test.ts` | "a plan the owner rewrote is the owner's to decide: the coordinator neither reads nor approves it" |
| CO32 | `test/team-coordination.test.ts` | "a later plan that names who approved one for the workstream is known to conflict, by the owner's card and by the next coordinator" |
| CO33 | `test/team-coordination.test.ts` | "a coordinator is appointed with its authority as one decision: both are made, or neither" |
| CO34 | `test/team-coordination.test.ts` | "nobody is appointed with an authority where Team is off, or where the project runs one run at a time" |
| CV1 | `test/team-coordinator-view.test.ts` | "the form's limits and powers are the engine's" |
| CV2 | `test/team-coordinator-view.test.ts` | "what the form sends is what the engine takes, and the view it answers reads back as the form" |
| CV3 | `test/team-coordinator-view.test.ts` | "a form that can't be saved says what is missing, and sends nothing" |
| CV4 | `test/team-coordinator-view.test.ts` | "every reason an authority allows nothing has words of its own" |
| CV5 | `test/team-coordinator-view.test.ts` | "each act the engine records is said in a sentence, with the names the page has" |
| CV6 | `test/team-coordinator-view.test.ts` | "a request for turns says what accepting it would change now, and offers nothing that can't be done" |
| CV7 | `test/team-coordinator-view.test.ts` | "a move of turns is offered only within what the giving run can spare, as the engine counts it" |
| CV8 | `test/team-coordinator-view.test.ts` | "a limit typed over one version of the project's turns is dropped when another run's limit changes, never sent with the newer version" |
| CV9 | `test/team-coordinator-view.test.ts` | "what a leader asked the coordinator is said by its kind, its workstream and how it stands, whatever its state" |
| CV10 | `test/team-coordinator-view.test.ts` | "the window that appoints a coordinator sends it with its authority as one change, or without one as a role that allows nothing" |
| CV11 | `test/team-coordinator-view.test.ts` | "a form for an authority stays the coordinator's it was opened for: for another one it says so, and the engine refuses it" |
| WK1 | `test/team-wakes.test.ts` | "with no order, three waiting workstreams take the one slot in turn as they always did" |
| WK2 | `test/team-wakes.test.ts` | "an order decides who goes first in a rotation, and every waiting workstream still gets its slot in each" |
| WK3 | `test/team-wakes.test.ts` | "an order changed at a rotation's end can give one workstream two slots in a row, and never two in one rotation" |
| WK4 | `test/team-wakes.test.ts` | "an order changed in the middle of a rotation only reorders the workstreams that weren't served in it" |
| WK5 | `test/team-wakes.test.ts` | "editing the order after every admission to favor the workstream just served gives it nothing extra" |
| WK6 | `test/team-wakes.test.ts` | "two edits with no admission between them begin no rotation, and the last one orders what is left" |
| WK7 | `test/team-wakes.test.ts` | "a first choice that is held keeps its place while the others go on in turn, and is served when the hold ends" |
| WK8 | `test/team-wakes.test.ts` | "an order exchanges places only among the workstreams it names, and every workstream keeps its one slot in each round" |
| WK9 | `test/team-wakes.test.ts` | "an order narrowed to one workstream and widened again ends no rotation early: each workstream still gets one slot in three" |
| WK10 | `test/team-wakes.test.ts` | "a run's pause and Pause all hold wake-ups, and they go after the owner resumes" |
| WK11 | `test/team-wakes.test.ts` | "one run's pause, limit, grouping or refusals never hold another run's wake-up to the same session" |
| WK12 | `test/team-wakes.test.ts` | "workstream wakes share one slot across continuously eligible runs, even with older work in the first" |
| RP1 | `test/team-report.test.ts` | "the report lists what waits for the owner: a paused run, a run with its turns used, a task marked or listed" |
| RP2 | `test/team-report.test.ts` | "a goal the project's coordinator wrote is told as the coordinator's words, in the fields and in the text, and never as the owner's" |
| RP3 | `test/team-report.test.ts` | "the report says where runs that haven't ended touch: a task that waits for another run's, a session with a part in both" |
| RP4 | `test/team-report.test.ts` | "a wait on a task of a run that goes no further by itself is said as that: paused, ended, or out of turns" |
| RP5 | `test/team-report.test.ts` | "a coordinator's answer names nobody who does or reviews a task: not in what an act recorded, not in a worker's note" |
| RP6 | `test/team-report.test.ts` | "a reader is named no session it may not be told of, and work that is open names who has it now" |
| RP7 | `test/team-report.test.ts` | "a task moved to another project is only said to be moved, and an agent is shown no run of a hidden workstream" |
| AD1 | `test/team-address.test.ts` | "each view has a recipient of its own: the leader for the team, the session for a session, one of an agent's sessions for a group" |
| AD2 | `test/team-address.test.ts` | "where workstreams run on their own, all workstreams writes to the coordinator, and to nobody until the owner picks where there is none" |
| AD3 | `test/team-address.test.ts` | "a draft is for whoever it was begun for: when another session leads, nothing is sent until the owner picks the recipient again" |
| AD4 | `test/team-address.test.ts` | "a session whose roles changed, or that closed, is no longer the recipient the owner chose: the draft stays and nothing is sent" |
| AD5 | `test/team-address.test.ts` | "a press sends to the session it began for, as it was then, and a message is sent again only to the same session as it still is" |
| AD6 | `test/team-address.test.ts` | "each view keeps a draft of its own, and two sessions of one name are told apart where the owner picks" |
| AD7 | `test/team-address.test.ts` | "on data that isn't current nothing is sent, whoever it is for, and the owner is not asked to pick again for that" |
| RR1 | `test/team-reply-recipient.test.ts` | "the page is told each session of the project once, with its roles, and a message with a session's stamp reaches that session and no other" |
| RR3 | `test/team-reply-recipient.test.ts` | "a role given or taken since the page listed the session changes its stamp: the message is refused until the owner confirms the recipient again" |
| RR4 | `test/team-reply-recipient.test.ts` | "a session that closed, lost its access or left the project is no recipient: nothing is sent, and nobody else gets the message" |
| RR5 | `test/team-reply-recipient.test.ts` | "a message that waits for its session's turn is looked at again when its turn comes, and one whose recipient changed meanwhile reaches nobody" |
| RR6 | `test/team-reply-recipient.test.ts` | "a stamp is for one generation of a session: its channel, its project's folder, where it is placed and the run it takes part in" |
| RR7 | `test/team-reply-recipient.test.ts` | "two sessions of one agent with the same name are two recipients: each stamp delivers to its own session only" |
| RR8 | `test/team-reply-recipient.test.ts` | "a message is only a message: sent to a leader, to a worker or to anybody, it starts no run, approves no plan, changes no leader and gives nobody a role or an allowance" |
| RR9 | `test/team-reply-recipient.test.ts` | "while a project's folder can't be verified nobody in it is written to: no stamp is given, and none is matched, on arrival or when a message's turn comes" |
| RR10 | `test/team-reply-recipient.test.ts` | "what a listing says is as old as the asking for it: one that took over a minute doesn't stand in for a session that can't be read at once" |
| RB1 | `test/team-reply-busy.test.ts` | "a session the engine holds says at once whether it is open, by what its eligibility reads" |
| RB2 | `test/team-reply-busy.test.ts` | "a message to a session as itself, queued behind a turn that runs longer than a minute, is delivered to it: nothing about the session changed" (one of three, named by how long the turn runs) |
| RB3 | `test/team-reply-busy.test.ts` | "a message queued behind a long turn is still refused when its session is no longer open when its turn comes" |
| TP1 | `test/team-place.test.ts` | "a session in no workstream is shown as itself whatever workstream was open: one view, one draft, and it is who the composer writes to" |
| TP2 | `test/team-place.test.ts` | "from all workstreams, a session or an agent's row in no workstream has its own conversation, and its suggestion goes by that" |
| TP3 | `test/team-place.test.ts` | "a session or an agent's row that is no longer listed keeps its view while it holds words: they stay in sight, and go to nobody else" |
| TP4 | `test/team-place.test.ts` | "in an agent's row a session the owner picked stays the recipient, also when it was the one suggested" |
| TP5 | `test/team-place.test.ts` | "a draft begun while nobody could be written to is nobody's until the owner picks, also once a recipient is there" |
| TP6 | `test/team-place.test.ts` | "editing a failed message written to a session as itself never touches the draft the owner looks at: its words go to that session's own view" |
| TP7 | `test/team-place.test.ts` | "editing a failed message to a leader puts it where its leader is written to, held to that leader as it was: never onto a draft for somebody else" |
| TP8 | `test/team-place.test.ts` | "starting a run from the draft leaves nothing that would hold the empty field, and a session the owner chose stays" |
| RT1 | `test/team-retry-pin.test.ts` | "a failed message to the leader keeps the run and the designation it was written with, through a reload, and is sent again only while both stand" |
| RT2 | `test/team-retry-pin.test.ts` | "a message sent again keeps what it was written with, and a session written to as itself or a workstream's leader is recorded whole too" |
| RT3 | `test/team-retry-pin.test.ts` | "what is said of a message names who it waits for and where it went: a session written to as itself is no leader, and its conversation no workstream's" |
| RL1 | `test/team-reply-leading.test.ts` | "in an open run a message for its leader is delivered, and one for the session that led before is refused and reaches nobody" |
| RL2 | `test/team-reply-leading.test.ts` | "a leader that was replaced and appointed again in the same run is not who a message written before was for" |
| RL3 | `test/team-reply-leading.test.ts` | "a message for the leader that waits for its turn is for the session as it was: one that left the project's folder, closed, or is on a channel registered anew gets nothing" |
| RL10 | `test/team-reply-leading.test.ts` | "an engine that can't read who a session is sends nothing for a leader on the ledger's word alone" |
| RL11 | `test/team-reply-leading.test.ts` | "a message for a leader is held to its session as it was when the message arrived, also while the engine waits for a slow listing: a channel registered anew or another folder in that wait gets nothing" |
| RL4 | `test/team-reply-leading.test.ts` | "after a run ended its leader is written to as the project's, and a message written in the ended run is refused" |
| RL5 | `test/team-reply-leading.test.ts` | "a run led for one workstream: the owner's messages go to that workstream's leader, and the project's own isn't written to as the run's" |
| RL7 | `test/team-reply-leading.test.ts` | "without the field the route does what it always did: any session that takes replies is written to, whoever leads" |
| RL9 | `test/team-reply-leading.test.ts` | "the desktop owner's confirmation is asked exactly as before, and the room's condition is no part of what it counts" |
| RC1 | `test/team-receipt.test.ts` | "a receipt says how many sessions a message reached: one or none, and never another" |
| RC2 | `test/team-receipt.test.ts` | "a receipt says as what the session was written to, and carries the engine's delivery id or none" |
| RC3 | `test/team-receipt.test.ts` | "each view lists what was sent from it, and two sessions of one name are never mixed" |
| RC4 | `test/team-receipt.test.ts` | "a workstream lists the coordinator's acts that name it or its run, and a session those that name it" |
| RC5 | `test/team-receipt.test.ts` | "activity is one list, the newest first, of what the owner sent and what was done without them" |
| NV1 | `test/team-nav.test.ts` | "every workstream is listed with its sessions under it by agent, and the sessions of no workstream come after, each once" |
| NV2 | `test/team-nav.test.ts` | "a search keeps what every word is found in: a workstream by its name with all its sessions, a session by its name, agent, part or id" |
| NV3 | `test/team-nav.test.ts` | "workstreams begin open in a small project and folded in a large one; what is selected is open, the owner's press wins, and a search opens all it found in" |
| RM1 | `test/team-room.test.ts` | "the left column: every workstream with its progress and what needs the owner, and each session once under its primary workstream" |
| RM2 | `test/team-room.test.ts` | "the left column's adapter takes a plain input from whoever knows where the sessions are, and decides no place itself" |
| RM3 | `test/team-room.test.ts` | "the feed: one conversation, with the owner's words, the leader's, each session's updates and Agent Connector's own lines in their order" |
| RM4 | `test/team-room.test.ts` | "workstreams exclude project messages, sessions show their activity and search narrows the result" |
| RM5 | `test/team-room.test.ts` | "a sent message's record: each step the engine reports, kept for the project, followed only while it can still change" |
| RM6 | `test/team-room.test.ts` | "the composer writes to whoever leads now, and says why it can't and what to do about it" |
| RM8 | `test/team-room.test.ts` | "a message written here is the owner's in the feed: on its way before the conversation has it, then that line, and never twice" |
| SR1 | `test/team-scoped-room.test.ts` | "All is never an address. Each workstream has its own immutable run, leader, plan, goal, feed and budget" |
| SR2 | `test/team-scoped-room.test.ts` | "a workstream's goal that the coordinator wrote is the coordinator's in the conversation, by the run's own record" |
| SR3 | `test/team-scoped-room.test.ts` | "each workstream counts every run member and only the approved revision, even from All" |
| SR4 | `test/team-scoped-room.test.ts` | "scope and epoch changes invalidate held presses and persisted retries even when the session is unchanged" |
| SR5 | `test/team-scoped-room.test.ts` | "a missing or stale scoped leader never falls back to the project leader or a different run" |
| PR1 | `test/team-page-render.test.ts` | "All workstreams names each set-aside task and its state even when no room is selected" |
| PR15 | `test/team-page-render.test.ts` | "All workstreams is one list: a row a workstream, named by it, with what stops it in view under the row" |
| PR16 | `test/team-page-render.test.ts` | "the left column: a workstream is one line, a session under its agent isn't named by the agent again, and the coordinator is called that" |
| PR2 | `test/team-page-render.test.ts` | "Pause all shows on every view while it is on, with the way to lift it, and nothing is drawn while it is off" |
| PR3 | `test/team-page-render.test.ts` | "the conversation says who said each thing, marks where the leader changed, and opens an update's short text to the original" |
| PR4 | `test/team-page-render.test.ts` | "the run's status shows the turns used of its limit, its pause and stop, and each turn that didn't finish" |
| PR5 | `test/team-page-render.test.ts` | "the leader's section says who leads, whether it is ready, and whether it assigns directly or proposes" |
| PR6 | `test/team-page-render.test.ts` | "the whole room: who is in the team, the one conversation with its composer, and the overview with what needs the owner, progress and the run, in each state" |
| PR7 | `test/team-page-render.test.ts` | "a run's goal that the project's coordinator wrote is drawn as that session's, and never as the owner's message" |
| PR9 | `test/team-page-render.test.ts` | "on data that isn't current the composer keeps what is typed and sends nothing, and a message isn't offered to be sent again" |
| PR10 | `test/team-page-render.test.ts` | "a long name shared by two sessions is drawn with what tells them apart outside the part that is cut, and with the whole name to hover" |
| PR11 | `test/team-page-render.test.ts` | "a message that may have arrived says so, is never called not sent, and can be taken out of the feed once the owner saw that it arrived" |
| PR12 | `test/team-page-render.test.ts` | "a project of hundreds of sessions is drawn as a column of workstreams: sessions are drawn where the owner is, and nowhere else" |
| PR13 | `test/team-page-render.test.ts` | "the plan card shows the whole plan before it is approved: where it goes, and each task with its objective, criteria, order, sessions and mark" |
| PR14 | `test/team-page-render.test.ts` | "a task's rubric shows, for each criterion, what its worker says of it and what its reviewer found" |
| LU1 | `test/ledger-upgrade-51.test.ts` | "schema 51 is Team's, and every version from 50 on is there once, with none left out" |
| LU2 | `test/ledger-upgrade-51.test.ts` | "the upgrade that adds the coordinator keeps who had a role for a workstream, from the designations the ledger holds then" |
| LU3 | `test/ledger-upgrade-51.test.ts` | "a ledger with Team's parts is refused by an Agent Connector that knows only 50, and is left as it is" |
| WR1 | `test/working-roles.test.ts` | "revoking the session or its integration ends the designation in the revocation's own statement, with its event; restoring revives nothing" |
| PL1 | `test/team-plans.test.ts` | "independent workstreams keep three goals, leaders, plan histories, reservations and budgets through a handover and stale actions" |
| PL2 | `test/team-plans.test.ts` | "a leader of one workstream plans for that workstream only, creates none, and its tasks are delegated there" |
| PL3 | `test/team-plans.test.ts` | "approval creates exactly the tasks the owner was shown, with their dependencies, in the new workstream, as the run's tasks" |
| PL4 | `test/team-plans.test.ts` | "a no-run recipient cannot redirect owner replies through a different run or reuse stale absence" |
| PL5 | `test/team-plans.test.ts` | "the workbench routes: the owner reads a run's plans with the card, and approves, edits and declines by plan and revision" |
| TC1 | `test/team/coordinator.test.ts` | "Team coordinator: one session reads across the project's runs, and its role lets it do nothing in any of them" |
| TC2 | `test/team-conversation.test.ts` | "one line under a message says how it stands, and only what went into the session is called delivered" |
| TA1 | `test/team-activity.test.ts` | "a message behind an earlier turn stays queued beside what the leader was doing already, and arrives once, with no task made" |
| TR1 | `test/team-runs.test.ts` | "pausing a run holds deliveries to its project only; Pause all holds them in every project; neither touches the owner's own messages" |
| TR2 | `test/team-runs.test.ts` | "a restart while paused: the run's pause and Pause all are both still on, and lift as before" |
| TR3 | `test/team-runs.test.ts` | "workstream delivery counts once, keeps three budgets independent, and never uses the sender's budget" |
| TT1 | `test/team-thread.test.ts` | "a press can't cross threads, and a failed send is retried in its original thread" |
| TT2 | `test/team-thread.test.ts` | "project and thread read positions advance independently across windows" |
| TV1 | `test/team-view.test.ts` | "two sessions that read the same are told apart by the start of their ids, and no other is" |
| TV2 | `test/team-view.test.ts` | "Needs you lists plans, permissions, blockers, changed tasks, disagreements, confirmations and uncertain wake-ups" |
| TV3 | `test/team-view.test.ts` | "workstreams show progress and how many items need the owner" |
| AV1 | `test/team-autonomy-view.test.ts` | "what was done is listed newest first, in Agent Connector's own words, and a reader is named no session it isn't told of" |
| R2 | `test/team-room-round2.test.ts` | "B3: a press on a session in the leader's menu chooses it only for the run and the leader it began with" |
| R5 | `test/team-room-round5.test.ts` | "B3, the review's steps: two windows over one record, and one's delivery update leaves the other's unsent message where it is" |

Other tests in the same files hold neighbouring rules. `test/known-projects.test.ts` holds that every new table's project column is accounted for, and `test/team-skills.test.ts` that the coordinator's default advice is advice and no permission.
