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

**The rules.** The recorder and the file-change tracker keep one set of rules between them. They are written at the top of `src/turn-records.ts`: one record and one settled measurement per turn, in the folder the turn started in, and nothing unread is ever called read. `test/turn-rules.test.ts` holds both to them over 900 generated histories. Each is what really happened to a few turns, and what is recorded is compared with that, never with the recorder's own rules. Where the log can't tell, the only answers allowed are `unknown` and `none`. On the way marks are repeated and split between reads, ids are present, missing or used again, times are missing, a turn's end is written after the next turn began, the computer's clock is set back and forward, snapshots take a while, a process dies, nothing lists it, a second copy of the log appears, a session goes on in a copy that can't be read or found at first, a read is undone, a line is skipped, the ledger can't be written, the engine restarts or is down for a time, the upgrade comes in the middle of a turn, a sub-agent writes a log beside the session's, and weeks pass, to either side of the 30 days. Its seed is fixed.

**Which turn a mark belongs to.** This is decided once, by the recorder, and the tracker is told. Codex names each turn in its log and the DeepSeek Harness numbers them, and that id is used: two ids are two turns, however close, even in the same millisecond, and an end belongs to the turn it names. A Harness number can be used again, so there a turn is its number and its start time: the same two are the same turn, and the number with another start is another turn. Its end is the end of the last turn that has the number. Claude Code's prompt id isn't used, because it names a prompt, not a turn: a later turn can carry the same one. Grok gives its id only after a turn has begun, so a start has none. Without names, an end is the open turn's, and a second start within two seconds of its start is the same prompt in parts.

**The log's order says what came first, never the times.** The computer's clock can be set back while a turn runs, so its end can carry an earlier time than its start. It ends the turn all the same. The record then ends at the time the mark was read, or at the turn's start if that is later, and says that the time isn't the log's (`endTimed` is false). Times only tell a mark from the same mark read again, and one prompt's parts from the next prompt. Every mark read is stored for that (`turn_marks`, for 30 days). A start that is written again after its turn ended doesn't open the turn again.

**What isn't known any more.** What a log said before there were turn records was never stored, and marks older than 30 days are removed. For each session the ledger notes up to what time that is so (`before_at` in `session_files`). A start dated by then is taken for an old line written again, and makes no record. An end that may belong to a turn from then is not guessed.

**When it can't be told whose an end is**, it is not guessed. That is so for an end without a time or a name, for one dated before the open turn began while an earlier turn has no end in the log, and for one after a line that nobody could read. The open turn then stays open, or ends `unknown`, and is never called `interrupted`.

