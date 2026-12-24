# ADR 0007 · Team: a coordination loop the owner starts with one goal

**Proposed, 23 December 2026. Nothing here is accepted until the owner says so, and nothing is merged.** The owner directed on 23 December 2026 that this be built switched off, on its own branches, for the owner to try. It changes five of the owner's decisions of 12 December 2026 in [Shared Working State, increment 3](../working-state-teams.md), and only for a project whose owner turned Team on. [What is built so far](../team.md).

## Decision

One per-project setting, `team`, with the values `off`, `ask` and `auto`. It is `off` unless the owner changes it.

- **Off.** Every rule of 12 December holds exactly as written. No Team table is written for the project, no Team tool does anything, and the engine starts no turn.
- **Ask.** The owner can start a **run**: one goal for the project. The project's leader proposes a **plan** for it. When the owner approves that plan, the engine creates its tasks, offers each to the session the plan names, wakes the sessions that have work, and completes a task when an independent review passes it. Every plan needs the owner's approval.
- **Auto** is reserved for a plan that starts without approval. It is not built: the engine stores the word and refuses to set it.

The owner gives one goal and one approval. After that the owner is asked only for what the rules below send to the owner.

## What changes, and only inside a run

A rule below applies to a task only when all of these hold, each read inside the transaction that decides:

1. the project's `team` setting is not `off`;
2. the task is one of a run's tasks: it was created by the plan the owner approved for that run, in the task's own project;
3. the task is at the revision the owner approved. The run records that revision when the plan's approval creates the task. A later edit of the task, by anyone, stops everything the engine does for it by itself (no offer is made, no proposal completes by the rule, no wake-up is sent for it) until the owner approves the task as it now stands, which is one action on the page and records the new revision. The edit does not lift the restrictions: the task stays reserved as before, so nothing can be claimed or offered in the gap that the approval would then have to undo. Completing a task inside the run is not such an edit: the completing transaction records the revision it produces, and a done task stays one of the run's tasks;
4. that run has not ended.

Any other task, in any project, is decided by the rules of 12 December, whoever offered or claimed it. So are a run's tasks once the run ends or the setting returns to `off`.

Two kinds of rule follow. **Restrictions** (a task reserved for its named worker, a proposal reserved for its named reviewer) hold while conditions 1, 2 and 4 do, whatever the task's revision. **What the engine does by itself** (offers, completion by the rule, wake-ups) needs condition 3 as well.

| 12 December | With Team on, inside a run | Changes |
|---|---|---|
| Nothing in the task system starts a turn | The engine may send a wake-up, which can start a turn, up to the run's turn limit | Principle 5; "No dispatch", §5 |
| Only the owner creates tasks | A leader proposes a plan, and the owner's approval of it creates the tasks | Rule 1 of increment 2; "A leader proposing new tasks", left for later |
| An offer never approves a claim | An offer made for an approved plan's task does, for the session it names | D4b |
| Only the owner's confirmation completes a task | A counting, approving review does, when every condition below holds | D6 |
| Nobody but the owner sees another session's notes and blockers | The run's leader sees them for the run's tasks its designation covers | §5, "No other session sees another's blocker"; rule 14 still frames them as data |

Everything else in the two increments is unchanged, including for these tasks: one holder per task; a holder, its owners and its subordinates can't review it; a designation is one session's and never transfers; refusals reveal nothing; reports and findings are what an agent says, never instructions; guidelines decide nothing.

**Completing a task never merges, deploys, publishes or releases anything.** Agent Connector controls none of those. A repository's own rules should.

## The records

| Record | Holds | Written from |
|---|---|---|
| Run | Project, leader, goal, state, turn limit, turns used | M2 |
| Run task | Run, task, the task's revision the owner approved, the sessions named for it, its review cutoff, and why it needs the owner, if it does | M2 (the table), M4 (its rows) |
| Plan | Run, revision, state, workstream, proposed tasks, and after approval the tasks created | M4 |
| Wake-up | Run, recipient, reason, state, message id | M6 |
| Turn record | Session, start, end, how it ended, every task claim the session held during it, branch, commit | M1 |

Their shapes are in `src/api-types.ts` (`TeamRun`, `TeamRunTask`, `TeamPlan`, `PlanProposal`, `TeamWake`, `TurnRecord`). Each milestone adds its own table with the next free migration number, and the storage rules increment 2 uses: an id is never reused, a final state never changes, and what a cause ends ends in that cause's statement.

