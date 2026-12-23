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

## Turn records

A turn record is one row for one turn of a session (`turn_records`, migration 39, `src/turn-records.ts`). It is not a Team rule. Turns are recorded whatever the setting says.

**What a record holds:** the session, the start, the end, how it ended, the session's task claims, and the branch and commit of its folder. It holds no prompt and no reply.

- **Claims.** Every claim the session held at any time during the turn, oldest first, however many. They are told by the claims' own times. An ended turn's claims are stored with it (`turn_record_claims`). An open turn's are read as they stand.
- **Branch and commit.** Read from git's own files, never by running git. An open turn shows them as they were when it started. An ended turn shows them as the turn left them, and only when the engine saw the end as it happened: an end mark written while this engine run was reading, or a session this run saw alive and then gone. A mark written before the engine started, by however little, doesn't count. For any other end they are empty, because the folder may have moved on since, perhaps under another session.

**A turn is saved when it starts.** The engine keeps it in the ledger, so a restart doesn't lose the turns that were open.

**Which turn a mark belongs to.** Codex names each turn in its log and the DeepSeek Harness numbers them, and that id is used: two ids are two turns, however close, even in the same millisecond, and an end belongs to the turn it names. A Harness number used again is another turn, told apart by its time too. Other logs are told by time. Claude Code's prompt id isn't used, because it names a prompt, not a turn: a later turn can carry the same one. Grok gives its id only after a turn has begun, so a start has none. A second start within two seconds of an open turn's start is the same prompt in parts. A start inside a turn already recorded is that turn read again, never a second turn. An end at the very moment the open turn began, when the turn before ended then, is that earlier end read again.

**How a turn is closed, in this order:**

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too.
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. The turn ends at the moment that is established, never earlier, so what the session did after its log's last line is still inside the turn. There is no timer: a quiet turn stays open however long it runs.

Evidence that couldn't be had closes nothing. A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes, and a trigger holds the table to that. The ending and the turn's claims are one write.

**No mark is lost to a failed write.** A mark whose record can't be written is kept as the log gave it (`turn_marks_kept`), in the same transaction that moves the log's offset past it. The log is read on. Kept marks are applied in order, before any other mark of their session and at each 20-second pass, and nothing is concluded about a session while it has some. A write that fails for good leaves its turn open, never `interrupted`. If a mark can't even be kept, the engine undoes its read of that log and makes it again on the next pass, as it does for any failed write of its own. So the offset never passes a mark that is neither recorded nor kept. A kept mark is applied as history is: the branch and commit are not read for it.

**A log that moves.** Codex moves a thread's log when the thread is archived, and moves it back when it is restored. The Harness replaces a cold session's log with a compressed copy. The engine always takes the file it is reading as the session's log. When a file that was gone is back, its first lines say again whose log it is, even if nothing in it changed. So a session's log is never left pointing at a file that is no longer there while another one is.

**Read to its end** means the engine consumed everything in the log that can hold a mark. The engine takes every line that ends in a newline, and a whole last line that has none yet, because its writer may have stopped before the newline. It skips a line longer than 4 MiB and reads on after it in the same pass. What it leaves is nothing, or one last line cut short, which holds no mark. The recorder checks that from the file itself. A log isn't read when no log is known for the session, when the file is gone from where it was or changed since the engine's last read, or when anything else is left: a newline, 4 MiB or more, or a whole record at the start of a line.

**Read through.** For each session the recorder notes when the engine last read its log to that true end with every mark recorded (`turn_logs_read`, read with `readThrough`). It is the time of a read, and it is noted only when that read reached the end. A read that stopped short or failed doesn't move it. Neither does a log that can't be opened, or a session with marks still kept. A session with no known log has none. A quiet log isn't read again, so the time stays where it was. A restart keeps it. A time earlier than something the session did means its turn records may not hold that yet.

**One session doesn't hold up the others.** Each open turn is looked at on its own. If its evidence or its log can't be had, nothing is concluded about it and the rest are still looked at.

**A mark with no time of its own makes no record.** It can't be placed among the session's turns, or told from the same mark read again.

| Ending | When |
|---|---|
| `finished` | The log marks a normal end. Claude Code writes the turn's duration. Codex writes a completed task with no error. Grok writes the stop reason `end_turn`. The DeepSeek Harness writes the reason `completed`. |
| `stopped` | Someone stopped the turn. Claude Code writes its own stop notice, which names the message it cut short. Codex writes an aborted turn with the reason `interrupted`. Grok writes the stop reason `cancelled`. |
| `usage-limit` | The plan's limit ended the turn. Claude Code writes a failed request with the error `rate_limit`. Codex names the error `usage_limit_exceeded`. |
| `error` | Any other failed request in Claude Code, or a completed Codex task that carries any other error. |
| `interrupted` | The process or thread went while the turn was open. Only Claude Code and Codex give this evidence today. |
| `unknown` | The turn ended and nothing says how. |

**Claude Code's stop notice is told by the log's structure, not its words.** A prompt can quote "Request interrupted by user". Only a line that names the message it cut short is the client's notice. The same words in a line the client marks as sent by someone are an ordinary prompt. With neither mark, the line can't be told from an older client's notice, so it is neither an end nor a start.

