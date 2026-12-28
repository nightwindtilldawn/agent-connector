# ADR 0012 · The project coordinator's authority and one Team conversation

Proposed for a draft PR. The owner asked for decisions 9 and 10 of [ADR 0011](0011-team-autonomy-decisions.md) on 28 December 2026, with an interactive demo as the visual and interaction reference. This record builds on [ADR 0007](0007-team-coordination-loop.md) and [ADR 0009](0009-team-workstream-independence.md). ADR 0006 and ADR 0008 still govern memory and session organization. Number 0010 is the development coordination record in draft PR #319. Nothing here authorizes a merge, a deployment, spending or live provider use.

## What already exists and is reused

| Need | Reused as it is |
| --- | --- |
| A coordinator that reads | The `coordinate` action and `team_report` (`src/team-coordinator.ts`, `src/team-report.ts`) |
| An allowance the owner writes, with a record of what was done under it | The shape of a run's autonomy policy (`src/team-autonomy.ts`): revisions, an end time, a cap on acts, a record that is only added to, a check again at the act's own write |
| Naming a leader for the engine | `WorkClaims.designate` with its `still`, `last` and `made` checks, and `TeamRuns.setLeader` |
| A run's turns | `team_runs.turn_limit` and `turns_used`. A reserved turn is already counted as used. Storage refuses a limit below what is used |
| Plans | `TeamPlans.approve`, unchanged in what it creates |
| Workstreams | `Workstreams.ownerWithin(...).create`, as a plan's approval uses it |
| Task dependencies | `WorkingState.update`, with its cycle check, and `TeamRuns.approveTask` |
| A message held to who it is for | The `leading` condition on an owner's reply, asked at the route and again at the channel's last reversible step (`leadingRefusal`, `ExecutionTarget`) |
| The room | `web/src/team-room.ts`: the feed and its filters, the roster by workstream and agent, drafts by place, the record of what was sent and its states, sending again after a change |
| Pause | `TeamRuns.pause`, `resume`, `stop` by run. Pause all stays what it is: every project |

No second scheduler, no second source of task state, no pooled turn allowance, no new messaging path.

## Decision 9: the coordinator's authority

### The role

