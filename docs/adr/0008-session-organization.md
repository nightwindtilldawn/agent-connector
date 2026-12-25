# ADR 0008 · Session organization: agents say what a session is for, the engine decides what happens with it

**Proposed, 25 December 2026. Off by default. Not merged and not deployed.** The owner directed on 25 December 2026 that sessions be organized into workstreams as a part of Team, with "Agents provide intelligence. Connector provides governance", and that the exact one-second response rule and its timing qualification be retired: "Ordinary response-time variation is acceptable." It builds on [ADR 0007](0007-team-coordination-loop.md) (Team) and on the [workstreams of W1 to W6](../workbench-workstreams-and-board-transition.md), and replaces the transport and qualification part of [A1 to A5](../ongoing-initiative-organization.md).

## Decision

One more per-project setting, `organize`, with the values `off`, `suggest` and `auto`, beside `team` in the same row and the same owner decision. It is `off` unless the owner changes it. It can be turned on only where Team is on, agent claims aren't Off, and the project folder's identity can be read at that moment.

- **Off.** No tool is offered for it, `list_tasks` says nothing of it, and nothing is proposed or placed.
- **Suggest.** Every proposal waits for the owner.
- **Auto.** A proposal that meets every rule below is applied at once and can be undone. Any other waits for the owner.

**It never starts a turn.** No wake-up has organization as its cause, no message is sent for it, Agent Connector calls no model, and no conversation is read. A session answers inside a turn it is in anyway, in one call.

**It is for display only,** as workstreams are. No access, billing, messaging, role, claim, offer, review or completion decision reads a placement. That includes a way around it: Team tells whose a file change is by the file names in a session's tool calls (`ownCalls`, `src/turn-changes.ts`), so a purpose that names a file would count as work on it. The input of `organize_sessions` is left out there, in the one place that collects it, for every form an integration records the tool's name in. A placement changes no task, no claim, no designation and no session's project.

## Who knows what a session is for

Three sources, from the cheapest up. Each gives a session and a workstream; the last two also give one line of purpose.

| Source | What it knows | Cost |
|---|---|---|
| **Records** (the engine) | The tasks a session held in this project, and the workstream those tasks are in | None |
| **The session itself** | Its own conversation. It can speak for no other session | One short tool call in a turn that lists tasks anyway |
| **The project's Team leader**, if the owner allows it | The titles of the sessions it may see (below), its plan and its tasks | One tool call for up to 40 sessions, in a turn it is in anyway |

A checkout the owner bound to a workstream still places its sessions as W2 does, before any of these.

### The records

The rules are those of [local suggestions](../workstream-suggestions.md) (`direct/1`, `src/grouping-evidence.ts`), with all their vetoes, and only their `direct` result counts: every claim points to one active workstream, no claim or review is live, and the history is whole. A review alone says nothing. They never invent a workstream.

- **In Suggest, nothing new is built for them.** "Suggest grouping" does this today: a preview, the owner's selection, a receipt and an undo. The organization page leads there. What the owner applies there is the owner's own choice, as now.
- **In Auto, the engine places by them,** in the housekeeping that runs already. A project gets one chunk of at most 200 top sessions with their sub-agents at a pass, by session key, each chunk going on where the last one ended. The chunk is what the evidence reader is given as its selection, so its own limit of 200 leaves nothing out.
- **What came before a replaced folder doesn't count.** See "One project, not one path".
- **They correct too.** A session that Auto placed, and whose records now point to another workstream, is moved by the rules for a correction (below).
- **When.** A round goes through all sessions. A new one begins when the project's work events, the organization's revision or the policy changed since the last began, and once an hour whatever changed. So a session whose folder couldn't be read, or whose history wasn't whole, is looked at again.
- A session is either placed or left as it is. Nothing is queued for the owner, so there is no limit to run into. Where a round stands is kept in memory only: after a restart it begins again and finds the placed sessions where they belong.
- **Past sessions are included.** Their records are in the ledger, and nothing is shown to an agent.

## The question and the answer

`list_tasks` gains an `organization` part, the question, only while there is something to answer. `organize_sessions` is the tool that answers it.

**Who gets one:**

- **A top session:** where it belongs itself.
- **The leader the owner allowed:** the same for up to 40 other sessions, each with key, title and agent, and how many more there are. It gets this whether or not it has a run or a place itself.