Turn records are not a Team rule. They describe turns whatever the setting, hold no prompt or reply text, and expire with file-change records after 30 days. Records of either kind that overlap a claim on an unfinished task of a run, or an offer of it, are kept until the task is finished, and if any were removed the owner decides.

## Runs, the turn limit and pausing

- **The owner starts a run** for one project, with a goal in the owner's words, a turn limit (30 by default) and the one designation that leads it. It needs `team` not `off`, agent claims not Off, and that designation live in the project and granting `propose`: a leader appointed before Team existed can't propose a plan, so it can't lead a run until the owner appoints it again. The same holds when the owner names another designation to lead. A project has at most one run that hasn't ended, enforced by a unique index.
- **A run ends** when every one of its tasks is done, when the owner stops it, or when `team` or agent claims is turned off, in that setting's own transaction. Ended is final.
- **One designation leads a run, and the run records its id.** A project can have a leader for the whole project and others for single workstreams. The run belongs to the scope of the designation the owner named, and no other leader has any part in it.
  - When the owner replaces that designation with another in the same project and scope, the run's leader becomes the new designation in that transaction, only if it grants `propose`; otherwise the run has no leader.
  - When it ends any other way, the run has no leader until the owner names a live designation of the same project and scope. Until then nothing is sent to a leader, and nobody has the leader's view.
  - Every use of the leader's authority names the run's recorded designation and checks it live, the caller's own, and covering the task, as every designated write does today.
- **A turn is reserved before a delivery, in the transaction that allows it.** This covers every delivery an agent or the engine starts to a session placed in a project with a running run. The owner's own messages are never counted or held. A reservation is given back only when the delivery was definitely refused; an uncertain delivery keeps it.
- **At the limit,** such deliveries are refused for now and wake-ups wait. The run doesn't end: the owner raises the limit or stops it.
- **Pause all** (the whole app) and **pause** (one run) both survive a restart. While either is on, deliveries started by agents or the engine are refused for now, in every project for Pause all. The owner's own messages work. No running turn is killed, and what a running turn records still counts. Stop stays where the agent supports it. With nothing paused and no run, no delivery is decided differently than today.
- **Before any wake-up** the engine also holds it while too many sessions are working (4 by default) or free memory is low (2 GB by default).

## Plans

- **`propose_plan`** needs a live designation that grants `propose`, at routing trust or higher, and a run that hasn't ended in the caller's own project. A leader at routing trust can propose and can't offer: `offer` still needs corroborated identity.
- **Only the run's leader designation proposes its plan.** The plan's tasks are created in that designation's scope. A leader for one workstream can name only that workstream, and can't create one.
- **A plan** (`plan/1`) names one workstream, existing or new, and 1 to 20 tasks. Each task has an objective, 1 to 20 acceptance criteria, dependencies on other tasks of the same plan with no loop, and optionally the session to do it, the session to review it, and a mark that its completion needs the owner.
- **The tool answers only that the plan was received.** It says nothing about names, sessions or conflicts: those are shown to the owner on the plan's card.
- **What the leader can read to plan:** this project's workstream names with a one-line purpose, except those the owner marked Hide from agents. Never another project's.
- **One card.** The owner approves, edits or declines. An edit is a new revision written by the owner. Approval names one revision and is one transaction: it creates the workstream if new, every task and every dependency, or nothing. A second approval, an approval of an earlier revision, and an approval of a stale plan each change nothing.
- **A leader's proposal lasts as long as its designation leads the run.** When the run's leader changes or its designation ends, a plan that designation proposed and the owner hasn't decided becomes `stale` in that transaction. The run then needs a plan again, and the request is a cause for the new leader in the same transaction. A revision the owner wrote is the owner's and doesn't go stale.
- **Approving designates nobody.** A reviewer the plan names still needs the owner's Reviewer designation. The card says, before approval, which named sessions can't act yet and whether a named reviewer's verdict would count under the project's settings.
- The initiative code (A1 to A5) is not used or extended.

## Assignment and completion

