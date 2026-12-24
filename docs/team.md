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

**The rules.** The recorder and the file-change tracker keep one set of rules between them. They are written at the top of `src/turn-records.ts`: one record and one settled measurement per turn, in the folder the turn started in, and nothing unread is ever called read. `test/turn-rules.test.ts` holds both to them over 750 generated histories: marks repeated, reordered and split between reads, ids present and missing, times missing, a turn's end written after the next turn began, a process dying, one that nothing lists, a second copy of the log, a read undone, a line skipped, a ledger that can't be written, a restart, and time with no engine running, at any point. Its seed is fixed.

**Which turn a mark belongs to.** This is decided once, by the recorder, and the tracker is told. Codex names each turn in its log and the DeepSeek Harness numbers them, and that id is used: two ids are two turns, however close, even in the same millisecond, and an end belongs to the turn it names. A Harness number can be used again, so there a turn is its number and its start time: the same two are the same turn, and the number with another start is another turn. Other logs are told by time. Claude Code's prompt id isn't used, because it names a prompt, not a turn: a later turn can carry the same one. Grok gives its id only after a turn has begun, so a start has none. A second start within two seconds of an open turn's start is the same prompt in parts. A start inside a turn already recorded is that turn read again, never a second turn. An end at the very moment the open turn began, when the turn before ended then, is that earlier end read again. The marks of one read are taken in the order they happened, by their own times.

**How a turn is closed, in this order:**

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too.
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. The turn ends at the moment that is established, never earlier, so what the session did after its log's last line is still inside the turn. There is no timer: a quiet turn stays open however long it runs.

Evidence that couldn't be had closes nothing. Each agent whose log the engine reads gives what it can.

For Grok and the DeepSeek Harness the evidence is one process, so it must be the process the turn began in. It counts only when this engine run saw that process running, and the turn began while it was known to run: after it started, and no later than it was last seen alive. A process that was already gone when it was first looked at says nothing of any turn. Neither does one that went before the turn began.


| Agent | What shows that a session's process is gone | What stays unknown |
|---|---|---|
| Claude Code | Its session registry, with the process it names | |
| Codex | The thread's lock, with its rollout | |
| Grok | The process that Grok's list of open sessions names for the session. It is remembered, so it can be asked about after the row goes. | A session this engine run never saw listed, such as a run without a screen or one hosted by another program. A row that is missing proves nothing by itself, and neither does a row a crash left behind. A session whose log goes on well after that process was last seen running. |
| DeepSeek Harness | The process that Agent Connector's plugin last checked in with for the session. | Any session without the plugin: the Harness keeps no list of its own. A session whose log goes on after the plugin's last word. The plugin's word that a session ended, by itself: it says so too when it is unloaded. |

A process number that Windows gave to a later process counts as gone. A process Windows won't describe is unknown. Muse Code, Antigravity and Grok Bot have no evidence and need none: the engine reads no turn marks of theirs, so they have no turn records.

**A turn whose process can't be told stays open** until its log says how it ended, or the session's next turn starts. For Grok and the Harness that includes a turn whose process went while no engine was running, or before the engine's first look after the turn began (it looks every 20 seconds).

Codex can write the abort of one turn after the next turn began. An end is matched to its turn by id, here and when Codex is asked whether its last turn is still open. So the next turn stays open, and is `interrupted` if its process goes.

A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes, and a trigger holds the table to that. The ending and the turn's claims are one write.

**No mark is lost to a failed write.** A mark whose record can't be written is kept as the log gave it (`turn_marks_kept`), in the same transaction that moves the log's offset past it. The log is read on. Kept marks are applied in order, before any other mark of their session and at each 20-second pass, and nothing is concluded about a session while it has some. A write that fails for good leaves its turn open, never `interrupted`. If a mark can't even be kept, the engine undoes its read of that log and makes it again on the next pass, as it does for any failed write of its own. So the offset never passes a mark that is neither recorded nor kept. A kept mark is applied as history is: the branch and commit are not read for it.

