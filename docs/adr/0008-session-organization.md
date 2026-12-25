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
| **The project's Team leader**, if the owner gave it this action | The titles of the sessions it may see (below), its plan and its tasks | One tool call for up to 40 sessions, in a turn it is in anyway |

A checkout the owner bound to a workstream still places its sessions as W2 does, before any of these.

### The records pass

It uses the rules of [local suggestions](../workstream-suggestions.md) (`direct/1`, `src/grouping-evidence.ts`) and takes only their `direct` result: every claim points to one active workstream, no claim or review is live, and the history is whole. A review alone says nothing. It never invents a workstream.

- **When.** In the engine's housekeeping that runs already, for a project with the setting on, and only when the project's work events, the organization's revision or the policy changed since its last complete round. So it runs after work ends, after a restart, and right after the setting is turned on.
- **How much.** One chunk of at most 200 top sessions with their sub-agents per project and pass, by session key, from where the last chunk ended. A round is complete when it went through all of them with nothing changed. Where it stands is kept in memory only: after a restart it begins again, and finds what was placed already settled.
- **Past sessions are included.** Their records are in the ledger, and nothing is shown to an agent. In Suggest they come as one batch to approve.

## The tool

`organize_sessions`, offered only while some project has the setting on (`AgentTool.listed`, as `propose_plan`), and only to clients whose integration declares it. The capability registry decides that: default-deny, no provider is named in the shared code. Both the relay's and the session's integration must declare it, for the call and for the `organization` part of `list_tasks` alike. A session of a provider that declares no tools can still be placed by the records, by the leader where it may see it, or by the owner.