- **A task that names a session is reserved for it.** From the transaction that creates the task, no other session can claim it, under Allow or otherwise, whether or not an offer exists yet. Nor can it be offered by any other path: the only offer a reserved task can have is the one the engine makes for the plan. An ordinary offer of a reserved task is refused where it is made (a leader's `assign_task`, the owner's own offer) and where a held one is let through, to the named session as much as to any other. To give the task to someone else, the owner first names that session for it or releases it, which is the same one action.
  - **Naming another worker, or releasing the task, ends what the earlier name left, in that transaction:** every pending or held offer of the task ends, whatever made it and whoever it names, with the owner as the cause, and the earlier session's place in the queue for room and any waiting cause for it go with it. A live claim is not ended by this: the owner ends a claim by the claim's own action first, and until then the name can't change. After the change, the newly named session is offered the task by the rule below, as if the plan had named it; a released task is open to claims under the project's ordinary rules. The reservation has no time limit and outlasts the named session's own claim: if that claim ends without completing the task, the task is still reserved, so nobody else can take it while the owner decides. It ends only when the task is done, when the owner releases the task, or when the task leaves the Team rules.
- **Offers.** The offer is the part with a time limit, so it is made when the session can act on it: in the first transaction in which the task is Ready, still at its approved revision, and the named session has room for it. A session has room while its live claims and its pending plan offers together are below its claim limit, so a pending offer holds a place as a claim does, and a worker with a limit of one is offered one task at a time. Tasks waiting for room are offered in the plan's order. That transaction is the plan's approval, the completion of the task's last unfinished dependency, or the end of another of that session's claims or offers. It is recorded as made for the plan, passes the checks the owner's own offer passes, and has its full acceptance time from that moment.
- **The engine offers a task once.** An offer that is declined, expires or ends is not made again by the engine. Nor is a task whose claim ended any way but completion (lapsed, released, ended by the owner or a policy) offered again. In each case the task stays reserved, is listed for the owner, who offers it again or releases it, and is a cause for the leader. If the offer can't be made at all (the named session isn't listed, or its access is revoked), the task is held for the owner in that same transaction.
- **Nothing waits unseen.** At each housekeeping pass, a run's Ready task (open, with every dependency done) that has no live claim, no pending offer, no place in a named session's queue for room, and no entry already listed for the owner is listed for the owner as stalled, with the last thing that happened to it, and is a cause for the leader. This catches what no rule above names. The engine does nothing else about it.
- **Accepting.** `claim_task` naming such an offer creates the claim at once, with no card, under Ask as well as Allow and at any identity trust, for the offered session only. The claim records `plan-offer` as its authorization, and stands as an owner-approved claim does, after the run ends too. Agent claims Off still refuses it.
  - **What this trusts.** The owner's approval of a plan that names the session stands in place of that session's card. For a session at routing trust the engine cross-checks the session id its client asserts and can't prove which thread of that client called. So another thread of the same client could accept in its name, which a card would not have stopped either. The plan's card says which named sessions are at routing trust before the owner approves.
- **A proposal on a task that names a reviewer is reserved for that reviewer.** While the Team rules apply to the task, only the named session can take its proposals for review with `review_task`. Any other session is answered as it is today for a proposal it may not review, and learns nothing more. The owner can name another reviewer for the task, or none, on the page.
  - **Changing the reviewer starts the review over, in that transaction.** This holds whether the owner names another session or clears the name. The run's task records the change as its review cutoff. The cutoff is a place in the ledger's ordered sequence of working-state events, not a time: the change writes an event, and the cutoff is that event's number. So a clock that moves backward, or two decisions in one millisecond, can't put an earlier verdict after it. It only ever moves forward.
    - An active review of the task by any session other than a newly named one ends, as a review the owner ends does today.
    - No verdict recorded before the cutoff, by that sequence, satisfies completion by the rule, whoever gave it and whatever the task names later. Condition 5 below reads only verdicts recorded after the cutoff. Earlier verdicts stay in the history and the owner sees them.
    - A proposal's limit on verdicts counts only verdicts recorded after the cutoff, so a reviewer named after an earlier one used the limit can still review.
    - If the proposal is still pending, it is ready for review by a newly named reviewer, which is a cause for it.
  - **A named reviewer that can't take the review is not woken for it.** Whether it can is the answer of the checks `review_task` itself makes: its access, a live designation that reaches the task's part of the project, and separation from every holder. The task is listed for the owner with the reason and what settles it. Once the reviewer can review, the cause stands.
