# ADR 0012 · The project coordinator's authority and one Team conversation

Proposed for a draft PR. The owner asked for decisions 9 and 10 of [ADR 0011](0011-team-autonomy-decisions.md) on 28 December 2026, with an interactive demo as the visual and interaction reference. This record builds on [ADR 0007](0007-team-coordination-loop.md) and [ADR 0009](0009-team-workstream-independence.md). ADR 0006 and ADR 0008 still govern memory and session organization. Number 0010 is the development coordination record in draft PR #319. Nothing here authorizes a merge, a deployment, spending or live provider use.

Revised after the first independent design review (28 December 2026): turn limits are edited against a version, powers are composed explicitly, a leader is named only inside terms the owner wrote, and a message is held to its recipient's generation.

## What already exists and is reused

| Need | Reused as it is |
| --- | --- |
| A coordinator that reads | The `coordinate` action and `team_report` (`src/team-coordinator.ts`, `src/team-report.ts`) |
| An allowance the owner writes, with a record of what was done under it | The shape of a run's autonomy policy (`src/team-autonomy.ts`): revisions, an end time, a cap on acts, a record that is only added to, a check again at the act's own write |
| Naming a leader for a workstream | The scoped grant's own preview (`WorkClaims.scopePreview`), `designate` with its `verify`, and `TeamRuns.setLeader` |
| A run's turns | `team_runs.turn_limit` and `turns_used`. A reserved turn is already counted as used. Storage refuses a limit below what is used, or above 1000 |
| Plans | `TeamPlans.approve`, unchanged in what it creates |
| Workstreams | `Workstreams.ownerWithin(...).create`, as a plan's approval uses it |
| Task dependencies | `WorkingState.updateWithin`, with its cycle check, and `TeamRuns.approveTask` |
| A message held to who it is for | The `leading` condition on an owner's reply, asked at the route and again at the channel's last reversible step (`leadingRefusal`, `ExecutionTarget`) |
| The room | `web/src/team-room.ts`: the feed and its filters, the roster by workstream and agent, drafts by place, the record of what was sent and its states, sending again after a change |
| Pause | `TeamRuns.pause`, `resume`, `stop` by run. Pause all stays what it is: every project |
| Wake-up order | `TeamWakes.queues`: one queue a run, the run admitted longest ago first, rotating on each admission |

No second scheduler, no second source of task state, no pooled turn allowance, no new messaging path.

## Decision 9: the coordinator's authority

### The role

