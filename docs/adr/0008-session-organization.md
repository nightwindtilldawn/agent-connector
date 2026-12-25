# ADR 0008 · Session organization: agents say what a session is for, the engine decides what happens with it

**Proposed, 25 December 2026. Off by default. Not merged and not deployed.** The owner directed on 25 December 2026 that sessions be organized into workstreams as a part of Team, with "Agents provide intelligence. Connector provides governance", and that the exact one-second response rule and its timing qualification be retired: "Ordinary response-time variation is acceptable." It builds on [ADR 0007](0007-team-coordination-loop.md) (Team) and on the [workstreams of W1 to W6](../workbench-workstreams-and-board-transition.md), and replaces the transport and qualification part of [A1 to A5](../ongoing-initiative-organization.md).

## Decision

One more per-project setting, `organize`, with the values `off`, `suggest` and `auto`, beside `team` in the same row and the same owner decision. It is `off` unless the owner changes it. It can be turned on only where Team is on, agent claims aren't Off, and the project folder's identity can be read at that moment.

- **Off.** No tool is offered for it, `list_tasks` says nothing of it, and nothing is proposed or placed.
- **Suggest.** Every proposal waits for the owner.
- **Auto.** A proposal that meets every rule below is applied at once and can be undone. Any other waits for the owner.

**It never starts a turn.** No wake-up has organization as its cause, no message is sent for it, Agent Connector calls no model, and no conversation is read. A session answers inside a turn it is in anyway, in one call.

**It is for display only,** as workstreams are. No access, billing, messaging, role, claim, offer, review or completion decision reads a placement. A placement changes no task, no claim, no designation and no session's project.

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
- **When.** A round goes through all sessions. A new one begins when the project's work events, the organization's revision or the policy changed since the last began, and once an hour whatever changed. So a session whose folder couldn't be read, or whose history wasn't whole, is looked at again.
- A session is either placed, which settles it, or left as it is. Nothing is queued for the owner, so there is no limit to run into. Where a round stands is kept in memory only: after a restart it begins again and finds the placed sessions settled.
- **Past sessions are included.** Their records are in the ledger, and nothing is shown to an agent.

## The question and the answer

`list_tasks` gains an `organization` part, the question, only while there is something to answer. `organize_sessions` is the tool that answers it.

**Who gets one:**

- **A top session** that no answer has been given for and that has no place by the owner, a checkout or an earlier entry: whether it belongs to one of these workstreams.
- **The leader the owner allowed:** the same for up to 40 other sessions, each with key, title and agent, and how many more there are. It gets this whether or not it has a run or a place itself.

**What is in it:** an id for this question, and up to 50 of the project's active workstreams in the owner's order, without those hidden from agents, each with id, name and purpose, and how many more there are.

**An answer belongs to its question.** The question's id is random and stored with the caller, the policy, the project folder's identity, the sessions asked about and the workstreams shown. The tool takes an answer only for a question of this very caller that is less than 7 days old and not answered yet, while the policy and the folder are the same and the caller is still in that project. Both are read again inside the write. So an answer thought out for one project or one policy can't take effect in another. Anything else gets one refusal in fixed words, which says only that there is no such question.

**The tool.** Arguments: the question's id, and 1 to 40 entries, each a session it was asked about (left out: the caller's own), one line of `purpose`, and a `workstream`: `existing` with an id it was shown, `create` with a name, or `none` for "no workstream fits". A session named twice, or a name that has no key (below), is a malformed call.

- **The answer is always the same: received.** Nothing about names, sessions, conflicts or what was decided. It is sent when the write is done. No deadline, no padding, no fixed time.
- **Every entry of an accepted call is stored, and counts as this session's answer,** whatever became of it: placed, waiting, left out, `none`, or no room (a full project, a full queue). The limits of `Workstreams` are read before the create and end in a stored reason, never in an error to the caller. A session that was answered for isn't asked about again until the owner presses "Allow again".
- **At most three questions about a session** go without an answer. After that it is left to the owner. The leader is shown the sessions least often asked about first, so the first 40 can't keep the rest from being seen.
- So nothing an agent reads next depends on what became of its answer.

**It is an agent write of Shared Working State** (`WorkClaims.agentWrite`): identity, access, grant, request id and replay are the ones every task write has. Two of that write's side effects are kept away from work:

- Its calls are counted in a table of their own, as plan proposals are. They take nothing from the allowance for task writes or plans, and Team's wake-ups don't count them.
- That write also ends a claim its caller got under Allow when the caller's identity has become weaker since. A question must not be what does that. While it would, the caller gets no question, and the tool refuses before the write begins.

**Who has the tool.** It is offered only while some project has the setting on (`AgentTool.listed`, as `propose_plan`), and only to clients whose integration declares it: default-deny, and no provider is named in the shared code. Both the relay's and the session's integration must declare it, for the call and for the question alike. A session of a provider that declares no tools can still be placed by the records, by the leader where it may see it, or by the owner.

The fixed advice in `list_tasks` tells agents today never to call a tool for grouping. While the tool is offered, it says instead to answer the `organization` part once when there is one, and otherwise to do as before.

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
| The leader, if allowed | Titles of sessions of its own project that `list_sessions` would show it now | It can read them there already. The same code makes both lists (`SessionView`), with the same limits, and only for a caller that has `list_sessions` |
| The leader, if allowed | Titles of **past** sessions of its project that the owner opened for this | The owner pressed "Organize past sessions", and the session's integration allows it |

- **A workstream made by organization is hidden from agents** from the start, with the mark the owner's own "Hide from agents" sets. Only the owner shows it to agents. Without this, a leader could find hidden names by trying: a free name would turn up in the next question, a taken one wouldn't. It also keeps a name the leader took from a past title from reaching other sessions. Until the owner shows it, others reach it only by giving the same name themselves.
- **Past titles need the integration's own word.** What the desktop may show the owner is not what an agent may read: Muse history, for one, is for the desktop only. A new declaration on an integration's session source, `pastTitles`, says that titles of its past sessions may be shown to agents. Without it none are, and a source that is for the desktop only can't declare it. Claude Code and Codex declare it. Grok doesn't: its sessions aren't in `list_sessions` today.
- **Past sessions are opened by the owner, never by the setting.** The page sends the sessions it shows, so one archived on that device isn't among them. The engine keeps the list for 7 days, for the present policy only. At each reading it leaves out any that is a sub-agent, hidden by its own client (an archived Codex chat), revoked, not placed in this project now, live again (then only `list_sessions` decides), or answered for.
- No times are shown.
- Hidden, archived and former workstream names are never said to an agent.
- The setting doesn't change what is hidden on a device: a placed session that is archived there stays archived there.
- Purposes and titles are text of agents and users. They are shown as data, in one line, with a length limit, and decide nothing.

**What is given up with the timing rule.** An agent that measures answers very carefully might guess that a name it gave took another path in the engine. The owner accepted ordinary variation in response time.

## One project, not one path

The setting belongs to the folder it was turned on for, not to its path. It is stored with that folder's identity and with an id of its own, new each time it is turned on.

- Each use compares the identity. If it can't be read now, nothing is asked, taken or placed for now. If it is another folder's, the setting is stored as Off.
- Unregistering or registering the project again, turning Team off and turning agent claims off each store Off, in storage, in the same statement. Turning Team on again doesn't bring it back: the owner turns it on again.
- Questions, opened past sessions, waiting proposals and the leader's permission belong to the policy's id and end with it.
- **Every entry carries the folder's identity too.** A place is shown, and a hold-off counts, only while the project's folder is that one. The engine ends the places of a replaced folder when it has seen the replacement.
- A caller and each session it names must be in this project and no other, by the strict check that Team uses for its leader (`Projects.onlyProject`).

## What happens to a proposal

One function decides each entry, inside the write's transaction, from the ledger as it is then:

1. **`none`.** Stored as the answer. Nothing else happens.
2. **Left out.** The session isn't a top session of this project, the owner placed it by hand (General and Unassigned included), a bound checkout placed it, it is there already, or it is held off (see "Undo"). The owner can read each with its reason.
3. **Waits for the owner.** The setting is Suggest, or one of these holds:
   - the caller's identity is only at routing trust;
   - the session has an organized place already: a move always waits;
   - the session holds live work in another workstream, or in several;
   - the session's standing can't be told now;
   - the new name can't be used safely, or there is no room or allowance for a new workstream (next section).
4. **Placed.**