- A task that names no reviewer is reviewed as today, by any session whose designation allows it, and the engine wakes nobody for it.
- **Completing.** The engine confirms a pending proposal when all of these hold in one transaction:
  1. the four conditions above;
  2. the proposal is pending, its claim live, and the proposal made for the task's approved revision;
  3. every dependency is done;
  4. the proposal carries a completion report that marks every criterion `met`, each with its evidence. A criterion reported `not-applicable` is for the owner to judge: the rule completes nothing, and the owner confirms or declines as today;
  5. every check the owner's own confirmation makes under `owner-after-review` holds now: among the verdicts that count under the project's trust setting and were recorded after the task's review cutoff, and for a task that names a reviewer only those by that reviewer, the latest is `approved`; that reviewer's session and integration are not revoked; and that reviewer is still separate from every holder under the project's separation setting;
  6. the task is not marked as needing the owner;
  7. the change assessment for the task is complete and found nothing that needs the owner (below).

  Every condition is read again in the transaction that completes, whenever that is: a reviewer revoked while an assessment was awaited completes nothing. The history names the project's rule as the decider, never the owner.
- **When it is tried.** At an `approved` verdict, which completes nothing by itself while the turn history isn't current. Again when a change assessment the claim waited for arrives or a log read makes the history current, when a task it depends on becomes done, and when the owner clears its mark. And for every pending proposal of a run's task at each housekeeping pass, so a proposal whose conditions come to hold later, by any path, doesn't wait for an event nobody sends.
- **Needing the owner is a stored mark on a run's task,** with its reasons. Only the owner clears it. While it is set, no review completes the task: the owner confirms or declines, as under `owner-after-review`. It is set:
  - by the plan, for a task its leader or the owner marked. A leader can set it and can't clear it;
  - when a turn of any session it covers, past or present (the change assessment, below), changed a file that concerns migrations, billing, authorization or a release, or deleted a file;
  - when the changes of such a turn can't be assessed;
  - when two counting verdicts in a row on one claim each request changes, with no counting approval between them, whether they are on one proposal or on two. "Counting" is under the project's trust setting. The mark is written in the second such verdict's transaction, so a later approval, of that proposal or a new one, by any reviewer, completes nothing.
- **Only a counting verdict has a Team consequence.** A verdict that doesn't count under the project's trust setting is advisory, as today: the worker reads it in its own view. It completes nothing, marks nothing, wakes nobody and stops nothing. So a reviewer at routing trust can't halt a run, or spend its turns, in a project that hasn't chosen to count such reviews.
  - If the reviewer a plan names is such a reviewer, the plan's card says so before approval. It is woken for each proposal, as any named reviewer is. Its verdict completes nothing. The task is listed for the owner with what the owner can do under the project's settings: confirm it, where the project's completion setting lets the owner confirm without a counting review, or else name a reviewer whose verdict counts.
- **The change assessment.** It covers every claim there has been on the task since the plan created it, not only the live one, and every offer of it to a session, taken or not: for each, every turn of that session that overlaps the time from the offer (or from the claim, where there was no offer) until the offer or the claim ended, up to the moment of deciding. So a holder that changed something and released the task is assessed as the current holder is, a session that was offered the task, changed something and never took it is assessed too, and a change made after the proposal counts. A turn in which a session had to do with several tasks is assessed for each of them. It is complete when each of those turns has ended, has its measured file-change record and was compared with a look at its folder from before it (next), and the turn history is current. It doesn't cover turns of the reviewer or the leader; `docs/team.md` says so.
  - **A look from before the turn.** A turn is measured from the moment the engine notices it, up to two seconds after it began. So where Team is on, the engine also looks at a session's folder right before anything is handed over to that session (a wake-up, an agent's message, the owner's), when a turn there is noticed and when it ends. What differs between the latest look finished before the turn's own start mark and the look at its end is assessed like the turn's own changes, whoever made it, because nobody can tell that afterwards. With no such look the turn is `unassessed`. A missing look is never taken for an unchanged folder. A look that takes longer than a message can wait (5 seconds) stops no message.
  - **Files the snapshots leave out.** A snapshot takes in no secrets and nothing the project ignores. So each look also lists every file outside the snapshot whose path always needs the owner, with its size and the time it was modified, and any difference counts as a sensitive change. No content is read or stored, and no hash of any. Dependency folders, build output, caches and `.git` aren't looked through. A folder that can't be looked through in full gives no look.
  - **Current means read as part of this attempt.** The engine learns of turns by reading each agent's log, so a turn can exist that it hasn't seen yet. Every attempt to complete by the rule, the first and each later one, begins by reading the log of each session the assessment covers to its end, and completes only if each of those reads was made after the attempt began, reached the end, and left no turn open and none unmeasured. A reading made for an earlier attempt, or before an assessment arrived, never counts. So a task is never completed in the approving verdict's own transaction: it completes in an attempt that has just read the logs.
  - **The last check is one uninterrupted step.** Reading several logs takes time, and a session can write to a log already read. So the attempt ends with one step that nothing else can run inside: it looks at every covered log again, and if any has grown or changed since it was read, the attempt is abandoned and a new one starts; otherwise the completing transaction runs and commits in that same step. The moment of completion is that step.
  - **What this can't see, and what happens then.** The engine reads logs; it doesn't stop agents. A session can still write in the instant after the step's last look. Such a turn is later than the completion and isn't part of the task. But if the engine afterwards records any turn of a covered session that began before the completion and wasn't assessed, the task stays done, is listed for the owner as completed with an unreviewed change, with the files, and is a cause for the leader. Nothing is undone by the engine. If a log can't be read to its end, the proposal waits, and after the time a review may stay open it is marked as needing the owner (`unassessed`). While a turn is open or its record isn't written yet, the proposal waits: an approving verdict is recorded and completes nothing until the record arrives. The task is marked as needing the owner when a turn's changes weren't or can't be measured fully (no baseline, a late baseline, an engine that wasn't running, changes in a shared folder that aren't attributed to it), and when any claim it covers, ended or live, has no recorded turn in the time it was held, as for an agent whose log marks no turns. That holds whether or not that holder ever proposed completion: a holder that released the task without a word is assessed, or the owner decides.