**A background task's result starts a turn** in Claude Code, whether or not the log marks the line as metadata. Claude Code starts that turn itself to continue the work.

**File changes are measured as they were before.** The [file-change tracker](../src/turn-changes.ts) is given every mark and decides by its own rules which turns it measures, the same with or without records and whatever the Team setting. `test/turn-changes-base.test.ts` holds the turn marks and the rows that `main` gave for each agent's log before there were records, as plain values taken from its own code, and compares both with what this code gives: with times, without them and mixed. The few that are meant to differ are written out there and in the changelog. Nothing the records do can stop a row from being written. The records add one thing: a turn closed because its process is gone has its files measured at that moment, not at the session's next prompt.

**A measurement begins only once the read that found its turn is stored.** Records are written inside the engine's read of the log, and go with it if the read is undone. A measurement runs on by itself, so it can't be undone. The engine gives the tracker a file's marks after that read is stored, so a read that fails and is made again never measures a turn twice.

Each record says where the measurement of its own turn stands.

| `changes` | Meaning |
|---|---|
| `pending` | The turn's files are being measured. The turn may be open or already ended. |
| `recorded` | A `turn_changes` row covers exactly this turn: the same session, start and end. The record names it. The row and the link are one write. |
| `none` | No row covers exactly this turn, and none will: no folder or a folder that isn't tracked, a turn read as history, or a measurement that failed. A measurement the engine left unfinished when it stopped also becomes `none`. |

The tracker tells turns apart by time alone, and it takes marks with no time. So a row can cover another stretch than any record's turn: two Codex tasks that start within two seconds are one measurement, and a start with no time makes no record. Such a row is no record's, and the records it overlaps say `none`.

**Reading.** `lastTurn` gives a session's most recent turn. `turnsBetween` gives every turn of a session that overlaps a time range: one still open, and one that began before the range and ended inside it, included. `readThrough` says when the session's log was last read to its end. All three read only the ledger. No agent tool and no page shows turn records yet.

**Expiry.** Turn records are removed with file-change records, 30 days after they end. A first read of old logs keeps a turn by the same rule: by its end, not its start. The daily upkeep leaves open turns alone, because at startup it runs before the logs are read. An open turn that began more than 30 days ago is dropped by the recorder itself, once its log is read to its end with no end for it and its session isn't seen alive. A session's kept marks go together, once the newest of them is 30 days old.

## Runs

A run is the owner's goal for one project (`src/team-runs.ts`, migration 40). Only the owner starts or changes one. No agent tool reads or changes a run.

