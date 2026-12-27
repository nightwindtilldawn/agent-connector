# Session organization

**Session organization is on main and off by default.** [#290](https://github.com/nightwindtilldawn/agent-connector/pull/290) added automatic placement in the Workbench. [#291](https://github.com/nightwindtilldawn/agent-connector/pull/291) refined that view and added the Team room. See [ADR 0008](adr/0008-session-organization.md) for the decision and [compatibility boundaries](adr/0008-session-organization.md#compatibility-boundaries).

Session organization keeps a project's sessions in the right workstreams, so you don't sort them by hand. Agents say what a session is for. Agent Connector decides what happens with that, and steps back wherever you placed something yourself.

It is for display only. It wakes no session, makes no model call, reads no conversation, and changes no task, claim, role or permission.

## Earlier decisions

Open **Workbench → Projects → Earlier decisions**. This entry appears only for histories from the retired initiative system. Clear the search box if you are looking at search results. The history includes earlier project registrations, even for projects and sessions that are no longer present. You can inspect the original request, workstream, outcome, settings, publications and suppressions. Pending proposals and attached sessions appear first. Use **Show more records** for older entries.

- **Close proposal** marks an old proposal expired. A restart lost the grant that would have allowed its original approval. To place a session now, use **Display under** on that session.
- **Detach association** ends an old link. It leaves a suppression for that session and project registration. Close pending proposals and detach links to release a workstream they prevent you from archiving.
- **Lift suppression** removes just that registration's hold on grouping suggestions. It is available for a declined proposal or an ended association. Other protections still apply.

Review the confirmation before proceeding. If you use a browser-only layout, switch to the shared grouping to make changes. These actions leave current Team and Workbench placements intact. The history remains available afterward.

Closing the last proposal or detaching the last link removes that obstacle to **Archive**. **Undo previous grouping** has a stricter rule. It preserves workstreams touched since that grouping, including ones with a later decision. Leave those out of the undo and archive them separately when ready.

## Turning it on

Project details, Edit policies, **Session organization**. It is offered once Team is on for the project.

| Value | What happens |
|---|---|
| Off | The default. Nothing is asked, suggested or placed. |
| Suggest | Each place and each new workstream waits for you. |
| Auto | What meets the rules is done at once, and you can undo it. |

**What you allow by turning it on:** the session that leads the project's Team can list the project's sessions: name, agent, purpose, workstream, tasks, last report and blocker. It never sees a conversation, or a workstream you hid from agents.

Turning Team or agent claims off turns it off too. Places stay until you undo them. If another folder is put at the project's path, it turns off and its places end.

## Where a session is shown

The first of these that says something decides, in the Workbench and in Team alike (`src/session-place.ts`):

1. where you placed it
2. the bound checkout it works in
3. the one workstream of the tasks it works on or reviews now
4. its automatic place
5. its folder's project

## In the Team room

With organization on, the Team room lists every workstream of the project and every session that is in one, also a session that never had a run, a role or a task. Such a session is marked "Independent", with what it is for. Each session has one row, under the workstream it is shown in everywhere else. The other workstreams it works in or reviews are named on that row. A closed session in no workstream is left to the Workbench. A workstream's count is of all its tasks, as in the Workbench. How far the run is stands under Progress.

What independent sessions report about their tasks joins the conversation. The workstream filter covers it too: a task you put in no workstream counts to where the session doing it is. Reports of another run stay with that run.

What waits for you is in the overview under "Needs you": suggested places, one card for each workstream, and "Outside a run", the tasks of independent sessions that need your decision. These are the Workbench's own, and each opens there. "Session organization" at the top of the left column opens the setting and the places made lately, each with its undo.

With organization off, and no place of its own standing, the room is what the run, the roles and the tasks make it.

A project still has one open run at a time, and a plan starts in one workstream. That limits what Team *executes*, not what is organized: sessions are placed in as many workstreams as there are, before, during and after a run.

## What an automatic place rests on

| Ground | What it means |
|---|---|
| Its tasks | Of the last three tasks it held or is assigned, the workstream with most of them. One errand elsewhere moves nothing. |
| Its own word | It said what it is for, with `organize_sessions`. |
| The leader's word | The Team leader classified it. |
| A pull request | It cites one that the work of exactly one workstream cites too. |
| Its worktree | The other sessions in the same linked Git worktree are all in one workstream. |

The last two are weak: they place a session that has nothing better, and never move one that has. Tasks, pull requests and worktrees need no tool, so they work for every provider.

A session is moved again when something new is known of it: another purpose, name, task or reference. There is no waiting time. The same facts never move it twice, and it returns to a workstream it left only when a task speaks for it that wasn't there then. An assignment that goes to another session before this one began it takes its place along in Auto.

## New workstreams

An agent that asks for a new workstream is first shown the ones that look related, with what they share. It then picks one, or says that its work is different. The same name but for case and spaces is never made twice. A workstream that still waits for you is offered to the next session too, by its name, so that both wait for one.

A request waits for you when the name belongs to a workstream agents can't see or to a plan that waits, when the day's limit is reached (`workstreamsPerDay`, 20 unless changed), or when the agent's identity isn't certain enough. When you change Suggest to Auto, what agents asked for is done, unless the one who asked has lost its access or no longer leads the project, or you hid the workstream since. That stays for you to decide.

A workstream that organization made is archived when a move leaves it empty and you have put nothing in it. When the leader finds that two are the same work, it can merge one that organization made into the other.

## What you decide

Project details, **Organization**:

- **What waits**, one question for each workstream, however many sessions it is about. *Place* or *Create and place* takes them all. *Decline* lasts: that session isn't suggested there again.
- **Placed automatically**, the latest changes, each with *Undo*. After a move, the session goes back to where it was.
- **Undo all** ends every automatic place in the project. Nothing you placed changes.

The Workbench lists the newest 300 sessions, and those that organization placed however old they are (the last thousand), also after you put them in another workstream yourself.

Placing a session yourself ends its automatic place, and nothing automatic goes over it until you choose Automatic again.

## The agents' tools

Both are offered only while some project has organization on, and only to integrations that declare them. Which project that is, a session reads in `list_tasks` (`sessionOrganization`). The others are told what they always were.

- **`organize_sessions`**: a session says what it is for and names a workstream. The Team leader can say it of up to 40 sessions in a call, and merge workstreams. Outcomes: `placed`, `unchanged`, `waiting`, `kept`, `noted`, `choose`.
- **`team_overview`**: the leader's list of the project's sessions, 40 at a time, those that need a word first.

`list_tasks` reminds a session that nothing places, at most three times, and tells the leader how many sessions need its word, as often. It does so in turns they are in anyway.

**What the leader isn't shown:** a title that was cut from a first prompt, since that is conversation text (it gets the folder's name and the pull requests cited instead); sessions of a desktop-only source; sessions whose folder can't be verified to be in this project; who holds a task the leader could review; and the text of a blocker in its own run, which is in `list_tasks`. It is told how many sessions are left out.