- **Changes requested,** by a counting verdict, leaves the claim with the same worker, who is woken. After the second in a row the engine sends nothing more for that task.
- **A routing-level reviewer's verdict counts only where the owner opted the project in** (D8b, unchanged).

## The leader's view

A new action, `oversee`, needs corroborated identity. It is used only under the designation that leads a run, while that run hasn't ended and Team is on. For each of the run's tasks that designation covers, its session sees: who holds it, the latest report, a blocker's reason, the completion report and how the holder's last turn ended. It also sees any loop of sessions waiting on each other among those tasks, as the owner does for the whole board.

- **The run's tasks, and no others.** A task the leader offered outside a run, a task of another workstream's leader, and a task outside the designation's scope show it nothing more than today.
- Coverage is the existing check of a designation against a task's effective scope, read at each call. A task the owner moves out of the designation's scope leaves the leader's view.
- Where the leader could also review a task, it isn't told who holds it, as today.
- Reports are bounded and framed as agent-reported.
- Existing designations keep exactly the actions they were made with. The owner designates the leader again to grant `oversee` and `propose`.

## Wake-ups

| Event | Who is woken |
|---|---|
| The run needs a plan | The leader |
| Task offered | The named worker |
| Work ready for review | The reviewer the plan names |
| Changes requested, by a counting verdict | The worker |
| Blocked, finished, plan decided, or a task that needs someone (its offer or claim ended, or it stalled) | The leader, in one grouped wake-up (60 seconds by default) |
| A session's turn ended and it still owes the run something | That session, by the rule for unfinished work below |
| Progress note | Nobody |

- **A wake-up is a short fixed message** with its id and "call `list_tasks`". It never carries an agent's words, a task's text or the goal. The recipient reads its work through its own view.
- **It is a message from Agent Connector itself,** sent through the messenger's journal, guards and limits and the billing gate. No gate is skipped.
- **At most one outstanding per recipient, and a wake-up keeps a list of its causes.** Each cause is one event with the record it is about: this offer, this proposal, this plan.
  - A wake-up is outstanding from the moment its send is allowed until it settles: the recipient read its tasks, or the turn that took it ended or 30 minutes passed without that, or the send was definitely refused. An uncertain one stays outstanding until the recipient reads its tasks or the owner dismisses it.
  - While one is outstanding, later events for that session gather as causes of one waiting wake-up, which is held and spends no turn.
  - When the outstanding one settles, the waiting one is checked like any other. A cause the recipient's own `list_tasks` call has shown since it arose is dropped: the recipient has seen it.
  - **Nobody else can take what a wake-up is for.** A task that names a worker is reserved for that worker, and its offer is made only when the worker has room. A proposal on a task that names a reviewer is reserved for that reviewer (see "Assignment and completion"). So between a wake-up and the recipient's read, no other session can take the work away, and no other session's action is ever a reason to wake the recipient again.
  - **Only what the recipient itself did renews a cause it was told of.** One such act is a refused attempt: it tries to take the work and has no room, because it took other work since the offer. The engine records the attempt, and when room returns with the offer still pending, that is one new cause. The other is a turn of its own that ended with the work unfinished (next point). Each attempt and each turn renews a cause once. A cause dropped because it no longer stood told nobody, so it waits again if it comes to stand again. The owner's dismissal of an uncertain wake-up is the one act of anyone else's that renews (see "Sent at most once").