**How a turn is closed, in this order:**

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too.
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`. Its own end can still come, and names it: Codex writes the abort of one turn after the next one began. Then the record takes how it ended from the log, once. When it ended stays as it was.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. It also needs every file that may hold more of the session to be read to its end: each file known for it, and each file of that agent of which nobody knows yet whose it is. New files are looked for once more just before the turn is closed. In that same step every known file is checked again, and one that has grown is read first. A read that failed counts as not read. The turn ends at the moment that is established, never earlier, so what the session did after its log's last line is still inside the turn. There is no timer: a quiet turn stays open however long it runs. If the log's own end is read later after all, in a copy that turned up for example, the log is right. The record then says how the turn ended, and the end it had is kept, with `endTimed` false. The claims it held are worked out again up to the time the log gives, or up to the next turn's start if that is all there is. So a claim taken in the next turn is never counted for both. The file-change tracker and anything else that measures turns is told. If what turns up can't be read, or can't be told to be that turn's end, `interrupted` becomes `unknown`. So it does if the next turn's start turns up in a file that wasn't read by then, because the turn may have been over before its process went.

Evidence that couldn't be had closes nothing. Each agent whose log the engine reads gives what it can.

For Grok and the DeepSeek Harness the evidence is one process, so it must be the process the turn began in. It counts only when this engine run saw that process running, and the turn began while it was known to run: after it started, and no later than it was last seen alive. A process that was already gone when it was first looked at says nothing of any turn. Neither does one that went before the turn began. Where this engine run read the turn's start, the order is told by a clock that nobody sets, so setting the computer's clock doesn't delay it.


| Agent | What shows that a session's process is gone | What stays unknown |
|---|---|---|
| Claude Code | Its session registry, with the process it names | |
| Codex | The thread's lock, with its rollout | |
| Grok | The process that Grok's list of open sessions names for the session. It is remembered, so it can be asked about after the row goes. | A session this engine run never saw listed, such as a run without a screen or one hosted by another program. A row that is missing proves nothing by itself, and neither does a row a crash left behind. A session whose log goes on well after that process was last seen running. |
| DeepSeek Harness | The process that Agent Connector's plugin last checked in with for the session. | Any session without the plugin: the Harness keeps no list of its own. A session whose log goes on after the plugin's last word. The plugin's word that a session ended, by itself: it says so too when it is unloaded. |

A process number that Windows gave to a later process counts as gone. A process Windows won't describe is unknown. Muse Code, Antigravity and Grok Bot have no evidence and need none: the engine reads no turn marks of theirs, so they have no turn records.

**A turn whose process can't be told stays open** until its log says how it ended, or the session's next turn starts. For Grok and the Harness that includes a turn whose process went while no engine was running, or before the engine's first look after the turn began (it looks every 20 seconds).

Codex can write the abort of one turn after the next turn began. An end is matched to its turn by id. So the next turn stays open, and is `interrupted` if its process goes. An end that names a turn nothing is known of, such as one from before the upgrade, ends nothing.

A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes, but for the two cases above, once each, and a trigger holds the table to that. The ending and the turn's claims are one write.

**When a turn's file changes count as its own.** A record says `recorded` only when the first snapshot of the folder is known to have been taken while the turn was open. An end with its own time must be later than the moment that snapshot was done, by a clock nobody sets. Any other end needs the runtime to have been seen busy in this turn after the snapshot. Two marks that arrive in one read, right after the engine started for example, are measured too late: both snapshots are of what the turn left. The file-change record is written as before, and the turn's record says `none`. So does the record of a turn that only the next one's start ended, because nothing says when it was over.

**No mark is lost to a failed write.** A mark whose record can't be written waits as the log gave it (in `turn_marks`), in the same transaction that moves the log's offset past it. The log is read on. Waiting marks are applied in order, before any other mark of their session and at each 20-second pass, and nothing is concluded about a session while it has some. A write that fails for good leaves its turn open, never `interrupted`. If a mark can't even be stored, the engine undoes its read of that log and makes it again on the next pass, as it does for any failed write of its own. So the offset never passes a mark that is neither recorded nor waiting. A mark that waited is applied as history is: the branch and commit are not read for it.

**Messaging has its own answer.** Whether a turn is active in a client now is messaging's question. It reads the log's last event, as it did before there were turn records. Whether one certain turn is open or ended is the records' question, and only the records answer it (`src/turn-records.ts`). Neither uses the other's code or tables, so a change to one can't reach the other. The records get their turn marks from a listener beside the engine (`src/turn-marks.ts`). It writes nothing that messaging or the session list reads.

**A log in more than one file.** The ledger notes every file that holds lines of a session, and whether it is the session's own log or a file beside it (`session_files`). Codex moves a log when its thread is archived, the Harness keeps a compressed copy, and Claude Code writes each sub-agent's log in a file of its own. A turn is concluded about only when every file of the session's own log that is there was read. Two such files can overlap in part, each with lines the other hasn't. A mark counts as read before only when that same mark was: the same session, kind, turn id and time. Where it stands and what else was read don't matter. A mark in another file than the last turn's start is placed by that start, if the file holds it, or by the file having been read to its end since. If neither is so, it can't be told which came first, and it is not guessed. An end there still belongs to the turn that began before it in the same file.

**A turn that only a late copy holds.** A copy can turn up after later turns were recorded, with a turn in it that no other file has. That turn gets its record too, placed by its own time. It ends as the copy says. If the copy has no end for it, it ends `unknown` at the next turn's start, so whoever assesses the session asks the owner. The session's last turn stays the last. If the record can't be written, the copy is read again on the next pass. A start without a time can't be placed and still gets no record.

**A forked DeepSeek session.** Its log begins with its parent's turns, up to a line that ends them. Those are never recorded as the fork's own, also when the log's first line was read by itself.

**Read to its end** means that everything in the log that can hold a mark was read. That is every line that ends in a newline, and a whole last line that has none yet, because its writer may have stopped before the newline. A line longer than 4 MiB is read piece by piece, with its long texts cut short, so its mark is read and no more than 4 MiB of it is ever held. The engine itself skips such a line and what follows it in the same read, and leaves a last line without a newline, as it always has. The listener goes on there by itself, for turn marks alone. What is left is nothing, or one last line cut short, which holds no mark. The recorder checks that from the file itself. A log isn't read when no log is known for the session, when the file changed since the engine's last read, or when anything else is left: a newline, or a whole record at the start of a line.

**A line that can't be read.** A line can be too long even with its texts cut. The engine reads on after it, and the log's row says that a line was passed over. That line may have held a turn's end. So a turn it may belong to ends `unknown`, not `interrupted`, when its process goes, and the session's read-through time never moves again. The rest of a long line whose beginning an older version skipped counts the same.

**Read through.** For each session the recorder notes when the engine last read its own log to that true end with every mark recorded (`readThrough`). It is the time of a read, and it is noted only when that read reached the end. A read that stopped short or failed doesn't move it. Neither does a log that can't be opened, a session with marks still waiting, or a read of another file of the session, such as a sub-agent's log. While any file of the session holds text that nobody has read, the time stays what it was when last none did. A session with no known log has none. Neither has one with a file by its id that was never read, or that hasn't said yet whose it is, and the time doesn't move while there is such a file. A quiet log isn't read again, so the time stays where it was. A restart keeps it. It is what the computer's clock showed, so it can go back when the clock is set back. A time earlier than something the session did means its turn records may not hold that yet.

**One session doesn't hold up the others.** Each open turn is looked at on its own. If its evidence or its log can't be had, nothing is concluded about it and the rest are still looked at.

**A mark with no time of its own makes no record, but it can end one.** It can't be placed among the session's turns by time. Its id can still say whose it is. An end that names the open turn ends it as the log says, so a usage limit is never taken for an interruption. A start that names another turn shows that the open one is over, with the ending `unknown`. The time isn't known, so the record's end is the time the mark was read, the latest it can have been, and the record says so (`endTimed` is false). It has no branch and commit. A mark with no time that names no turn known here, or one whose end the log gave, changes no record.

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

**Expiry.** Turn records are removed 30 days after they end, like file-change records. This happens after the first full read of the logs at startup, and daily. So an end that was written while the engine was down is read before anything is removed. A first read of old logs keeps a turn by the same rule: by its end, not its start. An open turn that began more than 30 days ago is dropped by the recorder itself, once its log is read to its end with no end for it and its session isn't seen alive. A mark goes when it is 30 days old and no turn that is kept can still need it. A mark that waits for its record never goes.

## Runs

A run is the owner's goal for one project (`src/team-runs.ts`, migration 40). Only the owner starts or changes one. No agent tool reads or changes a run.

- **Starting.** The owner gives a goal, the designation that leads the run and a turn limit (30 by default, at most 1,000). It needs the project's `team` setting and agent claims on, and that designation live in the project. A project has one run that hasn't ended.
- **Ending.** The owner stops it, or the owner turns `team` or agent claims off for the project: storage ends the run in the statement that records that settings decision, and the run carries the decision. Ended is final. A run also ends as completed when it has tasks and every one is done as one of its tasks; nothing gives a run tasks until plans are built.
- **The leader.** The run records one designation. On this milestone alone, any leading designation can lead a run; the next milestone, which defines the Team leader role, requires `propose`.
  - When the owner replaces that designation with another in the same project and scope, the run follows it in the same decision.
  - When the designation ends any other way (removed, access revoked), the run has no leader until the owner names one.
- **A run's tasks** (`team_run_tasks`) are recorded in the plan's order, each with the task's revision the owner approved. Rows are written from the plans milestone.
  - Two lookups answer for a task, and each reads its conditions every time. The stored link alone decides nothing.

    | Lookup | Used for | Answers while |
    |---|---|---|
    | `runTaskOf` | Restrictions: the task and its review are reserved for the sessions it names | The run hasn't ended, the task is in the run's own project, and Team and agent claims are on there. The revision doesn't matter; `approved` says whether it is the approved one |
    | `approvedRunTaskOf` | What the engine does by itself: offers, completion by the rule, wake-ups | The same, and the task is at the revision the owner approved |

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
- **Which runs have a say** is one rule (`Projects.whereNow`):
  - Two lookups say which project a folder is in: the ordinary placement, which the rest of the app goes by, and a strict one (`Projects.projectNow`, `src/messaging/git-project.ts`). They nearly always agree. A run in either one's project holds the delivery and counts its turn. If both name a project with a run, both runs do.
  - The strict lookup takes Git's files only when they make sense: a linked worktree's `.git` file and `commondir` must name one repository, and that repository must have its `HEAD`, `objects` and `refs`. Otherwise its answer is "couldn't be read", which is never "no project".
  - Any other project with a run may still claim the folder: its list of worktrees names it and no `.git` there says otherwise, the folder is inside the project and no `.git` or registered folder was found there or below, or, when the strict lookup found no project, the last turn for that folder, or for one around it, was counted there. If the strict lookup couldn't read the project, it also claims a folder inside it, and one whose `.git` file names an entry of its list.
  - Lying inside something is evidence only for the nearest project around the folder. That is the innermost folder that is registered, or that has a `.git` the rest of the app takes for a repository or a worktree, also when its files are damaged. So with one project inside another, and a checkout in the inner one that can't be read, only the inner project's run has a say. With Team off there, the delivery is decided as if there were no run. A project's list of worktrees, and the last turn, still speak for the checkout they name.
  - A path counts by where it leads. A folder reached through a junction or a symbolic link is in the project the link leads to, never in the one that holds the link. Only when a path doesn't resolve now is it read as it is written, with the links in it followed by what they say.
  - A folder's short 8.3 name (`C:\Users\RUNNER~1`) and its long one are the same folder. The engine remembers which long name each short one stood for, so that also holds once the folder doesn't answer. A short name that doesn't resolve and that this engine never saw resolve may be any project's folder: while a run is open, such a delivery is refused for now.
  - A claimed delivery can't be counted, so it is refused for now with that reason. It uses no turn, and is never let through uncounted.
  - A project is gone, and claims nothing, only by what someone did on purpose: you unregistered its folder, or the folder isn't there any more, also when a link to another folder is there instead. A run that is still open for it then holds nothing. When the folder is there and its `.git` is missing or damaged, the project only can't be read: its run still holds deliveries to sessions in that folder and in its worktrees.
  - Unregistering a folder that is also a repository changes nothing: it is still that project. The ledger keeps which folders you unregistered while a run was open there (`agent_projects_unregistered`), and writes nothing when none was.
  - Otherwise no run has a say, and the delivery is decided as if there were none. So a submodule, a checkout made with `git init --separate-git-dir` or another repository inside a project with a run is not held by it.
  - Messaging's own checks are unchanged and less strict: for a few seconds they go by where a folder last was.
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
- **The last look decides by what stands now.** The engine looks again right before it hands a message to the recipient's client. It reads Pause all, the recipient's project, the run there (whichever run that is), whether both sessions are still where the message was allowed, the run's pause and its limit, all as they are then.
  - If a pause was set since, the message is not handed over: it is recorded as failed with the pause as its reason, and its turn is given back.
  - If a run was started or replaced since, the message reserves a turn of the run that exists now, or is refused at that run's limit. A turn it held of the earlier run is settled the same way as the new one.
  - The recipient is placed again: in the folder its session works in now, and the project that folder is in now. So a project registered or unregistered while the message waited, or a session that moved, can't carry it past a pause. If its folder or project can't be read then, the message is recorded as failed with that reason, and its turn is given back.
  - A message goes only where it was allowed. When a run has a say at the last look, and the recipient or the sending session is in another project than the one the message was allowed for, nothing is sent. It is recorded as failed, the reason says which of the two moved, and no turn is used. That holds even when messages between the new projects are allowed too: the sender can send again. The project can have changed because the session changed folder or because the folder was registered or unregistered.
  - A sending session that has ended, or whose folder can't be told then, keeps the folder the message was allowed for.
  - With no run having a say where the recipient is then, a move changes nothing: the message is handed over, as before Team. A turn it holds of the run it left stays used.
  - Once the handoff has begun it finishes, and its turn stays used.
- **The last look comes after every wait.** A delivery can wait before its handoff, and each one that does asks again after its last wait, with nothing awaited from there to the handoff (`lastLook` in `Delivery.dispatch`):

  | Waits for | Looks again |
  |---|---|
  | The billing check, for any client | Before billing reserves anything, so a message stopped there leaves no money reserved |
  | Codex: its app-server starting | Right before the message is queued in the thread |
  | Grok (managed): its usage check | Right before the prompt, and before the owner's one-time confirmation is spent |
  | Claude Code, DeepSeek Harness, Muse Code | They wait for nothing: the message leaves in the call itself |
- **After the handoff** a pause doesn't recall a message. One that Codex has queued in a thread, or that waits for Claude Code to be idle, still runs there.
- **Not re-checked at the last look:** the recipient's access, and with no run having a say, whether the two projects may still message each other. A recipient revoked, or moved to such a project, between the decision and the handoff still receives that one message, as before Team.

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

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
| M2 | Runs, the turn limit, the pause of one run and Pause all, with the owner's routes. No page, no agent tool, and nothing gives a run tasks yet. |