**Which sessions are asked about** goes by whether they went on working, never by where they are or which tasks they hold. A session is due when it was never answered for. It is due again when 24 hours passed since the last answer and at least 3 of its turns ended since. Where the engine keeps no turn records for its agent, its log must have gone on for 24 hours instead.

So a session that looked into billing and then builds the Team page comes up again, and one that did nothing new doesn't. A session asked again about itself is told to answer only if its work is about something else now, so an unchanged one costs nothing. A session is asked about at most three times without an answer until it is due anew. The leader is shown the sessions least often asked about first, so the first 40 can't keep the rest from being seen.

Tasks don't count here on purpose. A session that came up right after it claimed a task would tell the leader who holds it, also where Team keeps that from a leader that could review the task.

A session the owner placed is asked about like any other, and the answer is left out when it is decided. To skip it would tell the leader which sessions the owner placed.

**What is in it:** an id for this question, and up to 50 of the project's active workstreams in the owner's order, without those hidden from agents, each with id, name and purpose, and how many more there are. One that isn't among the 50 is reached by its name. The leader's question also has the open groups (next section).

**An answer belongs to its question.** The question's id is random and stored with the caller, the policy, the project folder's identity, the sessions asked about, the workstreams and groups shown, and the organization's revision. The tool takes an answer only for a question of this very caller that is less than 7 days old and not answered yet, while the policy and the folder are the same and the caller is still in that project. Both are read again inside the write. So an answer thought out for one project or one policy can't take effect in another. Anything else gets one refusal in fixed words, which says only that there is no such question. An entry for a session whose place the owner changed, undid, declined or allowed again since the question is left out.

**The tool.** Arguments: the question's id, and 1 to 40 entries, each a session it was asked about (left out: the caller's own), one line of `purpose`, and a `workstream`: `existing` with an id it was shown (a workstream's or a group's), `create` with a name, or `none` for "no workstream fits". A session named twice, or a name that has no key (below), is a malformed call.

- **The answer is always the same: received.** Nothing about names, sessions, conflicts or what was decided. It is sent when the write is done. No deadline, no padding, no fixed time.
- **Every entry of an accepted call is stored, and counts as this session's answer,** whatever became of it: placed, waiting, left out, `none`, or no room (a full project, a full queue). The limits of `Workstreams` are read before the create and end in a stored reason, never in an error to the caller.
- So nothing an agent reads next depends on what became of its answer. What it can see is what the owner does later: a workstream shown to agents, or a group closed (next section).

**It is an agent write of Shared Working State** (`WorkClaims.agentWrite`): identity, access, grant, request id and replay are the ones every task write has. Two of that write's side effects are kept away from work:

- Its calls are counted in a table of their own, as plan proposals are. They take nothing from the allowance for task writes or plans, and Team's wake-ups don't count them.
- That write also ends a claim its caller got under Allow when the caller's identity has become weaker since. A question must not be what does that. While it would, the caller gets no question, and the tool refuses before the write begins.
- It also does the housekeeping that is due, as every task write and the engine's timer do. A wake-up Team sends because of that has Team's own cause, and would have been sent at the next pass anyway.

**Who has the tool.** It is offered only while some project has the setting on (`AgentTool.listed`, as `propose_plan`), and only to clients whose integration declares it: default-deny, and no provider is named in the shared code. Both the relay's and the session's integration must declare it, for the call and for the question alike. A session of a provider that declares no tools can still be placed by the records, by the leader where it may see it, or by the owner.

A tool list is made before any session is known. So where one project has the setting on, a session of another may see the tool offered. It gets no question there, and a call gets the fixed refusal.

The fixed advice in `list_tasks` tells agents today never to call a tool for grouping. While the tool is offered, it says instead to answer the `organization` part once when there is one, and otherwise to do as before.

## Groups: what agents named, and what the owner has

A workstream made from an agent's name has to be usable by the leader afterwards: to put more sessions in it, and to plan the next work in it. Showing the leader the workstream itself won't do. A free name would turn up, and one that is taken by a workstream the owner hid wouldn't, so a leader could find hidden names by trying.

So an agent's new name always makes a **group**. A group is what agents said: the name as the agent wrote it, one line of purpose, and an id. A workstream is what the owner has. The engine or the owner connects a group to a workstream, or doesn't.