- **One answer to what a session owes.** What a session has to do in a run now is worked out in one place, and everything that asks a session for something reads it: the cause raised with an event, the check before a send and at the last look, what is raised again when a turn has ended, and the owner's list of what is stuck. Each item is one call the session can make: propose a plan, accept an offer, report on a claim, review a proposal. Whether that call would be let through now is asked of the tool's own checks.
  - A wake-up is sent only if, at that moment, the tool it asks for would let the session do it.
  - Changes are asked for only by the verdict the task is decided by: the latest that counts, by the reviewer the task names, on the latest proposal. A later approval ends the request, and so does naming another reviewer.
  - What the call would refuse whatever the session does isn't asked for. If that leaves a task stuck, the owner is shown it with the reason.
  - Each request is one event, not the record it is about. When the same happens again, such as a reviewer replaced and named again, a leader or worker named again, a plan declined again, another blocker, or a task opened again and finished again, the new event is asked for and the earlier request is over, also while its wake-up waits for its last check.
  - What it would refuse only for now, or what can't be read now, is no ending. The cause waits and is tried again: the session has no room for another claim, it has used up its writes for the minute, or the project's folder can't be read.
- **Unfinished work is raised again only after progress.** When a session's turn ends, however it ends, a turn found cut off after a restart included, the engine looks at what the session still owes the run:
  - as a worker: a standing offer; a claim with no proposal waiting for a review; a proposal sent back for changes; neither of the last two while it is blocked (next rule);
  - as a named reviewer: a proposal waiting for its verdict, whether or not it has taken the review;
  - as the run's leader: a plan, while it may propose one.

  Each of these is raised once more, all in one wake-up, if that turn moved the run's work on or if it was never raised again before. What moves it on is a fixed list: an offer accepted, a report that was let through, a proposal, a verdict that counts, a plan. A refused call is not progress, however many there are, a blocker reported again isn't either, and a new kind of event isn't until it is added to the list. Otherwise the engine stops: the item is listed for the owner as stalled, and the leader is told once, unless the leader is the one who stalled. So a session that does nothing gets at most one extra turn for each item, and every other extra turn follows real progress. The run's turn limit bounds both.

  It is sent one minute after the turn ended, not at once. A session that ended its turn because it had used up its task writes for the minute would otherwise be refused again and count as stalled. The minute is the same whatever is owed. A new event for the session in that time goes when it would have, and takes what is owed with it.

  A task that needs the owner is left out only when the next step really is the owner's: after two change requests in a row (`disagreement`), or when its offer couldn't be made (`unassignable`). Any other mark, whether from the plan, the owner, a sensitive change or a change that couldn't be assessed, says only who completes the task. Its worker still owes the work and its named reviewer still owes the verdict. Once the work is proposed and has its counting verdict, nobody owes anything and it waits for the owner.

  Nothing is raised or listed this way for a task that isn't at its approved revision, or while the run or everything is paused. It is looked at again when that is over.
- **A blocked worker waits for somebody else.** A worker that reported a task blocked owes nothing on it until somebody else acts: its leader or the owner sends it a message, the task changes and the owner approves it, the task it named is done, or the owner declines its proposal. Then it is asked again, once for that act.
  - The leader is told of each blocker once. The same one reported again is no news.
  - When the leader has answered and the same blocker comes back, or it has been told of two different ones on a claim, the next is the owner's to settle. The leader isn't told, and its messages no longer count as answers. That lasts until the task changes or the task a report named is done.
  - The owner is also shown a blocked task whose leader was told and ended its turn without an answer, and one in a run nobody else leads.
  - So a worker that can't go on, and a leader that can't help, use a small fixed number of turns. The limit counts blockers, not words: a worker that rewords the same one reaches it as well.
