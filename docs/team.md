# Team

**Status: being built, switched off. Nothing here is accepted or merged.** The decision is [ADR 0007](adr/0007-team-coordination-loop.md), status Proposed. This page says what the code does today, and grows with each milestone.

Team lets the owner give a project one goal and approve one plan. The project's leader proposes the plan. After approval the engine assigns its tasks, wakes the sessions that have work, and completes a task when an independent review passes it.

## The setting

Each project has a `team` setting beside its other working-state settings (`work_project_settings.team`, migration 38).

| Value | Meaning |
|---|---|
| `off` | The default, and what every existing project reads as. Every rule in [claiming and progress](working-state-claiming.md) and [roles, offers and reviews](working-state-teams.md) holds as written. |
| `ask` | Team is on for the project. Each plan waits for the owner's approval. |
| `auto` | Reserved for a plan that starts without approval. Not built: setting it is refused. |

- The owner changes it through the same route as the other settings (`POST /api/v1/working-state/projects` with `team`), in the same owner decision. The decision records the old and new value.
- No agent tool reads or changes it.
- `list_tasks` doesn't show it.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |

## The Team page

**State: built on sample data. The engine has no Team routes yet, so in a normal run the page says so and shows nothing else.**

A project's page in the workbench gains a second view, Team, beside Workstreams. The control that switches between them appears only when the project's `team` setting isn't `off`. The project's page still opens on Workstreams. With Team off, the workbench renders as before.

### Sections

| Section | What it shows |
|---|---|
| Leader | The leading session, whether it assigns directly or proposes for approval, and whether it's ready. A list of sessions to choose from. |
| Conversation | One conversation with the leader: what the owner said, what the leader said, and the run's events. A marker shows where the leader changed. |
| Updates from agents | Each report's summary, or its first two lines when it has none. The full reply opens underneath. No model is called. |
| Workstreams | A filter over the same conversation and tasks, with each workstream's progress and the count that needs the owner. |
| Tasks and rubrics | Each task's criteria, what the worker claims for each, and what the reviewer confirmed. |
| Needs you | Plans to approve, blockers, permission requests, tasks changed after approval, tasks marked as the owner's with the reason, disagreements, and uncertain wake-ups. |
| Run status | Turns used of the limit, the limit itself, Pause all, pause or stop this run, wake-ups that are waiting, and turns that didn't finish. |

The page tells these states apart: no run, no leader, leader closed, leader must be chosen again, Subscription Only holding a wake-up, paused, everything paused, limit reached, nothing to do, and a run that ended.

Text an agent wrote is shown as a quotation with its author's name. It is never rendered as a control or a link.

### The data contract

The whole page reads one object, `TeamPageData` in `web/src/team-contract.ts`. It is built from the record shapes in `src/api-types.ts` and from what the board already returns. The file has types only, so the engine can import it.

`web/src/team-source.ts` is the only module between the page and the engine. It expects these owner routes, none of which exists yet:

| Route | Purpose |
|---|---|
| `GET /api/v1/team/projects?project=<id>` | The page's data. The project is a query parameter because a project id is a folder path. |
| `POST /api/v1/team/pause` | Pause or resume everything. |
| `POST /api/v1/team/runs` | Start a run, pause, resume or stop one, or change its turn limit. |
| `POST /api/v1/team/leader` | Choose the project's leader. |
| `POST /api/v1/team/plans` | Approve or decline a plan at a stated revision. |
| `POST /api/v1/team/tasks` | Approve a task as it now stands, after it changed. |
| `POST /api/v1/team/wakes` | Dismiss an uncertain wake-up. |

When the data route answers 404, the page shows "Team isn't in this engine yet". When an action's route answers 404, its control is disabled and gives that reason.

### Sample data

`?team-sample=<state>` in the address shows invented data in place of the engine's. The states are `run`, `no-run`, `no-leader`, `leader-closed`, `reappoint`, `subscription-only`, `paused`, `paused-all`, `limit`, `nothing` and `ended`. The page marks itself as sample data, and a control pressed there sends nothing. The sample module is loaded only when the switch is present, so a normal run never loads it.

### Checking it

`node experiments/team-page/capture.mjs --out <folder>` starts a private engine on an in-memory ledger with one made-up project, and opens the built page in a hidden window. It checks that the Team control is absent while Team is off, that Team isn't the view a project opens on, that no sample data shows without the switch, that nothing is wider than the page, and that Tab, the arrow keys, Enter and Escape work. It saves every state in light and dark at 1440, 1024 and 390 pixels. Run `npm run build:web` first.

### Not built

- The real routes. Every control is wired to the routes above and none has been tried against an engine.
- Writing to the leader on the page. A button opens the leader's own conversation.
- Editing a plan before approving it. The card has Approve and Decline.
- Answering a permission request on the page. The card points to the session's conversation.
- A control for the `team` setting in Project details.