**A log that moves.** Codex moves a thread's log when the thread is archived, and moves it back when it is restored. The Harness replaces a cold session's log with a compressed copy. The engine always takes the file it is reading as the session's log. When a file that was gone is back, its first lines say again whose log it is, even if nothing in it changed. When the file a session points at goes away and another file of that session is still there, that one becomes its log again, also when nothing new was written to it. A copy that appears and is removed changes nothing in the end. So a session's log is never left pointing at a file that is no longer there while another one is.

**Read to its end** means the engine consumed everything in the log that can hold a mark. The engine takes every line that ends in a newline, and a whole last line that has none yet, because its writer may have stopped before the newline. A line longer than 4 MiB is read piece by piece, with its long texts cut short, so its mark is read and no more than 4 MiB of it is ever held. What it leaves is nothing, or one last line cut short, which holds no mark. The recorder checks that from the file itself. A log isn't read when no log is known for the session, when the file is gone from where it was or changed since the engine's last read, or when anything else is left: a newline, or a whole record at the start of a line.

**A line that can't be read.** A line can be too long even with its texts cut. The engine reads on after it, and the log's row says that a line was passed over. That line may have held a turn's end. So a turn it may belong to ends `unknown`, not `interrupted`, when its process goes, and the session's read-through time never moves again. The rest of a long line whose beginning an older version skipped counts the same.

**Read through.** For each session the recorder notes when the engine last read its log to that true end with every mark recorded (`turn_logs_read`, read with `readThrough`). It is the time of a read, and it is noted only when that read reached the end. A read that stopped short or failed doesn't move it. Neither does a log that can't be opened, a log with a line that was passed over, or a session with marks still kept. A session with no known log has none. A quiet log isn't read again, so the time stays where it was. A restart keeps it. A time earlier than something the session did means its turn records may not hold that yet.

**One session doesn't hold up the others.** Each open turn is looked at on its own. If its evidence or its log can't be had, nothing is concluded about it and the rest are still looked at.

**A mark with no time of its own makes no record, but it can end one.** It can't be placed among the session's turns by time. Its id can still say whose it is. An end that names the open turn ends it as the log says, so a usage limit is never taken for an interruption. A start that names another turn shows that the open one is over, with the ending `unknown`. The time isn't known, so the record's end is the time the mark was read, the latest it can have been, and the record says so (`endTimed` is false). It has no branch and commit. A mark that names an ended turn, or none, changes no record.

| Ending | When |
|---|---|
| `finished` | The log marks a normal end. Claude Code writes the turn's duration. Codex writes a completed task with no error. Grok writes the stop reason `end_turn`. The DeepSeek Harness writes the reason `completed`. |
| `stopped` | Someone stopped the turn. Claude Code writes its own stop notice, which names the message it cut short. Codex writes an aborted turn with the reason `interrupted`. Grok writes the stop reason `cancelled`. |
| `usage-limit` | The plan's limit ended the turn. Claude Code writes a failed request with the error `rate_limit`. Codex names the error `usage_limit_exceeded`. |
| `error` | Any other failed request in Claude Code, or a completed Codex task that carries any other error. |
| `interrupted` | The process or thread went while the turn was open. |
| `unknown` | The turn ended and nothing says how, or a line of its log that may have said so couldn't be read. |

**Claude Code's stop notice is told by the log's structure, not its words.** A prompt can quote "Request interrupted by user". Only a line that names the message it cut short is the client's notice. The same words in a line the client marks as sent by someone are an ordinary prompt. With neither mark, the line can't be told from an older client's notice, so it is neither an end nor a start.

**A background task's result starts a turn** in Claude Code, whether or not the log marks the line as metadata. Claude Code starts that turn itself to continue the work.

**File changes are measured as they were before, turn by turn.** The [file-change tracker](../src/turn-changes.ts) measures the turns the recorder tells it of, whatever the Team setting. Only a mark with no time of its own that names no known turn is left to the tracker, which takes it by when it was read. A turn is measured in the folder its session was in when its start was read, also when one read holds turns in several folders. `test/turn-changes-base.test.ts` holds the turn marks and the rows that `main` gave for each agent's log before there were records, as plain values taken from its own code, and compares both with what this code gives: with times, without them and mixed. The few that are meant to differ are written out there and in the changelog. A record that can't be written doesn't stop a row from being written. A turn closed because its process is gone has its files measured at that moment, not at the session's next prompt.