- **Showing a hidden workstream again asks for a plan again.** While the owner hides the one workstream a run is led for, no plan is asked of its leader. Showing it is an event of its own, though nothing about the run changed.
- **One turn at a time in a folder.** Two sessions writing in one folder at once leave changes nobody can attribute, and the task ends up `unassessed`. So a wake-up waits while another session has a recorded open turn in the recipient's folder, or was sent a wake-up there and hasn't begun its turn. A turn has the folder it began in, which is where its changes are measured until it ends, and the one its session is in now. The session's client can know a move before its log does, so both are read at every look, for every session concerned, and while they differ either one counts. If where it began isn't known, it counts as being there. "The same folder" is what the measurement of a turn's changes means by it. The wait ends 30 minutes after the wake-up could otherwise have gone, so a stale or very long turn can't starve a run. The owner sees the hold and which session has the turn.
- **Sent at most once.** The send, its turn reservation and the journal entry are one transaction, before delivery. An engine that stops after that leaves the wake-up uncertain. An uncertain wake-up is never sent again by the engine: it is shown to the owner, and so is every other one that isn't finished, however many newer ones there are. When the owner dismisses it, each of its causes that isn't over waits again, once for that dismissal: the owner asked for it, and the fixed text is safe to receive twice.
- **One decision, made in full each time.** One function takes a wake-up's causes as they are now and answers: send it now, for these causes, or hold it, for this reason. It asks each cause by itself (by the one answer above) and goes through every hold there is: grouping, pause, the turn limit, the session's own turn, the machine, billing, its access, its folder. The engine asks it before a turn is reserved and again right before the handoff, after every wait. A hold can't be checked at one of them and missed at the other.
  - Before the turn is reserved, a cause that went away is dropped and the rest are sent. One that can't be acted on at this moment waits for a later wake-up. The wake-up is cancelled only when none remain.
  - Right before the handoff, only the same answer sends it. If anything holds it by then, or one of its causes went away, nothing is handed over, the turn is given back, and what still stands is tried again after a minute.
  - So an offer withdrawn while its worker was busy never takes another offer's wake-up with it.
- **What the leader is asked for follows the run, not the session that led it.** A run needs a plan while it has a leader and no plan that is proposed or approved. That need, and each blocked or finished task the leader hasn't seen, is a cause for whichever designation leads the run now. When the leader changes, by replacement or by the owner naming another, the causes that are the leader's own (the plan request, and blocked, finished, stalled and plan-decided events) leave the earlier leader's waiting wake-up and pass to the new leader in the same transaction, where they still stand. Every other cause stays with the session it was for: an earlier leader that is also a reviewer keeps its review request, and its wake-up is cancelled only when no cause remains. So a run whose first leader was closed, and then replaced, still asks its new leader for a plan.
- **A leader's cause stands by itself.** "Finished" stands while the run hasn't ended, its leader designation is live and the leader hasn't read its tasks since. It doesn't depend on the finished task's revision, which completing has advanced.
- **A run that ends sends nothing more.** Its waiting wake-ups are cancelled, the leader's included: when the last task completes, the page tells the owner, and no turn is spent telling the leader.
- **A closed session is not opened.** The wake-up waits and the page offers Open. A busy session is woken when its turn ends.
- **Subscription Only.** Where billing would refuse a provider's deliveries, the owner is told before the run starts, and wake-ups to that provider wait with that reason.

## What a failure leaves

| If the engine stops | Then |
|---|---|
| During a plan's approval | Nothing was created: approval is one transaction |
| After a send was allowed, before the result | The wake-up is uncertain, its turn stays used, and the owner sees it |
| After an approving verdict, before the change assessment | The proposal stays pending. It completes on the pass that finds the assessment, with every condition read again |
| While paused | Still paused |
| Mid-turn | The turn record is closed from the agent's own log, or marked interrupted; unknown stays unknown |

## Left out

`auto`; more than one approved plan per run; opening a closed session; a leader editing tasks or dependencies after approval; more than one holder per task; budgets in money. Each needs its own approval.

## Milestones

M0 this record, the shapes and the setting. M1 turn records. M2 runs, the turn limit and pausing. M3 the leader's view. M4 plans. M5 assignment and reviewed completion. M6 wake-ups. M7 the Team page. M8 the full rehearsal with test agents. Each is its own draft pull request, reviewed independently, and leaves the app unchanged while Team is off.