- **`create` with a name** is, by the name's key: the workstream agents can see that has it; else the open group that has it; else a new group. Whether a workstream could be made for it is decided after that and doesn't change it.
- **Who sees groups:** only the leader the owner allowed. It sees all open groups of the project, its own and those from sessions' own answers and earlier leaders, at most 50, each marked as an agent's words. It isn't told whether a group has a workstream, waits, or ran into a taken name. Other sessions don't see groups. They reach one by giving the same name.
- **When a group closes:** the owner shows its workstream to agents, and then agents see the workstream itself under the owner's name for it; or the owner declines it, or archives the workstream. The leader sees that it is gone and no reason. That is the owner's decision, as a declined plan is.
- **The owner sees both,** in one line: the workstream, and the name agents used where it differs. Renaming the workstream isn't told to agents until the owner shows it.
- **Room.** A project has at most 50 open groups. One more is stored as "no room", as above.
- Groups belong to the project's folder identity, not to a policy. Turning the setting off and on doesn't lose them.

**In planning,** the workstream made by organization is the one the leader goes on with:

- The allowed leader's `run.workstreams` has the open groups beside the workstreams, marked the same way. Its plan may name one as `existing`.
- A plan that gives `create` with the name of a group, by the name's key, means that group. So a leader that isn't allowed to organize, or remembers only the name, doesn't run into a workstream it can't see.
- **The card shows the owner the real thing:** "Uses the workstream Billing improvements, which organization made. Approving also shows it to agents." The approval names the workstream the card showed. If another would be used by then, it is refused and the card is loaded again.
- Where the group has no workstream, because the name is taken by one the owner hid or archived, or waits, the card says why, and the owner chooses in the plan's own editor: that workstream, another one, or another name. The leader is told only what it is always told: that the plan was received.
- **A name in a plan that waits is taken.** While a proposed plan has `create` with a name, an automatic workstream whose name has that key, or is similar, waits for the owner. It would take the name from the plan otherwise.
- A workstream the owner hid stays as it is today: not in the leader's list, and named only to the owner.
- A plan's `create` is still compared with the owner's own workstreams by exact name, as now. That one of them has the same key is a note on the card.

This changes `src/team-plans.ts` in three places: the leader's list, the card's conflicts, and the approval. With no groups in a project, all three do what they do today.

## The Team leader

Speaking for other sessions is a permission of its own. The `oversee` action isn't it: that one shows the leader the work of its own run, and a session appointed for that was never given a say over the whole project's sessions.

The owner gives it on the setting, for the project's present leader: **"The leader may organize other sessions"**, off by default. It is stored as the id of that one designation, and holds only while that designation is live, is for the whole project and grants `oversee`, and the policy lasts. The call needs corroborated identity, as `oversee` does. A new leader needs the owner's yes again.

It isn't a new role. Appointing the same session from another template would end its designation, and with it a plan that waits for the owner, and could ask it for another plan in another turn. This way nothing about the designation or the run changes.

It needs no open run: organizing is no part of a run's work, spends none of its turns and appears in none of its records.

A run's own sessions need nobody to speak for them: the owner approved a plan with one workstream, its tasks are placed there, and in Auto the records place each worker once its work has ended.

## Visibility

| Who | Sees | Because |
|---|---|---|
| A top session in the project, while the setting is on | The names and purposes of the project's active workstreams that aren't hidden from agents | The owner turned the setting on. The confirmation says it in these words |
| The leader, if allowed | The names and purposes agents gave new groups in this project | The owner allowed it, and the confirmation says so. They are what agents said, never what became of it |
| The leader, if allowed | Titles of sessions of its own project that `list_sessions` would show it now | It can read them there already. The same code makes both lists (`SessionView`), with the same limits, and only for a caller that has `list_sessions` |
| The leader, if allowed | Titles of **past** sessions of its project that the owner opened for this | The owner pressed "Organize past sessions", and the session's integration allows it |