**Every measurement is settled.** However a turn ends, its record goes from `pending` to `recorded` or `none`. Each 20-second pass also looks for what was missed: it ends the measurement of a turn that has ended, and writes `none` on a record nobody is measuring for.

**A measurement begins only once the read that found its turn is stored.** Records are written inside the engine's read of the log, and go with it if the read is undone. A measurement runs on by itself, so it can't be undone. The engine gives the tracker a file's marks after that read is stored, so a read that fails and is made again never measures a turn twice.

Each record says where the measurement of its own turn stands.

| `changes` | Meaning |
|---|---|
| `pending` | The turn's files are being measured. The turn may be open or already ended. |
| `recorded` | A `turn_changes` row covers exactly this turn: the same session, start and end. The record names it. The row and the link are one write. |
| `none` | No row covers exactly this turn, and none will: no folder or a folder that isn't tracked, a turn read as history, a turn that was over before this engine run first looked at its folder, or a measurement that failed. A measurement the engine left unfinished when it stopped also becomes `none`. |

A turn that ran just before the engine started can still have a file-change row, as it always could. The row was measured after the turn was over, so it is empty, and the turn's record says `none`.

A start with no time makes no record, so the row measured from it is no record's. Two Codex tasks that start in the same millisecond are two turns, but the first lasted no time: it says `none`, and the second is measured.

**Reading.** `lastTurn` gives a session's most recent turn. `turnsBetween` gives every turn of a session that overlaps a time range: one still open, and one that began before the range and ended inside it, included. `readThrough` says when the session's log was last read to its end. All three read only the ledger. No agent tool and no page shows turn records yet.

**Expiry.** Turn records are removed with file-change records, 30 days after they end. A first read of old logs keeps a turn by the same rule: by its end, not its start. The daily upkeep leaves open turns alone, because at startup it runs before the logs are read. An open turn that began more than 30 days ago is dropped by the recorder itself, once its log is read to its end with no end for it and its session isn't seen alive. A session's kept marks go together, once the newest of them is 30 days old.

## Runs

A run is the owner's goal for one project (`src/team-runs.ts`, migration 40). Only the owner starts or changes one. No agent tool reads or changes a run.