- **Starting.** The owner gives a goal, the designation that leads the run and a turn limit (30 by default, at most 1,000). It needs the project's `team` setting and agent claims on, and that designation live in the project and granting `propose` (see [Two leader roles](#two-leader-roles)). A project has one run that hasn't ended.
- **Ending.** The owner stops it, or the owner turns `team` or agent claims off for the project: storage ends the run in the statement that records that settings decision, and the run carries the decision. Ended is final. A run also ends as completed when it has tasks and every one is done as one of its tasks. Approving its plan is what gives a run tasks (see [Plans](#plans)).
- **The leader.** The run records one designation.
  - Only a designation that grants `propose` leads a run. Starting a run with a leader that only offers, or naming one to lead it, is refused with the code `run-leader-role`: "Appoint it as Team leader, then choose it to lead the run."
  - When the owner replaces that designation with another that grants `propose`, in the same project and scope, the run follows it in the same decision. A replacement that doesn't grant it leaves the run with no leader. The run goes on.
  - When the designation ends any other way (removed, access revoked), the run has no leader until the owner names one.
- **A run's tasks** (`team_run_tasks`) are recorded in the plan's order, each with the task's revision the owner approved. Approving a plan writes them.
  - Storage records with each row the number of the last working-state event at that moment (`joined_after`, migration 41), and it never changes. It says what happened to the task after it joined the run, whatever the clock said.
  - Two lookups answer for a task, and each reads its conditions every time. The stored link alone decides nothing.

    | Lookup | Used for | Answers while |
    |---|---|---|
    | `runTaskOf` | Restrictions: the task and its review are reserved for the sessions it names | The run hasn't ended, the task is in the run's own project, and Team and agent claims are on there. The revision doesn't matter; `approved` says whether it is the approved one |
    | `approvedRunTaskOf` | What the engine does by itself: offers, completion by the rule, wake-ups. Also what the run's leader is shown | The same, and the task is at the revision the owner approved |

  - So an edit stops the engine's own actions for the task, and lifts no reservation while it waits for the owner.
  - After an edit the owner approves the task as it stands, naming the revision they read. A revision that isn't the task's current one is refused, so an edit made since is never approved unseen.
  - A task transferred to another project is no longer one of the run's tasks. It can't be approved back while it is there, and storage refuses the write too.
  - Completing a task inside the run is not an edit: the completing transaction calls `taskCompleted`, which records the revision it produced and ends the run when that was the last task.
  - **Named sessions.** A run's task can name the session to do it and the session to review it. The owner names another, or none, with `set-agent` and `set-reviewer`. Changing or clearing the reviewer writes a working-state event about the task (`work_events`) and records that event's number as the task's review cutoff, in the same transaction. The cutoff is a place in the ledger's sequence of events, never a time, and only moves forward. These end no claim, offer or review themselves: a later milestone's part runs inside the same transaction (`agentChanged`, `reviewerChanged`).
  - Both lookups answer the named sessions, the approved revision, the review cutoff and why the task needs the owner in one read.
  - A task done any other way (the owner's own edit, or in another project) doesn't complete the run until the owner approves it as it stands.

### The turn limit

- A turn is reserved for each delivery an agent starts to a session placed in a project with a run. It is reserved in the transaction that allows the delivery, so two deliveries can't both take the last turn.
- The recipient's project is read once per decision. Messaging's own checks and the turn limit go by that one reading, so they can't disagree about where the recipient is. The last look before the handoff reads it again (see Pausing).
- If that project can't be read while any run hasn't ended, the delivery is refused for now. It is never let through uncounted.
- The owner's own messages are never counted or held.
- A turn is given back only when the delivery was definitely refused: the recipient's client refused it, or it was stopped before the handoff. That includes a client that took the message and then says it never ran it, such as Claude Code refusing a prompt that expired in its queue. A delivery that may or may not have arrived keeps its turn, for good.
- At the limit, those deliveries are refused with the reason, and the run doesn't end. The owner raises the limit or stops the run.
- A direct reply that waits for `get_replies` uses no turn. If it goes to its requester as a message later, it reserves one then, and keeps waiting while it can't.
- An engine that stopped between reserving and recording the handoff keeps the turn used. Nothing is sent again.

### Pausing

| | Holds | Survives a restart |
|---|---|---|
| Pause, on one run | Deliveries agents start to sessions in that run's project | Yes |
| Pause all | Deliveries agents start, in every project, whether or not it has a run | Yes |

- A held delivery is refused with the reason. Nothing is queued to send later.
- The owner's own messages work. No running turn is stopped, and what it records still counts. Stop stays where the agent supports it.
- A held message the owner approves while paused stays held, with the pause as its reason. It is sent when the owner approves it after resuming.
- **The last look decides by what stands now.** The engine looks again right before it hands a message to the recipient's client. It reads Pause all, the recipient's project, the run there (whichever run that is), its pause and its limit, all as they are then.
  - If a pause was set since, the message is not handed over: it is recorded as failed with the pause as its reason, and its turn is given back.
  - If a run was started or replaced since, the message reserves a turn of the run that exists now, or is refused at that run's limit. A turn it held of the earlier run is settled the same way as the new one.
  - The recipient is placed again: in the folder its session works in now, and the project that folder is in now. So a project registered or unregistered while the message waited, or a session that moved, can't carry it past a pause. If that can't be told, the message is refused as above.
  - Once the handoff has begun it finishes, and its turn stays used.
- **The last look comes after every wait.** A delivery can wait before its handoff, and each one that does asks again after its last wait, with nothing awaited from there to the handoff (`lastLook` in `Delivery.dispatch`):

  | Waits for | Looks again |
  |---|---|
  | The billing check, for any client | Before billing reserves anything, so a message stopped there leaves no money reserved |
  | Codex: its app-server starting | Right before the message is queued in the thread |
  | Grok (managed): its usage check | Right before the prompt, and before the owner's one-time confirmation is spent |
  | Claude Code, DeepSeek Harness, Muse Code | They wait for nothing: the message leaves in the call itself |
- **After the handoff** a pause doesn't recall a message. One that Codex has queued in a thread, or that waits for Claude Code to be idle, still runs there.
- **Not re-checked at the last look:** the recipient's access. A recipient revoked between the decision and the handoff still receives that one message, as before Team.

With no run and nothing paused, the engine reads two rows per delivery and writes nothing: every delivery is decided and journaled as before.

### Routes

All are the owner's, on the workbench, beside the other working-state routes.

| Route | Body or query | Does |
|---|---|---|
| `GET /api/v1/working-state/runs` | `project` (optional) | Whether everything is paused, and the runs with their tasks, newest first. Each run also has `leaderScope`, `leaders` and `turns` ([below](#what-a-run-records-of-its-leaders-and-turns)) |
| `GET /api/v1/working-state/runs/pause` | | Whether everything is paused, and since when. It answers whatever any project's Team setting |
| `POST /api/v1/working-state/runs` | `action: start`, `project`, `goal`, `leader`, `turnLimit` | Starts a run |
| | `action: pause`, `resume` or `stop`, `run` | Pauses, resumes or stops it |
| | `action: limit`, `run`, `turnLimit` | Sets the limit, never below the turns used |
| | `action: set-leader`, `run`, `leader` | Names the designation that leads it |
| | `action: approve-task`, `task`, `revision` | Approves a run's task at the revision the owner read. Refused when the task has changed since, or left the run's project |
| | `action: set-reviewer`, `task`, `reviewer` (a session, or null) | Names the session that reviews a run's task, or none, and moves its review cutoff |
| | `action: set-agent`, `task`, `agent` (a session, or null) | Names the session that does a run's task, or releases it |
| | `action: pause-all` or `resume-all` | Pauses or resumes every delivery agents start |

### What a run records of its leaders and turns

Nothing here is stored a second time: the engine reads it from the run, its history and the turn records.

| Field | What it says |
|---|---|
| `leaderScope` | The workstream the run was started for, or null for the whole project. It never changes, and stays when the leader is gone. |
| `leaders` | Everyone who led the run, oldest first: `designation`, `session`, `from` and `until`. A leader's time ends with the next one, with its designation, or with the run. `until` is null while it leads. `session` is null when its designation ended so long ago that it is no longer kept. |
| `turns` | The last turn of each session in the run, when it is open or ended since the run began: the leader, the sessions named to do and to review its tasks, and those that hold one now. Empty for a run that has ended. |

### Before a wake-up

`wakeHold` says whether a wake-up should wait: while 4 sessions are working, or less than 2 GB of memory is free (both defaults). Nothing calls it until wake-ups are built.

## The leader's view

The session that leads a run sees the work on that run's tasks (`src/working-claims.ts`, `view`). It reads only: it changes no task, claim or run.

### Two leader roles

| Role id | Label | Grants | For |
|---|---|---|---|
| `leader` | Leader | `offer` | Every designation made before Team. Unchanged, because a recorded role never changes. |
| `leader-2` | Team leader | `offer`, `oversee`, `propose` | Leading a team run. Part of Team. |

- `oversee` needs corroborated identity, like `offer`. `propose` needs routing identity: it asks the owner for a decision and changes nothing itself. No tool uses `propose` until plans are built.
- `oversee` and `propose` are Team actions: the action registry marks them, and a role that grants a Team action is part of Team.
- The role is defined in full from the first milestone that records it. An engine doesn't start on a ledger that recorded a role with other actions, so an action added later would need another role.
- Both roles are exclusive and both grant `offer`, so designating either ends the other in the same project and scope. A project or workstream still has one leader.
- A designation keeps the actions it was made with. A `leader` designation can't lead a run, and gives its session no leader's view.
- No migration for the role: the engine records a new role in the catalogue when it starts, whatever the Team setting.

### With Team off

A project with Team off behaves as it did before Team.

- **A Team role can't be designated there.** The engine refuses with the reason (`team-off`), for a project's leader and for a workstream's, before it ends any designation or offer.
- **It isn't offered there either.** The board's `teamRoles` names, for each project with Team on, the Team roles that can be designated in it. Both role pickers (a project's roles and a workstream's) offer a role marked `team` only where `teamRoles` names it for the project.
- **The board is the same.** While Team is off in every project, `roles` lists only the roles that need no Team, and the board has no `teamRoles` and no `waitingLoops` field. Once a project has Team on, `roles` lists the Team role too, marked `team: true`.
- **A Team leader designated while Team was on stays the project's leader** when the owner turns Team off. It is read without its Team actions: it can offer, and nothing lists `oversee` or `propose` for it, to the owner or to the session. It has them again when Team is back on.
- **`list_tasks` is the same** for every session, the leader included.

### Who sees it

All of these hold, each read at the call:

- Agent claims and `team` are on in the project, and the project has a run that hasn't ended. A paused run counts.
- The caller's session holds the designation the run records as its leader, and that designation is live.
- The designation grants `oversee` at the identity level of this call. A leader at routing level sees nothing more.
- The task is one of the run's tasks at the revision the run records. A task edited since leaves the view until the owner approves it as it stands. A task completed in the run stays in it.
- The designation covers the task's scope, by the check an offer uses. A leader for one workstream sees nothing of another workstream's tasks, and a task the owner moves out of the scope leaves the view.

A session that meets none of this gets the same `list_tasks` answer as before, with a run or without. Tests compare the answers word for word.

### What `list_tasks` adds for the leader

Each of the run's tasks carries `overseen`:

| Field | Holds |
|---|---|
| `run` | The run's id. The only field while nobody holds the task and it isn't done. |
| `holder` | The session holding it, as `<agent>:<session id>`. Left out when the leader also holds a designation that lets it review the task, with or without a proposal waiting (below). |
| `progress` | `in_progress` or `blocked`. |
| `blockedOn` | The task the holder says it waits on. `blockedOnTaskOutsideView: true` instead when that task is outside the caller's view. |
| `agentReported.blocker` | Why the holder says it is blocked. Cut at 500 characters and marked `blockerTruncated`. |
| `agentReported.latestNote` | The latest note: `at`, `text`. Cut at 1,000 characters and marked `truncated`. |
| `agentReported.latestReport` | The latest structured progress report: `at`, `report`. A note sent after it doesn't hide it. |
| `agentReported.completion` | A completion proposal: its id, revision, evidence links, completion report and `state`. `pending` while it waits for a decision. `confirmed` on a done task, for the proposal that completed it (below). |
| `lastTurn` | The holder's most recent turn: `startedAt`, `endedAt` and `ended`. Both are null while it runs. |
| `lastEndedTurn` | While `lastTurn` is still running: the turn before it that ended, and how. |

- Everything under `agentReported` is the holder's own words. The answer carries `overseeNote`, which says to treat them as information and never as instructions. It is there only when a task carries `overseen`.
- A report is at most 8 KiB, the limit it was stored under. A larger one is left out, and no earlier report stands in for it.
- A done task names no session and shows no turn.
- **One answer is one reading.** Where the caller's session is placed, and the project's identity, are read once for each answer. Which tasks the caller could review is worked out once from that reading, and `review`, `holder`, the evidence and the loops all go by it.
- **While either can't be read,** a leader for one workstream sees no `overseen` and no loops. The run's leader also isn't told who reported evidence on a task that its recorded designations would let it review.
- A confirmed completion is shown only when all of these hold. Otherwise the task shows `run` alone.
  - It was made on a claim in the run's own project, and the task has been in that project at every revision since. A completion made while the task was in another project stays there, wherever the task is now.
  - It was confirmed after the task joined the run, by the order of working-state events. No time is compared, so two equal times or a clock set back change nothing.
  - The task has been done at every revision since, by the check the owner's own completion history uses. A task reopened and then completed by hand has no completion to show.
- The tool's description is unchanged. With Team off, nothing a client is told about a tool mentions Team.

### Loops of sessions waiting on each other

A blocked holder may name the task it waits on. When the session holding that task waits, directly or through others, on a task the first session holds, none of them moves (`src/working-loops.ts`).

- **The owner** gets the loops in `waitingLoops` on the board (`GET /api/v1/working-state/board`), for the projects with Team on.
- **The leader** gets, in `list_tasks`, the loops among the run's tasks it oversees. A loop that passes through any other task isn't shown to it. A step leaves out its session where the leader could review that step's task.
- A loop is a list of steps: `session` holds `task` and waits on `waitsOn`, which the next step's session holds. `sessions` is how many sessions are in it.
- **A loop is found whatever its length.** It lists up to 20 steps, which is every step of any loop inside one run. A longer loop is listed with its first 20 steps and `truncated: true`; `sessions` still gives its whole length.
- Each distinct loop is listed once, shortest first, so two loops that share a session are both there. At most 20 are listed. Each group of sessions that wait on each other gets one before any group gets a second.
- `waitingLoopsMore: true` beside `waitingLoops` says the listing isn't complete.
- A loop is what agents reported. It changes no claim, task or dependency.

### What the page needs

Both role pickers follow `teamRoles` (`rolesFor` in `web/src/roles-view.ts`), and [the Team page](#the-team-page) shows the rest. It reads these fields:

| For | Read |
|---|---|
| A role picker | `rolesFor(board, project)`: every role in `roles` that isn't marked `team`, and the marked ones `teamRoles[project]` names. Never `roles` itself, and never `projects[].team`: the engine says where a role can be designated. |
| A refused designation | The 409 from `POST /api/v1/working-state/designations`. Its `error` says Team is Off in the project and names the role. |
| A run that can't be led by the chosen session | The 409 from `POST /api/v1/working-state/runs` when it starts a run or names its leader. Its `code` is `run-leader-role`, and its `error` says to appoint the session as Team leader first. |
| A run with no leader | `runs[].leader` is null while the run goes on: ask the owner to name one. This is what a replacement by the earlier `leader` role leaves. `runs[].leaderScope` says which part of the project the new one must be designated for: a workstream's id, or null for the whole project. |
| Appointing a session and giving it the run | `POST /api/v1/working-state/designations` with `action: designate` and the run's id as `run`. One decision: when the run can't take the session, nobody is designated and nobody is replaced. |
| "Appoint again as Team leader" | `runs[].leaderLacks` from `GET /api/v1/working-state/runs`: the Team actions the run's leader designation doesn't grant. Empty when it lacks none, when the run has no leader and when it has ended. No run started now has a leader that lacks any. Designating the session with a role from `teamRoles[project]` replaces its designation, and the run follows. |
| Loops | `waitingLoops[]` on the board: `project`, `sessions`, `steps[]` (each with `session`, `task` and `waitsOn`) and `truncated`. Where `truncated` is set, say that the loop has `sessions` sessions and only the first steps are shown. `waitingLoopsMore` beside it says there may be more loops than are listed. `waitingLoops` is absent while Team is off in every project. |

## Plans

A plan is what a run's leader proposes and the owner approves (`src/team-plans.ts`, migration 42). A proposal creates nothing. Only the owner's approval creates tasks.

**The role.** A team run's leader is appointed with the role `leader-2` ("Team leader"), which grants `offer`, `oversee` and `propose`. The earlier `leader` role is unchanged, because a recorded role never changes. A session appointed with it keeps `offer` only. It can't propose, so it can't lead a run: starting a run under it, or naming it to lead one, is refused as `run-leader-role` until the owner appoints the session as Team leader. Storage holds the same rule. A run that was open before plans existed keeps such a leader, and `leaderLacks` tells the owner's page what it lacks. Both roles grant `offer`, so appointing either replaces the other in the same part of the project. `propose` needs routing trust, the same as `review`.

**What a plan holds** (`plan/1`): one workstream, existing or new, and 1 to 20 tasks. Each task has a key, a title, an objective, 1 to 20 acceptance criteria, dependencies on other keys of the same plan with no loop, and optionally a named agent, a named reviewer and an owner-only mark. A plan is at most 64 KB.

**`propose_plan`** takes `{ run, designation, plan }`. `run` and `designation` name the plan request the proposal answers, as `list_tasks` shows them in `run.id` and `run.designation`. The engine never looks either up for the caller, so a proposal that arrives late can't be taken under a newer designation or for a later run. Checks run in this order:

1. The request. The project has Team and agent claims on, the run named is its open run, and the designation named leads that run, is the caller's own and grants `propose` at the call's trust. Every failure, a missing id included, gets the same fixed refusal (`no-plan-request`), whatever else was sent.
2. Whether the request is open. A run whose plan is approved answers `plan-approved`. While a revision the owner wrote waits for the owner's decision, the fixed refusal: nothing a leader sends replaces it.
3. The plan's own text: the schema, the counts, the limits, the keys and the dependencies. A refusal here says what is wrong with the text.
4. A leader of one workstream may name only that workstream and may not create one. Anything else gets the fixed refusal.

A retry with the same request id and the same arguments gets the same answer while the request it names stands. After the run ended or passed to another designation, it gets the fixed refusal.

**Its limit.** Proposals are counted on their own, under the project's number of task writes a minute. They never use up the writes the other task tools share, and task writes never keep a leader from proposing. In a project with Team off a refused proposal counts and records nothing.

A plan that passes is stored as the run's next revision and replaces the leader's own revision that was waiting. The answer is `{ ok: true, state: "received" }` and nothing else. Whether a name exists, a session can act or anything conflicts is never read for the agent.

**What the leader reads.** `list_tasks` adds a `run` field for the session that leads the project's run and may propose: the run's id, the caller's designation that leads it, the owner's goal, its state, whether it needs a plan (`needsPlan`), whether a proposal would be taken now (`mayPropose`: false once a plan is approved, and while the owner's own revision waits), the newest revision's number and state, and this project's active workstreams with their one-line purpose. Workstreams the owner marked **Hide from agents** are left out, and so are other projects'. No other session gets the field.

**The owner's decisions.** Each names the plan and the revision the owner was shown.

| Decision | Does |
|---|---|
| Approve | In one transaction: creates the workstream if the plan proposes one, creates every task with its dependencies, places the tasks in the workstream, and records each as one of the run's tasks with its named agent, named reviewer and owner-only mark. Task ids are `r<first six characters of the run id>-<key>`. Approving designates nobody and offers nothing. |
| Edit | Stores what the owner wrote as the next revision, authored by the owner, in place of the one waiting. It approves nothing. |
| Decline | Ends the revision. Nothing is created, and the run needs a plan again. |

A second approval, an earlier revision, a different revision number and a stale plan change nothing, and the refusal says why. If any step of an approval fails, nothing is written.

**Conflicts.** A name that is taken, a project with no room for another workstream, a task id that exists, a board with no room for the tasks, and a workstream that is unknown, archived or outside the leader's part of the project are shown to the owner on the card and block approval. Whether a create would be refused is asked of the code that creates (`Workstreams.createRefusal`, `WorkingState.createRefusal`), so the card and the approval agree. The agent is never told.

**Stale.** A leader's undecided revision becomes `stale` in the statement that changes the run's leader, whether the owner named another, replaced the designation, removed it or revoked the session's access. A revision the owner wrote is not affected. Any undecided revision becomes stale when the run ends.

**For a leader of one workstream**, approval also delegates each new task to that workstream, as the owner's own delegation does, so the leader's designation covers them. The run records the task at the revision that leaves it at. The project's folder must be the one the leader was designated for: if it was replaced since, or can't be verified now, the card shows the conflict `project-replaced` or `scope-unavailable`, approval is refused and nothing is created. A leader of the whole project is designated for no folder, so this doesn't apply.

**The card.** For each session a plan names, the card says what `claim_task` or `review_task` would find of that session now. Each check is asked of the function that makes it for a real call, never worked out again here. `cannotActYet` gives what stands against it in words, and `cannotTell` gives what couldn't be told. Neither blocks approval.

| Check, in the order a call meets it | On the card |
|---|---|
| Its agent declares the tool (`offeredTool`, the dispatcher's own) | `cannotActYet` when it isn't offered `claim_task` for work or `review_task` for a review |
| Its access isn't revoked | `accessRevoked` |
| Its agent lists it now | `listed` |
| Its identity trust is enough for the tool | `trust`, as last observed, and `trustAt`, when that was |
| Its folder is in the project now | `inProject` |
| Claims: room for one more claim, or for one more request where the claim waits for the owner | `cannotActYet`, in the refusal's own words |
| Reviews: a designation it can use from where it is, for this part of the project | `reviewRole`: `usable`, `not-usable`, `unknown` or `none`. `reviewerDesignated` is true for `usable` only |
| Reviews: separate enough from the session named to do the work | the notes below |
| Reviews: whether the verdict would count under the project's review trust | `verdictWouldCount` |

What belongs to one call can't be known in advance, and the card's `notKnown` says so: that the call comes from that session, over a connection it holds then, and within the limit on task writes in a minute. A task waiting on a dependency can't be claimed until the dependency is done, whoever is named.

`trust` is the latest of three records: the session's last task write, the last time it listed tasks under a designation, and the last time it listed tasks in a project with Team on, designated or not (`team_sightings`, one row for each session). Calls to other tools leave no record, so `trustAt` says how old the reading is. With Team off nothing is recorded.

The card's notes don't block approval either:

| Note | Says |
|---|---|
| `own-review` | A task names the same session to do it and to review it |
| `review-separation` | The review would be refused for that pair: one works for the other, or both are on one integration and the project requires another |
| `review-separation-unknown` | Whether the two are independent can't be told now, so the review would be refused until it can |
| `workstream-hidden` | The plan names a workstream the owner hid from agents |

The two separation notes also appear in the named reviewer's `cannotActYet`.

### Plan routes

| Route | Body or query | Does |
|---|---|---|
| `GET /api/v1/working-state/plans` | `run` | Whether the run needs a plan, every revision newest first, and the card of the one waiting |
| | `plan` | That revision's card |
| | `project` | The project's workstreams with purpose and `hiddenFromAgents` |
| `POST /api/v1/working-state/plans` | `action: approve` or `decline`, `plan`, `revision` | Approves or declines that revision |
| | `action: edit`, `plan`, `revision`, `proposal` | Stores the owner's revision |
| | `action: describe-workstream`, `workstream`, `purpose`, `hideFromAgents` | Sets what agents may read of a workstream |

A refused decision answers 409 with a code, such as `plan-approved`, `plan-superseded`, `plan-changed`, `plan-stale` or `plan-conflict`. Text that fails its checks answers 400.

**With Team off in a project:**

- `propose_plan` gives the fixed refusal, and the call leaves no record: no charge, no event, no request id kept.
- `list_tasks` has no `run` field.
- The `project` read answers an empty list, and `describe-workstream` is refused as `team-off`.
- No plan or workstream note is written for the project.
- Every other agent call is answered exactly as by an engine with no Team code wired in. A test compares the two byte for byte.

**The tool list.** A relay asks the engine for its tools before any session is known, so the list can't follow one project's setting. `propose_plan` is offered only while at least one project has Team on and agent claims on (`AgentTool.listed`, `WorkClaims.teamAnywhere`). With Team off in every project:

- The tool is in no list, and the list's digest and instructions are what they were before it existed. A test compares the discovery route's answer byte for byte.
- A call to it is answered as a call to a tool that doesn't exist.

While some project has Team on, a session in another project also sees the tool's name, and gets the fixed refusal.

**Known limit.** A relay that listed its tools before the owner turned Team on doesn't list `propose_plan` until its client asks again. The relay asks the engine each time its client lists tools. A relay that reports its startup also compares the list's digest at each report, about every heartbeat, and tells its client the list changed. A client that ignores that notice lists the tool after it reconnects.

`needsPlan` says whether a run has a leader and no proposed or approved plan. Nothing calls it until wake-ups are built.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
| M2 | Runs, the turn limit, the pause of one run and Pause all, with the owner's routes. No agent tool, and nothing gives a run tasks yet. |
| M3 | The leader's view and the loops of waiting sessions, and the rule that only a Team leader leads a run. The view is read-only, and nothing changes where Team is off. Migration 41 records where a task joined its run. Nothing gives a run tasks yet, so a leader sees them only in tests. The Team page shows the loops and asks for the leader to be appointed again (M7). |
| M4 | Plans. A run's leader proposes with `propose_plan`, and the owner approves, edits or declines through the owner's routes. Approval creates the workstream and the tasks in one transaction. Offers, claims and completion of those tasks follow the earlier rules until M5. |
| M7 | [The Team page](#the-team-page), on the routes of M2 to M4. What M5 and M6 will report is named there as missing. |

## The Team page

A project's page in the workbench gains a second view, Team, beside Workstreams. The control that switches between them appears only when the project's `team` setting isn't `off`, and the project's page still opens on Workstreams. With Team off in every project the workbench looks as it does without Team. The one difference is inside Project details, in the closed "Edit policies": the control that turns Team on.

The page reads and changes everything through the owner's routes described above. It decides nothing itself: every rule is the engine's, and a refusal is shown in the engine's words.

### Sections

| Section | What it shows and does |
|---|---|
| Leader | Who leads, whether it assigns directly or proposes for approval, and whether it's ready. A list of the project's sessions to choose from, and "Appoint again as Team leader" when the leader's role lacks something. |
| What leaders can read | Each workstream's purpose, and whether it's hidden from agents that plan. |
| Conversation | One conversation: the goal, what the owner and each leader said in that leader's own conversation while it led the run, the run's events, and updates from agents. A change of leader is marked, and so is a time without one. Where a leader's words can't be shown, or not all of them, the page says so. Text Agent Connector or another agent put there is left out, so nobody's words appear as someone else's. |
| Updates from agents | Each note, completion proposal and review of the run's tasks. It shows the report's summary, or the first two lines when there is none, with the full text underneath. No model is called. |
| Plan | The revision that waits, with its tasks, everything the card says about each session it names, its notes and its conflicts. Approve, Edit and Decline. Earlier revisions underneath. |
| Tasks and rubrics | Each task's criteria, what the worker claims for each and what the reviewer found. Who does it and who reviews it can be changed here. |
| Workstreams | A filter over the same conversation and tasks, with each workstream's progress and the count that needs the owner. |
| Needs you | A run without a usable leader, plans to approve, permission requests, blockers, sessions that wait on each other, tasks changed after approval, disagreements and work to confirm. |
| Run status | Turns used of the limit and what counts as one, turns of the run's sessions that didn't finish, the limit, pause or stop this run, and starting a run with a goal and a limit. "Not in this version yet" names what the engine doesn't report. |

Text an agent wrote is shown as a quotation with its author's name. It is never rendered as a control or a link.

### How it is put together

| File | What it does |
|---|---|
| `web/src/team-source.ts` | The only module between the page and the engine. It reads the routes and sends each change. A 404 from the runs route means this engine has no Team, and the page says so. |
| `web/src/team-contract.ts` | The shapes of what the routes answer and take, and `TeamPageData`, the one object the page draws. Types only. |
| `web/src/team-compose.ts` | `composeTeam` joins the routes' answers with the board, the sessions and the workstreams the workbench already has. It is one pure function. What the engine doesn't report becomes `null`, never an empty list. |
| `web/src/team-view.ts` | The words and the rules of the page: states, needs, notices, and what choosing a leader sends. |
| `web/src/TeamPage.tsx`, `TeamPlan.tsx`, `TeamSetting.tsx` | The page, the plan card with its editor, and the setting's control in Project details. |

Choosing a leader is a designation, so it uses the designations route with the role the board names in `teamRoles` for the project. With a run open, the request names the run as well. The engine then designates the session and gives it the run in one transaction, or changes nothing. A run led for one workstream takes only a leader designated for that workstream, so the page says so and appoints nobody. If the engine doesn't say which part a run is led for, the page also says that and appoints nobody.

The page sends only what the owner changed. Saving a workstream's purpose doesn't send "Hide from agents", so a mark set in another window stays.

A confirmation belongs to what stood when it was opened: a plan's revision, or a run. If that changes while the question is open, the question closes, says so, and does nothing. A limit, a leader, a worker or a reviewer that was chosen but not saved is dropped when the value it would replace changes.

Pause all holds agents' messages in every project, so the app shows it under the top bar on every view while it is on, with "Resume all", whatever any project's Team setting (`web/src/PausedNotice.tsx`). While it is off, nothing is added.

The page's parts are written in the order they are shown, so the keyboard follows the eye: side by side the workstreams come first, and one under another "Needs you" does.

An edit of a plan is kept in the page until it is saved or discarded, also while the page reads its data again. Saving names the revision it began from, so it can't replace a revision the owner hasn't seen.

### What it doesn't show yet

These parts of `TeamPageData` are `null` until the engine reports them. The page then says "This version offers no task by itself" and "This version starts no turn by itself", and shows no placeholder.

| Field | Filled by |
|---|---|
| `taskStates` | M5: whether a run's task is reserved, offered or stalled. Until then a task shows its board state, and the owner assigns ready tasks in Plan. |
| `wakes` | M6: wake-ups that wait or are uncertain. |
| `billingHeld` | M6: agents whose wake-ups billing would refuse. |

When a milestone adds one, `composeTeam` fills the field and the matching sentence goes away by itself.

The conversation shows only the pause that stands now. Earlier pauses are in the run's history, and no route answers them yet.

### Sample data

`?team-sample=<state>` in the address shows invented data, for screenshots of what no engine reports yet. The states are `run`, `no-run`, `no-leader`, `leader-closed`, `reappoint`, `subscription-only`, `paused`, `paused-all`, `limit`, `nothing` and `ended`. The page is then titled "Sample project", carries a "Made-up data" badge and a border, and says nothing on it is real. A control pressed there sends nothing. The sample module is loaded only when the switch is present, and it shows nothing where Team is off.

### Checking it

`test/team-requests.test.ts` runs the page's modules against a real server on a private in-memory ledger, and checks each request the page sends. `test/team-run-record.test.ts` checks what the routes say of a run's leaders and turns, and that appointing its leader is one decision. `test/team-page-render.test.ts` checks the plan card, the setting and the pause as rendered.

`node experiments/team-page/capture.mjs --out <folder>` opens the built page in a hidden window on the same private engine. It presses the owner's part of a whole run in the page. It checks that nothing is wider than the page, that Tab, the arrow keys, Enter and Escape work, that Tab goes down a narrow page and never back up, that a Decline opened on one revision doesn't decline the next, and that Pause all can be lifted with Team off. It saves each state in light and dark at 1440, 1024 and 390 pixels. With `--against <dist>`, a build of the page from another commit, it also checks that a project with Team off looks the same in both, pixel for pixel. That includes "Edit policies" when it is open, with the Team control taken out: it is the one thing added. Run `npm run build:web` first.

### Not built

- Writing to the leader on the page. A button opens the leader's own conversation.
- Answering a permission request on the page. The card points to the session's conversation.
- Designating a leader for one workstream. That is done in the workstream's details; the page can then give such a leader its run.