- **A workstream made by organization is hidden from agents** from the start, with the mark the owner's own "Hide from agents" sets, and with a note of its own that says organization made it. The leader works with the group instead. This also keeps a name the leader took from a past title from reaching other sessions.
- **Past titles need the integration's own word.** What the desktop may show the owner is not what an agent may read: Muse history, for one, is for the desktop only. A new declaration on an integration's session source, `pastTitles`, says that titles of its past sessions may be shown to agents. Without it none are, and a source that is for the desktop only can't declare it. Claude Code and Codex declare it. Grok doesn't: its sessions aren't in `list_sessions` today.
- **Past sessions are opened by the owner, never by the setting.** The page sends the sessions it shows, so one archived on that device isn't among them. The engine keeps the list for 7 days, for the present policy only. At each reading it leaves out any that is a sub-agent, hidden by its own client (an archived Codex chat), revoked, not placed in this project now, or not due. A past session must be closed by its integration's own word: one that is live again is `list_sessions`' to show, and one that is only missing from a list isn't shown as past.
- No times are shown.
- Hidden, archived and former workstream names are never said to an agent, and neither is where a session is placed or who placed it.
- The setting doesn't change what is hidden on a device: a placed session that is archived there stays archived there.
- Purposes and titles are text of agents and users. They are shown as data, in one line, with a length limit, and decide nothing.

**What is given up with the timing rule.** An agent that measures answers very carefully might guess that a name it gave took another path in the engine. The owner accepted ordinary variation in response time.

## One project, not one path

The setting belongs to the folder it was turned on for, not to its path. It is stored with that folder's identity and with an id of its own, new each time it is turned on.

- Each use compares the identity. If it can't be read now, nothing is asked, taken or placed for now. If it is another folder's, the setting is stored as Off.
- Unregistering or registering the project again, turning Team off and turning agent claims off each store Off, in storage, in the same statement. Turning Team on again doesn't bring it back: the owner turns it on again.
- Questions, opened past sessions, waiting proposals and the leader's permission belong to the policy's id and end with it.
- **Every entry carries the folder's identity too.** A place is shown, and a hold-off counts, only while the project's folder is that one. The engine ends the places of a replaced folder when it has seen the replacement.
- **A replaced folder is also a boundary for evidence.** Tasks, claims and sessions are recorded by path, so the old folder's history would look like the new one's. When the engine sees another identity than the last one stored, it stores the moment and the last work event as the project's boundary. Sessions that began before it, and claims and reviews from before it, are no evidence for the records, aren't asked about, and can't be opened as past sessions. The owner can still place them by hand or with "Suggest grouping". The last identity is kept when the setting is Off, so a folder replaced meanwhile is seen when the setting is turned on again.
- A caller and each session it names must be in this project and no other, by the strict check that Team uses for its leader (`Projects.onlyProject`).

## What happens to a proposal

One function decides each entry, inside the write's transaction, from the ledger as it is then:

1. **`none`.** Stored as the answer. Nothing else happens.
2. **Left out.** The session isn't a top session of this project, the owner placed it by hand (General and Unassigned included), a bound checkout placed it, it is there already, or it is held off (see "Undo"). The owner can read each with its reason.
3. **Waits for the owner.** The setting is Suggest, or one of these holds:
   - the caller's identity is only at routing trust;
   - it would move a session, and the rules for a correction don't allow it (below);
   - the session holds live work in another workstream, or in several;
   - the session's standing can't be told now;
   - the group it names has no workstream, and none can be made safely now (next section).
4. **Placed.**

### Correcting an earlier place

In Auto, a session that organization placed can be moved without the owner. All of these must hold:

- **Auto placed it.** A place the owner approved is the owner's decision, and so is one the owner made by hand, undid or declined.
- **The session went on working since that place,** by the same measure that makes it due, read from the engine's own records. An agent's word that things changed isn't enough. For the records, tasks it finished since are the measure.
- The caller's identity is corroborated, or the records say it.
- It wasn't moved in the last 24 hours. So it can't go back and forth.
- **Nobody disagrees.** If the session, the leader and the records gave different answers since the session was last due, the case is ambiguous, and the owner decides. A session's records count before anyone's words: where they point to one workstream, another answer waits.

Whose decision each thing is:

| Decision | Who |
|---|---|
| Place a session that has no place | The session or the leader, and the engine's rules |
| Correct a place Auto made, after the session went on working | The same |
| Move a session the owner placed, or whose place the owner approved | The owner |
| Answers that disagree, names that are taken or similar | The owner |
| Permissions, spending, access, showing a workstream to agents | The owner |
| A plan | The owner, as Team's `ask` setting has it |

A session has at most one place and one waiting proposal. A newer proposal replaces a waiting one. A waiting proposal ends when the owner places the session, a checkout matches it, the workstream it names or the one the session is in is archived, or the policy ends. A project holds at most 200. One more is stored as "no room", and the owner sees how many there were.