A recorded role never changes, so authority is a role of its own beside `coordinator`: **`coordinator-2`**, with the actions `coordinate` (read) and a new action **`direct`** (act under the owner's authority, corroborated identity, part of Team). Both roles grant `coordinate`, which is exclusive, so a project still has one coordinator. The role is for the whole project only: designating it for a workstream is refused. A designation by itself allows nothing. `direct` is usable only while an authority the owner wrote stands, and only by the exact designation that authority names: another designation that grants `direct` is refused.

### The authority

One record per project and revision, `team_coordination`, written only by the owner. Every term is explicit. What isn't written isn't allowed.

- **For whom**: the coordinator's designation, by id.
- **Objective**: the owner's words.
- **Scope**: the workstreams it covers, each by id, and the project's folder identity as verified at the decision. The identity is recorded for every authority, also one that covers no workstream yet, so what the coordinator creates or names later is in that folder or refused. A workstream the owner creates later is outside until a new revision lists it. The only future scope is a workstream the coordinator itself creates under this revision, and only where the `workstreams` power is granted.
- **Powers**, each granted by name with its own terms:
  - `workstreams`: create a workstream.
  - `leaders`: name a leader. Its terms: the role (the Team leader role, with the actions it had when the owner decided), the sessions it may name (at most 12), and whether a replacement may end the open offers and undecided reviews of the leader it replaces. Without that last term a leader with open offers or reviews is replaced only by the owner.
  - `turns`: move unused turns between runs in scope.
  - `plans`: approve a waiting plan of a run in scope. Granted only together with the stated consequence, which the owner's dialog shows and the record keeps: *the sessions a plan names can take its tasks without asking you, as with a plan you approve yourself*. This holds in a project set to Ask as well (ADR 0007, "Accepting"). An authority that grants `plans` without it is refused.
  - `priority`: set the order of the workstreams in scope.
  - `dependencies`: add or remove a dependency between tasks of two runs in scope.
- **Until** (five minutes to a day, as for a run's policy) and a **cap on acts**.

It stands while it is the newest revision, not withdrawn, its time not passed, its designation live, Team on, the project running its workstreams independently (ADR 0009) and nothing paused for every project. Each change is a new revision. Storage keeps every revision and refuses an act that is not written under the one that stands at the act's own time. That time is read last, when the act's record is written: an authority that ended, was withdrawn or was replaced while the act was being decided refuses it there, and everything the act wrote is undone with it, a leader's grant included.

The owner's own writes name a **version**: 0 before the first authority, then one step for each write and for each end of the newest revision (a withdrawal, or the coordinator's removal). A form opened before a withdrawal is stale after it, so it can't put the authority back. A fresh form can.

**Appointing with an authority.** The owner can appoint the coordinator and write its authority as one decision (`appoint`, in the desktop app only, as every authority is). The designation and the first revision for it are made in one transaction, by the same checks each has alone. Where either is refused, nobody is appointed and nothing is allowed. Nothing is allowed by default: the window opens with no workstream and no power ticked. Appointing without an authority stays what it was, a designation that allows nothing, and is what a browser page can do. Both are for a project nobody coordinates, and that is checked inside the same transaction: a coordinator that was appointed meanwhile is never replaced by either, and its authority stands. Giving the role in the project's settings still replaces who holds it, as it says there.

**A form belongs to one coordinator.** The form for an authority is opened over a designation and a version, and sends both as they were then. A version alone doesn't say whose it is: one coordinator can follow another with no authority between them. Where either changed, the form says so and can't be saved, and the engine refuses it.

### One tool, exact readings

Every act is one call of one tool, `team_coordinate`, by the session that holds the designation. Called without an act it answers what can be decided now, exactly: the authority's revision and terms, the project's turns revision, each run in scope with its id, state, limit, turns used, leader's designation and target epoch, each waiting plan with its id and revision and whether this coordinator may decide it and why not (and what its tasks are, where it may: "Waking the coordinator"), the order, and what it escalated. `team_report` stays the summary it is.

Each act is decided inside one write transaction from the ledger as it is then. It names what the caller read (`seen`: the authority's revision, and for what it touches the turns revision, the target epoch, the plan's revision or the tasks' revisions) and is refused as stale when any of it changed. A repeated request id answers what was recorded for it. A different request under the same id is refused.

### What each act needs

An act that has several consequences needs the power for each one.

| Act | Powers | Refused when |
| --- | --- | --- |
| Create a workstream | `workstreams` | The name is taken. The project's workstream limit is reached |
| Name or replace the leader of a workstream in scope | `leaders` | Below, "Naming a leader" |
| Start a run in a workstream in scope that has none: a leader, a goal, and turns taken from a named run | `workstreams`, `leaders` and `turns`, all three | Any one is missing. Any refusal of naming a leader or of moving turns. The leader's session isn't open in the project now: it is asked before the write, and the write starts the run only under the exact designation that was asked about. No giving run or amount is named: a run is never funded by default |
| Move unused turns from one run in scope to another | `turns` | Below, "Turns" |
| Approve the waiting plan of a run in scope, exactly the revision named | `plans` | The run is led for the whole project, not one workstream. The coordinator has or had a part in that workstream. The plan names it. The run is paused or ended. The plan's own conflicts |
| Set the order of the workstreams in scope | `priority` | A workstream named isn't active or isn't in scope. The order's revision differs from what the caller read |
| Add or remove one dependency between two tasks | `dependencies` | Below, "Dependencies" |
| Escalate to the owner: more turns for a run, or a decision in words | (always) | More than ten open at once |
| Answer what a leader of a workstream in scope asked. Not an act: nothing is counted and nothing changes | `attention` | Below, "Asking the coordinator" |

A plan is approved only for a run led for one workstream. Such a plan can't create another workstream (`TeamPlans.conflicts` already refuses it), so `plans` alone never creates one. A task the plan marks as the owner's to confirm still waits for the owner. The coordinator has no discretion over a task's revisions: it approves no edit anybody made, no completion, no permission and no access. The one revision it causes is the dependency edge below, which the engine computes and approves in the same write. What a page or a report reads of who approved something names the engine acting for the coordinator there, not the owner.

### Turns

A project's authorized turns are the sum of the limits of its runs that aren't ended. No other ceiling is stored. Every change to a limit is checked against a version in the same write:

- **A version.** `team_turn_revisions` holds one number a project, advanced by storage whenever a run of the project begins, ends or has its limit changed.
- **The owner's edit** names the run, the limit it was reviewed over, the new limit and the turns revision the page showed. It is refused as stale when the limit or the revision differs. So an edit opened before a move is never applied after it: with two runs at 10, a reduction of the first to 9 that arrives after five of its turns moved is refused, where today it would leave 9 and 15. A limit edit without a revision is refused in a project that runs its workstreams independently. In a project with one run, where nothing can move, it is accepted as before.
- **A move** is one transaction: the authority stands and grants `turns`; both runs are in scope, running and not ended; the revision is the one the caller read. The giving run is debited first and keeps at least `max(1, turns used)`. Then the receiving run is credited, to at most 1000. Then the sum is read again and must equal what it was. A reserved turn is counted as used, so it never moves.
- **A run the coordinator starts** is funded by a move in the same transaction: the amount is named, the giving run is debited first, and the new run begins with exactly that limit.
- **Ended capacity stays retired.** An ended run gives nothing, and what it left unused returns to nobody.
- **Only the owner raises the total.** An escalation for more turns is accepted by the owner as a versioned decision of its own: the escalation as it was shown, the run, the reviewed limit, the new limit and the turns revision, all checked in the one write that sets the limit and closes the escalation.
- **The owner moves turns** through the same transaction and the same version.

A crash leaves all of a move or none. Billing, worker grants and deadlines are untouched: a turn allowance never authorizes spending.

### Naming a leader

A session list alone authorizes nothing. In the act's own transaction the engine makes the same preview the owner's scoped grant makes (`scopePreview`: the role, the scope, the designations it would end with their open offers and reviews, the folder identity, the workstream's revision, the target epoch) and refuses unless all of this holds:

- the workstream is in scope, with the folder identity the authority recorded;
- the role is the one in the terms, with the same actions;
- the session is listed, open now, not the coordinator, takes part in no other run, and isn't barred from this workstream ("Approval apart from judgment");
- the target epoch is the one the caller read, and the designations the grant would end are exactly the ones the caller read;
- those designations have no open offer and no undecided review, unless the terms allow a replacement to end them.

Outside that, the act is refused and says to escalate. The owner then decides in the owner's own preview, as today. A whole-project leader is never named by the coordinator.

### Dependencies

One edge, and nothing else of a task. The caller names two tasks and whether the edge is added or removed. The engine reads both stored bodies and computes the one changed list. Refused unless both tasks are current at the revisions the caller read, in runs in scope of the same project, approved, and idle: no active claim, no open offer, no proposal or review waiting, not done, not held. An open offer would end on a revision, so a task with one is refused, not revised. The revision and its approval are written together, so the task never waits for the owner because of an edge. This is the only task revision the coordinator's authority approves, and it approves it because nothing but the edge changed. A cycle is refused by the existing check.

### Approval apart from judgment

A coordinator that approved a workstream's plan is written down for that workstream (`team_coordination_approvals`: project, workstream, session, run, plan). The bar is on the workstream, so it holds for every later run there. Storage refuses that session, on insert and on update and whatever path asks, as:

- the leader of a run of that workstream;
- a named worker or reviewer of its tasks;
- the holder of a claim on them, including an adopted task and a handover;
- a reviewer of them;
- the session an offer for them is made to.

A task that names nobody is never offered to it or claimed by it. Before approving, the engine refuses a coordinator that has or had a role for the workstream, leads or led a run of it, is or was named on its tasks, holds or held a claim or a review there, or has an offer waiting there. Both orders are closed: who took part can't approve, and who approved can't take part. Who approved is given no role for the workstream afterwards either, whether or not a run is open there: storage refuses the designation itself. The same record is what arbitration reads when it is built.

A past role doesn't expire. Housekeeping removes an ended designation that no run and no task refers to once it is 90 days old, and the bar must not go with the row. So storage keeps one fact of every role for a workstream, written with the designation itself (`team_coordination_parts`: project, workstream, session, when), and never changed or removed. The read before approving and storage's own check on the approval both ask it. Retention is otherwise as it was: the designation's row and its events still go. One exception: the role of a coordinator that an authority names is kept with that authority, which stays on record for good, also once it is withdrawn. A coordinator's role that no authority ever named goes like any other. A role that was removed before this table existed left nothing to read; no coordinator could approve anything then.

### Priority

A preference of order, never of share. Changing the order never gives a run a turn it hasn't earned, however often it is changed.

- **A rotation.** `team_priorities` holds, per project, the order, its revision and where the current rotation began in the admission journal. A run is *served* once it was admitted since then. The rotation ends, and the next begins at the journal's position then, only when no run of the project both waits and is unserved, whether the order names it or not: the order decides places, never who is in a rotation. So an order narrowed to one workstream and widened again ends nothing early. Editing the order never begins a rotation.
- **What the order moves.** The wake-up pass makes its list as today: one queue a run, the run admitted longest ago first, rotating on each admission. Then the runs in scope that wait and are unserved exchange places among themselves into the coordinator's order. Nothing else moves: not a run already served in this rotation, not a run outside the scope, not another project's run.
- **So service earned is kept.** With one free slot and A, B and C waiting, the order A, B, C admits A. Changing it to A, C, B before the next admission moves only C and B: A is served and stays behind both. Each run that waits and can be admitted is admitted once in a rotation, whatever the edits. A new order reaches a served run at the next rotation.
- **The guarantee is per rotation.** Across a boundary a changed order can admit the run served last first in the next rotation: after A, B, C, the order C, B, A admits C twice in a row. C still has one admission in each rotation, and so have A and B. That buys no share.
- **A held first choice** is passed over without losing its place: it stays unserved and first. Being served never refuses work that could be admitted. While A is held and waits, B and C go on in turn, B, C, B, C, by least recent admission. The rotation can't end until A is admitted or stops waiting, so a new order for B and C waits that long too.
- **One edit a reading.** What `team_coordinate` answers gives the order with its revision. An edit names the revision it read (in `seen`) and is refused as stale when that changed, so two different edits made from one reading can't both be applied, with or without an admission between them.

It changes no limit and no task. With no order recorded the pass is exactly what it is today.

### Conflicts

The report gains what can be told from the records: a task that waits for a task of a run that is paused, ended or out of turns, beside the sessions with a part in several runs it already lists. Resolution is the coordinator's other powers, a message to a leader, or an escalation. Which files two workstreams both touch is #319's reading and joins when that lands.

### Record

Each act is written with its kind, the session, the designation, the revision it was allowed under, the runs and workstreams it touched, what changed, and the coordinator's stated reason. A reason is an agent's words: shown as such, never as an instruction. A refused attempt goes to the audit log.

One history, not two that disagree: every writer an act reuses takes who acts and records the engine acting under the coordinator's authority, with the act's id. That is the run's events and the plan's decision (`TeamRuns`, `TeamPlans`), a task's revision (`WorkingState`), a workstream's creation (`Workstreams`) and a designation (`WorkClaims`). Where storage admits only the owner there today, the migration admits this actor. Nothing the coordinator did is recorded as the owner's.

Nor is it read as the owner's. A run the coordinator starts carries the coordinator's words as its goal. The run's own start record says so, and every reader is told: the run's record for the owner's page (`goalBy`: `owner` or `delegated`), what its leader reads in `list_tasks`, the consolidated report in its fields and its text, and the Team conversation, where such a goal is a line of the coordinator's and never one of the owner's messages.

### What stays the owner's

Appointing, changing and removing the coordinator. Every limit that raises the total. Scope, objective and anything outside them. A leader outside the terms. A whole-project leader. A plan of a whole-project run. Tasks marked as the owner's to confirm. Pause, resume and stop. A decision the coordinator escalates. The coordinator approves no access for itself and none for anybody else.

### Without a coordinator, and on removal

Nothing above runs. Each workstream goes on as today. Removing the coordinator withdraws the authority and ends its designation in one decision: no run, leader, task, limit or dependency changes, and nothing it did is undone. The bars it earned by approving plans stay.

### Pause

Three scopes, each named on its control: one workstream's run, every run of this project (new: one transaction over the runs the page listed, refused as stale when that list changed), and Pause all for every project.

## Decision 10: one Team conversation

### Layout

Three columns in the existing room.

- **Left**: project, All workstreams, each workstream with its sessions grouped by agent where an agent has more than one, sessions of the whole project, sessions in no workstream. A search field filters by workstream, agent, session name and short id. Collapsed groups and filtering keep hundreds of sessions usable.
- **Centre**: Conversation, Plan, Tasks and Activity. What the owner sent is in Activity with what was done without asking, under a filter, and not a fifth choice: the control that chooses among them holds four. All workstreams shows the coordinator's messages, the project summary and decisions across workstreams. A workstream shows its leader, tasks and conversation. An agent group shows its sessions' messages in time order, each with its session. A session shows its own.
- **Right**: the project's or the workstream's overview: coordinator or leader, what needs the owner, tasks and progress, turns, the controls for that scope, and the history of what was done without asking.

R5-13 is answered here: All workstreams keeps a project summary with no run selected, a group outside every workstream opens its own conversation, and a group that is gone offers nobody.

### The recipient

One composer, with the recipient row above it: the exact session with its agent, role, short id and workstream, and **Change**.

| Selected | Default recipient |
| --- | --- |
| All workstreams | The appointed coordinator. None without one |
| A workstream | Its leader |
| An agent group | One eligible session: the only one, else the one last heard of in what is shown. Marked as suggested |
| A session | That session |

- A message goes to one session. Nothing is ever sent to a group.
- A clear recipient sends on Send or Enter. Shift+Enter is a new line. An unclear or unavailable one asks for a choice and sends nothing.
- Each place keeps its own draft and its own chosen recipient. A session is one place however it was reached: it is shown in its own workstream, or as itself where it is in none, and has one draft.
- A draft or a queued message is never redirected. When the leader changes or is appointed again, the coordinator is removed, or the session closes, leaves the project or changes its part, the draft stays, Send is held and the recipient is confirmed again. A run that begins or ends under the same leader, appointed as it was, holds no typed draft: it goes out as what stands when it is sent. A message that was already sent is held to more: it is sent again only in the run it was written in, and its words put back into a draft are held until the owner confirms when that run is over. A draft begun while nobody could be written to is nobody's until the owner picks. With nothing typed nothing is held.
- A session or an agent group that is no longer listed keeps its place while it holds a draft or a chosen recipient: the draft stays in sight and goes to nobody else.
- In an agent group the default is a suggestion, so a session the owner picks there is their choice also when it was the one suggested.
- Sending starts no run, approves no plan, changes no leader and grants nothing.
- A group on the page is a way of looking. Being shown in one gives a session no membership, no role and no access.

### At delivery

An owner's message from the Team page names who it is for one way, and the engine holds it to that. Each form pins a generation, not only a name:

- **A workstream's leader**: the execution target as today (project, workstream, run, session, designation, target epoch).
- **The leader of a project with one run**: project, run and the leader's designation. A designation is never reused, so a leader that was replaced and appointed again in the same run is another recipient. The two-part form (project and run) stays accepted from a caller that sends it, since a condition only narrows. The page never sends it.
- **A session as itself**, the coordinator included: the project and a stamp the engine gave when the page listed who can be written to. The stamp is a digest of what the engine reads of that session:
  - the session, and its incarnation: for a session the engine launched, the registration of its channel, which is new at each launch and after a restart;
  - the project, with its verified folder identity, and that the session's folder is placed in it. A folder that can't be verified has no stamp: an identity nobody knows is not the same identity on two readings, so the page is given no stamp for any session of that project, and none is matched;
  - the workstream its record places it in, with the binding generation or the owner's choice that put it there;
  - its live designations in the project, each by id;
  - whether it takes part in a run, in which, and its participation epoch. Absence is a value of its own, so joining or leaving a run changes the stamp.

Drafts, retries and queued messages carry the form they were written with. The page keeps that form in its record of each message it sent. "Send again" sends it only while it still stands, and never a form made anew for the same session. "Edit it" puts the words back into the draft of who they were written to, held to that form, and never into a draft for another recipient. The engine reads it when the request arrives and again, without waiting, at the channel's last reversible step, which a queue held by a connector also asks (`beforePrompt`, as `leading` uses it). At that step it reads again the stamp, the session's access, and that the channel is the registration the message was accepted for. A change refuses the message with nothing sent. So does not knowing: a session whose source can't say at once whether it is open is taken from the listing made on arrival only while that is under a minute old, and a project whose folder can't be verified then has nobody to write to. The minute is counted from before the listing was asked for, so a listing that was long in coming is that old when it is used, and one that took over a minute refuses the message as it arrives. The page keeps the text and asks for the recipient again.

The two leader forms say who leads, and that is the ledger's to answer. The ledger doesn't say whether the session that leads is still open, still in the project's verified folder, or still on the channel the message was accepted for. So a message for a leader is held to its session as well, by the same reading (`TeamRecipients.holdNow`): after the leader's own condition holds, the engine reads the session as a stamp would name it and refuses a session that couldn't be written to as itself, with the codes of the third form. At the last step both are asked again, the leader's condition first, then that the session reads as it did on arrival. A leader form carries no stamp, so the generation it pins is the one the engine read when the message arrived, not one the page showed. An engine that can't make that reading sends nothing for a leader.

Who may send is unchanged and asked first: the desktop owner for a desktop-only session, and the exact owner confirmation where a channel requires one. The condition is taken out of the request before that check, as `leading` is. What a handed-over prompt is attributed to (`WorkClaims.replying`) is unchanged.

A prompt a client already accepted can't be recalled, as before. One boundary is the adapter's: a client that puts another conversation behind the same session id, with nothing the engine can observe, after the last check. The engine can't see it and doesn't claim to.

### Privacy

The combined views are the owner's page only. Nothing of one session's conversation is sent to another by any of this. A browser that isn't the desktop app is still not told of desktop-only sessions. The coordinator's report keeps its fixed fields and its scrubbing of session names.

## Asking the coordinator

Added after the first change. A workstream's leader may need what only the coordinator can give: unused turns of another workstream, a place in the order, a dependency on another workstream's task, a decision across workstreams. Before this it could only say so in its report to the owner.

- **A power the owner writes.** `attention`, off unless the owner ticks it in an authority. Without it, and without a coordinator, nothing here exists: the leader's tool offers no such act, and every workstream goes on independently.
- **A request is a record.** The leader of a run calls its own tool, `team_run`, with `ask-coordinator`: a kind (`turns`, `order`, `dependency`, `decision`), its own words, and an id of its own. It is recorded under the authority revision that stands then and covers the run's workstream. It changes nothing: no turn moves, no order changes and no dependency is recorded. It wakes the coordinator only where the owner let the run pay for that ("Waking the coordinator"). At most three wait for one run. The leader may take one back.
- **The coordinator answers.** Its reading lists the open requests of the workstreams in scope, with the leader's words as an agent's. It acts, if it acts, by its own powers and their own checks, and answers with `team_coordinate`, act `answer`: words, and optionally the number of the act it made. That act must be the same revision's own and about the request's work, by the exact values the act recorded and never by a likeness of text: a move names its two runs, a started run its workstream and the run that gave its turns, an approval its run, an order the workstreams it lists, a dependency two tasks of which the run has one. An answer is no act: it counts against no cap, and it is given also after the last act the owner allowed, so the coordinator can say what it did. An answer alone decides no resource.
- **Who asks and who answers, exactly.** The asker is the session that leads the run under the designation it leads by, checked as its other calls are. The answerer is the designation that the request's own revision names, while that revision stands. Storage holds both whoever writes.
- **When it is over.** A request lapses with its run, and with the authority it was made under: a withdrawal, a later revision (also one with the same coordinator, scope and powers), the coordinator's removal, or the authority's time passing. A later authority and a coordinator appointed anew begin with none, so nothing asked under other terms is answered under these and an earlier authority's requests take no place under the next. A request stays with its run when the owner names another leader: the new leader reads it and may take it back. The answer is read by whoever leads the run then, in `team_run`'s status, and by the owner on the Team page. An authority whose time passed is nobody's statement: every read says lapsed from that moment, the coordinator reads none of its words, it can't be taken back afterwards, and the engine's next pass records it.
- **An answer stays.** It is kept with the session that gave it. When that coordinator is removed and another appointed, the page still names the one that answered. While the run is open its leader reads the answer in `team_run`'s status also after the owner withdrew the authority: asking is refused then, reading isn't, and the tool leaves the list when no open run has a request on record and nothing else offers it.
- **The same call again.** The same id from the same asker with the same request answers what was recorded, before anything else is asked. The same id with another request, or from another asker, is refused. The coordinator's answer has an id of its own in the one namespace of its acts and its requests to the owner: the same call again answers what was recorded, and an id that was an answer is never an act as well, nor the other way round. Storage holds that whoever writes.
- **Words.** A leader's request and the coordinator's answer are an agent's words, at most 1,000 characters, shown as data to the one session they are for and to the owner. It is not a conversation: one request, one answer, no thread.
- **Restoration.** `team_coordination_requests` stays with the other records of what a coordinator was asked ([ADR 0010](0010-development-coordination.md), decision 12).

## Waking the coordinator

Added on 1 January 2027, when the owner decided what this record had left open: whose turns pay. The owner approved it "disabled by default and configurable per run", charged to "the requesting run's turn budget, subject to existing billing and authorization controls".

- **The switch is a term of the paying run's policy.** `coordinatorWakes`, 0 to 20, off at 0, which is where every policy begins and where those written before it stay. It isn't a term of the coordinator's authority, which covers many runs: the authority says what the coordinator may decide, the policy says which run pays for its turn and how often. Both must stand.
- **The same wake-ups.** The four reasons, their causes, the turn they reserve, the holds, the three looks before a handoff and the journal are those every Team wake-up has ([Team](../team.md#wake-ups)). What is new is who may be told: a session that takes part in no run, for a run that names it in the delivery's binding. Storage proves that binding when it is written and again when the turn is charged: this wake-up, this run, the authority at its revision, its live designation, and a place left under the owner's number.
- **Three decisions, and nothing else.** A leader's open request, a plan the coordinator may approve, and a run down to its last two turns while another has some to give. Progress, notes, finished and stalled tasks and CI never start a turn of it.
- **It can read what it decides.** The owner confirmed this on 1 January 2027, and the form says it beside the power that allows it. The reading shows the tasks of a plan the coordinator may approve: titles, objectives, criteria, dependencies, which are the owner's to confirm, and whether somebody is named to do and to review each. Who that is isn't told, and a session named in a plan's words reads "a session", as in its report. Nor is a plan shown that it may not decide at that moment: one rule answers the reading, the act and the wake-up. So none is shown under an authority that doesn't stand, none that the owner wrote or edited, and none of a workstream the owner hid from agents, which can't be approved either and wakes nobody until it can be read. The same holds for a plan that couldn't be created as it is written, by the check approval itself makes: the coordinator is told only that, and the owner's page says what stands in the way. Until now the reading had a plan's id alone. In the first live runs one coordinator approved a plan it said it couldn't see, and another refused to and passed it to the owner, so the wake-up had bought no decision.
- **Event-driven.** A reason arises inside the write that creates it. Nothing looks for work on a schedule, and no model is asked.
- **One turn for what waits.** Reasons gather for a minute, and a decision is told once. A coordinator that is at work is shown what waits in the answers it gets in that turn, and isn't woken for what it was shown, whichever run it is of.
- **Measured.** What the turns after the wake-ups used is read from the records the ledger has already. What isn't known is said to be unknown.

What was considered instead: one switch for the whole project in the authority (it would let one run's turns be used for another's request without the owner saying so for that run), a budget of the coordinator's own (a second limit beside the one the owner sets for each run, [ADR 0011](0011-team-autonomy-decisions.md), decision 1), and a periodic turn for the coordinator (it pays for looking when there is nothing to decide). The rules in full are in [Team autonomy](../team-autonomy.md#waking-the-coordinator).

## Ledger

A third migration adds `team_autonomy.coordinator_wakes`, the four reasons of `team_wake_causes`, and what a delivery's binding says of a coordinator's wake-up (`attend_run`, `attend_wake`, `attend_revision`), with the rules for the charge. A second migration adds `team_coordination_requests` with its triggers. The first: `team_coordination`, `team_coordination_acts`, `team_coordination_approvals` with its triggers, `team_coordination_parts` (filled from the roles for a workstream the ledger holds at the upgrade, then by storage), `team_priorities`, `team_escalations`, `team_turn_revisions` with its triggers on `team_runs`, and the coordinator's actor where a history admits only the owner. Its number is the next free one when it lands, agreed with #318 and #319. No upgrade appoints a coordinator or writes an authority.

## Not in this change

- Steering a prompt into a turn the coordinator already has. What waits is in the answers it gets there.
- A leader writing to the coordinator in words of a message. A run's participant can't start a turn in a session outside its run (ADR 0009). A leader's request ("Asking the coordinator") is a record. Where it wakes the coordinator, the wake-up is Agent Connector's own fixed text.
- Arbitration, review rounds and proactive reassignment (ADR 0011, decisions 4 and 5).
- Real-agent qualification. Everything is exercised with synthetic agents and disposable ledgers.
