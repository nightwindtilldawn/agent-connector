# ADR 0008 · Session organization: agents say what a session is for, Agent Connector decides what happens with it

**Authoritative for automatic session organization.** The owner approved this direction on 25 December 2026 and retirement of [A1 to A5](../ongoing-initiative-organization.md) on 27 December. Team ([ADR 0007](0007-team-coordination-loop.md)) and the Workbench share the same [workstreams](../workbench-workstreams-and-board-transition.md). [#290](https://github.com/nightwindtilldawn/agent-connector/pull/290) and [#291](https://github.com/nightwindtilldawn/agent-connector/pull/291) introduced the Organizer. Organization stays off by default.

**The goal:** the owner doesn't sort sessions into workstreams by hand. Agent Connector keeps a project organized, shows it in Team and in the Workbench alike, and steps back wherever the owner placed something.

## Decision

One more per-project setting, `organize`, beside `team`: `off` (the default), `suggest` or `auto`. It needs Team on.

- **Off.** Nothing is asked, proposed or placed. Team still shows the project's sessions where the Workbench shows them.
- **Suggest.** Every place and every new workstream waits for the owner.
- **Auto.** What meets the rules below is done at once, is recorded, and can be undone.

**It is for display only.** No access, billing, messaging, role, claim, offer, review or completion decision reads a place. A workstream's visibility to agents is not authority to act in it.

**It never starts a turn.** No wake-up, message or model call has organization as its cause, and no conversation is read. Agents answer inside turns they are in anyway.

## What the audit found (M0)

| Existing part | What it does today | Here |
|---|---|---|
| `web/src/team-view.ts`, `streamRows` | The Team filter's rows are the workstreams of the run's tasks and its plan | A workstream with no task in the run has no row. The new answer gives every active workstream |
| `web/src/team-compose.ts`, `inRun`, `candidates` | The sessions Team names are those of the run, the holders of roles and those listed as open now | An independent or closed session isn't there. The new answer has every top session of the project |
| `src/team-updates.ts` | The conversation's updates are those of one run's tasks | Read for the project too, for the tasks no run has or had, with the same shape |
| `web/src/workspace.ts`, `placementOf` | Owner's choice, verified checkout, the one workstream of live work, the A5 slot, folder | Kept. The automatic place takes the A5 slot. The order becomes one shared function, so the Workbench and Team can't disagree |
| Workstreams W1 to W6 | Names, revision, archive, owner choices, checkout matches, audit | Reused. The owner's choice and a checkout match end an automatic place by trigger |
| Suggest grouping (#161) | The owner starts it, picks rows, undoes them. Needs every task in one workstream and no live work | Kept as it is. Its evidence idea (tasks held, reviews never decide) is the one used here |
| Name reservations (migration 32) | Every name a project ever used, by a normalized key | Reused for duplicates |
| Schema 32 proposals, associations and suppression | The experimental harness could leave records even when the project or its sessions disappeared | Keep the original records, triggers, protections and an owner recovery path. Current places use their own table |
| A1 to A5 discovery, admission, intake, publications and timing | Normal engine startup never connected them | Retired with their [experiments and fixtures](../../experiments/initiative-archive.md) |

## Compatibility boundaries

- `Organizer` in `src/compose.ts` owns automatic placement. The working-state organization routes serve the owner. Team and the Workbench apply the same precedence in `src/session-place.ts`. The Workbench uses its existing layout if the engine supplies no automatic places. Earlier associations never participate in that calculation.
- Keep the disabled-service response for older clients. An authenticated GET of `/api/v1/workbench/workstreams/initiative` returns `200 null`. Decision and settings writes return 404. Current pages make no inbox probe. No service can be injected to accept a proposal, publish names or grant access.
- The owner can read [Earlier decisions](../session-organization.md#earlier-decisions) through `GET /api/v1/workbench/workstreams/earlier`. The normal snapshot carries only an optional presence flag. History follows the receipt and original registration, independent of the current project, agent, live grant and Team mode. The old in-memory grant cannot survive restart. Closing a pending proposal records expiry, without inferring approval or a decline.
- `resolve-earlier` uses Workstreams' existing owner write, revision, preview fingerprint, audit and rollback. Detaching an association preserves the original suppression trigger. Reset requires an ended association or a declined proposal and affects only that session in the original registration. No background process changes old decisions.
- Migration 32 and Workstreams share `src/workstream-reservations.ts` and the frozen `src/workstream-name.ts` key. Keep aliases, ambiguous keys, archived spellings, publication and receipt history, and the archive, displacement, import, grouping and undo protections. No schema changes. A rollback returns to the older disabled inbox, so use a build with the history reader to inspect or resolve earlier records again.

Verify with `test/workstream-history.test.ts`, `test/workstreams.test.ts`, `test/grouping-engine.test.ts`, `test/organize-page.test.ts` and `test/team-organized.test.ts`.

## Team shows the whole project (M1)

One owner route answers it, whatever `organize` is set to: `GET /api/v1/working-state/organization?project=`, schema `organization/1`.

- **Workstreams:** every active one, with its purpose, who made it and its tasks' progress, whether or not a run touches it.
- **Sessions:** every top session of the project that the Workbench shows, from every provider, open or closed. For each: provider, model where known, purpose and who said it, primary place with the reason, other workstreams it takes part in, roles, current tasks, latest progress, blocker, reviews it owes, whether it is open and can be reached, and what its client lets it do here (claim, review, organize).
- **What waits for the owner,** and **what changed lately**, for Team's conversation.

Without a project, the same route answers every automatic place that stands. The Workbench groups its sessions with that.

`POST` to it is the owner's word: `approve` or `decline` what waits, and `undo` places, by the ids shown. What can't be done any more is left out and said. `GET /api/v1/working-state/runs/updates` takes `?project=` in place of `?run=` for the updates of the project's tasks that no run has or had.

A session's project is where the Workbench shows it (`src/session-projects.ts`), so a session whose worktree was removed is still there. That is for the owner's eyes only: what an agent sees is decided more strictly (next section). A desktop-only source is answered to the desktop app only, as in the session list.

The shapes are in `src/api-types.ts`. The Team UI is being redesigned in its own branch by the Team session. This ADR gives it data and one panel, and doesn't redesign it.

### One primary place, and participation

A session has one **primary place**, which is where the Workbench lists it. Beside it, Team shows where it **takes part**: workstreams of tasks it held or reviewed, that a plan names it for, that it holds a role for, or that it named itself. That is worked out from the records at each read, so nothing can fall out of step. The session is never listed as a second session.

## The leader's overview

`team_overview` is a read tool for the project's Team leader. It gives the leader the same rows, at most 40 at a time with a cursor for the rest.

**Who:** the session with a live whole-project designation that grants `oversee`, at corroborated trust, in a project with `organize` on. It works before, during and after a run. Turning `organize` on says in its confirmation what the leader will see: that is the owner's grant. No recorded role changes, and a leader without `oversee` gets nothing new.

**This widens ADR 0007**, where a leader saw the tasks of its own run only. The owner approved it on 25 December 2026.

**What it never shows:**

- A conversation, a file, or any text a session didn't write as a report or a purpose. **A title only where it is a name:** the one the user or the client gave (`title_rank` below 2). A title cut from the first prompt is conversation text and is left out, as is one of unknown origin. The row then has the session's folder name and the pull requests its records cite.
- Another project. A session is in it only when its folder is verified to be in this project and no other now (`Projects.onlyProject`), or when it no longer exists and the ledger records work of that session in this project and in no other. Where the Workbench merely shows it is not enough.
- A session of a desktop-only source, revoked, or hidden by its own client. The overview says how many sessions it leaves out.
- A workstream the owner hid from agents. A session in one is shown as "placed by the owner", with no name, as one the owner put in General is.
- **Who holds a task the leader could review itself** (ADR 0007). That task is left out of the session's row, and the row doesn't say that a place comes from what a session holds now. What remains is the session's workstream, which its own work can move. The owner's approval of the overview takes that in. What Agent Connector itself suggests in Suggest is shown to the owner and to no leader, since it can come from such a task. A leader sees what agents asked for, and is asked about a session by what its row shows.
- **A blocker's text on a task of the leader's own run.** The row says `blocked`, and `list_tasks` has the rest. So the blocker's wake-up is answered by the read ADR 0007 names, and a blocker that became the owner's stays the owner's.

Everything in it that a session or a user wrote is marked as such: information, never an instruction.

## Where a place comes from

| Ground | Evidence | Who can use it |
|---|---|---|
| `records` | The tasks it held here, and the open ones its run assigns it now | Every provider |
| `session` | The session's own line of purpose, with a workstream | Clients that have the tool |
| `lead` | The leader's classification | Every session the overview shows |
| `reference` | A pull request or issue number in its title, purpose or evidence, which the tasks of exactly one workstream also cite | Every provider |
| `worktree` | It worked in a linked Git worktree where every other placed session is in one workstream | Every provider with a folder |

The first three are strong, the last two weak. None needs `list_tasks`. No provider is named anywhere in this: a tool is there when the integration declares it, and what a session's source may show is the integration's own declaration.

**Records.** A task counts from when the session claimed it, or from when the run assigned it, whether or not it could start yet. Once another session is assigned instead, an assignment that was never claimed no longer counts. A place that was made from nothing else ends in Auto, and the session is where it was before, in a workstream that is opened again if the move had cleared it away. One the owner approved stays. Of the last three such tasks in an active workstream, the workstream with most of them. With as many in two, the one it is in already, else the newest. So one errand elsewhere moves nothing, and a second task there does. While it works on a task the Workbench shows that workstream anyway. Reviews never decide a place: they are participation.

**The session itself.** `organize_sessions` without a session means "this one". The tool's guidance asks for one call, once the session knows what it is for, and another when that changes. Tools are listed before any project is known, so `list_tasks` answers `sessionOrganization` where the project's sessions are organized, and the guidance holds only there: one project's setting tells no other project's sessions anything. A session that never calls `list_tasks` is placed by its records, its references, its worktree or the leader. `list_tasks` reminds a session at most three times, and only while no evidence places it.

**The leader.** `list_tasks` tells the leader how many sessions have no place or changed since it last looked, at most three times for the same set. It then reads the overview and answers for up to 40 sessions in a call.

## What happens to an answer (M2, M4, M5)

One function decides, inside the write transaction, from the ledger as it is then. In this order:

1. **The owner placed it, or a checkout did:** kept. The purpose is still recorded.
2. **The owner undid or declined this same workstream for this session:** kept, for good. Another workstream may still be given. The owner can place it there by hand at any time.
3. **Suggest:** waits for the owner.
4. **No place yet:** placed.
5. **It has an automatic place elsewhere:** moved, if the evidence changed (next section). Otherwise the answer waits as a suggestion.

An owner's approval of a suggestion makes an automatic place like any other: it says the suggestion was right then. Placing a session by hand is what pins it.

A session has at most one place and one waiting suggestion. A suggestion waits until the owner answers it, a newer one replaces it, or it can't be done any more.

The answer tells the agent the outcome for each session: `placed`, `unchanged`, `waiting` or `kept`. `waiting` doesn't say why. Two more outcomes ask for something: `choose`, when a workstream has to be picked first (next section), and `noted`, when a purpose came without a workstream. Both answer with the workstreams agents can see.

### Reassessment goes by evidence, not by the clock

Every answer and every place records the session's evidence: its name, the tasks it held, reviewed and is assigned now, with the workstream of each, the references, its worktree and where the others in it are, and its own purpose. A session is due again when that changed, and not before. There is no waiting time. A progress note is not in it: every working session would be due again at every note, for nothing that says what it is for.

Against going back and forth:

- **The same evidence never moves a session twice.** Two answers that disagree on the same evidence leave it where it is, and the second waits for the owner. An undo puts a session back with what is known now, so what moved it once doesn't move it again.
- **A session returns to a workstream it was moved out of only by records,** that is, by a task that wasn't there when it left: one it began since, or one the owner put there. That holds after the owner took every place back too. Anyone's word for it waits.
- A weak ground never moves a session that has a strong one.
- **A leader's merge counts as new evidence:** that two workstreams are one is news about them, whatever is known of each session.

For the leader, only what the overview shows it counts, for what is due and for whether anything new is known since a place was made. A leader that also reviews isn't told who holds a task it could review, and can't tell it from what becomes of its word either.

## Workstreams: matching before creating

An agent names an `existing` workstream by id, or asks to `create` one with a name and one line of purpose.

1. **It looks related** to a workstream agents can see: nothing is created yet. The tool answers with up to five candidates, each with id, name, purpose and what they share: words of name and purpose, cited pull requests, or tasks the sessions held there. The agent then names one of them, or repeats the call with `distinct: true`. A similar name alone never decides, in either direction: the agent does, on the purposes it is shown.
2. **The same key** (`initiativeKey`: case, spaces and Unicode) as an active workstream agents can see: that one is always a candidate, and `distinct` doesn't pass it. Two different initiatives need two names.
3. **The key belongs to a name agents can't see** (hidden, archived or former), or to the `create` of a plan that waits: the answer waits for the owner.
4. **A limit:** 500 active workstreams in a project, and the owner's own limit for automatic ones in 24 hours (`workstreamsPerDay`, 20 unless changed, 0 for none). It waits.
5. **Identity at routing trust:** it can join an existing workstream. Creating one waits.
6. Otherwise it is created, attributed to the session that asked.

**One that only waits is offered too.** What waits for the owner has a name and no id yet. It is among the candidates, in the leader's overview and in the reminder, marked `suggested`, and an agent joins it by asking for exactly its name. Without this, two sessions in Suggest would each ask for their own version of the same workstream, and approving both would make a duplicate. One that waits because its name is held (3) is offered to nobody.

**What waited is done in Auto only if it could be asked for now:** the session that asked still has access and a folder that is verified to be in the project, the workstream isn't hidden from agents, and a leader still leads the project and is shown the session it spoke of. Otherwise it waits for the owner. What the engine suggested itself is worked out anew from the records. When a session asks for what its leader already asked for it, the wait is the session's own word from then on, and doesn't depend on who leads.

**Automatic workstreams are visible to agents,** so that others find and join them and a plan can name them. Suggest creates nothing before the owner approves, and what is approved is visible too. A workstream the owner hid stays hidden, and is named to nobody but the owner.

**What this gives away.** An agent that asks for exactly the name of a workstream it can't see is told `waiting`. So it is for a limit, a waiting plan, an earlier undo or Suggest. An agent can therefore suspect that a name is taken, and learns nothing else. The owner's direction accepts this by making automatic workstreams visible.

**Duplicates that exist already.** The leader can say `merge: { from, into }`. Agent Connector does it only when `from` was made by organization and the owner has put nothing in it: no task, choice, checkout, role, plan, new name or new purpose. Each session in it is then moved by the rules above, as if the leader had named it: one the owner placed, that declined or left `into`, or that the leader isn't shown, stays, and in Suggest each move waits. `from` is archived only once nothing is left in it. In any other case nothing happens, and the answer says `kept`.

An automatic workstream that a move leaves empty, under the same conditions, is archived too. Its name isn't lost by that: when an agent asks for it again, the workstream is restored instead of the owner being asked. One the owner archived stays archived, and its name waits for the owner. A name that another workstream has or had, or that a waiting plan asks for, waits for the owner as any does. One the owner brings back is the owner's from then on, whoever had archived it: automation neither archives it nor opens it again.

### With Team's plans

- **A plan sees automatic workstreams,** since they aren't hidden. The leader can name one as `existing`. The names and purposes an agent wrote are marked as its words there (`organized`), until the owner changes them.
- **A waiting plan keeps its name.** While it waits, automation doesn't create a workstream with that key.
- **The reverse:** a plan that asks to create a name that is active under the same key is refused by exact spelling today. A name that differs only by case or spaces isn't refused. For that one the card has a note (`workstream-alike`) that names the existing workstream, so the owner can choose it in the plan's editor. Approval itself is unchanged: it creates or uses what the plan's text says and what the card showed.

## Existing sessions (M3, M6)

- **Auto places by records, references and worktrees in the housekeeping that runs already,** for all sessions of the project, open or closed. It reads the ledger only when something changed, and writes at most 200 places in a pass. The rest follows in the next one.
- **In Suggest** the same pass makes suggestions, at most 200 waiting in a project.
- **What evidence can't place** the leader sees in the overview, past sessions included, and classifies in batches of 40.
- It never creates a workstream by itself. That takes an agent's name for it.

## The owner's word (M2)

The order, the same in the Workbench and in Team:

1. the owner's choice, General and Unassigned included; 2. a verified checkout; 3. the one workstream of live work; 4. the automatic place; 5. the folder's project.

- An automatic place is never stored as the owner's choice. When the owner places the session or a checkout matches it, the automatic place ends in that same statement.
- **Undo** takes back exactly the place it names. After a move the session goes back to where it was, if that place could stand now. When organization archived the workstream it left, because it was empty by then, the undo restores it first. Where it can't go back, the place is taken back all the same and the owner is told why: the owner had declined it there, something else has the name or asks for it, the project is full, or the session left the project. If the session was placed anew since, the undo leaves it out and says so. "Undo all" ends every automatic place of the project and brings none back.
- An undone or declined place isn't tried again (rule 2 above). A new workstream that was declined is known by its name, whoever makes one of that name later.
- **Archiving a workstream** ends the automatic places in it. Its sessions can be placed elsewhere.
- Every step stays in the history. The audit log names the session, the leader or the engine that acted, never the owner.

**Turning it off** ends what waits and withdraws both tools. Places stay until the owner undoes them. Turning Team or agent claims off, or unregistering the project, turns it off in the same statement.

**A replaced folder.** The setting is stored with the folder's identity. When another folder stands at that path, `organize` turns off and the automatic places end. While the identity can't be read, nothing is done. Turning it on again is a new decision by the owner about the project as its board stands then, earlier tasks included.

## Organization and execution scope

Organization covers the project, including sessions outside a run. Under [independent workstreams](../team-workstream-verification.md) several runs can be open at once. Placing a session never enrolls it in a run, assigns a leader, spends a turn or changes which run owns a task. The same holds in single-run mode.

## Storage

One migration, 45.

- `work_project_settings`: `organize`, `organize_identity`. The limit goes with the others in `limits`.
- `session_places`: one row for each place or suggestion, with session, workstream or proposed name, ground, author, the evidence it was made on, the tasks a place from records was made from, reason, the row it replaced, and how it ended. Storage allows one place and one waiting row for a session.
- `session_purposes`: what the session and the leader said it is for, with the evidence it was said on.
- `session_reminders`: how often a session was reminded for the same evidence.
- `organized_workstreams`: which workstreams organization made, for whom, with the name and purpose it gave.
- `organize_calls`: the calls counted for the rate limit, apart from task writes.

The writes go through `WorkClaims.agentWrite`: identity, access, grant, replay and record are the ones task writes have. What is stored for a repeated call holds ids and outcomes only. The names and purposes in an answer are read when it is given, so a repeat never shows a workstream hidden since, and the leader's permission and the project's setting are checked again first. Creating a workstream goes through `Workstreams`, by the same checks as the owner's create, with the real author in the audit.

## If something fails

| If | Then |
|---|---|
| The engine stops in a write | Nothing of it was written |
| An answer is lost | The same request gets the same answer, and nothing is written twice |
| Two sessions name the same new workstream | The first makes it, the second joins it |
| A session the leader names is unknown, a sub-agent, or in another project | `kept`. Nothing is guessed |
| The calling session itself isn't listed yet | Refused, and it is told to try once more later |
| A folder or a log can't be read now | That ground says nothing until it can |

## Order of work

M0 this audit and the shared contract. M1 the project's inventory, the owner's route and `team_overview`. M2 precedence, overrides, undo. M3 places from records and worktrees. M4 `organize_sessions` for sessions and the leader. M5 creating, duplicates, reassessment. M6 existing sessions, references, providers without tools. M7 the Team UI, joined with the redesign's branch. M8 the rehearsal and the independent code review.

**M8 is an isolated project with about 20 sessions** of several providers and workstreams: independent sessions, sessions without a task record, reviews across workstreams, changing purposes, duplicate initiatives, and places by hand. It shows the result in the Workbench and in Team, and measures how many sessions were classified, how many wrongly, how many duplicate workstreams remain, and how often the owner was needed.

## Left out

A place of its own for a sub-agent; organizing across projects; a leader of one workstream organizing others; placing tasks that have no workstream; waking anyone to organize; any model call by Agent Connector. Each needs its own approval.