The owner approves (as proposed, or into another workstream), or declines. Approval checks everything again and names the revision the owner was looking at.

## Workstreams: matching, creating, no duplicates

`existing` with a workstream's id: that one, if it is still active and visible to agents. If it was archived or hidden since the question, the entry is left out. The id of a group that closed since leads to its workstream if agents can see it now, and otherwise the entry is left out.

A group that has a workstream: that one. For a group without one, the first line that fits decides, each time an entry names it:

1. Its key belongs or belonged to a workstream (hidden by the owner, archived, renamed, or several), or to the `create` of a plan that waits: waits, with that reason.
2. A similar name is among those: waits, and names the similar one to the owner.
3. No room in the project (500 active workstreams), or the allowance is used up: waits.
4. Otherwise the workstream is created and connected to the group.

The owner decides a waiting group once, for all the sessions in it: make the workstream under this or another name, use one there is, or decline.

- **The key** is the one of migration 32's reservations (`initiativeKey`: Unicode, case and spaces). A name without a key is malformed. Creating reserves the name there, as every create does.
- **Similar** is decided by the set of different words of each name's key, split at anything that isn't a letter or a digit. Two names are similar when the words they share are at least half of all different words of both, or when every word of one is in the other. A name without words is similar to none. It is compared with the project's active workstreams, hidden ones included, and with the names in waiting plans.
- **The allowance.** A session can have one workstream created for itself in a project, ever. A project gets at most 5 automatic ones in 24 hours, whoever asks. Both are counted in the transaction that creates.

**The writer.** `Workstreams.ownerWithin` records the owner as the actor, and `initiativeWrite` opens a transaction of its own for one create. Neither fits. The part they share becomes one writer for use inside a caller's transaction, that is told who acts: several creates, one new organization revision, one notice after the commit. `ownerWithin` stays as that writer for the owner. The audit log names the session, the leader or the engine for what each did, never the owner.

## Order of precedence

The Workbench's order stays, with one entry in the slot the initiative associations had:

1. the owner's choice; 2. a verified checkout; 3. the one workstream of live work; 4. **an organized place**; 5. the folder's project, the records' project, Unassigned.

An organized place is shown only while the session has no live work at all, as the resolver does it today: also live work in several workstreams, or without one, sets it aside until it ends.

An organized place is never stored as the owner's choice. When the owner places the session, or a checkout matches it, the organized place ends in that statement, by trigger. Choosing Automatic afterwards lets a new proposal come. Sub-agents follow their top session. The inspector says who placed it, on what ground, and the reported purpose.

## Undo

- Each entry, each batch and all organized places of a project can be undone. The undo shows what will change, and the write names the revision it showed.
- **An undone or declined session is held off:** no source places or proposes it again until the owner presses "Allow again". Undoing a place also ends a waiting move of that session.
- **An undo takes back exactly the place it names.** If the session has been placed anew since, by whomever, that later place stays, and the undo reports the conflict and leaves that session out.
- **Undoing a move** puts the session back where it was before. A move keeps which entry it replaced. That entry's workstream must still be active, and the entry itself not undone, ended by the owner's choice or a match, or retired since. Otherwise the session has no organized place, and the undo says so before it is confirmed.
- **One check of whether a workstream is in use,** for every way it can be archived: the owner's own archive, undoing a local grouping, undoing organization. It counts tasks, owner choices, matches, bindings, roles, plans, initiative rows, organized places and waiting proposals. Undoing a batch archives a workstream the batch created only when nothing is in it and it is as the batch made it: its name, its place in the order, its purpose and whether agents see it. The notes for agents don't move the organization's revision, so they are compared themselves and are part of what the undo shows and confirms. Otherwise the workstream stays, and the undo says so.
- **When the owner archives a workstream,** the organized places in it end and those sessions are held off, in the same statement. A waiting move out of it ends too. The archive's confirmation says how many. Restoring the workstream doesn't bring them back, and neither do the records, until the owner presses "Allow again".
- Every step is history: rows change state and are never removed.

## Turning it off

The tool and the `list_tasks` part are gone, waiting proposals end, and opened past sessions are closed. **Places stay.** They are what the owner sees and may have come to rely on, and "Undo all" takes them away in one step. A1 to A5 had the opposite rule, because a place there rested on a live connection.

