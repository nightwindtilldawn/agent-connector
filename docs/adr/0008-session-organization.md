# ADR 0008 · Session organization: agents say what a session is for, the engine decides what happens with it

**Proposed, 25 December 2026. Off by default. Not merged and not deployed.** The owner directed on 25 December 2026 that sessions be organized into workstreams as a part of Team, with "Agents provide intelligence. Connector provides governance", and that the exact one-second response rule and its timing qualification be retired: "Ordinary response-time variation is acceptable." It builds on [ADR 0007](0007-team-coordination-loop.md) (Team), on the [workstreams of W1 to W6](../workbench-workstreams-and-board-transition.md), and replaces the transport and qualification part of [A1 to A5](../ongoing-initiative-organization.md).

## Decision

One more per-project setting, `organize`, with the values `off`, `suggest` and `auto`, beside `team` in the same row and the same owner decision. It is `off` unless the owner changes it, and it has an effect only where Team is on and agent claims aren't Off.

- **Off.** No tool is offered for it, `list_tasks` says nothing of it, and nothing is proposed or placed. What was placed before stays where it is and can be undone (see "Turning it off").
- **Suggest.** Every proposal waits for the owner.
- **Auto.** A proposal that meets every rule below is applied at once and can be undone. Any other waits for the owner.

**It never starts a turn.** No wake-up has organization as its cause, no message is sent for it, Agent Connector calls no model, and no conversation is read. A session answers inside a turn it is in anyway, in one call.

**It is for display only,** as workstreams are. No access, billing, messaging, role, claim, offer, review or completion decision reads a placement. A placement changes no task, no claim, no designation and no session's project.

## Who knows what a session is for

Three sources, from the cheapest up. Each gives a session, a workstream and one line of purpose.

| Source | What it knows | Cost |
|---|---|---|
| **Records** (the engine) | The tasks a session held in this project, and the workstream those tasks are in. The rules are those of [local suggestions](../workstream-suggestions.md) (`direct/1`, `src/grouping-evidence.ts`): every claim points to one active workstream, no claim or review is live, and the history is whole. A review alone says nothing. It never invents a workstream. | None |
| **The session itself** | Its own conversation. It can speak for no other session. | One short tool call in its first turn that lists tasks |
| **The project's Team leader** | The titles of the sessions it may see (below), its plan and its tasks. | One tool call for up to 40 sessions, in a turn it is in anyway |

A checkout the owner bound to a workstream still places its sessions as W2 does, before any of these.

## The tool

`organize_sessions`, offered only while some project has the setting on (`AgentTool.listed`, as `propose_plan`), and only to clients whose integration declares it. The capability registry decides that: default-deny, no provider is named in the shared code. A session of a provider that declares no tools can still be placed by the records or by the leader.