## For developers

| Part | Where |
|---|---|
| Rules, writes, the leader's list | `src/organize.ts` |
| What evidence says, as pure functions | `src/organize-evidence.ts` |
| Where a session is shown | `src/session-place.ts` |
| The two tools | `src/organize-tools.ts` |
| Storage | migration 45 |
| The panel, the setting and their words | `web/src/SessionOrganization.tsx`, `web/src/session-places.ts` |
| The Team room's sessions and updates | `web/src/team-organized.ts` |

An integration's sessions appear in the leader's list when it declares `teamOverview`, and it gets the tools it names in `tools` (`src/messaging/integration.ts`). Nothing in the shared code names a provider.

Routes: `GET` and `POST /api/v1/working-state/organization`, and `GET /api/v1/working-state/runs/updates?project=` for what was sent about the tasks no run has or had. Shapes are in `src/api-types.ts`.

## Looking at it

`npm run build:web`, then `npm run organize:demo` with a free port in `AGENT_CONNECTOR_PORT`. It serves a made-up project with 22 sessions of five providers in a temporary folder and prints a link to open. Add `-- --suggest` to decide yourself. Nothing in it is live.

`test/organize-rehearsal.test.ts` measures the same project (`test/organize-world.ts`):

| | Auto | Suggest, after one approval of all |
|---|---|---|
| Sessions that belong in a workstream | 18 of 22 | 18 of 22 |
| In the right one | 18 | 17, and the last is suggested next |
| In a wrong one | 0 at the end, 1 on the way | 0 |
| Double workstreams | 0 at the end, 2 on the way | 0 |
| What the owner had to do | nothing | one approval for each of 5 workstreams, then 1 more |

`test/team-organized.test.ts` serves the same project and checks that the Team room, the Workbench and the engine have every session in the same place, before and after an approval and an undo.

`npm run build:web`, then `npm run team:rehearsal`, uses organization and Team together as the owner would, in the real page in a hidden window: sessions organize themselves, an independent one does a task, a run is planned under one leader and finished under another, and a place is corrected and one undone. A message written while another window changes the leader, and a press on Send held while the run ends, reach nobody. Nor is the setting changed from a page that couldn't read the team again. It checks eight points and names each that fails. `-- --shots <folder>` keeps pictures of the page. Where Electron's program isn't there yet, the first run downloads it.

What the agents say is written in these tests. So this shows that Agent Connector does the right thing with good answers. How good a model's answers are is not measured.

## Not covered

One Team run can be open in a project, and a plan names one workstream. Organization covers every workstream at once and doesn't depend on a run, but it doesn't lift that limit.

Reviews that run without a window (`codex exec`, for example) can crowd a project. Each is a session of its own to Agent Connector: it has no role, it is listed as independent, and at most its Git worktree places it, in the workstream of the work it reviewed. Many rounds of review make many rows. Archive those you don't need. Nothing groups them yet.