## What is reused and what isn't

| Reused | |
|---|---|
| Team | The setting's row, decision and event; the leader's designation; its list of workstreams, the plan's card and the approval; Hide from agents and the purpose of a workstream (`team_workstream_notes`) |
| Shared Working State | The agent write, its request ids, replay and records; `list_tasks` |
| Workstreams | Names, ids, limits, revision, creation, archiving, audit, change notice, `sessionStanding`, the owner route's protections, the page's resolver |
| Suggestions (#161) | The evidence rules, and in Suggest the whole of it |
| A1 to A5 | Name keys and reservations; the rule that a place by an agent is never an owner's pin; holding off after an undo; fixed answers |

| Not carried on from A1 to A5 | Why |
|---|---|
| The 1,000 ms release, padded sizes, paired timing trials, 10,000 timed dispatches | Retired by the owner on 25 December 2026. The failed evidence of #171 and #172 stays as it is, as history |
| Publications to exact recipients | Hide from agents says the same with one control the owner already has |
| Places that end with the session's connection | Organization has to outlast a session to be of use |
| The proposal, association and suppression tables of migration 32 | Their keys and triggers store the two rules above. No engine ever wired the code that writes them. `initiative_roots` and the name reservations of the same migration are written today, by registrations and by every create, and stay as they are |

The A1 to A5 modules stay in the repository, unused, until the owner decides about removing them.

## Storage

One migration (45 for now: 44 is Team's, and the number follows whatever lands first).

- Columns on `work_project_settings`: `organize`, `organize_policy` (the id), `organize_identity` (the folder's), `organize_leader` (the designation allowed to speak for others).
- `organize_questions`: each question with what it is bound to. How often a session was asked about is counted from it.
- `organize_batches`: who acted, the question, the session's request id and digest, unique for each session. Shared Working State drops requests without a task after 90 days. This keeps a late repeat from being applied twice.
- `organize_groups`: the name as given, its key, the purpose, who gave it, the folder's identity, and the workstream it is connected to, if any.
- `organize_entries`: one row for each session in a batch, with the folder's identity, the group or workstream, its state and reason, and the entry it replaced.
- `organize_boundaries`: the last identity stored for a project, and where the present folder's history begins.
- `organize_opened` and `organize_calls`: opened past sessions, and the allowance for calls.

Storage holds the rules whatever writes: one place and one waiting entry per session, one open group per key, a final state never changes, an owner's choice or a match ends a place in its own statement, an archive ends the places in it and holds their sessions off, and a policy that ends takes its questions and what waits with it. The view that protects sessions from imports and local suggestions (`initiative_protected`) takes in the new entries, and the import's own check does too.

## Failures

| If | Then |
|---|---|
| The engine stops in a write | Nothing of it was written: entry, workstream and placement are one transaction |
| An answer is lost | The same request id answers the same, and nothing is written twice |
| Two sessions name the same new workstream | The first makes the group and its workstream, the second is put in the same group |
| The leader names a taken name again and again | Each is in the same group, which waits for the owner. The leader reads the same as for a free name |
| The session moved to another project, or the setting was turned off and on, before it answered | The question no longer stands. Nothing is written |
| A session's standing or the folder's identity can't be told now | The entry waits, or nothing is offered for now. Nothing is guessed |
| The records can't be read whole | The records say nothing of that session. The next round looks again |
| The project or the waiting list is full | The entry is stored with that reason, and the agent is told what it is always told |

## Open: what the leader knows of its team

**This needs the owner's decision and isn't part of the design until then.** Titles are weak evidence of what a session does. The leader could read an overview on demand (`team_overview`, for the allowed leader only, in a turn it is in anyway): for each session its reported purpose, its group or visible workstream, its tasks with progress, blocker and latest report, whether it works, idles or is closed, and what it completed lately. Never a conversation.

It widens what ADR 0007 decided for the leader's view: "The run's tasks, and no others." If the owner wants it, three limits come along: where the leader could also review a task it still isn't told who holds it; where the owner placed a session, the overview says nothing of the place; and other sessions' words are bounded and marked as theirs.

## Left out

A place for a sub-agent of its own; renaming, merging or archiving workstreams by agents; organizing across projects; a leader of one workstream organizing others; waking anyone to organize; any model call by Agent Connector. Each needs its own approval.