- Arguments: 1 to 40 entries, each a session (left out: the caller's own), one line of `purpose`, and a `workstream`: `existing` with an id it was shown, `create` with a name, or `none` for "no workstream fits". With entries for other sessions, the caller's `designation` too.
- It goes through the agent write of Shared Working State (`WorkClaims.agentWrite`): identity, access, grant, request id and replay are the ones every task write has.
- **It has its own allowance.** Its calls are counted in a table of their own, as plan proposals are. They take nothing from the allowance for task writes or plans, so organizing can't keep a session from claiming its task or reporting on it, and Team's wake-ups don't count it.
- **The answer is always the same: received.** Nothing about names, sessions, conflicts or what was decided. It is sent when the write is done. No deadline, no padding, no fixed time.
- The fixed advice in `list_tasks` tells agents today never to call a tool for grouping. While the tool is offered, it says instead to answer the `organization` part when there is one, once, and otherwise to do as before.

### What a session is shown

`list_tasks` gains an `organization` part, only while there is something to answer:

- **For a top session** that no answer has been given for and that the owner hasn't placed: that it can say where it belongs, with the catalogue. It is shown at most three times.
- **For the leader with the action:** up to 40 sessions, each with its key, title and agent, how many more there are, and the catalogue. It gets this whether or not it has a run or a place itself.

**The catalogue** is up to 50 of the project's active workstreams, without those the owner hid from agents, each with id, name and purpose, and up to 50 **proposed names**.

**Which sessions the leader is shown.** A session leaves the list with the first answer about it, whoever gave it and whatever became of it, `none` included. Sessions the owner, a checkout or the records placed aren't on it. The ones shown least often come first, and one shown three times without an answer is left to the owner. So the first 40 can't keep the rest from being seen.

### Proposed names: what became of a name can't be read

A fixed answer isn't enough. If a created workstream showed up in the next `list_tasks`, and one whose name is taken by a hidden workstream didn't, a leader could find hidden names by trying. So:

- A workstream made by organization is **hidden from agents** from the start, with the mark the owner's own "Hide from agents" sets. Only the owner shows it to agents.
- Every name a session with corroborated identity proposed in the last 30 days is in the catalogue as a proposed name, without an id and marked as an agent's words. It is there whether it was created, waits, was declined or ran into a hidden name. It is left out only when a workstream agents can see has that name.
- To use one, an agent gives `create` with the same name. The engine finds the workstream by its name, and says "received".

So agents can gather sessions under a new name from the first call on, and nothing they read depends on what the engine or the owner did with it. A name proposed at routing trust is shown to nobody, its own session included.

## The Team leader

Speaking for other sessions is an action of its own, `organize`. It is part of Team and needs corroborated identity. It isn't added to `oversee`: that one shows the leader the work of its own run, and a session appointed for that was never given a say over the whole project's sessions.

A recorded role never changes, so the action comes with a new template beside today's Team leader: **"Team leader, also organizes sessions"** (`leader-3`: `offer`, `oversee`, `propose`, `organize`). The owner appoints from it to give the action, and no designation that exists today gains anything. Offering stays exclusive, so there is still one leader.

It needs no open run: organizing is no part of a run's work, spends none of its turns and appears in none of its records. Only a designation for the whole project can use it.

A run's own sessions need nobody to speak for them: the owner approved a plan with one workstream, its tasks are placed there, and the records place each worker once its work has ended.

## Visibility

| Who | Sees | Because |
|---|---|---|
| A top session in the project, while the setting is on | The names and purposes of the project's active workstreams that aren't hidden from agents | The owner turned the setting on. The confirmation says it in these words |
| The same sessions | Names and purposes that other sessions of the project proposed in the last 30 days | The same. The confirmation says this too |
| The leader with the action | Titles of sessions of its own project that `list_sessions` would show it now | It can read them there already. The same code makes both lists (`SessionView`), with the same limits |
| The leader with the action | Titles of **past** sessions of its project that the owner opened for this | The owner pressed "Organize past sessions", and the session's integration allows it |

- **Past titles need the integration's own word.** What the desktop may show the owner is not what an agent may read: Muse history, for one, is for the desktop only. A new declaration on an integration's session source, `pastTitles`, says that titles of its past sessions may be shown to agents. Without it none are, and a source that is for the desktop only can't declare it. Claude Code and Codex declare it. Grok doesn't: its sessions aren't in `list_sessions` today.
- **Past sessions are opened by the owner, never by the setting.** The page sends the sessions it shows, so one archived on that device isn't among them. The engine keeps the list for 7 days, for the present policy only. At each reading it leaves out any that is a sub-agent, hidden by its own client (an archived Codex chat), revoked, not placed in this project now, or answered for.
- No times are shown.
- Hidden, archived and former workstream names are never said to an agent, nor can they be worked out from what it reads next (above).
- The setting doesn't change what is hidden on a device: a placed session that is archived there stays archived there.
- Purposes, titles and proposed names are text of agents and users. They are shown as data, in one line, with a length limit, and decide nothing.

**What is given up with the timing rule.** An agent that measures answers very carefully might guess that a name it proposed took another path in the engine. The owner accepted ordinary variation in response time.

## One project, not one path

The setting belongs to the folder's identity it was turned on for, not to its path. It is stored with that identity and with an id of its own, new each time it is turned on.

- Each use compares the identity. If it can't be read now, nothing is offered, shown or placed for now. If it is another folder's, the setting is stored as Off.
- Unregistering or registering the project again, turning Team off and turning agent claims off each store Off, in storage, in the same statement. Turning Team on again doesn't bring it back: the owner turns it on again.
- Opened past sessions and waiting proposals belong to the policy's id and end with it.
- A caller and each session it names must be in this project and no other, by the strict check that Team uses for its leader (`Projects.onlyProject`).
- Turning it on names the leader that could speak for others from then on, so an appointment from before a replaced folder doesn't come along unseen.

## What happens to a proposal

One function decides each entry, inside the write's transaction, from the ledger as it is then:

1. **Left out.** The session isn't a top session of this project, the caller may not speak for it, the owner placed it by hand (General and Unassigned included), a bound checkout placed it, it is there already, or it is held off (see "Undo"). The owner can read each with its reason.
2. **Waits for the owner.** The setting is Suggest, or one of these holds:
   - the caller's identity is only at routing trust;
   - the session has an organized place already: a move always waits;
   - the session holds live work in another workstream, or in several;
   - the session's standing can't be told now;
   - the new name can't be used safely, or the allowance for new workstreams is used up (next section).
3. **Placed.**

A session has at most one place and one waiting proposal. A newer proposal replaces a waiting one. A waiting proposal ends when the owner places the session, a checkout matches it, its workstream is archived or the policy ends. A project holds at most 200.

The owner approves (as proposed, or into another workstream), or declines. Approval checks everything again and names the revision the owner was looking at.

## Workstreams: matching, creating, no duplicates

The first line that fits decides:

1. `existing` with the id of an active workstream of this project that isn't hidden: that one. Any other id: left out.
2. `create` with a name whose key belongs to exactly one active workstream and to no archived or former one, where that workstream is visible to agents or was made by organization: that one.
3. `create` with a name whose key belongs or belonged to any other workstream (hidden by the owner, archived, renamed, or several): waits, with that reason.
4. `create` with a similar name: waits, and names the similar one to the owner.
5. The allowance is used up: waits.
6. Otherwise it is created.

- **The key** is the one of migration 32's reservations (`initiativeKey`: Unicode, case and spaces). Creating reserves the name there, as every create does.
- **Similar** is decided by the words of both names, by the same key, split at anything that isn't a letter or a digit: the names share at least half of all their words, or every word of one is in the other. It is compared with the project's active workstreams, hidden ones included.
- **The allowance.** A session can have one workstream created for itself in a project, ever. A project gets at most 5 automatic ones in 24 hours, whoever asks. Both are counted in the transaction that creates.

**The writer.** `Workstreams.ownerWithin` records the owner as the actor, and `initiativeWrite` opens a transaction of its own for one create. Neither fits. The part they share becomes one writer for use inside a caller's transaction, that is told who acts: several creates, one new organization revision, one notice after the commit. `ownerWithin` stays as that writer for the owner. The audit log names the session, the leader or the engine for what each did, never the owner.

## Order of precedence

The Workbench's order stays, with one entry in the slot the initiative associations had:

1. the owner's choice; 2. a verified checkout; 3. the one workstream of live work; 4. **an organized place**; 5. the folder's project, the records' project, Unassigned.

An organized place is shown only while the session has no live work at all, as the resolver does it today: also live work in several workstreams, or without one, sets it aside until it ends.

An organized place is never stored as the owner's choice. When the owner places the session, or a checkout matches it, the organized place ends in that statement, by trigger. Choosing Automatic afterwards lets a new proposal come. Sub-agents follow their top session. The inspector says who placed it, on what ground, and the reported purpose.

## Undo

- Each entry, each batch and all organized places of a project can be undone. The undo shows what will change, and the write names the revision it showed.
- An undone or declined session is held off: no source places or proposes it again until the owner presses "Allow again". Undoing a place also ends a waiting move of that session.
- **One check of whether a workstream is in use,** for every way it can be archived: the owner's own archive, undoing a local grouping, undoing organization. It counts tasks, owner choices, matches, bindings, roles, plans, initiative rows, organized places and waiting proposals. Undoing a batch archives a workstream the batch created only when nothing is in it and nothing was changed or put in it since. Otherwise it stays, and the undo says so.
- **When the owner archives a workstream,** the organized places in it end, and the archive's confirmation says how many. They don't come back when it is restored. Those sessions show in General, and aren't held off. They have been answered for, so no agent is asked again.
- Every step is history: rows change state and are never removed.

## Turning it off

The tool and the `list_tasks` part are gone, waiting proposals end, and opened past sessions are closed. **Places stay.** They are what the owner sees and may have come to rely on, and "Undo all" takes them away in one step. A1 to A5 had the opposite rule, because a place there rested on a live connection. After a replaced folder they stay as history of the earlier one: they apply only to sessions the engine still places in this project.

## What is reused and what isn't

| Reused | |
|---|---|
| Team | The setting's row, decision and event; the leader's designation; Hide from agents and the purpose of a workstream (`team_workstream_notes`) |
| Shared Working State | The agent write, its request ids, replay and records; `list_tasks` |
| Workstreams | Names, ids, limits, revision, creation, archiving, audit, change notice, `sessionStanding`, the owner route's protections, the page's resolver |
| Suggestions (#161) | The evidence rules, read by the records pass |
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

- Columns on `work_project_settings`: `organize`, `organize_policy` (the id), `organize_identity`.
- `organize_batches`: who acted, the session's request id and digest, unique for each session. Shared Working State drops requests without a task after 90 days. This keeps a late repeat from being applied twice.
- `organize_entries`: one row for each session in a batch, with its state and reason.
- `organize_opened`, `organize_shown` and `organize_calls`: opened past sessions, how often a session was shown, and the allowance for calls.

Storage holds the rules whatever writes: one place and one waiting entry per session, a final state never changes, an owner's choice or a match ends a place in its own statement, an archive ends the places in it, and a policy that ends takes what waits with it. The view that protects sessions from imports and local suggestions (`initiative_protected`) takes in the new entries, and the import's own check does too.

## Failures

| If | Then |
|---|---|
| The engine stops in a write | Nothing of it was written: entry, workstream and placement are one transaction |
| An answer is lost | The same request id answers the same, and nothing is written twice |
| Two sessions name the same new workstream | The first creates it, the second is matched to it |
| A session's standing or the folder's identity can't be told now | The entry waits, or nothing is offered for now. Nothing is guessed |
| The records can't be read whole | The records pass says nothing of that session |

## Left out

A place for a sub-agent of its own; renaming, merging or archiving workstreams by agents; organizing across projects; a leader of one workstream organizing others; waking anyone to organize; any model call by Agent Connector. Each needs its own approval.