A session has at most one place and one waiting proposal. A newer proposal replaces a waiting one. A waiting proposal ends when the owner places the session, a checkout matches it, the workstream it names or the one the session is in is archived, or the policy ends. A project holds at most 200. One more is stored as "no room": the owner sees how many there were, and "Allow again" lets them be asked about once there is room.

The owner approves (as proposed, or into another workstream), or declines. Approval checks everything again and names the revision the owner was looking at.

## Workstreams: matching, creating, no duplicates

The first line that fits decides:

1. `existing` with the id of a workstream that is still active and not hidden: that one. If it was archived or hidden since the question: left out.
2. `create` with a name whose key belongs to exactly one active workstream and to no archived or former one, where that workstream is visible to agents or was made by organization: that one.
3. `create` with a name whose key belongs or belonged to any other workstream (hidden by the owner, archived, renamed, or several): waits, with that reason.
4. `create` with a similar name: waits, and names the similar one to the owner.
5. No room in the project (500 active workstreams), or the allowance is used up: waits.
6. Otherwise it is created.

- **The key** is the one of migration 32's reservations (`initiativeKey`: Unicode, case and spaces). A name without a key is malformed. Creating reserves the name there, as every create does.
- **Similar** is decided by the set of different words of each name's key, split at anything that isn't a letter or a digit. Two names are similar when the words they share are at least half of all different words of both, or when every word of one is in the other. A name without words is similar to none. It is compared with the project's active workstreams, hidden ones included.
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
- **Undoing a move the owner approved** puts the session back where it was before, if that workstream is still active and nothing else has placed the session since. Otherwise the session has no organized place, and the undo says so before it is confirmed. A move keeps which place it replaced.
- **One check of whether a workstream is in use,** for every way it can be archived: the owner's own archive, undoing a local grouping, undoing organization. It counts tasks, owner choices, matches, bindings, roles, plans, initiative rows, organized places and waiting proposals. Undoing a batch archives a workstream the batch created only when nothing is in it and it is as the batch made it: its name, its place in the order, its purpose and whether agents see it. The notes for agents don't move the organization's revision, so they are compared themselves and are part of what the undo shows and confirms. Otherwise the workstream stays, and the undo says so.
- **When the owner archives a workstream,** the organized places in it end and those sessions are held off, in the same statement. A waiting move out of it ends too. The archive's confirmation says how many. Restoring the workstream doesn't bring them back, and neither do the records, until the owner presses "Allow again".
- Every step is history: rows change state and are never removed.

## Turning it off

The tool and the `list_tasks` part are gone, waiting proposals end, and opened past sessions are closed. **Places stay.** They are what the owner sees and may have come to rely on, and "Undo all" takes them away in one step. A1 to A5 had the opposite rule, because a place there rested on a live connection.

## What is reused and what isn't

| Reused | |
|---|---|
| Team | The setting's row, decision and event; the leader's designation; Hide from agents and the purpose of a workstream (`team_workstream_notes`) |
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
- `organize_entries`: one row for each session in a batch, with the folder's identity, its state and reason, and the place it replaced.
- `organize_opened` and `organize_calls`: opened past sessions, and the allowance for calls.

Storage holds the rules whatever writes: one place and one waiting entry per session, a final state never changes, an owner's choice or a match ends a place in its own statement, an archive ends the places in it and holds their sessions off, and a policy that ends takes its questions and what waits with it. The view that protects sessions from imports and local suggestions (`initiative_protected`) takes in the new entries, and the import's own check does too.

## Failures

| If | Then |
|---|---|
| The engine stops in a write | Nothing of it was written: entry, workstream and placement are one transaction |
| An answer is lost | The same request id answers the same, and nothing is written twice |
| Two sessions name the same new workstream | The first creates it, the second is matched to it |
| The session moved to another project, or the setting was turned off and on, before it answered | The question no longer stands. Nothing is written |
| A session's standing or the folder's identity can't be told now | The entry waits, or nothing is offered for now. Nothing is guessed |
| The records can't be read whole | The records say nothing of that session. The next round looks again |
| The project or the waiting list is full | The entry is stored with that reason, and the agent is told what it is always told |

## Left out

A place for a sub-agent of its own; renaming, merging or archiving workstreams by agents; organizing across projects; a leader of one workstream organizing others; waking anyone to organize; any model call by Agent Connector. Each needs its own approval.