A recorded role never changes, so authority is a role of its own beside `coordinator`: **`coordinator-2`**, with the actions `coordinate` (read) and a new action **`direct`** (act under the owner's authority, corroborated identity, part of Team). Both roles grant `coordinate`, which is exclusive, so a project still has one coordinator. The role is for the whole project only. A designation by itself allows nothing: `direct` is usable only while an authority the owner wrote stands.

### The authority

One record per project and revision, `team_coordination`, written only by the owner:

- the coordinator's designation it is for;
- the objective, in the owner's words;
- the powers granted, each a fixed name: `workstreams`, `leaders`, `priority`, `plans`, `turns`, `dependencies`;
- the sessions the owner allows it to name as leaders (at most 12). It never designates a session the owner didn't list;
- an end time (five minutes to a day, as for a run's policy) and a cap on acts.

It stands while it is the newest revision, not withdrawn, its time not passed, its designation live, Team on in the project and nothing paused for every project. Each change is a new revision. Storage keeps every revision and refuses an act that is not written under the one that stands at the act's own time.

### What it may do, and the checks

Every act is one call of one tool, `team_coordinate`, by the session that holds the designation. Each is decided inside one write transaction from the ledger as it is then, names what the caller read (`seen`), and is refused as stale when that changed. A repeated request id answers what was recorded for it. A different request under the same id is refused.

| Power | Act | Refused when |
| --- | --- | --- |
| `turns` | Move unused turns from one open run of the project to another | Either run is ended or paused by the owner. The amount is more than the giving run has left. The receiving limit would pass the most a limit can be. Either limit differs from what the caller read |
| `workstreams` | Create a workstream. Start a run in a workstream that has none: a listed leader, a goal, and turns taken from another run | The project isn't in workstreams mode. The name is taken. The giving run can't give |
| `leaders` | Name a listed session to lead a run of the project | The session isn't listed, isn't open now, takes part in another run, or is the coordinator. The run's leader differs from what the caller read |
| `priority` | Set the order of the project's workstreams | A workstream named isn't active in the project |
| `plans` | Approve the waiting plan of a run, exactly the revision named | The coordinator has or had a part in that run. The plan names it as a worker or a reviewer. The run is paused or ended. The plan's own conflicts |
| `dependencies` | Add or remove a dependency between tasks of two different runs | Either task is done or held. The task waits for the owner's approval of an edit. A cycle |
| (always) | Escalate to the owner: more turns for a run, or a decision in words | More than ten open at once |

**The total never grows.** A project's authorized turns are the sum of its open runs' limits, which only the owner sets. A move takes from one limit exactly what it gives another, in one transaction that checks the sum before it commits. A run the coordinator starts takes its whole limit from another run. Nothing here creates a turn. Only the owner raises a limit, and so the total: an escalation the owner approves is the owner's own `setLimit`. Billing, worker grants and deadlines are untouched: a turn allowance never authorizes spending.

**Unavailable turns never move.** A reserved turn is counted as used by storage. An ended run gives nothing. A run the owner paused neither gives nor receives by the coordinator's hand.

**Atomic and recoverable.** A move is two updates and its records in one transaction. A crash leaves all of it or none.

**Approval apart from judgment.** A coordinator that approved a run's plan is written down for that run (`team_coordination_approvals`). Storage then refuses that session as the run's leader, as a named worker or reviewer of its tasks, as the holder of a claim on them and as a reviewer of them, whatever path asks. The same record is what arbitration reads when it is built. Before approving, the engine refuses a coordinator that leads or led the run, is or was named on its tasks, or holds or held a claim or a review there.

**Priority.** The order is recorded per project. Where several runs have wake-ups waiting, the engine's pass takes the runs in that order, then by time as before. It changes no limit and no task.

**Conflicts.** The report gains what can be told from the records: a task that waits for a task of a run that is paused, ended or out of turns, beside the sessions with a part in several runs it already lists. Resolution is the coordinator's other powers, a message to a leader, or an escalation. Which files two workstreams both touch is #319's reading and joins when that lands.

**Record.** Each act is written with its kind, the session, the revision it was allowed under, the runs it touched, what changed, and the coordinator's stated reason. A reason is an agent's words: shown as such, never as an instruction. A refused attempt goes to the audit log. Every history names the engine acting under the owner's authority, never the owner.

### What stays the owner's

Appointing, changing and removing the coordinator. Every limit that raises the total. Scope, objective and anything outside them. Pause, resume and stop. A decision the coordinator escalates. The coordinator approves no access for itself and none for anybody else.

### Without a coordinator, and on removal

Nothing above runs. Each workstream goes on as today. Removing the coordinator withdraws the authority and ends its designation in one decision: no run, leader, task, limit or dependency changes, and nothing it did is undone. The owner can move turns between runs personally through the same transaction.

### Pause

Three scopes, each named on its control: one workstream's run, every run of this project (new: one transaction over the runs the page listed, refused as stale when that list changed), and Pause all for every project.

## Decision 10: one Team conversation

### Layout

Three columns in the existing room.

- **Left**: project, All workstreams, each workstream with its sessions grouped by agent where an agent has more than one, sessions of the whole project, sessions in no workstream. A search field filters by workstream, agent, session name and short id. Collapsed groups and filtering keep hundreds of sessions usable.
- **Centre**: Conversation, Plan, Tasks, Activity and Sent. All workstreams shows the coordinator's messages, the project summary and decisions across workstreams. A workstream shows its leader, tasks and conversation. An agent group shows its sessions' messages in time order, each with its session. A session shows its own.
- **Right**: the project's or the workstream's overview: coordinator or leader, what needs the owner, tasks and progress, turns, the controls for that scope, and the history of what was done without asking.

R5-13 is answered here: All workstreams keeps a project summary with no run selected, a group outside every workstream opens its own conversation, and a group that is gone offers nobody.

### The recipient

One composer, with the recipient row above it: the exact session with its agent, role, short id and workstream, and **Change**.

| Selected | Default recipient |
| --- | --- |
| All workstreams | The appointed coordinator. None without one |
| A workstream | Its leader |
| An agent group | One eligible session: the only one, else the one last written to or opened. Marked as suggested |
| A session | That session |

- A message goes to one session. Nothing is ever sent to a group.
- A clear recipient sends on Send or Enter. Shift+Enter is a new line. An unclear or unavailable one asks for a choice and sends nothing.
- Each place keeps its own draft and its own chosen recipient.
- A draft or a queued message is never redirected. When the leader changes, the coordinator is removed, or the session closes or leaves the project, the draft stays, Send is held and the recipient is confirmed again.
- Sending starts no run, approves no plan, changes no leader and grants nothing.

### At delivery

The `leading` condition becomes one of three conditions on an owner's reply, each asked at the route and again at the channel's last reversible step:

- **leader**: as today;
- **coordinator**: the session holds this live coordinator designation of this project;
- **session**: the session is one its agent lists now, its folder is in this project, its access is not revoked, and it is still in the workstream the page showed.

A message whose condition no longer holds is refused with nothing sent, and the page keeps its text for the owner to confirm a recipient. A prompt a client already accepted can't be recalled, as before.

### Privacy

The combined views are the owner's page only. Nothing of one session's conversation is sent to another by any of this. A browser that isn't the desktop app is still not told of desktop-only sessions. The coordinator's report keeps its fixed fields and its scrubbing of session names.

## Ledger

One migration: `team_coordination`, `team_coordination_acts`, `team_coordination_approvals` with its triggers, `team_priorities`, `team_escalations`. Its number is the next free one when it lands, agreed with #318 and #319. No upgrade appoints a coordinator or writes an authority.

## Not in this change

- Waking the coordinator by itself. It has no run, so no turn budget to wake it on. Whose turns would pay is the owner's decision.
- A leader writing to the coordinator. A run's participant can't start a turn in a session outside its run today (ADR 0009).
- Arbitration, review rounds and proactive reassignment (ADR 0011, decisions 4 and 5).
- Real-agent qualification. Everything is exercised with synthetic agents and disposable ledgers.