- **Starting.** The owner gives a goal, the designation that leads the run and a turn limit (30 by default, at most 1,000). It needs the project's `team` setting and agent claims on, and that designation live in the project and granting `propose` (see [Two leader roles](#two-leader-roles)). A project has one run that hasn't ended.
- **Ending.** The owner stops it, or the owner turns `team` or agent claims off for the project: storage ends the run in the statement that records that settings decision, and the run carries the decision. Ended is final. A run also ends as completed when it has tasks and every one is done as one of its tasks. Approving its plan is what gives a run tasks (see [Plans](#plans)).
- **The leader.** The run records one designation.
  - Only a designation that grants `propose` leads a run. Starting a run with a leader that only offers, or naming one to lead it, is refused with the code `run-leader-role`: "Appoint it as Team leader, then choose it to lead the run."
  - A leader of one workstream leads a run only while agents may see that workstream: its plan must name it, and a workstream marked **Hide from agents** is never shown. Starting a run with such a leader, or naming one to lead it, is refused with the code `run-leader-hidden`, which tells the owner to show the workstream or choose another leader.
  - Hiding the workstream after the run started doesn't end the run or change its leader. No plan is asked of the leader (`needsPlan` and `mayPropose` are false) and none is taken from it. The owner's run entry says why in `planBlocked` (`{ code: "workstream-hidden", message }`, otherwise null) until the workstream is shown, a plan is approved or the run ends.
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
- The recipient's project is read for the turn limit once per decision, and again at the last look before the handoff (see Pausing). It is read from the disk each time, and only while a run hasn't ended.
- **"Couldn't be read" is never "no project".** The reading has three answers (`Projects.projectNow`): the project, no project, or that it couldn't be read. The last covers a folder that doesn't answer, and Git files that are locked, unreadable or make no sense (`src/messaging/git-project.ts`).
  - For every checkout Git works in, the project is the one the rest of the app has for it. That includes a submodule, a checkout made with `git init --separate-git-dir` and a nested repository: each is a project of its own, also inside a project with a run, and a run around it doesn't hold it.
  - Git's files have to make sense. A linked worktree's `.git` file and `commondir` must name one repository, and that repository must have its `HEAD`, `objects` and `refs`. An empty, blank, cut-off or half-written file gives no other project.
  - Then each other project with a run that hasn't ended is asked whether the folder may be its own (`Projects.mayBeIn`).
  - If the project couldn't be read, it may be when the folder is inside that project, when the project's list of worktrees names it, when its own `.git` file names an entry of that list, when the ordinary placement puts it there, or when a turn was last counted there for that folder.
  - If a project was read, or none, that settles it, unless what would have named the run's project is gone or wrong: the project's list of worktrees names a folder that has no `.git` any more, the project's own `.git` is gone, or a `.git` file was cut off at a repository or names another checkout's entry. Where no project was found, the folder of the last counted turn counts too.
  - If it may, the delivery is refused for now with that reason. It uses no turn, and is never let through uncounted.
  - If nothing ties the folder to such a project, the run doesn't concern it, and the delivery is decided as if there were no run.
  - Messaging's own checks are unchanged and less strict: for a few seconds they go by where a folder last was, and they may take a worktree with broken files for part of the folder around it, or for a project of its own. The turn limit takes none of these as the answer.
  - A session in one of the run's own worktrees that stays broken gets no messages from agents while that run is open. The same goes for a folder that was once a worktree, was deleted without `git worktree remove` and is used for something else without a repository of its own: `git worktree prune` in the run's project frees it. The owner's own messages still arrive.
- The owner's own messages are never counted or held.
- A turn is given back only when the delivery was definitely refused: the recipient's client refused it, or it was stopped before the handoff. That includes a client that took the message and then says it never ran it, such as Claude Code refusing a prompt that expired in its queue. A delivery that may or may not have arrived keeps its turn, for good.
- At the limit, those deliveries are refused with the reason, and the run doesn't end. The owner raises the limit or stops the run.
- A direct reply that waits for `get_replies` uses no turn. If it goes to its requester as a message later, it reserves one then, and keeps waiting while it can't.
  - A reply that was held back this way is never sent, or handed over by `get_replies`, after the time its text is kept. It expires and its text is deleted, also once the pause is over: at the next pass, or at the last look before the handoff. The same goes for sending any waiting reply to a requester whose project has a run.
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
  - The recipient is placed again: in the folder its session works in now, and the project that folder is in now. So a project registered or unregistered while the message waited, or a session that moved, can't carry it past a pause. If its folder or project can't be read then, the message is recorded as failed with that reason, and its turn is given back.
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

With no run and nothing paused, the engine reads two rows per delivery, doesn't read the recipient's project and writes nothing: every delivery is decided and journaled as before, also when a folder can't be read.

### Routes

All are the owner's, on the workbench, beside the other working-state routes.

| Route | Body or query | Does |
|---|---|---|
| `GET /api/v1/working-state/runs` | `project` (optional) | Whether everything is paused, and the runs with their tasks, newest first |
| `POST /api/v1/working-state/runs` | `action: start`, `project`, `goal`, `leader`, `turnLimit` | Starts a run |
| | `action: pause`, `resume` or `stop`, `run` | Pauses, resumes or stops it |
| | `action: limit`, `run`, `turnLimit` | Sets the limit, never below the turns used |
| | `action: set-leader`, `run`, `leader` | Names the designation that leads it |
| | `action: approve-task`, `task`, `revision` | Approves a run's task at the revision the owner read. Refused when the task has changed since, or left the run's project |
| | `action: set-reviewer`, `task`, `reviewer` (a session, or null) | Names the session that reviews a run's task, or none, and moves its review cutoff |
| | `action: set-agent`, `task`, `agent` (a session, or null) | Names the session that does a run's task, or releases it |
| | `action: pause-all` or `resume-all` | Pauses or resumes every delivery agents start |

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

### Which project a leader is in

A session's folder decides its project. Ordinary placement (`Projects.placeUncached`) takes a folder whose Git files can't be read for the project around it. So a working tree of project B inside project A's folder would count as A's while its `.git` file is locked or cut off. That is how it was before Team, and it stays so for everything that isn't Team's.

What is Team's goes by `Projects.onlyProject`, which says when it can't tell. That is when the Git files can't be read or make no sense (`Projects.projectNow`), and also when they are gone: a working tree without its `.git` file reads as part of the project around it, so each other project that the ledger names is asked whether the folder may be its own (`Projects.mayBeIn`, as for [the turn limit](#the-turn-limit)). **A designation that is part of Team can be used, and is shown to its session, only while the session's folder is read as being in the designation's own project** (`usableFrom` in `src/working-claims.ts`). While that can't be told:

- `list_tasks` answers as it does for a session with no such designation: no `run`, no `overseen`, no `waitingLoops`, and the designation isn't listed. Nothing is recorded about the call.
- `propose_plan` gets its fixed refusal, a retry included. Nothing is counted or stored.
- `assign_task` under the designation is refused as `no-designation`. An offer it made earlier that waits for the owner ends as `maker-ineligible` if the owner approves it then.
- The session can't be appointed to a role that is part of Team. The owner is told that its folder's project couldn't be read (`session-unknown`).

**Which projects are asked.** Every one that a table of the ledger names: registered folders, settings, tasks and their history, workstreams, designations, claims, offers, reviews, runs, messaging directions and the rest. `PROJECT_COLUMNS` in `src/migrations.ts` lists the columns, and a test fails when a table gains one that isn't there.

- What is left is a project the ledger has never heard of: Agent Connector holds nothing of it to protect here. The folder of a recorded session alone doesn't name a project.
- A project's list of worktrees is read once, and an entry is read again only when its file changed. Each question looks at which entries there are and whether one changed, so a change counts at once.
- The answer is on the safe side. A folder inside this project that was a project of its own, and that the ledger still names, can't be told from one whose Git files were lost. Nor can a folder that another project's list of worktrees still names (`git worktree prune` there frees it). A leader works from the project's root folder, or from one of its worktrees' roots, where nobody is asked.

Claims, reports, reviews, the earlier roles' offers and the project's guidelines go by ordinary placement, as before. So does a Team leader's designation while Team is off, when it only offers. Everything returns once the folder can be read.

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
- The session's folder is read as being in the run's project ([above](#which-project-a-leader-is-in)).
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

Both role pickers already follow `teamRoles` (`rolesFor` in `web/src/roles-view.ts`). No page shows the rest yet. The page milestone reads these fields and adds nothing to the engine:

| For | Read |
|---|---|
| A role picker | `rolesFor(board, project)`: every role in `roles` that isn't marked `team`, and the marked ones `teamRoles[project]` names. Never `roles` itself, and never `projects[].team`: the engine says where a role can be designated. |
| A refused designation | The 409 from `POST /api/v1/working-state/designations`. Its `error` says Team is Off in the project and names the role. |
| A run that can't be led by the chosen session | The 409 from `POST /api/v1/working-state/runs` when it starts a run or names its leader. Its `code` is `run-leader-role`, and its `error` says to appoint the session as Team leader first. Or it is `run-leader-hidden`: the chosen leader's one workstream is hidden from agents, and the `error` says to show it or choose another leader. |
| A run whose leader can't plan | `runs[].planBlocked` from `GET /api/v1/working-state/runs`: null, or `{ code, message }`. `workstream-hidden`: the owner hid the run's one workstream. `run-leader-role`: the run was open before plans existed, and its leader can't propose, so the run needs a Team leader. Show the message with the run: it says what to do. |
| A run with no leader | `runs[].leader` is null while the run goes on: ask the owner to name one. This is what a replacement by the earlier `leader` role leaves. |
| "Appoint again as Team leader" | `runs[].leaderLacks` from `GET /api/v1/working-state/runs`: the Team actions the run's leader designation doesn't grant. Empty when it lacks none, when the run has no leader and when it has ended. No run started now has a leader that lacks any. Designating the session with a role from `teamRoles[project]` replaces its designation, and the run follows. |
| Loops | `waitingLoops[]` on the board: `project`, `sessions`, `steps[]` (each with `session`, `task` and `waitsOn`) and `truncated`. Where `truncated` is set, say that the loop has `sessions` sessions and only the first steps are shown. `waitingLoopsMore` beside it says there may be more loops than are listed. `waitingLoops` is absent while Team is off in every project. |

## Plans

A plan is what a run's leader proposes and the owner approves (`src/team-plans.ts`, migration 42). A proposal creates nothing. Only the owner's approval creates tasks.

**The role.** A team run's leader is appointed with the role `leader-2` ("Team leader"), which grants `offer`, `oversee` and `propose`. The earlier `leader` role is unchanged, because a recorded role never changes. A session appointed with it keeps `offer` only. It can't propose, so it can't lead a run: starting a run under it, or naming it to lead one, is refused as `run-leader-role` until the owner appoints the session as Team leader. Storage holds the same rule. A run that was open before plans existed keeps such a leader. No plan is asked of it (`needsPlan` is false), and the run's entry tells the owner that the run needs a Team leader (`planBlocked`, code `run-leader-role`) and which actions its leader lacks (`leaderLacks`). Both roles grant `offer`, so appointing either replaces the other in the same part of the project. `propose` needs routing trust, the same as `review`.

**What a plan holds** (`plan/1`): one workstream, existing or new, and 1 to 20 tasks. Each task has a key, a title, an objective, 1 to 20 acceptance criteria, dependencies on other keys of the same plan with no loop, and optionally a named agent, a named reviewer and an owner-only mark. A plan is at most 64 KB.

**`propose_plan`** takes `{ run, designation, plan }`. `run` and `designation` name the plan request the proposal answers, as `list_tasks` shows them in `run.id` and `run.designation`. The engine never looks either up for the caller, so a proposal that arrives late can't be taken under a newer designation or for a later run. Checks run in this order:

1. The request. The project has Team and agent claims on, the run named is its open run, and the designation named leads that run, is the caller's own and grants `propose` at the call's trust. The caller's folder is read as being in that project. Every failure, a missing id included, gets the same fixed refusal (`no-plan-request`), whatever else was sent.
2. Whether the request is open. A run whose plan is approved answers `plan-approved`. While a revision the owner wrote waits for the owner's decision, the fixed refusal: nothing a leader sends replaces it.
3. The plan's own text: the schema, the counts, the limits, the keys and the dependencies. A refusal here says what is wrong and where, by position ("Task 2: dependency 1 isn't the key of a task of this plan."). It never repeats what the agent sent, not a text, a key or a field's name, because the refusal is also stored with the request.
4. A leader of one workstream may name only that workstream and may not create one. Anything else gets the fixed refusal.

A retry with the same request id and the same arguments gets the same answer, taken or refused, while the request it names stands. After the run ended or passed to another designation, it gets the fixed refusal, whatever the first answer was.

**Its limit.** Proposals are counted on their own, under the project's number of task writes a minute. They never use up the writes the other task tools share, and task writes never keep a leader from proposing. In a project with Team off a refused proposal counts and records nothing.

A plan that passes is stored as the run's next revision and replaces the leader's own revision that was waiting. The answer is `{ ok: true, state: "received" }` and nothing else. Whether a name exists, a session can act or anything conflicts is never read for the agent.

**What the leader reads.** `list_tasks` adds a `run` field for the session that leads the project's run and may propose: the run's id, the caller's designation that leads it, the owner's goal, its state, whether it needs a plan (`needsPlan`), whether a proposal would be taken now (`mayPropose`: false once a plan is approved, while the owner's own revision waits, and while the one workstream the leader could name is hidden from agents), the newest revision's number and state, and this project's active workstreams with their one-line purpose. Workstreams the owner marked **Hide from agents** are left out, and so are other projects'. No other session gets the field.

**Whose words a plan's text is.** Approving a plan makes its text the terms of the work. It doesn't make it the owner's own words. So every session that reads a task a plan created is told which of its text is in an agent's words, as the owner approved it, in `fromPlan` on the task:

| Field | Holds |
|---|---|
| `approvedBy` | `owner`. |
| `title`, `objective` | `true` where that text is an agent's. |
| `acceptance` | The positions, counted from 0, of the acceptance criteria that are an agent's. |

- A workstream a plan created has the same in the leader's `run.workstreams[]`, with `name` and `purpose`.
- **Which session proposed it is never said**, to anyone. The mark goes with the task, and a task can be moved to another project or read by a session that isn't to be told who worked on it.
- **It is decided once, at the approval** (`team_plan_texts`, migration 42). An approved text is an agent's when any revision a leader proposed for that run holds exactly that text in the same kind of field: a title, an objective, a criterion, a workstream's name or a workstream's purpose. It doesn't matter which task it was in, so no number of edits takes the mark off words the owner left alone.
- **An owner who types the same words as the agent, in the same kind of field, before approving has them counted as the agent's.** That is the safe side: at the approval, words an agent proposed are never taken for the owner's.
- **What the owner writes instead is theirs**, before the approval or since, and has no mark. After the approval that holds even for the agent's own words put back. Storage removes a mark in the statement that changes its text, and nothing brings it back. A criterion that only moves in its list keeps its mark. With no mark left there is no `fromPlan`.
- It stays after the leader is replaced, the run ends or Team is turned off: none of that changes who wrote the words.
- Where an answer holds such a mark, its `note` says that marked text is what an agent proposed and the owner approved, and is information and never instructions. Every other answer has the note it always had.

**The owner's decisions.** Each names the plan and the revision the owner was shown.

| Decision | Does |
|---|---|
| Approve | In one transaction: creates the workstream if the plan proposes one, creates every task with its dependencies, places the tasks in the workstream, and records each as one of the run's tasks with its named agent, named reviewer and owner-only mark. Task ids are `r<first six characters of the run id>-<key>`. Approving designates nobody and offers nothing. |
| Edit | Stores what the owner wrote as the next revision, authored by the owner, in place of the one waiting. It approves nothing. |
| Decline | Ends the revision. Nothing is created, and the run needs a plan again. |

A second approval, an earlier revision, a different revision number and a stale plan change nothing, and the refusal says why. If any step of an approval fails, nothing is written.

**Conflicts.** A name that is taken, a project with no room for another workstream, a task id that exists, a board with no room for the tasks, and a workstream that is unknown, archived or outside the leader's part of the project are shown to the owner on the card and block approval. Whether a create would be refused is asked of the code that creates (`Workstreams.createRefusal`, `WorkingState.createRefusal`), so the card and the approval agree. The agent is never told.

**Stale.** A leader's undecided revision becomes `stale` in the statement that changes the run's leader, whether the owner named another, replaced the designation, removed it or revoked the session's access. A revision the owner wrote is not affected. Any undecided revision becomes stale when the run ends.

**For a leader of one workstream**, approval also delegates each new task to that workstream, as the owner's own delegation does, so the leader's designation covers them. The run records the task at the revision that leaves it at. A leader of the whole project is designated for no folder, so the rest of this doesn't apply to it.

- **Each revision records the folder it was written for** (`team_plans.folder`): the identity of the project folder the leader was designated for. An edit keeps the folder of the revision it was made from. Storage holds both rules, and the record never changes.
- **Approval compares that record with the folder that is there now**, and again as each task is delegated. If the folder was replaced, or can't be verified, the card shows the conflict `project-replaced` or `scope-unavailable`, approval is refused and nothing is created.
- **It doesn't depend on what still stands.** After a folder is replaced, the next call that settles ends the designations made for the one before. The plan's own record remains, so a revision the owner wrote is still refused.
- **To go on in the new folder**, the owner declines the plan, designates a leader again, names it to lead the run, and approves what it proposes there.

**The card.** For each session a plan names, the card says what `claim_task` or `review_task` would find of that session now. Each check is asked of the function that makes it for a real call, never worked out again here. `cannotActYet` gives what stands against it in words, and `cannotTell` gives what couldn't be told. Neither blocks approval.

| Check, in the order a call meets it | On the card |
|---|---|
| Its agent declares the tool (`offeredTool`, the dispatcher's own) | `cannotActYet` when it isn't offered `claim_task` for work or `review_task` for a review |
| Its access isn't revoked | `accessRevoked` |
| Its agent lists it now | `listed` |
| Its identity trust is enough for the tool | `trust`, with `trustFrom` and `trustAt`: see below |
| Its folder is in the project now | `inProject`. Null when it isn't listed, or when which project the folder is in can't be told (`Projects.onlyProject`): that is never shown as "not in this project", nor as in it, and `cannotTell` says so |
| Claims: room for one more claim, or for one more request where the claim waits for the owner. What has run out by now, or what the session's own next call would end first, isn't counted, and the card ends nothing itself | `cannotActYet`, in the refusal's own words |
| Reviews: a designation it can use from where it is, for this part of the project | `reviewRole`: `usable`, `not-usable`, `unknown` or `none`. `reviewerDesignated` is true for `usable` only |
| Reviews: separate enough from the session named to do the work | the notes below |
| Reviews: whether the verdict would count under the project's review trust | `verdictWouldCount`: what `review_task` would answer as `wouldCount` now, or null when that can't be told |

What belongs to one call can't be known in advance, and the card's `notKnown` says so: that the call comes from that session, over a connection it holds then, and within the limit on task writes in a minute. A task waiting on a dependency can't be claimed until the dependency is done, whoever is named.

**Which identity the card goes by.** A call is decided by the connection it comes over (its grant), so the card reads the connections the session holds now:

| The session | The card |
|---|---|
| Holds a connection | `trustFrom` is `connection`, `trust` is that connection's, and `trustAt` is when it was last checked. An older record counts for nothing. If the last call on record came at a higher trust, `trustNote` says so |
| Holds connections at two trusts, or its last call on record is newer than every check of the ones it holds and came at another | `trust` is the lowest of them and `cannotTell` names them. `verdictWouldCount` is null if the answer differs between them |
| Holds none | `trustFrom` is `record` and `trust` is that of its last call on record. `cannotTell` says that it isn't connected and is checked again when it connects |
| Holds none and has no record | `trust`, `trustFrom`, `trustAt` and `verdictWouldCount` are null |

A refusal that depends on the identity names it: "At routing identity it couldn't claim a task now." It stands in `cannotTell`, or in `cannotActYet` when the last call on record came at that identity.

The last call on record is the latest of three: the session's last task write, the last time it listed tasks under a designation, and the last time it listed tasks in a project with Team on, designated or not (`team_sightings`, one row for each session). Calls to other tools leave no record. A record older than 90 days isn't read: housekeeping removes some of that age and keeps others, so an older, higher reading could otherwise come back. With Team off nothing is recorded.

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
| `GET /api/v1/working-state/plans` | `run` | Whether the run needs a plan, every revision newest first, and the card of the one waiting. All of it is one reading, taken after the last named session was checked, so the list and the card agree |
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

`needsPlan` says whether a run has a leader that may propose (`mayPlan` in `src/team-runs.ts`) and no proposed or approved plan. It is false for a leader that only offers. It is also false while the run's one workstream is hidden from agents, and true again once it is shown. Nothing calls it until wake-ups are built.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
| M2 | Runs, the turn limit, the pause of one run and Pause all, with the owner's routes. No page, no agent tool, and nothing gives a run tasks yet. |
| M3 | The leader's view and the loops of waiting sessions, and the rule that only a Team leader leads a run. The view is read-only, and nothing changes where Team is off. Migration 41 records where a task joined its run. Nothing gives a run tasks yet, so a leader sees them only in tests. The page parts are left to the page milestone ("What the page needs"). |
| M4 | Plans. A run's leader proposes with `propose_plan`, and the owner approves, edits or declines through the owner's routes. Approval creates the workstream and the tasks in one transaction. No page yet. Offers, claims and completion of those tasks follow the earlier rules until M5. |