- Arguments: 1 to 40 entries, each a session (left out: the caller's own), one line of `purpose`, and a `workstream`: `existing` with an id it was shown, `create` with a name, or `none` for "no workstream fits". With entries for other sessions, the caller's `designation` too.
- It is one agent write of Shared Working State (`WorkClaims`): identity, access, grant, request id, replay and rate are the ones every task write has.
- **The answer is always the same: received.** Nothing about names, sessions, conflicts or what was decided, as for `propose_plan`. It is sent when the write is done. No deadline, no padding, no fixed time.

**What a session is shown.** `list_tasks` gains an `organization` part, only while there is something to answer:

- For a top session with no place yet that hasn't answered: that it can say where it belongs, and up to 50 of the project's active workstreams, each with id, name and purpose, without those the owner hid from agents. It is shown at most three times. After any answer it is gone, whatever became of the answer, so it says nothing of the outcome.
- For the Team leader: up to 40 sessions with no place, each with its key, title, agent and time, and how many more there are.

## The Team leader

Speaking for other sessions uses the designation's `oversee` action: it shows other sessions' words, so it needs corroborated identity, and it exists only where Team is on. No new role and no new action. It needs no open run: organizing is no part of a run's work, spends none of its turns and appears in none of its records. A leader of one workstream only can't organize others' sessions.

A run's own sessions need nobody to speak for them: the owner approved a plan with one workstream, its tasks are placed there, and the records place each worker once its work has ended.

## Visibility

| Who | Sees | Because |
|---|---|---|
| A top session in the project, while the setting is on | The names and purposes of the project's active workstreams that aren't hidden from agents | The owner turned the setting on. The confirmation says it in these words |
| The Team leader | Titles of sessions of its own project that `list_sessions` would show it now | It can read them there already |
| The Team leader | Titles of **past** sessions of its project that the owner opened for this | The owner pressed "Organize past sessions" |

- **Past sessions are opened by the owner, never by the setting.** The page sends the sessions it shows, so one archived on that device isn't among them. The engine keeps the list for 7 days, and at each reading leaves out any that is a sub-agent, hidden by its own client (an archived Codex chat), revoked, in another project, or placed.
- Hidden, archived and former workstream names are never said to an agent. A proposal that runs into one waits for the owner, and the agent is told what it is always told.
- The setting doesn't change what is hidden on a device: a placed session that is archived there stays archived there.
- Purposes and titles are text of agents and users. They are shown as data, in one line, with a length limit, and decide nothing.

**What is given up with the timing rule.** An agent that measures answers very carefully might guess that a name it proposed is taken by one it can't see. The owner accepted ordinary variation in response time. The answer itself still says nothing.

## What happens to a proposal

One function decides each entry, inside the write's transaction, from the ledger as it is then:

1. **Left out, for good.** The session isn't a top session of this project, the caller may not speak for it, the owner placed it by hand (General and Unassigned included), a bound checkout placed it, it is there already, or the owner undid or declined an automatic place for it before. The owner can read each with its reason.
2. **Waits for the owner.** The setting is Suggest, or one of these holds:
   - the caller's identity is only at routing trust;
   - the session has an automatic place already: a move always waits;
   - the session holds live work in another workstream;
   - the new name can't be used safely (next section), or the allowance for new workstreams is used up.
3. **Placed.**

A session has at most one place and one waiting proposal. A newer proposal replaces a waiting one. A waiting proposal ends by itself when the owner places the session, a checkout matches it, its workstream is archived or the setting is turned off. A project holds at most 200.

The owner approves (as proposed, or into another workstream), or declines. Approval checks everything again and names the revision the owner was looking at.

## Workstreams: matching, creating, no duplicates

- **Matching.** `existing` names an id the caller was shown, active and not hidden. A `create` whose name is the name of one such workstream, compared as the reservations of migration 32 compare names (Unicode, case and spaces; `initiativeKey`), is a match, not a new one.
- **Reserved names wait.** A name that belongs or belonged to a hidden, archived or renamed workstream, or to several, creates nothing: it waits for the owner with that reason.
- **Similar names wait.** So does one that shares most of its words with an active workstream's name.
- **The allowance.** A session can have one workstream created for itself in a project, ever. A project gets at most 5 automatic ones in 24 hours, whoever asks. More than that waits.
- Creating goes through the create the owner's own action uses (`Workstreams`), in the same transaction as the placement, at the next organization revision.

## Order of precedence

The Workbench's order stays, with one entry in the slot the initiative associations had:

1. the owner's choice; 2. a verified checkout; 3. the one workstream of live work; 4. **an organized place**; 5. the folder's project, the records' project, Unassigned.

An organized place is never stored as the owner's choice. When the owner places the session, or a checkout matches it, the organized place ends in that statement, by trigger. Choosing Automatic afterwards lets a new proposal come. Sub-agents follow their top session. The inspector says who placed it, on what ground, and the reported purpose.

## Undo

- Each entry, each batch and all automatic places of a project can be undone. The undo shows what will change, and the write names the revision it showed.
- An undone or declined session is held off: no source places or proposes it again until the owner presses "Allow again".
- A workstream that organization created and that nothing else uses (no task, session, binding, role, plan or edit since) is archived with the last place undone in it. Otherwise it stays.
- Every step is history: rows change state and are never removed. The audit log names the session, the leader or the engine as the actor, never the owner, and the owner for the owner's acts.

## Turning it off

Off, turning Team or agent claims off, and unregistering the project all do the same: the tool and the `list_tasks` part are gone, waiting proposals end, and opened past sessions are closed again. **Places stay.** They are what the owner sees and may have come to rely on, and "Undo all" takes them away in one step. A1 to A5 had the opposite rule, because a place there rested on a live connection.

## What is reused and what isn't

| Reused as it is | |
|---|---|
| Team | The setting's row, decision and event; the leader's designation and its `oversee` action; Hide from agents and the purpose of a workstream (`team_workstream_notes`) |
| Shared Working State | The agent write, its request ids, replay, rate and records; `list_tasks` |
| Workstreams | Names, ids, limits, revision, creation, archiving, audit, change notice, `sessionStanding`, the owner route's protections, the page's resolver |
| Suggestions (#161) | The evidence rules, read by the records source |
| A1 to A5 | Name keys and reservations; the rule that a place by an agent is never an owner's pin; holding off after an undo; fixed answers |

| Not carried on from A1 to A5 | Why |
|---|---|
| The 1,000 ms release, padded sizes, paired timing trials, 10,000 timed dispatches | Retired by the owner on 25 December 2026. The failed evidence of #171 and #172 stays as it is, as history |
| Publications to exact recipients | Hide from agents says the same with one control the owner already has |
| Places that end with the session's connection | Organization has to outlast a session to be of use |
| `initiative_*` tables of migration 32 | They store the two rules above in their keys and triggers. They are empty in every ledger: no engine ever wired their writer. Name reservations stay in use. One new table of entries is smaller than bending those |

The A1 to A5 modules stay in the repository, unused, until the owner decides about removing them.

## Storage

One migration (45 for now: 44 is Team's, and the number follows whatever lands first). Two columns on `work_project_settings` (`organize`, `organize_since`), and tables for batches, entries, opened past sessions and how often a session was asked. Storage holds the rules whatever writes: one place and one waiting entry per session, a final state never changes, an owner's choice or a match ends a place in its own statement, and turning the setting off ends what waits in that statement. The view that protects sessions from imports and local suggestions (`initiative_protected`) takes in the new entries.

## Failures

| If | Then |
|---|---|
| The engine stops in a write | Nothing of it was written: entry, workstream and placement are one transaction |
| An answer is lost | The same request id answers the same, and nothing is written twice |
| Two sessions name the same new workstream | The first creates it, the second is matched to it |
| A session's standing can't be told now | The entry waits for the owner, and nothing is guessed |
| The records can't be read whole | The records source says nothing of that session |

## Left out

A place for a sub-agent of its own; renaming, merging or archiving workstreams by agents; organizing across projects; a leader of one workstream organizing others; waking anyone to organize; any model call by Agent Connector. Each needs its own approval.
