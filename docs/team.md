# Team

**Team is on main and off by default.** [#280](https://github.com/nightwindtilldawn/agent-connector/pull/280) integrated [ADR 0007](adr/0007-team-coordination-loop.md). [#300](https://github.com/nightwindtilldawn/agent-connector/pull/300) added opt-in independent workstreams. Each project keeps its own settings.

Team gives each run one goal and one approved plan. The owner can opt into [independent workstreams](team-workstreams.md) with a leader, plan history and turn budget per workstream. The default single-run behavior is described below. The run's leader proposes the plan. After approval the engine assigns its tasks, wakes the sessions that have work, and completes a task when an independent review passes it.

## Grok Build

The [separately reviewed Team session](../experiments/grok-acp/after-first-exchange.md#team-setup-and-startup) can be a leader, worker or independent reviewer. Ordinary Grok collaboration stays messaging-only. Select the current session and use the same project access, role designations, independent review and delegation limits as other participants. Automatic startup creates a new identity. Check the session duration before assigning work. The single Grok launcher slot cannot supply two independent participants at once. A Grok leader can request existing supported workers under a delegation. Grok itself is started through the owner's Settings card.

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

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too. Where a client writes no end mark, its model's final answer can be the end (below).
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`. Its own end can still come, and names it: Codex writes the abort of one turn after the next one began. Then the record takes how it ended from the log, once. When it ended stays as it was.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. It also needs every file that may hold more of the session to be read to its end: each file known for it, and each file of that agent of which nobody knows yet whose it is. New files are looked for once more just before the turn is closed. In that same step every known file is checked again, and one that has grown is read first. A read that failed counts as not read. A file that an engine from before the turn records left with unread text is read on, also if it never changes again. The turn ends at the moment that is established, never earlier, so what the session did after its log's last line is still inside the turn. There is no timer: a quiet turn stays open however long it runs. If the log's own end is read later after all, in a copy that turned up for example, the log is right. The record then says how the turn ended, and the end it had is kept, with `endTimed` false. The claims it held are worked out again up to the time the log gives, or up to the next turn's start if that is all there is. So a claim taken in the next turn is never counted for both. The file-change tracker and anything else that measures turns is told. If what turns up can't be read, or can't be told to be that turn's end, `interrupted` becomes `unknown`. So it does if the next turn's start turns up in a file that wasn't read by then, or was gone for a time, because the turn may have been over before its process went.

**A final answer as the turn's end.** Only Claude Code in a terminal writes a turn's duration. Its desktop app and `claude -p` don't (2.1.358), and leave the model's final answer as the last word of the turn. That answer doesn't say by itself that the turn is over, because a stop hook can make the model go on after it. So it counts as the log's end, at its own time, in two cases:
- The session's next prompt follows it in the log, with nothing of the turn between them.
- It is the last word of a log that was read to its end, and the client is found in no turn or gone, twice about 20 seconds apart, with the log unmoved in between.

A call, a call's result, a failed request or words the client gives the model after the answer make it no end. The turn is `finished`, and its file changes are measured like any other's. Before, such a turn stayed open until the next prompt, so a task its session had finished was never completed, and a task offered to a session after an earlier turn was `unassessed`. The agent's reader says what the last word is (`lastAnswer` in `src/agents/types.ts`). `test/turn-answers.test.ts` holds this.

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

A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes, but for the two cases above, once each. The end of a turn that only a late copy told of can also be put right, until its own end is read. A trigger holds the table to that. The ending and the turn's claims are one write.

**When a turn's file changes count as its own.** A record says `recorded` only when the first snapshot of the folder is known to have been taken while the turn was open. An end with its own time must be later than the moment that snapshot was done, by a clock nobody sets. Any other end needs the runtime to have been seen busy in this turn after the snapshot. Two marks that arrive in one read, right after the engine started for example, are measured too late: both snapshots are of what the turn left. The file-change record is written as before, and the turn's record says `none`. So does the record of a turn that only the next one's start ended, because nothing says when it was over. And so does one with a line before its end that nobody could read, unless the runtime was seen in it: another turn may have begun there, and the end may have been written late. An end from a file that hadn't been read when the snapshot was taken counts for nothing here: it may have stood there by then, and only a clock that can be set would say. What was measured stays with its record when the turn's ending is put right later.

**No mark is lost to a failed write.** A mark whose record can't be written waits as the log gave it (in `turn_marks`), in the same transaction that moves the log's offset past it. The log is read on. Waiting marks are applied in order, before any other mark of their session and at each 20-second pass, and nothing is concluded about a session while it has some. A write that fails for good leaves its turn open, never `interrupted`. If a mark can't even be stored, the engine undoes its read of that log and makes it again on the next pass, as it does for any failed write of its own. So the offset never passes a mark that is neither recorded nor waiting. A mark that waited is applied as history is: the branch and commit are not read for it.

**Messaging has its own answer.** Whether a turn is active in a client now is messaging's question. It reads the log's last event, as it did before there were turn records. Whether one certain turn is open or ended is the records' question, and only the records answer it (`src/turn-records.ts`). Neither uses the other's code or tables, so a change to one can't reach the other. The records get their turn marks from a listener beside the engine (`src/turn-marks.ts`). It writes nothing that messaging or the session list reads.

**A log in more than one file.** The ledger notes every file that holds lines of a session, and whether it is the session's own log or a file beside it (`session_files`). Codex moves a log when its thread is archived, the Harness keeps a compressed copy, and Claude Code writes each sub-agent's log in a file of its own. A turn is concluded about only when every file of the session's own log that is there was read. Two such files can overlap in part, each with lines the other hasn't. A mark counts as read before only when that same mark was: the same session, kind, turn id and time. Where it stands and what else was read don't matter. Which of two marks came first is said by a file that holds both, by its own order, and never by the clock.

**A turn that only a late copy holds.** A copy can turn up after later turns were recorded, with a turn in it that no other file has. That turn gets its record too, placed by its own time. It ends as the copy says. If the copy has no end for it, it ends `unknown` at the next turn's start, so whoever assesses the session asks the owner. If its end is read later, the record takes it. The session's last turn stays the last. It belongs to a task by its own time alone, however late it was recorded, and its changes were never measured. If the record can't be written, the copy is read again on the next pass. A start without a time can't be placed and still gets no record.

**What a file says of its own turns.** The log that the session's last turn began in is its current one: a start that is added there is a new turn. Any other file is a copy, and so is a log that was written again without that start. A start in a copy is an old turn's. The engine remembers for each file which turn is open in it, so an end goes with the start before it in the same file, also when they are read at different times. An end that has no start before it in its file waits, and ends no turn. It becomes part of a record once a start is read that carries its id, or that stands before it in a copy. Until then it can be the open turn's, if it isn't from before that turn began and doesn't give another turn's name. If that turn's process goes, the turn ends `unknown`, because `interrupted` would mean that there is no end. The same is so where a copy has the start of another turn from after the open one began. A turn that has its own end isn't put in doubt by either. So a file that is read in parts gives the same records as one that is read whole, also where lines have no time. `test/turn-rules.test.ts` compares the two for every history. Only where the clock was set back, or a line couldn't be read, may one of them say `unknown` where the other knows the ending.

**A log that was written again.** With the place it has read a file to, the engine keeps the file's size and time and a digest of the last text before that place. If they don't fit the file any more, the turn marks are read again from its start, and the marks known already change nothing. So an end is found in a log that was written again at the same length while the engine was off, and its turn isn't called `interrupted`. Sessions, events and usage are read as before: they start over only when a log got shorter. A change further up, in a log that also grew and has the same last text before that place, isn't noticed.

**A forked DeepSeek session.** Its log begins with its parent's turns, up to a line that ends them. Those are never recorded as the fork's own, also when the log's first line was read by itself.

**Read to its end** means that everything in the log that can hold a mark was read. That is every line that ends in a newline, and a whole last line that has none yet, because its writer may have stopped before the newline. A line longer than 4 MiB is read piece by piece, with its long texts cut short, so its mark is read and no more than 4 MiB of it is ever held. The engine itself skips such a line and what follows it in the same read, and leaves a last line without a newline, as it always has. The listener goes on there by itself, for turn marks alone. What is left is nothing, or one last line cut short, which holds no mark. The recorder checks that from the file itself. A log isn't read when no log is known for the session, when the file changed since the engine's last read, or when anything else is left: a newline, or a whole record at the start of a line.

**A line that can't be read.** A line can be too long even with its texts cut. The engine reads on after it, and the log's row says that a line was passed over. That line may have held a turn's end. So a turn it may belong to ends `unknown`, not `interrupted`, when its process goes, and the session's read-through time never moves again. The rest of a long line whose beginning an older version skipped counts the same.

**Read through.** For each session the recorder notes when the engine last read its own log to that true end with every mark recorded (`readThrough`). It is the time of a read, and it is noted only when that read reached the end. A read that stopped short or failed doesn't move it. Neither does a log that can't be opened, a session with marks still waiting, or a read of another file of the session, such as a sub-agent's log. While any file of the session holds text that nobody has read, the time stays what it was when last none did. A session with no known log has none. Neither has one with a file by its id that was never read, or that hasn't said yet whose it is, and the time doesn't move while there is such a file. A quiet log isn't read again, so the time stays where it was. A restart keeps it. It is what the computer's clock showed, so it can go back when the clock is set back. A time earlier than something the session did means its turn records may not hold that yet.

**One session doesn't hold up the others.** Each open turn is looked at on its own. If its evidence or its log can't be had, nothing is concluded about it and the rest are still looked at.

**A mark with no time of its own makes no record, but it can end one.** It can't be placed among the session's turns by time. Its id can still say whose it is. An end that names the open turn ends it as the log says, so a usage limit is never taken for an interruption. A start that names another turn shows that the open one is over, with the ending `unknown`. The time isn't known, so the record's end is the time the mark was read, the latest it can have been, and the record says so (`endTimed` is false). It has no branch and commit. A mark with no time that names no turn known here, or one whose end the log gave, changes no record.

| Ending | When |
|---|---|
| `finished` | The log marks a normal end. Claude Code writes the turn's duration in a terminal, and elsewhere leaves the final answer as the last word. Codex writes a completed task with no error. Grok writes the stop reason `end_turn`. The DeepSeek Harness writes the reason `completed`. |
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

**Reading.** `lastTurn` gives a session's most recent turn. `turnsBetween` gives every turn of a session that overlaps a time range: one still open, and one that began before the range and ended inside it, included. `readThrough` says when the session's log was last read to its end. All three read only the ledger. The Team page shows the owner the turns of a run's sessions (`turns` and `unfinished`, below). `list_tasks` shows a run's leader the last turn of each task's holder (`lastTurn`).

**Expiry.** Turn records are removed 30 days after they end, like file-change records. This happens after the first full read of the logs at startup, and daily. So an end that was written while the engine was down is read before anything is removed. A first read of old logs keeps a turn by the same rule: by its end, not its start. An open turn that began more than 30 days ago is dropped by the recorder itself, once its log is read to its end with no end for it and its session isn't seen alive. A mark goes when it is 30 days old and no turn that is kept can still need it. A mark that waits for its record never goes.

Two exceptions, only while a run hasn't ended. Turn and file-change records that overlap a claim on one of its unfinished tasks, or an offer of one, are kept until the task is finished, because the task is [completed by what they say](#completed-by-the-projects-rule). The marks those records were made of stay with them. With Team off no run is open, so everything expires as above.

## Runs

A run is the owner's goal for one project (`src/team-runs.ts`, migration 40). Only the owner starts or changes one, with one exception the owner writes: a project coordinator may start a run in a workstream under its authority ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md)), and that run's goal is then the coordinator's words. The run's own start record says whose they are (`goalBy` of the run's record: `owner` or `delegated`), and the leader's view, the report and the Team page say the same. No other agent tool changes a run. `list_tasks` shows its leader the run it leads.

- **Starting.** The owner gives a goal, the designation that leads the run and a turn limit (30 by default, at most 1,000). It needs the project's `team` setting and agent claims on, and that designation live in the project and granting `propose` (see [Two leader roles](#two-leader-roles)). Single mode permits one open run per project. Independent mode permits one per active workstream.
- **Ending.** The owner stops it, or the owner turns `team` or agent claims off for the project: storage ends the run in the statement that records that settings decision, and the run carries the decision. Ended is final. A run also ends as completed when it has tasks and every one is done as one of its tasks. Approving its plan is what gives a run tasks (see [Plans](#plans)).
- **The leader.** The run records one designation.
  - Only a designation that grants `propose` leads a run. Starting a run with a leader that only offers, or naming one to lead it, is refused with the code `run-leader-role`: "Appoint it as Team leader, then choose it to lead the run."
  - A leader of one workstream leads a run only while agents may see that workstream: its plan must name it, and a workstream marked **Hide from agents** is never shown. Starting a run with such a leader, or naming one to lead it, is refused with the code `run-leader-hidden`, which tells the owner to show the workstream or choose another leader.
  - A session whose client isn't given `propose_plan` could never write the plan a run needs. Starting a run with it, or naming it to lead a run that has no approved plan yet, is refused with the code `run-leader-tool`. Appointed in place of such a run's leader, it isn't handed the run, which then has no leader. Once a plan is approved it may lead the run. The runs route names the agents this is so for (`planless`).
  - Whatever keeps the engine from asking a run's leader for its plan, and doesn't pass by itself, is in `planBlocked` from the moment it is so: `run-leader-tool` when its client lost the tool while the run was open, `run-leader-refused` when the workstream it leads can't be verified. The answer is the one the wake-ups read (`WorkClaims.owes`), so no run waits for a plan nobody is asked for.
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
  - A task transferred to another project is no longer one of the run's tasks. It can't be approved back while it is there, and storage refuses the write too. Whoever is offered it there, holds it or reviews it isn't in the run, and neither are their turns.
  - Completing a task inside the run is not an edit: the completing transaction calls `taskCompleted`, which records the revision it produced and ends the run when that was the last task.
  - **Named sessions.** A run's task can name the session to do it and the session to review it. The owner names another, or none, with `set-agent` and `set-reviewer`. Changing or clearing the reviewer writes a working-state event about the task (`work_events`) and records that event's number as the task's review cutoff, in the same transaction. The cutoff is a place in the ledger's sequence of events, never a time, and only moves forward. These end no claim, offer or review themselves: a later milestone's part runs inside the same transaction (`agentChanged`, `reviewerChanged`).
  - Both lookups answer the named sessions, the approved revision, the review cutoff and why the task needs the owner in one read.
  - The owner's own edit that marks a task done completes it for the run too, when the task was at the approved revision and in the run's project. One edited before that and not approved since doesn't count until the owner approves it as it stands, and one done in another project counts once it is back and approved.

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
- A turn is given back only when the delivery was definitely refused: the recipient's client refused it, or it was stopped before the handoff. That includes a client that took the message and then says it never ran it, such as Claude Code refusing a prompt that expired in its queue. A delivery that may or may not have arrived keeps its turn, for good. That holds also when its client definitely refuses it afterwards: the journal then records the message as failed, and the turn stays counted.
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
  - A message goes only where it was allowed. Where no look at the recipient's folders was made (below) and a run has a say at the last look, and the recipient or the sending session is in another project than the one the message was allowed for, nothing is sent. It is recorded as failed, the reason says which of the two moved, and no turn is used. That holds even when messages between the new projects are allowed too: the sender can send again. The project can have changed because the session changed folder or because the folder was registered or unregistered.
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
- **After a look at the recipient's folders, the message is decided again as a new one would be.** That look is made before a handoff only with Team on ([below](#which-changes-are-assessed)), and can take seconds. So the last look, and every later one for that message, first asks again everything the decision that allowed it asked, by the folders both sessions are in then and without waiting: both sessions' access and whether they work for another session, the messaging switch, the exchange, the rule between their projects, the way back for a reply that was asked for, and the pair's approval. One function answers both times (`maySend` in `src/messaging/messenger.ts`).
  - What a new message would be refused for stops this one, in the same words. It is recorded as failed and its turn is given back. Where a new message would wait for the owner's approval, this one is refused, since it was accepted already.
  - If either session moved and a new message between the two would go, this one goes too, and counts in the run of the project the recipient is in.
  - A message that a project's consent let through goes only on that same consent, not on one the owner gave since.
  - A sending session whose folder can't be told then keeps the one the message was allowed from. A recipient whose folder can't be told gets no message from an agent.
- **Without such a look nothing of that is asked again,** as before Team, also in a project with Team off. A recipient that was revoked between the decision and the handoff, or that moved to a project with no run where its sender may not write, still receives that one message. A wake-up is checked in full either way (see "The last look" under "Wake-ups").

**Every way a turn begins.** What a pause, the limit, billing and a revoked access make of each, when they come before it and when they come right before its handoff (`test/team-turn-paths.test.ts` holds this table on the whole engine):

| | A pause | The limit is used up | Billing refuses its agent | Its access is revoked |
|---|---|---|---|---|
| A wake-up, also after a restart or "Offer again" | Waits | Waits. One that has its turn goes | Waits | Stops: its role and its offers end with the access |
| A session's message, also one the owner sends again | Refused | Refused. One that has its turn goes | Refused | Refused |
| A held message the owner approves | Stays held. One already on its way is refused | Stays held. One that has its turn goes | Refused | Refused |
| An answer that waited for `get_replies` and goes as a message | Keeps waiting. One already on its way is refused | Keeps waiting. One that has its turn goes | Keeps waiting. One already on its way is refused | Refused |
| The owner's message | Goes | Goes | Refused | Refused. The app's reply box isn't agent messaging: it goes |

With the run stopped, or Team switched off, no wake-up goes. Messages are decided as if there were no run. An answer collected with `get_replies` begins no turn, so nothing here holds it but a revoked access.

With no run and nothing paused, ordinary delivery still needs no strict project lookup or turn charge. With Team and claims enabled, the engine keeps an unassigned handoff so a later switch to [concurrent workstreams](team-workstreams.md) cannot reuse a session while its delivery is unresolved. An owner's reply to an unblocked session reserves that handoff, attaches the receipt and records its outcome. With Team off in every project, neither path adds a Team receipt.

### Routes

All are the owner's, on the workbench, beside the other working-state routes.

| Route | Body or query | Does |
|---|---|---|
| `GET /api/v1/working-state/runs` | `project` (optional) | Whether everything is paused, and the runs with their tasks, newest first by the order they were started in, whatever the clock said. A run that is open, or in which something waits, is always among them, and beside those the newest 50. Each run also has `leaderScope`, `leaders`, `sessions`, `turns` and `unfinished` ([below](#what-a-run-records-of-its-leaders-and-turns)) |
| `GET /api/v1/working-state/runs/updates` | `run`, `limit` (optional, 200) | What the run's sessions sent about its tasks (`TeamUpdates`): every note with something to read, every proposal and every verdict, over every claim a task had. The newest `limit`, oldest first, and in `more` how many came before them. The order is the ledger's own (`work_events.seq`), never that of their times, and the last word on a criterion goes by it too |
| `GET /api/v1/working-state/runs/pause` | | Whether everything is paused, and since when. It answers whatever any project's Team setting |
| `POST /api/v1/working-state/runs` | `action: start`, `project`, `goal`, `leader`, `turnLimit` | Starts a run |
| | `action: pause`, `resume` or `stop`, `run` | Pauses, resumes or stops it |
| | `action: limit`, `run`, `turnLimit` | Sets the limit, never below the turns used |
| | `action: set-leader`, `run`, `leader` | Names the designation that leads it |
| | `action: approve-task`, `task`, `revision` | Approves a run's task at the revision the owner read. Refused when the task has changed since, or left the run's project |
| | `action: set-reviewer`, `task`, `reviewer` (a session, or null) | Names the session that reviews a run's task, or none, and moves its review cutoff |
| | `action: set-agent`, `task`, `agent` (a session, or null) | Names the session that does a run's task, or releases it |
| | `action: offer-again`, `task`, `held` | Offers a reserved task to its session once more, after the engine's one offer or a claim ended. `held` is the listing the owner was shown (`listed.id`): refused as `listing-changed` when it isn't the one that stands |
| | `action: clear-mark`, `task`, `mark`, `reason` | Clears one reason a task needs the owner, and no other. `mark` is what the page showed. Refused as `mark-changed` when anything it said has changed since, and as `invalid` with no `reason` |
| | `action: pause-all` or `resume-all` | Pauses or resumes every delivery agents start |

### What a run records of its leaders and turns

Nothing here is stored a second time: the engine reads it from the run, its history and the turn records.

| Field | What it says |
|---|---|
| `leaderScope` | The workstream the run was started for, or null for the whole project. It never changes, and stays when the leader is gone. |
| `leaders` | Everyone who led the run, oldest first: `designation`, `session`, `from` and `until`. A leader's time ends with the next one, with its designation, or with the run. `until` is null while it leads. An ended designation that led a run is kept as long as the run's history, so this still says so after 90 days. |
| `turns` | The last turn of each session in the run, when it is open or ended since the run began: the leader, the sessions named to do and to review its tasks, and those that hold one, are offered one or are reviewing one now. Empty for a run that has ended. |
| `sessions` | Everyone in the run, named by its plan or not. `now` is the same sessions as for `turns`. `earlier` is everyone else that was in it at any time: a leader, a worker or a reviewer the owner replaced, and whoever was offered a task, held one or took a review. |
| `unfinished` | Every turn during the run that neither finished nor was stopped: interrupted, ended in an error or at a usage limit, or with an ending that isn't known. It covers every session that was ever in the run, one the owner replaced included, and stays once the run has ended. `turns` holds the newest 20, newest first, and `more` counts the rest. |

`turns`, `unfinished` and `sessions.earlier` are read by the times the records carry, and only the page reads them: nothing the engine does depends on them. So while the computer's clock reads earlier than the run's start, because it was set back, a turn that ended then and a session whose part began and ended then are not shown here, and stay out afterwards. Who is in the run now, who led it and how many turns it used don't depend on the clock.

### Before a wake-up

`wakeHold` says whether a wake-up should wait: while 4 sessions are working, or less than 2 GB of memory or of disk space is free (the defaults). Wake-ups call it before each send.

The owner can change these limits, and how long the leader's events gather, with environment variables. The engine reads them when it starts. A value that isn't a whole number in the range is logged, and the default is used.

| Variable | Default | Range |
|---|---|---|
| `AGENT_CONNECTOR_TEAM_WORKING_SESSIONS` | 4 sessions | 1 to 100 |
| `AGENT_CONNECTOR_TEAM_FREE_MEMORY_MB` | 2048 MB | 0 to 1048576; 0 never waits for memory |
| `AGENT_CONNECTOR_TEAM_FREE_DISK_MB` | 2048 MB | 0 to 1048576; 0 never waits for disk space |
| `AGENT_CONNECTOR_TEAM_DIGEST_SECONDS` | 60 seconds | 0 to 3600; 0 gathers nothing |

The disk limit is for the drives a turn writes to: the ledger's, the temporary folder's and the project's. The least free of them counts. A drive that can't be read holds nothing.

The working-session limit is a brake on this computer's load, so it counts sessions at work, in any project. An open turn record isn't work by itself: where a log never says that its turn ended, the record stays open until the session's next turn, which may never come. A session with an open record counts like this (`TeamWakes.openTurns`):

| What is known of it | Counts |
|---|---|
| Its client was found idle twice in a row, with its log read and unchanged (`turn_records.idle_at`) | No, however new its record or its log is |
| Its client says it is in the turn | Yes, however long its log is quiet |
| Its client is known to be there, and its log has the turn open for certain | Yes, however long its log is quiet |
| Nothing either way | For 30 minutes after the last sign of life: the turn's beginning, something new in its log or in a file beside it, or its client's last word that it is in the turn. After a restart, until its client was asked. |

The same rule says whether a recipient is `busy` by its turn record, and whether another session's turn holds the folder (`folder-busy`). It also says whether a session's turns are over, for unfinished work and for a blocker its leader left unanswered (`TeamWakes.left`, both below). The record is given no ending because of it, and nothing is completed because of it.

Codex can't say that a thread is idle, only that it is open. So a thread that was reopened after Codex died in the middle of a turn counts as at work until its next turn or until it is closed. A wake-up that waits for that shows why.

**A turn that no record tells of.** A record is made when the engine reads in the log that a turn began. That can be long after it did, or never. So a session also counts as at work without one (`TeamWakes.unrecorded`), and there is no gap between the two:

| What shows it | Until |
|---|---|
| A wake-up went to it, or may have. Whether the wake-up is `sent`, `uncertain`, `answered` or `unanswered` by then makes no difference. | A turn of its session that began after the wake-up was handed over is recorded: from there on its record says whether it is at work |
| It called `list_tasks`, whoever started its turn: a wake-up, the owner or another agent | A turn that was open then, or began later, is recorded |

A wake-up can wait between the decision to send it and its handoff, for billing or for the client. A short turn of the session's own in that time isn't the one the wake-up starts, so it ends nothing. One rule says which turn took a message (`TeamWakes.turnOf`): one that began after the handoff. It decides this row, whether a wake-up went `unanswered`, and whether the turn a run was charged for is over. The time of the handoff is kept on the wake-up (`team_wakes.handed_at`) and on every charge (`team_turns.handed_at`, migration 44).

Reading its tasks shows that a session is at work. It doesn't end the first row: the turn that read them can be an earlier one, with the wake-up still in the client's queue.

Without a record, the session stops counting when one of these is so:

- Its client is found idle, after the session took the wake-up's message or read its tasks. Where the client was given the message and hasn't taken it, as far as anybody can see, it must also have been idle for 10 seconds, so that nothing is left in its queue. The client was asked after the last sign of life, not before.
- Its client's process is gone.
- The wake-up turns out never to have arrived (`refused`), or it was uncertain and the owner dismissed it. If its message arrived after all, it counts again.
- 30 minutes passed since the last sign of life: the wake-up itself, its message taken, a read or a report of the session's, its client's word that it is in a turn, or something new in its log. So an agent whose log marks no turns and whose client says nothing holds nothing for good.

So several wake-ups decided in one pass stay within the limit together. The same sessions make a recipient `busy` and hold a folder. A message of the owner's or of an agent's that is only on its way isn't counted. The session it wakes is, from its first `list_tasks` or its turn's record.

**The clock set back.** Times can't be compared then: a turn looks older than the wake-up that started it, and an old turn newer. So a turn record ends the hold only if its time can't be from before the clock was set back. The engine notices that by a clock nobody sets, and by a record whose time lies ahead, so also after a restart. It stores up to where a time may be from before that (`team_wake_clock`, migration 44). Until the clock is past that, no record ends a hold. What can't be told holds on, until the client is idle or gone, or the 30 minutes are over. For a sign of life whose time lies ahead, they run from the moment the clock was found set back. Once the clock has caught up with that time, it counts for 30 minutes like any other, so such a session can count for longer than it should. Even then a wake-up waits for a held folder no longer than 30 minutes, by the clock nobody sets, from the engine's start if that was later.

`test/team-one-turn.ts` goes through the orders in which a wake-up, its session, its log and its client can move. After every step it asks whether a second session in the folder is held, whether the limit counts the first, and whether the first one's own next wake-up waits. Among the orders are a short turn of the first session's own while its wake-up waits for its handoff, and a session of which no folder is known. It does so with a restart between the steps, with the clock set back by 5 seconds and by 10 minutes, and with the first session moving to another folder.

## Wake-ups

A wake-up is a short message from Agent Connector itself that tells one session to call `list_tasks`. The code is `src/team-wakes.ts`, and the rules are in the [decision record](adr/0007-team-coordination-loop.md), under "Wake-ups". Wake-ups exist only for a team run. With no run, the engine's pass is one read and writes nothing.

The whole text is fixed:

> Agent Connector team wake-up `<id>`: there is work waiting for this session. Call list_tasks.

Only the wake-up's own id is put in. It never carries a task's text, the goal or any agent's words. The project's coordinator has a fixed text of its own, which names `team_coordinate`.

### Causes

Each event a session should hear of is one cause: a reason, and the id of the record it is about.

| Reason | Who is woken |
|---|---|
| `plan-requested` | The run's leader |
| `task-offered`, `changes-requested` | The worker the event names |
| `work-open` | The session that holds the claim |
| `review-ready` | The reviewer the event names |
| `task-blocked`, `task-stalled`, `task-done`, `plan-decided` | The run's leader, gathered for 60 seconds into one wake-up |
| `coordination-asked`, `coordination-plan`, `coordination-turns` | The project's coordinator, gathered the same way, on a turn of the run they are about. Only where the owner allowed that run to pay for it ([Waking the coordinator](team-autonomy.md#waking-the-coordinator)) |
| `coordination-answered` | The leader that asked the coordinator, gathered with its others |
| `arbitration-asked`, `arbitration-answered` | The arbiter a leader asked, and that leader once it was ruled on or lapsed. Only where the owner allowed the run to pay for it ([Waking an arbiter](team-autonomy.md#waking-an-arbiter)) |

- **The module that owns an event raises its cause** by calling `arise(cause, recipient, run)` in the transaction that made the event possible. `arise` joins that transaction and only writes rows.
- **A leader's cause names no session.** It belongs to whichever designation leads the run when the wake-up is sent. When the leader changes, storage moves the leader's own causes in the statement that makes the change, and no other session's cause is touched.
- **One recipient, reason and record is one cause.** `arise` refuses a repeat, whatever any other session did. An event that can happen twice to one task needs its own subject each time.
- **A cause stands only for the event its subject names.** When the same happens again to the same record, the new event is another cause and the first is over, also while its wake-up waits for billing. So a reviewer replaced by another and named again is asked once for the last naming. Its `list_tasks` then shows no `myVerdict` from before, which no longer counts, but `dueAgain`. The same holds for a worker or a leader named again, a plan declined again, another blocker on the same claim, and a task opened again and done again.
- **Only what the recipient itself did renews a cause it was told of.** The owning module passes the id of that act to `arise` as `attempt`: the recipient's own refused attempt to take an offer, or its turn that ended with the work unfinished (see "Unfinished work"). Each act renews a cause once. Storage refuses any other renewal, with one exception: the owner's dismissal of the wake-up a cause went with.
- **A cause that stopped standing before anyone was told of it** is dropped, and waits again if it arises again.
- **Each cause is checked by itself before a send.** The owning module registers one predicate per reason in the `stands` registry. A cause that no longer stands is dropped and the rest are sent, together or, where one goes away after the turn was reserved, in the next wake-up (see "The last look"). A predicate that answers `null` says "not at this moment" or "can't be told": that cause keeps waiting and is asked about again. The wake-up is cancelled only when none remain. A reason with no predicate never sends.
- **A read settles a cause only if its answer showed it.** The owning module also registers one predicate per reason in the `shows` registry. It is given the whole `list_tasks` answer and says whether the cause's record is in it. A reason with no predicate counts as not shown, so its cause still gets its wake-up.

Every reason is raised by the event itself (`src/team-work.ts`, and storage for a run's start; `src/team-coordinator-wakes.ts` for the four between a run and the coordinator and `src/team-arbiter-wakes.ts` for the two between a run and an arbiter, whose predicates are there too). `teamStands` and `teamShows` there hold the two predicates of each, and `src/compose.ts` registers them. The first five ask a session for something. They stand while it is something the session owes the run and its tool would let it (next section):

| Reason | Raised when | Subject | Stands while | Shown by an answer with |
|---|---|---|---|---|
| `plan-requested` | A run starts (migration 44). A plan was declined, or went stale because the leader changed, and none has replaced it. The owner showed the hidden workstream the run is led for | The run, `after:<plan>` or `shown:<workstream>:<time>` | The run has a leader, no plan proposed or approved, its workstream isn't hidden, and no later request was raised | The caller's `run` with `mayPropose` |
| `task-offered` | The engine offers a task to its worker. Room returned after that worker's own refused attempt | The offer | The offer is pending for that worker on a task at its approved revision | That offer on the task |
| `review-ready` | A completion proposal is made on a task that names a reviewer. The owner names another reviewer while one waits | The proposal, or `<proposal>:<naming>` | The proposal is pending, that session is the named reviewer by that very naming, and its verdict since isn't in | That proposal under `review` |
| `changes-requested` | A counting verdict asks for changes, unless it is the second in a row. Somebody acted on what the worker was blocked on since | The review, or `<review>:<answer>` | The claim is live and doesn't wait on a blocker, and that is the verdict its waiting proposal is decided by: no later one, and no other reviewer named since | That verdict on the caller's own proposal |
| `work-open` | A session's turn ended with a claim of its own unfinished. Somebody acted on what it was blocked on | The claim, or `<claim>:<answer>` | The claim is live for that session and doesn't wait on a blocker, with no pending proposal, on a task at its approved revision that isn't marked `disagreement` or `unassignable` | That claim on the task |
| `task-blocked` | A holder reports a blocker the leader hasn't been told of. Under the owner's policy, tasks that wait for each other | `<claim>:<note>`, with a note that named it, or `circle:<id>` | It is what that claim waits on now, and the leader's to act on ("A blocked worker" below). Or the circle stands and is the leader's | The task `overseen` as blocked on exactly that, also in `needsAttention`. For a circle, its entry there |
| `task-stalled` | A task is listed for the owner: its offer or claim ended, it can't be offered, nobody is on it, a change came after its completion, or a session left it undone turn after turn | `held:<event>` | It is still listed by that event, or that session still has it to do and doesn't lead the run itself. It waits while the leader is without [the leader's view](#the-leaders-view) of the task | That listing or stall in the task's `needsAttention`, by its id |
| `task-done` | A task is confirmed done, by the owner or the rule, and the run goes on | `<task>:<revision>` | The task is the run's and has been done since that revision, whatever was edited in it since | The task with status `done` |
| `plan-decided` | The owner approves or declines a plan | The plan | It is the run's newest revision | `run.plan` with that revision and decision |

- A leader's cause also needs the run to have a leader. No cause is raised for a task that isn't at its approved revision, or that was moved out of the run's project (`team_ruled_tasks`; storage refuses one as well), and after two change requests in a row only `task-done` is. A `task-blocked` or `task-stalled` raised before those waits, and is sent only if it still stands once the owner has answered.
- **What a wake-up is for can be found in the answer it asks for.** Its own text says nothing of it. The part of the answer that names a cause is there from the event until the item moves or is settled, for the session it concerns and for no other. A leader finds what went wrong with a task under `needsAttention` ([the leader's view](#what-list_tasks-adds-for-the-leader)), by the same rule the cause stands by (`troublesOf`, `src/team-work.ts`). A worker that is asked again because somebody acted on its blocker finds who did under `claim.blockerAnsweredBy`: `run-leader`, `owner`, `task-done` or `new-revision`, until it reports progress. `test/team-wakes-shown.test.ts` checks this for each reason.

### What a session owes a run

`owes` (`src/team-owes.ts`) says what each session has to do in a run now. It is the only place that does. The causes raised with an event, the predicates above, what is raised again after a turn, and the owner's list all read it.

| Session | Item | Raised as | The call it asks for |
|---|---|---|---|
| The run's leader | A plan, while the run needs one | `plan-requested` | `propose_plan` |
| A worker | The plan's pending offer to it | `task-offered` | `claim_task` |
| | A claim it holds with nothing proposed, unless it waits on a blocker | `work-open` | `report_progress` |
| | A proposal sent back by the verdict it is decided by, unless it waits on a blocker | `changes-requested` | `report_progress` |
| The named reviewer | A proposal waiting for its verdict, whether or not it has taken the review | `review-ready` | `review_task` |

A task that isn't at its approved revision, or whose next step is the owner's, asks nothing of a session.

Each item says whether that call would be refused now, and why (`stop`). The answer is `WorkClaims.refuses`, which runs the checks the call itself makes, after what is due by now has ended. Where the session is and how well it is identified are its own call's to show, so they are no reason here. The wake-up's own checks read the folder.

| `stop.how` | For example | What follows |
|---|---|---|
| `no` | No role to review, access revoked, no room left on the claim even for a completion proposal (`note-cap`), an agent that isn't given the tool | The session isn't asked. A task that is stuck by it is listed for the owner |
| `later` | No room for another claim, or the session's writes for the minute are used up | The cause waits and is tried again |
| `unknown` | The project's folder can't be read, or how two sessions are related can't be told | The same, and the owner is shown the task |

A test makes generated histories of a run (`test/team-owes-histories.test.ts`) and holds this against the tools: at every handoff, and after every act, each call is made in full and taken back.

### A blocked worker

A worker that reported its claim blocked owes nothing on that task, whether or not changes were asked for, until somebody else acts. What counts as acting:

- a message to it that was written after the report by the session that led the run when it wrote it, once the worker's client has started on it or the worker fetched it. One that is held for approval, waits for `get_replies` or for the end of the worker's turn, or is with the client and not started is no answer yet. Only while such a message waits for the worker to fetch it (`retrievable`) is the leader not told of that blocker and the owner not shown it as unanswered: that answer comes by itself. One that is held, or with the client and not started, holds neither back;
- anything Agent Connector sends it for the owner after the report, such as a reply written in the app, once the worker's client has started on it;
- a new revision of the task that the owner has approved;
- the task named in `blockedOn` becoming done after the report;
- the owner declining the claim's proposal.

Then the worker is asked again, for that answer. A message starts a turn of its own, so the wake-up that follows one goes a minute later at the earliest, and only if the work is still to be done. A worker that reports `in_progress` or proposes its completion is no longer blocked. What the owner tells a session in its own client isn't in the ledger: the session goes on in that turn, and says so with a report.

**A blocker is one row** in `team_blockers` (migration 44): the task, its revision, what was said and the task it names. Spacing, case and punctuation make no difference. Each telling, each answer and each escalation is one row of `team_blockers_facts`, written in the transaction of the event (`src/team-blockers.ts`):

| Event | What is recorded |
|---|---|
| The worker reports it | The blocker is open, and any other of that task is over |
| The leader's client starts on a wake-up for it (`observed`, `retrieved`), or the leader's `list_tasks` answer shows it | The leader was told of it, recorded in the statement that records the start. What the wake-up went for is what it recorded when it left (`team_wakes.causes`), so replacing the leader before the engine hears of the start takes no telling away. A wake-up on its way, one that is with the client and not started, one whose message failed, or a read that shows another blocker, tells nobody |
| Somebody acts, as above | It is answered. A message, the leader's or the owner's, is recorded in the statement that records that its session's client started on it or that the session fetched it (`observed`, `retrieved`), whichever part of the engine learns that: the journal's pass, the look at what is out after a restart, or the worker's own report, which asks about its own messages first. So it counts once, also when it was held first or sent again, and when the engine stopped right after the handoff. Until then it is no answer: nobody is woken for it, and a blocker that comes back meanwhile wasn't answered. A leader's message counts if its sender led the run when the message was written and the blocker was the leader's to answer then, which is recorded with the message (`team_blockers_written_as`, by the trigger `team_blockers_message`). So replacing the leader changes nothing, whether the owner does it before or after the engine hears that the client started on the message. The owner's reply from the app has no record in the journal. It is recorded before it is handed over (`Integrations.replying`), a plain read first and one row if the session reported a run's task blocked last, and taken away again if its channel didn't take it. Until its channel says that the client started on it, it is only on its way (`sent`) and counts for nothing: nobody is woken for it, and a blocker that comes back meanwhile wasn't answered. The decision record has the whole table. With Team off, or after the run, nothing is written |
| A message or a reply turns out never to have arrived | It never was an answer. One whose client started on it stays an answer for good: the ledger refuses to change it |
| The client starts on the owner's reply after its session reported again, or went on | It answers nothing (`failed`): the report it was written for is no longer the session's last, as for a message |
| A wake-up turns out never to have arrived | It never told the leader, so nothing was recorded and nothing counted by it |
| The worker reports `in_progress`, proposes the completion, or its claim ends | It is over |

**The leader is told of a blocker once.** The same blocker reported again is no news. If the leader was woken for one and then read another, reported meanwhile, it hears of the first once more. A blocker becomes the owner's to settle instead when:

- it comes back after the owner answered it, or after the leader was told of it and answered; or
- the leader was told of two others that were reported after the one the owner last answered. Only those it was really told of count: a wake-up counts once the leader's client started on it. Before every change to the ledger the engine asks the journal and the channel about everything on its way in the runs where a worker waits (`askFirst` in `src/transaction.ts`, which every transaction that can advance a run's tasks calls before it begins: a session's call, the owner's edit of a task, the owner's acts on a run and on a plan; the last look before a handoff asks once for all its parts, `askedOnce`; the decision record, "Asked first"), so the count is the same whenever its pass last ran, and whoever led the run when a wake-up left.

Both go by the numbers of the reports in the ledger, not by which of a telling and an answer the engine happened to record first (`toldOf` and `settledOnce` in `src/team-blockers.ts`). A telling of the blocker the owner answered takes nothing from the allowance that answer began. A leader was told of a blocker it answered if it was told of that report or of one before.

From then on every blocker of the task at that revision is the owner's, whoever leads the run and whoever holds the task, and the leader's messages no longer count as an answer. Only the owner's answer or another approved revision ends that. So blocked reports, and answers that change nothing, use a small fixed number of turns, whatever words they are in.

**Tasks that wait for each other are the owner's at once.** A task waits for each dependency that isn't done, and for the task its worker named, unless what that worker proposed is under review: pending, and no verdict that counts now is against it. When that leads back to the task itself, none of them can go on, so the leader isn't told: each task in the circle is listed for the owner. Until the circle is broken, a message of the leader's is no answer to such a blocker. That goes by the circle as it stands when the message is written: the engine first asks what became of everything on its way to the run's waiting sessions and works the circle out anew (`WorkClaims.teamWriting`), so an answer of the owner's that broke the circle a moment before counts. Once the circle is broken, what is still blocked is the leader's again.

**While the owner's policy stands for the run, its leader is asked first** ([Team autonomy](team-autonomy.md)). Any policy that wasn't withdrawn and whose time hasn't passed counts, whatever it allows, and a pause takes nothing from it. The leader is told of the circle in one cause (`circle:<id>`), however many tasks are in it, and once more where it ends its turn without an answer, as of anything else it leaves ("The leader is told once more" below). Each blocked task in it has the same entry in `needsAttention`, with `reason` `waits-in-circle` and the tasks in `circle`. A message of the leader's to one of the workers is then an answer like any other, and breaks the circle. What the circle still leaves waiting for a task that goes on isn't told separately.

A circle is known by its tasks at their revisions, not by what their workers say, and it is the leader's once (`team_circles`, migration 65, `src/team-circles.ts`). So it is the owner's:

- when it closes again after the leader's answer, in whatever words;
- when the leader was told and ended its turns without an answer, which is listed as `unanswered` and can still be answered;
- when the policy is withdrawn or runs out while the circle stands, and a later policy doesn't give it back;
- at once, when the run has no leader, the leader holds one of the blocked tasks or can't be shown the circle, a blocker in it is the owner's already, a task in it waits for the owner's approval or for the owner's word on its reviews, or the circle reaches a task outside the run.

Being told of a circle counts as being told of each blocker in it, toward the two the leader is told of for a task.

So an open blocker is always on its way to the leader, waiting for the leader's answer, or on the owner's list. The owner's list shows it as `worker-blocked`, also when the leader was told and ended its turn without an answer, unless it waits for another open task of the run. A test makes generated histories of all this and checks it after every step (`test/team-blockers-engine.test.ts`).

### Unfinished work

A session reads its tasks once and its causes are settled. If its turn then ends, or is cut off, with work left, nothing about the run says so again. `src/team-owed.ts` is the one rule for that. It runs soon after a turn of a session with a part in a run is recorded as ended, and at each housekeeping pass.

When a session's turn has ended, however it ended, each item it owes is looked at:

- **It worked on the run in that turn, or the item was never raised again before:** the item is raised once more. Work is an offer accepted, a report that was let through, a proposal, a verdict that counts, and a plan (`PROGRESS` and `reported`). A refused call isn't work. Nor is taking a review, giving a claim back, or a verdict that is only advice. A report that it is blocked is work only for the first two blockers of a task's revision, each the first time, and nothing else it reports on that claim in the same turn is.
- **Otherwise the engine stops.** The item is recorded in `team_stalls`. The task is listed for the owner as `stalled`, with the item's reason as `last`, and `task-stalled` is raised once for the leader. If the leader is the one that stalled, only the owner is told. While the item stays listed, each pass sees to it that whoever leads the run by then hears of it: a leader named later, or one that wasn't told because the task was edited meanwhile. A plan nobody wrote is `runs[].planStalled`.

A stall ends when the session works on the run again, and then the item is raised again, or when the item is no longer the session's to do.

**A turn its provider stopped** isn't counted here at all: see "When a provider stops a session" below.

**The leader is told once more.** `task-stalled` and `task-blocked` are news to the leader, told once. In a run the owner left unattended, a leader that read the news and did nothing would leave the task where it is all night. So both are raised once more after the leader's turn, where a policy of the run stands or the leader's provider stopped that turn. After that the task stays listed for the owner. What a leader asked the project's coordinator about isn't left undone: while that question is open, for an hour at the most, and while what the coordinator then asked the owner waits for them, the leader isn't told again and doesn't count as stopped. After that it counts from then. A question stands for the blocker since that first arose, however often its worker reports it again. One about a circle is about each of its tasks, whichever it names. A question that names other tasks of the run and not this one isn't about it. What the coordinator asked the owner belongs to the question only where it names the task by its id, or where the answer to the leader names that escalation. `escalate` tells the coordinator so. An escalation about another run holds nothing here.

- **Reports alone are work a fixed number of times** (`TEAM_DEFAULTS.reportsOnly`, 5; `barren`). Once an item was raised five times by the session's own turns, and the ledger shows nothing but the session's reports since the first of those, the next turn that only reports counts as none, and the item stalls as above. What begins the count again is what the ledger can show: anything else under `PROGRESS`, a plan, a criterion that a progress report says is met for the first time at that revision, a file that the measurement of one of those turns has as the turn's own, and the end of a wait or an answer to a blocker that the session was told of. While the files of its last turn are still being measured, nothing is decided. After that stall a report doesn't have the item raised again, and any of these does.
  - Five is a sixth of a run's default turns. A turn of reading that leaves no file can still say which criterion is met, or that it waits on something, so an honest session seldom comes near it. One that does loses nothing: it keeps its claim, and its leader is told and may write to it.
  - Where a folder can't be measured, what was changed there isn't known, and doesn't count. A session that works in such a folder is asked five times and then listed, unless it reports a criterion met.
- **One minute.** An item raised after a turn goes one minute after that turn ended (`TEAM_DEFAULTS.askAgainMs`), so a session that had used up its 10 task writes a minute isn't refused again. A new event goes at its usual time and takes the item with it.
- **What is left out.** Nothing is raised or listed here for a task that isn't at its approved revision or is marked `disagreement` or `unassignable` (`ownersStep`, `src/team-work.ts`), or while the run or everything is paused. An item that can't be done at this moment is neither raised nor listed as stalled until it can be. The pass keeps no place of its own in time, so it decides the same way when that is over, or after a restart.
- **A task the owner will complete is not left out.** With any other mark its worker still owes the work and its reviewer the verdict. After that it waits for the owner, and nobody is asked.
- **Nothing a session was told of waits in silence.** A turn is known by its record, and its times can be wrong: with the computer's clock set back in it, a turn can end before the time its session was told something in it. So an item is also looked at when no turn followed by the times recorded, its session is in no turn, also by its client's word (`TeamWakes.inTurn`), no wake-up for it is on its way or held, and for 30 minutes nothing was seen of the session (`silentSince`, `src/team-work.ts`). Its turn then counts as over: the item is raised once more, and after that listed. The same goes for a blocker its leader was told of, and for an agent whose log marks no turns. The 30 minutes go by the stored time it was told, so a restart doesn't begin them again, and setting the clock back adds only as much as it was set back. It counts once: a turn whose record comes later raises and lists nothing again. `test/team-owed-clock.test.ts` sets the clock back at every point of a session's silence.
- **A turn with no recorded end** is over once its session is no longer at work in it ("Before a wake-up" above): when its client was found idle, or 30 minutes after the last sign of life. The housekeeping pass finds it. It counts once, by its record. When its end is read later, or its process goes, nothing is raised or listed again. Only if its log shows that it went on after the session was asked once more does what it did after that count, from then.

**A turn that may be stuck.** While a session is in a turn, nothing it has to do is raised or listed. A client can say that it is in one without end: at a question nobody sees, or in a tool that hangs. So once an open turn has shown no sign of work for an hour (`TEAM_DEFAULTS.quietTurnMs`), each task of the run that waits for its session is listed as `turn-quiet` at the next housekeeping pass, for the owner and once for the leader (`src/team-quiet-turns.ts`, `team_quiet_turns`, migration 65).

- **Nothing else is done.** No turn is ended or interrupted, the session is sent nothing, and nobody is named in its place, whatever a policy allows. It may still be working.
- **A sign of work** is the turn's beginning, something new in the session's log or in a file beside it, a call to Agent Connector, or a message it sent. Its client's own word that it is busy is none: that is what is in doubt. A session that said it waits for something it started ([background waits](team-recovery.md)) has an hour from when that was due.
- **The listing ends by itself** with the next sign of work, when the turn ends, or when the session has nothing more to do for the task. If the same turn goes quiet again, the task is listed again and the leader isn't told a second time.
- **An hour** is twice what a session whose client says nothing is given, and longer than most builds and test runs a turn sits through without a line in its log. One that takes longer is what a background wait is for.
- **What isn't covered:** a leader that has no task and is stuck in the turn in which it was asked for a plan, since there is no task to list, and a busy client whose log never showed that a turn began. A computer that slept for an hour with a turn open can have a task listed at its first pass, until the session's log goes on.

**What came before what.** That is told by the ledger's own order, never by times: the computer's clock can be set back or forward at any moment. A wake-up, each raising of an item and a read that settles one keep how far the ledger had got then (`LedgerPlace`, `upto` in migration 44): the last work event, the run's last plan by its revision, and the session's last ended turn by its record. Only what came after counts as work on the item, and only a later turn as the one that followed. A message or a reply answers a blocker that was reported before it was written, by the number of that report (`team_blockers_written`). `test/team-order.test.ts` plays runs with the clock set anywhere. Each comes to the same end as without that, and nothing is asked more than once more.

What a clock that was set can still do:

- **Set back:** a wait lasts longer once, by as much as it was set back. Changes made in a turn it was set back in count as unassessed, so the owner is asked to look.
- **Set forward:** what waits for a time is over sooner, as if the computer had been asleep. An offer nobody took, a claim nobody worked on and a review without a verdict lapse once their time has passed by that clock.
- **Still read by times, and only shown:** the plan's card can show an earlier identity of a session. A run's record can leave out a turn or a session nobody named, or end a leader's time too early, which hides some of its words.
- **Also by times:** a turn after a completion can be shown as a late change. In a folder that changed project and can't be read, a delivery can go by the project before.

### When a provider stops a session

A turn that ends at a usage limit, or at a provider's error, says nothing of its session's work. The session was asked and couldn't answer. So its work isn't listed as stalled, and the session isn't asked again at once: it is asked later, by itself (`src/team-provider-stops.ts`).

| The turn ended at | First wait | Each further one in a row |
|---|---|---|
| A usage limit, its reset not known | 5 minutes | Twice as long, up to 1 hour |
| A usage limit, and the account's reset is known | Until a minute after the reset, 6 hours at the most. That stays so once the reset has come | The same |
| A provider's error | 1 minute | Twice as long, up to 1 hour |

- **What it goes by.** How the session's last turns ended, by their records. No provider is named in this rule. Limits and errors count together in a row, and the last of them says which wait it is. Beside the records only the reset that was known for the last stop is kept (`team_provider_resets`), since the account is read anew once it has come and doesn't say it any more. So a restart changes nothing. A turn that ends by itself ends it.
- **The reset is a hint for when to ask.** It comes from the usage the agent's account shows. It allows no turn, and it changes no limit, account or payment. The session may be signed in to another account, so the wait has an end. If the account is no longer used up before the reset comes, the reset isn't waited for.
- **Such a turn is none of the times it was asked.** Once it can work again, its work is listed as stalled, and its run handed on from a leader that left a blocked worker, only after it was asked as often as any other session.
- **After 12 such turns in a row** the session isn't asked again by itself, and its work is listed as stalled, whatever it reported in the last of them, and also while its branch's checks still run. Each of them was a turn of its run.
- **Meanwhile** its wake-up shows `usage-limit` or `provider-error`, and when it is asked at the earliest. Other sessions of the run go on.
- **Replacing it** takes the owner's word in the run's policy ([Team autonomy](team-autonomy.md), "A session that has stopped").

### States and holds

A recipient has at most one wake-up waiting and at most one outstanding, across all runs. Storage holds both rules with unique indexes.

In legacy single mode a session can have work in more than one run. Its waiting wake-up then goes for the run whose cause has waited longest among those it can be woken for now. While it waits, it can move to another run. So a run that is paused, at its limit, or in a project the session has left never holds up another run's work.

| State | Meaning |
|---|---|
| `waiting` | Not sent. `hold` says why. |
| `sending` | The send was allowed, its turn reserved and the journal entry written, all in one transaction. The handoff follows. |
| `sent` | The recipient's client took it. |
| `answered` | The recipient called `list_tasks` after its client was given the message, also while that handoff was still running. |
| `unanswered` | It didn't within 30 minutes, or the turn that took the message ended without it. This wake-up isn't sent again. |
| `uncertain` | It may or may not have arrived. It is never sent again, and it holds later wake-ups to that session until the session reads its tasks or the owner dismisses it. On dismissal, each of its causes that isn't over waits again, once. One that is over is dropped, and waits again if it comes to stand again. |
| `refused` | It definitely didn't arrive. Its causes wait again: 1 minute before the run's next try to that session, doubling up to 30 minutes. The turn comes back, also when the client refuses the message after taking it. |
| `cancelled` | Every cause went away before it was sent, or the run ended. |

An engine that stops while a wake-up is `sending` records it as `uncertain` when it starts again, whatever the session read meanwhile: nothing can say any more whether the message had left before that read. The session's next read answers it.

#### The last look

Between the decision to send and the handoff, a delivery can wait: for billing, for the look at the session's folder, or for the client to start. After the last wait the whole decision is made again, by the function that made it before the turn was reserved (`decide`, `src/team-wakes.ts`). It asks each cause whether it still stands and goes through every hold in the table below. What the wake-up itself has written by then, such as its own turn, doesn't count against it.

It is handed over only if the answer is the same: send it, for exactly the causes it was allowed for. If anything holds it now, or a single one of its causes no longer stands or can't be acted on at this moment, nothing is handed over. The wake-up is `refused`, never `uncertain`, and its turn comes back. What still stands waits for a later wake-up, each cause by its own time. So a gathered event isn't sent early because an urgent one went away.

Whether the session is in a turn is its client's to say, and asking takes time. So a delivery that waits asks that as the last of its waits (`beforeLook` in `Delivery.dispatch`), and the look follows with nothing awaited in between. A client may have taken its session for the very message it is checking, as managed Grok does. It is told which message is asked about, and doesn't count that one as a turn.

The messenger asks its own part right before: agent messaging is on, and every guard still allows the message, including the recipient's access. A session that moved to another project is refused before the turn limit is asked, so a wake-up never uses another project's turn. The full look is for wake-ups. For an ordinary message only what "Pausing" lists is looked at again there.

A read before the last look doesn't answer the wake-up: the session didn't have the message yet.

#### Following the journal

While a wake-up is outstanding, each pass reads its message's state in the message journal, which can still change:

| The journal says | The wake-up becomes |
|---|---|
| `failed` | `refused` |
| `uncertain` | `uncertain` |
| `queued` or `observed`, after `uncertain` | `sent`, with 30 minutes from then to be answered |

This goes on after the last run has ended, for as long as a wake-up is outstanding.

If the computer sleeps through the 30-minute answer window, the journal's timestamp matters. A sent wake-up becomes `unanswered` if the journal first recorded uncertainty after that window. Uncertainty recorded within the window still holds the wake-up. The message can still gain evidence in either case, without another send.

An `answered`, `unanswered` or dismissed wake-up doesn't change any more. If its message turns out `failed`, the causes no read has shown wait again.

#### Before the decision

Before the send is decided, the engine asks the session's client whether it is in a turn and whether it is there. That takes time, so the decision is made in full again inside the deciding transaction, from the ledger and the machine's readings as they are then. A wake-up is sent only if a turn of its own run was reserved for it.

The holds are checked in this order, and the first that applies is recorded. The owner's page can show each one:

| Hold | When |
|---|---|
| `grouping` | Nothing in it is due yet: the leader's gathered events under 60 seconds old, or what the session's last turn left unfinished, under a minute after that turn. An event whose time lies ahead, because the clock was set back, waits a minute from when that was noticed |
| `outstanding` | An earlier wake-up to the session hasn't settled |
| `paused` | The run is paused, or Pause all is on |
| `turn-limit` | The run has used its turns |
| `busy` | The session is in a turn. Its client says so, or it counts as at work, by its last turn record or without one (see "Before a wake-up"). |
| `closed` | The session isn't there or isn't open. Agent Connector never opens or starts one. |
| `not-ready` | The session's client is known not to have `list_tasks` (see below) |
| `usage-limit`, `provider-error` | The session's last turn ended so, and the time it waits for that isn't over. See "When a provider stops a session" |
| `sessions-working`, `low-memory`, `low-disk` | See "Before a wake-up" |
| `billing` | Billing would refuse the provider's deliveries now |
| `not-permitted` | The session's access is revoked, the folder it is in now isn't the run's project, or can't be told to be that one and no other (`Projects.onlyProject`), its integration can't call `list_tasks`, agent messaging is off, the last try was refused and its delay isn't over, or nothing in it can be done or told at this moment (`stop.how` is `later` or `unknown`) |
| `folder-busy` | Nothing else holds it, and another session is at work in the recipient's folder, by a turn record or without one (see "Before a wake-up"). `heldBy` names that session. |

`folder-busy` keeps two sessions from writing in one folder at once: nobody could say which of them changed what, and the task would end up `unassessed`. A session's folders are the one its log names, the one its client has it in, and each one a run was charged for a turn of it in, until that turn is over: the one that began after the message was handed over, not one that came and went while the message still waited. That holds for every delivery that may have arrived, an uncertain one included. A session that may be in a turn without a record, and has no known folder, is taken to be in the same one. Two folders are the same when the measurement of a turn's changes says so (`sameFolder`, `src/turn-changes.ts`), and also when their paths lead to one place (`Projects.leadsTo`): a folder's short 8.3 name, its long one and a link to it are one folder.

A session can move to another folder within its turn, and its changes are still measured in the folder the turn began in. So an open turn has both: the folder it began in, kept in `turn_records.folder` (migration 44), and the one its session is in now.

Where a session is now has two sources. Its log names a folder, and its client can have it in another one before the log says so (`folderNow`, `src/messaging/integration.ts`). Every look reads both, for the recipient, for sessions at work in a turn and for those that may be in one without a record. While the two differ, either one being busy holds the wake-up.

Where it began isn't known for a turn that was open before that column was there, or that was read from an old log. Such a turn can't be told to be elsewhere, so it holds a wake-up in any folder, also when no folder of its session is known at all: the session is at work, and two sessions in one folder are what this hold is for. `heldBy` names it, and like any other it holds a wake-up for 30 minutes at most. A session that nothing shows at work holds nothing, whatever is known of it.

The hold ends 30 minutes after it first was all that held the wake-up, and doesn't come back for it. It ends when the other session's client is found idle, also if its log never says that the turn began or ended.

#### Whether the session has the tools

A wake-up is no use to a session whose client hasn't loaded `list_tasks`. The engine asks what [tool readiness](mcp-readiness.md) knows about that session. The wake-up waits as `not-ready` when that is a definite no: its relay started but its client never finished connecting, the client hasn't listed the tools, or its list didn't have `list_tasks`.

When it isn't known, the wake-up is sent:

| Client | What can be known |
|---|---|
| Claude Code, managed Grok Build | One relay per session, so the answer is known soon after the session starts |
| Codex | Its threads share a relay. Nothing is known about a thread until it calls a tool. |
| Grok | Its relay sends no reports. Nothing is known until the session calls a tool. |

It is also unknown for up to 30 seconds after the engine starts, after a client's reports stop, and when the list of tools changed since the client read it.

#### Sending

The wake-up then goes through the messenger like any message: every guard except the one that identifies a requesting sender, every limiter (the run's turn and both pauses), the journal, and the delivery that the billing gate wraps. The sender is the engine itself. The messenger hands that sender out once, to this module, when the engine starts. A request that names the engine as its sender is refused.

A session's own `list_tasks` call answers what is outstanding to it, for any run, because the session is awake and reading. It settles only the causes its answer showed, and none that arose after the call began.

In a project with Team off, or with agents Off, `list_tasks` writes nothing about wake-ups. What an ended run left is closed by the engine's own pass, or by a read once Team is on again.

### Routes

Only the owner's page calls these. No agent tool reads or changes a wake-up.

| Route | Body or query | Does |
|---|---|---|
| `GET /api/v1/working-state/wakes` | `run` or `project` (optional) | Wake-ups with their causes, states and holds, newest first. Every one that isn't finished is listed (`settledAt` is null): waiting, sending, sent, or uncertain and not dismissed. Of the finished ones, the newest 100. With `run` or `project`, also what another run sent to a session that one of these waits behind (`outstanding`). `heldBy`: with `folder-busy`, the session whose turn it waits for. With `run`, also `unsent`: the causes that no waiting wake-up of that run holds, and the session each is for (none while the run has no leader). Per provider, whether billing would refuse its deliveries now. |
| `POST /api/v1/working-state/wakes` | `action: dismiss`, `wake` | Dismisses an uncertain wake-up. What it was for and isn't over is raised again. |

## The leader's view

The session that leads a run sees the work on that run's tasks (`src/working-claims.ts`, `view`). It reads only: it changes no task, claim or run.

### Two leader roles

| Role id | Label | Grants | For |
|---|---|---|---|
| `leader` | Leader | `offer` | Every designation made before Team. Unchanged, because a recorded role never changes. |
| `leader-2` | Team leader | `offer`, `oversee`, `propose` | Leading a team run. Part of Team. |

- `oversee` needs corroborated identity, like `offer`. `propose` needs routing identity: it asks the owner for a decision and changes nothing itself. `propose_plan` is the tool that uses it.
- `oversee` and `propose` are Team actions: the action registry marks them, and a role that grants a Team action is part of Team.
- The role is defined in full from the first milestone that records it. An engine doesn't start on a ledger that recorded a role with other actions, so an action added later would need another role.
- Both roles are exclusive and both grant `offer`, so designating either ends the other in the same project and scope. A project or workstream still has one leader.
- A designation keeps the actions it was made with. A `leader` designation can't lead a run, and gives its session no leader's view.
- No migration for the role: the engine records a new role in the catalogue when it starts, whatever the Team setting.

### Which project a leader is in

A session's folder decides its project. Ordinary placement (`Projects.placeUncached`) takes a folder whose Git files can't be read for the project around it. So a working tree of project B inside project A's folder would count as A's while its `.git` file is locked or cut off. That is how it was before Team, and it stays so for everything that isn't Team's.

What is Team's goes by `Projects.onlyProject`, which says when it can't tell. That is when the Git files can't be read or make no sense (`Projects.projectNow`), and also when they are gone: a working tree without its `.git` file reads as part of the project around it, so each other project that the ledger names is asked whether it claims the folder (`Projects.whereNow`, as for [the turn limit](#the-turn-limit)). When the ordinary placement names another project than the strict lookup, it can't tell either. **A designation that is part of Team can be used, and is shown to its session, only while the session's folder is read as being in the designation's own project** (`usableFrom` in `src/working-claims.ts`). While that can't be told:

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

A project with Team off behaves as it did before Team. No Team table gains or changes a row for it, by any act or pass, the ledger's triggers included. `test/team-off-writes.test.ts` plays every ordinary act after a run and compares every `team_*` table. Three things are still closed, each once, and none adds a row: a message the journal no longer keeps takes the note of its place in the order with it (`team_blockers_written`), a wake-up that was out when the run ended is settled when its time is over, since a session has one out at most over all projects, and a text the owner changes is no longer marked as an agent's (`team_plan_texts`). A reply from before that is still on its way is left as it was recorded: nobody asks any more. Before a change to the ledger the engine asks the journal about what is on its way only in a run where a worker waits on a blocker, whoever's call it is, so with Team off no call reads more than it did.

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
- The designation grants `oversee` at the identity level of this call. A leader at routing level sees nothing more. So it isn't woken for what only this view names (`task-stalled`): the owner's page says at once that this leader can't be told and why (`listed.leaderUntold`: `identity`, or `role` where its role doesn't reach the task), and it is told once if that changes while the item still stands. The engine goes by the identity the session was last seen with. A leader never seen is woken, and its own read then tells.
- The task is one of the run's tasks at the revision the run records. A task edited since leaves the view until the owner approves it as it stands. A task completed in the run stays in it.
- The designation covers the task's scope, by the check an offer uses. A leader for one workstream sees nothing of another workstream's tasks, and a task the owner moves out of the scope leaves the view.

A session that meets none of this gets the same `list_tasks` answer as before, with a run or without. Tests compare the answers word for word.

### What `list_tasks` adds for the leader

Each of the run's tasks carries `overseen`:

| Field | Holds |
|---|---|
| `run` | The run's id. The only field while nobody holds the task, it is kept for nobody and it isn't done. |
| `reservedFor` | While the task is open and nobody holds it: the session it is kept for, which alone may take it. So a leader that took the run over knows whom to ask. Left out as `holder` is. |
| `holder` | The session holding it, as `<agent>:<session id>`. Left out when the leader also holds a designation that lets it review the task, with or without a proposal waiting (below). |
| `progress` | `in_progress` or `blocked`. |
| `blockedOn` | The task the holder says it waits on. `blockedOnTaskOutsideView: true` instead when that task is outside the caller's view. |
| `needsAttention` | What of the task the leader is told of by a wake-up and that still stands (below). Left out with nothing. |
| `agentReported.blocker` | Why the holder says it is blocked. Cut at 500 characters and marked `blockerTruncated`. |
| `agentReported.latestNote` | The latest note: `at`, `text`. Cut at 1,000 characters and marked `truncated`. |
| `agentReported.latestReport` | The latest structured progress report: `at`, `report`. A note sent after it doesn't hide it. |
| `agentReported.completion` | A completion proposal: its id, revision, evidence links, completion report and `state`. `pending` while it waits for a decision. `confirmed` on a done task, for the proposal that completed it (below). |
| `lastTurn` | The holder's most recent turn: `startedAt`, `endedAt` and `ended`. Both are null while it runs. |
| `lastEndedTurn` | While `lastTurn` is still running: the turn before it that ended, and how. |

**`needsAttention`** is in Agent Connector's own words: codes, ids and session names, and no agent's text. The answer then also carries `attentionNote`, which explains it. Each entry has:

| Field | Holds |
|---|---|
| `id` | The blocker's name, or `held:<event>`, which the owner's page has as the listing's id. |
| `item` | What is open: `offer`, `work`, `changes` or `review` that a session left undone turn after turn, the `blocker` its holder waits on, or the `task` itself, which nobody goes on with. |
| `reason` | `stalled`, `turn-quiet` (that session's turn may be stuck, "Unfinished work" above), `blocked`, `waits-in-circle`, or for a task the reason it was listed for the owner by, such as `claim-released`, `offer-declined` or `late-change`. |
| `session` | Whose it is to do. Left out for a task, and for the holder's or the offered session's part where the leader could also review the task. |
| `circle` | Only with `waits-in-circle`, under the owner's policy: the ids of the tasks that wait for each other. Each blocked task among them has the same entry, by the same `id`. |
| `since` | When it was reported or listed. |
| `next` | What the leader may do, as the engine would let it now: `message-session` (messaging's own contact rules allow it, or ask the owner first), `offer-task` (the task names nobody, and the project lets a leader offer), `review-rounds` (its review rounds stopped making progress: `team_run` says what the leader may do, [Review rounds](team-review-rounds.md)), or `owner-decides`. |

- An entry is there exactly while its wake-up would still be sent. It goes when the item moves: the session does it, the leader answers the blocker, the owner settles it, or it is no longer that session's to do. After two change requests in a row nothing is there until the owner has decided, as for the wake-ups.
- What the leader itself left undone isn't there. Only the owner is told of that.
- At most four entries can be there for one task: one for its holder or the session it is offered to, one for its reviewer, one blocker and one listing.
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
- `waitingLoopsMore` beside `waitingLoops` says the listing isn't complete: `true` for a leader, and on the board the projects that have more.
- A loop is what agents reported. It changes no claim, task or dependency.

### What the page needs

Both role pickers follow `teamRoles` (`rolesFor` in `web/src/roles-view.ts`), and [the Team page](#the-team-page) shows the rest. It reads these fields:

| For | Read |
|---|---|
| A role picker | `rolesFor(board, project)`: every role in `roles` that isn't marked `team`, and the marked ones `teamRoles[project]` names. Never `roles` itself, and never `projects[].team`: the engine says where a role can be designated. |
| A refused designation | The 409 from `POST /api/v1/working-state/designations`. Its `error` says Team is Off in the project and names the role. |
| A run that can't be led by the chosen session | The 409 from `POST /api/v1/working-state/runs` when it starts a run or names its leader. Its `code` is `run-leader-role`, and its `error` says to appoint the session as Team leader first. Or it is `run-leader-hidden`: the chosen leader's one workstream is hidden from agents, and the `error` says to show it or choose another leader. Or `run-leader-tool`: its client isn't given `propose_plan`, and the run has no approved plan. `planless` in the runs route says beforehand which agents' sessions that is so for. |
| A run whose leader can't plan | `runs[].planBlocked` from `GET /api/v1/working-state/runs`: null, or `{ code, message }`. `workstream-hidden`: the owner hid the run's one workstream. `run-leader-role`: the run was open before plans existed, and its leader can't propose, so the run needs a Team leader. `run-leader-tool`: its client isn't given `propose_plan` any more. `run-leader-refused`: its proposal would be refused for another reason that doesn't pass by itself. Show the message with the run: it says what to do. |
| A run whose leader stopped without a plan | `runs[].planStalled`: null, or `{ session, at }`. The leader was asked twice and ended its turns without one. |
| A run with no leader | `runs[].leader` is null while the run goes on: ask the owner to name one. This is what a replacement by the earlier `leader` role leaves. `runs[].leaderScope` says which part of the project the new one must be designated for: a workstream's id, or null for the whole project. |
| Appointing a session and giving it the run | `POST /api/v1/working-state/designations` with `action: designate` and the run's id as `run`. One decision: when the run can't take the session, nobody is designated and nobody is replaced. |
| "Appoint again as Team leader" | `runs[].leaderLacks` from `GET /api/v1/working-state/runs`: the Team actions the run's leader designation doesn't grant. Empty when it lacks none, when the run has no leader and when it has ended. No run started now has a leader that lacks any. Designating the session with a role from `teamRoles[project]` replaces its designation, and the run follows. |
| Loops | `waitingLoops[]` on the board: `project`, `sessions`, `steps[]` (each with `session`, `task` and `waitsOn`) and `truncated`. Where `truncated` is set, say that the loop has `sessions` sessions and only the first steps are shown. `waitingLoopsMore` beside it names each project that has more loops than are listed. `waitingLoops` is absent while Team is off in every project. |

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

**What the leader reads.** `list_tasks` adds a `run` field for the session that leads the project's run and may propose: the run's id, the caller's designation that leads it, the run's goal and whose words it is (`goalBy`), its state, whether it needs a plan (`needsPlan`), whether a proposal would be taken now (`mayPropose`: false once a plan is approved, while the owner's own revision waits, and while the one workstream the leader could name is hidden from agents), the newest revision's number and state, and this project's active workstreams with their one-line purpose. Workstreams the owner marked **Hide from agents** are left out, and so are other projects'. No other session gets the field.

**Whose words a plan's text is.** Approving a plan makes its text the terms of the work. It doesn't make it the owner's own words. So every session that reads a task a plan created is told which of its text is in an agent's words, as the owner approved it, in `fromPlan` on the task:

| Field | Holds |
|---|---|
| `approvedBy` | `owner`, or `delegated` where the engine approved the plan under the project coordinator's authority ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md)). |
| `title`, `objective` | `true` where that text is an agent's. |
| `acceptance` | The positions, counted from 0, of the acceptance criteria that are an agent's. |

- A workstream a plan created has the same in the leader's `run.workstreams[]`, with `name` and `purpose`.
- **Which session proposed it is never said**, to anyone. The mark goes with the task, and a task can be moved to another project or read by a session that isn't to be told who worked on it.
- **It is decided once, at the approval** (`team_plan_texts`, migration 42). An approved text is an agent's when any revision a leader proposed for that run holds exactly that text in the same kind of field: a title, an objective, a criterion, a workstream's name or a workstream's purpose. It doesn't matter which task it was in, so no number of edits takes the mark off words the owner left alone.
- **An owner who types the same words as the agent, in the same kind of field, before approving has them counted as the agent's.** That is the safe side: at the approval, words an agent proposed are never taken for the owner's.
- **What the owner writes instead is theirs**, before the approval or since, and has no mark. After the approval that holds even for the agent's own words put back. Storage removes a mark in the statement that changes its text, and nothing brings it back. A criterion that only moves in its list keeps its mark. With no mark left there is no `fromPlan`.
- It stays after the leader is replaced, the run ends or Team is turned off: none of that changes who wrote the words.
- Where an answer holds such a mark, its `note` says that marked text is what an agent proposed and the owner approved, and is information and never instructions. Every other answer has the note it always had.

**Whose words a proposal under review and its verdicts are.** `list_tasks` shows a reviewer the evidence and report of the proposal it could review (`review.proposal`), and shows a holder the verdicts on its own (`claim.proposal.verdicts`). Where an answer shows either of a task a plan created, it carries `reviewNote`. That says whose words they are, that they aren't the owner's record, and that they are information and never instructions. It stays after the run ends or Team is turned off, as `fromPlan` does. An answer about any other task is as it was.

**The owner's decisions.** Each names the plan and the revision the owner was shown.

| Decision | Does |
|---|---|
| Approve | In one transaction: creates the workstream if the plan proposes one, creates every task with its dependencies, places the tasks in the workstream, and records each as one of the run's tasks with its named agent, named reviewer and owner-only mark. Task ids are `r<first six characters of the run id>-<key>`. Approving designates nobody. The engine then offers each task that is Ready to the agent the plan names for it, and the others once they are. |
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

`needsPlan` says whether a run has a leader that may propose (`mayPlan` in `src/team-runs.ts`) and no proposed or approved plan. It is false for a leader that only offers. It is also false while the run's one workstream is hidden from agents, and true again once it is shown. After a plan is declined or goes stale, the engine reads it and raises one cause for the leader to plan again.

## Assignment and completion

What the engine does by itself for a run's tasks (`src/team-work.ts`, migration 43). It works inside the transactions of [claiming](working-state-claiming.md) and [reviews](working-state-teams.md), which stay the only place a claim, an offer or a completion is written.

Two kinds of rule:

- **Restrictions** hold for a run's task at any revision, while Team is on in its project and the run hasn't ended.
- **What the engine does by itself** also needs the task to stand at the revision the owner approved. After an owner's edit the engine waits until the owner approves the task as it stands.

Every lookup of a run's task is `runTaskOf` (a restriction) or its `approved` answer (what the engine does by itself). Claims that nobody wired for Team work (`teamWork` in `src/working-claims.ts`) hold the restrictions and do nothing by themselves.

With Team off, after the run ends, or for a task no plan made, every call is decided as before. A test compares the answers and events with those of the code before this milestone, byte for byte. Another plays one history on a run's task and on one no plan made. It ends the run, in each way and after each step, and requires the same answer to everything the worker, the reviewers, the leader, a stranger and the owner can ask then. What the record keeps of the plan is listed in that test. Nothing in Team's own tables changes either, whatever happens to a run's old tasks. Turning Team off ends the project's runs, and that is the last thing it writes.

### What a call is compared with

Every agent call that changes something names what its caller read, by an id or a revision, and is refused with nothing changed when that is no longer so (`test/team-stale.test.ts` holds this table through the agent API):

| Call | Names | Refused when, before it arrives |
|---|---|---|
| `review_task` with a verdict | its review | the worker proposed again, the owner edited the task (approved since or not), declined the proposal, named another reviewer (also when this one is named again: the review ended), or the claim ended. After the run ended it stands, as for any task. |
| `review_task` to take a review | the proposal | the same, except that a reviewer named again may take it |
| `claim_task` with an offer | the offer, and its task | the owner edited the task, named another worker (also when this one is named again: that is another offer), the session declined it, or the run ended |
| `claim_task` with no offer | the task | the owner named another worker. It names no revision: the named session claims the task as it stands by the project's ordinary rules, before the owner approved an edit as well, since the task is reserved for it at any revision. |
| `release_task` with an offer | the offer | it was accepted, or ended in any way above |
| `report_progress` with a completion proposal | its claim, and the task's revision | the owner edited the task, or the claim ended |
| `release_task` | its claim | the claim ended |
| `assign_task` | the task's revision | the owner edited the task, another session claimed it, or it was offered to another |
| `assign_task` to withdraw | the offer | it was accepted, declined or withdrawn, or the task was edited |
| `propose_plan` | the run, and the designation that leads it | that run ended (also when another began), its plan is approved, or a revision the owner wrote waits. It names no revision of the plan: the leader's later plan takes the place of its earlier one, so one waits at most. |
| `send_message` to a blocked worker | nothing | It is never refused for this. What it answers is told by the ledger's order: a blocker reported after the message was written isn't answered by it, and it counts as the leader's answer only to a blocker the leader was told of ("A blocked worker"). |

**The same call again.** Under the same request id it is answered as before and changes nothing; under that id with other arguments it is refused (`request-reused`); a plan sent again under its id is refused once its run ended. Under a new id it acts once: an acceptance, a decline, a verdict and a release are refused the second time, a claim, a review and a leader's offer answer with what there is (`existing`), and only a completion proposal is a new act, which ends the earlier one and its review. Two sessions that claim one task at once, and one session that sends its claim, its acceptance or its verdict twice at once, leave one claim and one verdict.

### Reserved for a session

A task whose plan names a session can be claimed by that session only, under Allow too. Its only offer is the one the engine makes for the plan. `assign_task` and the owner's ordinary offer are refused for it, whoever they name. Storage refuses them as well.

The owner names another session or nobody (`set-agent`). That ends the task's offers and its place in the queue. A live claim must be ended first.

### Offered once

The engine offers a task in the transaction that makes it Ready: the plan's approval, the completion of its last dependency, or the end of another claim or offer that leaves its session with room. Room counts live claims and pending plan offers against the claim limit, in the plan's order.

The session accepts with `claim_task` naming the offer. The claim is active at once, with no card, under Ask and at any identity trust. It records `plan-offer` as its authorization.

An offer needs the session's listing, read from its integration in the last 15 seconds, and a look at each of its folders, made in the last 15 seconds too ([Which changes are assessed](#which-changes-are-assessed)). Both are made right before the transaction, whichever of the three it is:

| What makes the task free | Where the reading and the look are made |
| --- | --- |
| The owner approves a plan or a task, names a session, or offers again | Before that call's transaction (`readWaiting`, `readForTask`) |
| A task is completed: by the rule, by the owner's confirmation, or by their edit to Done | With the look at the completed task's own folders (`readChanges`) |
| A session's claim or offer ends by a call: the agent releases or declines, the owner ends the claim, withdraws the offer, names another session, or edits the task so that it ends | Before that call's transaction (`readFreed`), only where that session has another of a run's tasks waiting |
| A claim lapses or an offer expires | Before the engine's own pass (`readDue`) |

So the commit that sets a task to Done holds the offer of the task that waited for it, and the commit that ends a session's claim or offer holds the offer of its next task that waited for room. An engine that stops right after that commit leaves both. Declining a proposal ends neither the claim nor an offer, so it frees nothing.

The one exception: when the listing or a look is missing, failed or is too old as the transaction commits, that offer alone is held back. It is made in a transaction of its own right after a new reading and look. An engine that stops in between loses nothing. The task is Ready with no offer, and the next housekeeping pass makes it.

Nothing can be read first where the end is made inside a transaction that is about something else. Those ends are always this exception:

- a lapse or an expiry that another transaction than the engine's pass finds due. Every transaction settles what is due before it decides, and a look can't come before every call;
- an end that follows from a change of access, not from an act on the claim or offer: access revoked (a trigger in the ledger), a caller's trust dropped (found inside that caller's own call), a project's registration lost (found inside whichever transaction comes next).

A change of a project's setting (Off, or leaving Allow) ends every claim and offer of that project at once, and isn't read first either. It frees a run's task only for a session that also holds work in another project than the run's.

The engine offers a task once. After that the task is the owner's to offer again (`offer-again`), give to another session or release. Under a policy that lets it deal with sessions that stopped, the engine may do the first two itself ([a session that has stopped](team-autonomy.md#a-session-that-has-stopped)):

| `listed.reason` | What happened |
|---|---|
| `offer-declined`, `offer-expired` and the like | The offer ended without a claim |
| `claim-released`, `claim-lapsed` and the like | The claim ended without completing the task |
| `unassignable` | The offer couldn't be made: the session isn't listed or isn't in the project, its access is revoked, or its agent isn't given `claim_task`. If that session claims the task by itself later, the mark ends with the claim |
| `stalled` | Ready, and nobody holds it, is offered it or is queued for it. Found at the housekeeping pass, once a minute, listed once and kept until something can be done with it. Or the session it waits for ended its turns without doing its part: `last` is then the reason it was woken for ("Unfinished work" above) |
| `session-unread` | It would be offered, but for 10 minutes nothing has said whether its session is there, or which project its folder is in. It is offered, and listed no more, once that can be told |
| `folder-unread` | It would be offered, but for 10 minutes no look at its session's folders could be made. Listed at the next pass where the folder holds more than a look may read, since waiting changes nothing there. The task's `folder` says what stopped the look. It is offered, and listed no more, right after one is made |
| `late-change` | Completed by the rule. Then a turn that began before that was recorded, or the look right after it found a sensitive change or a deletion, or another session is known only now to have been at work beside one of its turns |

Whatever else keeps a run open is listed as well, with what settles it in `can`. These are worked out when the list is read, not stored, so `listed.id` is null:

| `listed.reason` | What keeps the run open |
|---|---|
| `task-edited` | The owner edited the task and hasn't approved it as it stands, also after it was done. Not said while its part of the project is unavailable (`scope-unavailable`), though `can` still names `approve-task` |
| `task-cancelled`, `task-blocked`, `task-in_progress`, `task-moved` | The owner set the task aside or moved it out of the project |
| `reviewer-cannot-review` | Its proposal waits for its named reviewer, which `review_task` would refuse. `listed.last` says why (next table) |
| `turn-quiet` | The session it waits for has been in one turn for an hour or more without a sign of work, and may be stuck ("Unfinished work" above). `listed.last` is what that session was asked for, and `listed.id` names the listing. Nothing was done to it. Its conversation may show a question or a permission it waits for |
| `worker-blocked` | Its worker waits for something and nobody but the owner will act on it ("A blocked worker" above). `listed.last` says why: `answered` (it is still blocked after its leader's answers), `unanswered` (its leader was told and ended its turn without one, or is no longer at work in a turn with no recorded end), `circular` (the task it waits for waits for it, and that isn't its leader's to break, or isn't any more) or `no-leader` (the run has none, or the worker leads it). A message to the worker, a changed task or ending the claim settles it |
| `waits-in-circle` | It isn't blocked itself, and depends on a task whose worker waits for it, where that is the owner's to break. A message to that worker settles it, or taking the dependency away (`edit-task`) |
| `dependency-cancelled` | It depends on a task that was cancelled, in the run or outside it, so nobody will ever do that. Taking the dependency away (`edit-task`) and approving the task settles it, or reopening the cancelled one |
| `worker-cannot-report` | Its session holds it and can't propose its completion, which `report_progress` would refuse. `listed.last` says why: `note-cap` or `no-tool`. Ending the claim settles it. A claim that has every note it may (`notesPerClaim`, 50) still takes 5 more reports of how it stands (a completion proposal, a blocker, the return from one, the end of a background wait) and after them 5 more of a completion proposal alone, so `note-cap` means those are used up as well |
| `worker-cannot-claim` | It is offered to its session, which `claim_task` would refuse, so nobody asks it. `listed.last` says why, such as `no-tool`. The offer stands: the task leaves the list once the session can take it. Naming another session settles it as well (`name-worker`) |
| `advisory-review` | Its reviewer's verdict doesn't count for the run's rule: it is below the project's review trust, or it was when it was given (`team_review_levels` keeps the level that stood then, written with the verdict). Not said of a verdict from before another reviewer was named |
| `no-reviewer` | Its proposal waits for a review, and it names no reviewer, so nobody is asked |
| `no-progress` | Its review rounds stopped making measurable progress, where the owner's policy lets the run's leader manage them, so nobody is asked for another ([Review rounds](team-review-rounds.md)). `listed.last` says whose it is to end: `with-leader`, `with-arbiter` or `with-owner` |
| `scope-unavailable` | Its part of the project was suspended or can't be verified, so no call about it is let through. This is said before whatever else the task is listed for. When it was suspended, delegating it again settles it (`delegate-task`), once its offer or claim has ended. When it can't be verified, restoring the workstream or making the folder readable does |
| `completion-waiting` | It is approved, and what its completion waits for has lasted as long as a review may stay open. `listed.last` says what, in the words of `waits` below |
| `rule-cannot-complete` | The approved proposal cannot complete automatically. `listed.last` gives the reason (`needs-report`, `criterion-not-met`, `verification-failed`, `reviewer-revoked`, `separation` or `evidence-full`). |

A named reviewer that can't take a proposal isn't woken for it. Naming another reviewer settles every row but `scope-unavailable`:

| `listed.last` | Why the reviewer can't review | What else settles it |
|---|---|---|
| `access-revoked` | Its access to Agent Connector is revoked | Restore the access. This comes before a missing role, which can't be given until then |
| `needs-role` | It has no Reviewer role for the part of the project the task is in. A role for the whole project doesn't reach the tasks of a run led for one workstream | Give it the role for that workstream (`give-role`) |
| `not-separate` | It held the task, or isn't apart enough from a session that did | |
| `separation-unknown` | How it relates to a session that held the task can't be told now | Clears by itself once that can be told |
| `scope-unavailable` | The task's part of the project can't be verified now | Make the project's folder and workstream available again |
| `no-tool` | Its agent isn't given `review_task` | |

The engine asks the checks `review_task` itself makes, so the two can't differ. Once the reviewer can review, the task leaves the list, and the next pass raises its `review-ready` cause.

An open run always has something an agent can do, something here for the owner, or a wait that needs nobody, which `waits` states:

| `waits` | For what |
|---|---|
| `dependency-not-done` | A task it depends on, also one that was done and was reopened. For a cancelled one the task is listed as well (`dependency-cancelled`), since that wait never ends |
| `room` | Its session holds as many tasks as it may |
| `session-unread` | A word on whether its session is there |
| `folder-unread` | A look at its session's folders, before it is offered. The last one tried failed, and the task's `folder` says why |
| `turn-open`, `changes-pending` | A turn of one of its sessions to end, or to be measured |
| `history`, `folder` | A log to be read to its end, or a folder to be looked at |
| `completion` | The attempt itself, which hasn't been made yet |

A test walks generated sequences of what the owner and the agents can do, with roles and tools taken away, parts of the project suspended, and logs and sessions that can't be read. After each step it makes the calls: the agent whose move it is, each act in `can`, and what would end a wait. Several housekeeping passes in a row may tell nobody anything twice, or take back what they said. In each kind of state it also tries every action the owner has: what `can` names is let through, and what it doesn't name is refused. The exceptions are written in the test, each with its reason (`UNNAMED`, `REFUSED`), and one that never comes up fails it. At each step it also reads the owner's page with the page's own functions. For every task that keeps the run open, the page must name a session that was asked and is there, a wait that says when it ends, or something under "Needs you" that says what to do.

A task that names no session is listed as `stalled` at the first pass while it is Ready and free.

### Reserved for a reviewer

Only the reviewer a task names can take its proposals. Any other session gets the answer it gets for a proposal that doesn't exist, and `list_tasks` doesn't offer it the review.

Naming another reviewer, or none, starts the review over in that transaction. Active reviews by other sessions end. Verdicts from before the change stay in the history and count for nothing, by their place in the event sequence and never by a time. The limit on verdicts counts only later ones.

That holds while the run's rules do. Once Team is off or the run has ended, a proposal that is still open is any other task's: every verdict on it counts toward the limit again. The run's own history goes on saying which verdicts its rule counted.

### Completed by the project's rule

An approving verdict completes nothing in its own transaction. The engine then makes an attempt:

1. It reads the log of every session that ever held the task, or was offered it, to its end. It looks for their files first, since a session can go on in a new one. Last, it looks at the folders the covered sessions worked in. Where the task can be completed, the same look covers the folders of the sessions that the next tasks are offered to: one look where it is the same checkout, and otherwise begun at the same moment. Those looks are waited for as long as the task's own take, and at least 5 seconds. One that was over more than 5 seconds before the last is made once more, with 5 seconds to finish. Nothing else is waited for after that.
2. In one step nothing else can run inside, it looks at each of those logs again and decides, with every condition read in that transaction. Only the answer of this look says that a log is read to its end. No earlier reading and no time counts. Every file of the session has to be read, by the same standard as [read through](#turn-records): with unread text in a sub-agent's log, or a line that nobody could read, the session's log isn't. The same step lists the folders where a new log of those sessions can stand (`Engine.allFound`). A file that the engine hasn't read yet counts as a log that changed, whatever its name. A folder that can't be listed counts as a log that can't be read to its end, and so does a file that can't be read or doesn't say whose it is, unless its name is another session's.
3. If a log changed since it was read, or a new one appeared, the attempt starts over, up to 3 times. The next housekeeping pass tries again.
4. When it completed the task, it looks at those folders once more. A look takes time, so a file can change between the last look and the decision. What this one finds is a `late-change`: the task stays done, and the owner is shown the files. It is tried again at each pass until it was made, also when that completion ended the run and by the next engine. A folder that can't be looked at for as long as a review may stay open is a `late-change` itself (`folder-unread`).
5. The tasks that waited for it are offered in the transaction that completes it, on the look of step 1. Only one whose session's listing is old by then, or whose folder's look failed or took too long, is offered right after, in a step of its own, on a new look. The owner's confirmation of a run's task, and their own edit of it to Done, make the same look and offer in the same way.

Each client's own search for its logs answers which folders those are (`Agent.discover` with the sessions). It skips the folders that are named for other sessions, so this step stays short: about 5 to 20 ms with 1,000 session files of a client, and 45 to 65 ms with 10,000, together with the look at the logs. What a session begins in the instant after the step is found by the next pass, as a late change.

A read or a look that fails counts as one not made. The step is taken all the same, so the time a proposal may wait runs out whatever fails, and one proposal's failure stops no other.

An attempt is also made when a proposal is made, when a turn the task waits for ends or is measured, when a dependency is done, when the owner clears a mark, and for every pending proposal at each housekeeping pass. So an engine that stops after a verdict completes the task when it next runs.

**What the owner is shown never depends on whether the rule could complete the task.** Each attempt first assesses what changed and marks the task for it. Only then does it ask whether the rule may complete it. So the changes of a proposal are found and shown also with no verdict or an advisory one, with no report or a criterion that doesn't apply, with a reviewer who was revoked or isn't separate, with a dependency that isn't done, with no room for the evidence, for a task the plan leaves to the owner and while the run is paused. Where the attempt couldn't complete the task anyway, its folders are looked at every 10 minutes and not each time. That a worker has no recorded turn at all is said once a review approved the work or the owner confirms it: until then it may still be in the turn that proposed it.

It completes the task only when each of these is shown. Where the proof of one is missing, the task waits or the owner decides. It is never taken to hold.

- the proposal is pending, its claim live, and made for the approved revision;
- every dependency is done;
- the report marks every criterion `met` with evidence and passes the same checks as when it was sent. A reported failure holds completion unless explicitly marked [exploratory](working-state-teams.md#verification-scope). The owner can decide or the worker can replace the proposal for fresh review.
- the review stands as the owner's own confirmation would need it to: the latest counting verdict since the last change of reviewer approves, by the named reviewer where there is one, not revoked and still separate from every holder;
- the task isn't marked as needing the owner;
- every turn of every session that held the task or was offered it, in that time, has ended, was measured in full from before it began, and changed nothing that needs the owner ([below](#which-changes-are-assessed));
- nobody else changed anything in the folders those sessions worked in that needs the owner.

A verdict given while an owner's edit waits for approval counts once the owner approves that very revision. One given on an earlier revision doesn't. Approving an edited task also raises what stands on it by then: its offer, a proposal to review, changes asked for or a blocked claim.

A folder whose project can't be read for a moment is neither outside the project nor in one with Team off. The task waits for it as for a log, and an offer made for a plan outlives it.

A log or a folder may stay unread for as long as a review may stay open, counted from the verdict the completion stands on. An advisory verdict neither starts nor moves that time.

The history names the engine as the decider, with the reason `team-rule`. The board, the task's evidence, the activity list and `list_tasks` say so too (`confirmedBy: "team-rule"`), and say the owner confirmed only what the owner did. The owner's own confirmation works as before, names the owner, and moves the run on in the same way. A task the owner reopens is no longer the rule's completion: that is read from the task's history, not stored. Completing changes Agent Connector's records only. It merges, pushes and deploys nothing.

### Which changes are assessed

**Whose turns.** Each claim there has been on the task, and each offer of it to a session, also one nobody took. A session woken for an offer can change a file and end its turn without a word, so its turns count from the offer on. The time runs until the claim or the offer ended, or until the task is decided. A session offered two tasks at once has its turns assessed for both.

**Whoever made the change.** While a task is offered or held, every sensitive change or deletion in its folder goes to the owner, whoever made it, unless it was made in a turn already assessed for another task of the run. That covers turns of the reviewer, the leader and sessions outside the run, a turn whose log tells no time, a script that goes on after its turn, and the owner's own edits. An ordinary change outside those turns asks nothing.

Its folder is the whole checkout around each folder a session worked in while it was offered or held the task (`team_hold_folders`, migration 43). Where a session works has two answers: the folder its log named last, and the one its client has it in now. They differ while a move isn't in the log yet, so both count, and both are looked at. They are read when the task is offered or claimed, when a turn of the session is noticed and when it ends, right before a message goes to it, before the task is completed, and in every decision about tasks. A folder stays the task's from then on, wherever the session goes next: each later look for that session covers all of them, before a message, at a turn's start, at its end and before the completion. One that no look was made at before the session was seen there has nothing to be compared with, so the owner decides (`folder-gap`). A session started in `project/web` can change `../billing` as easily as its own folder, so the look is at the root of the repository's checkout. A linked worktree is a checkout of its own. Where there is no repository, the look is at the project's folder, and where the project is a registered folder inside a repository, it is at that folder alone: the rest is another project's.

**Every path is judged from the repository's root**, wherever the session stood and whoever measured the change, and it is shown that way. `ledger.ts` changed by a session in `project/billing` is `billing/ledger.ts`, which needs the owner. Without a repository the path starts at the project's folder. Inside a registered folder it still starts at the repository's root, so in a project registered at `repo/billing` every change needs the owner. The folder each turn ran in is stored with the turn's check (`team_turn_checks.place`).

Each look at a checkout is compared with the one before it, and what no turn accounts for is stored with the task (`team_task_strays`). The first look is made right before the offer, whatever made the task Ready: the one it waited for was confirmed, by the owner or the rule, the owner took a dependency out, approved the task as it stands or named another session, or its session has room again. An offer waits until each of its session's folders was looked at right before, and is then made at once. Where a completion makes the task Ready, that look is made together with the one at the completed task's own folders, so the transaction that completes the one offers the other. A look counts for one decision, for 15 seconds, and not once a later one failed. Where one of the folders takes long, the others are looked at again after it. What changes in the moments between the look and the offer still counts as the task's. Where the session works in the same checkout as the one whose task was just completed, that is the few milliseconds from the look to the commit. Where it works in another checkout, its look can be over up to 5 seconds before the last one, and a look made once more has 5 seconds to finish, so the gap can be that long. A look that failed is no look: it is tried once more, then again at each pass and each decision about tasks, and after 10 minutes the task is listed as `folder-unread`. [Why a look fails](#why-a-look-at-a-folder-fails) is said with the task. A folder where nothing can ever be looked at, because it is gone, holds more than 20,000 files or is in a project with Team off, holds no offer back: nothing there is compared, and the completion is the owner's (`folder-unread`). The last is the first one begun after the claim or the offer ended. For the claim that completed the task, that is the look right after the completion.

#### Checkouts inside a folder

A project's main checkout often holds other checkouts: linked worktrees, each with sessions of its own, or a repository cloned there. A look at a folder passes them by, with everything in them. Their files belong to those checkouts, and a look at each of them shows what changed there, for the sessions that work there.

Git says which folders they are, not their names. A folder is a checkout of its own in three cases:

- Its `.git` is a Git folder: a `HEAD` that names a branch or a commit, with `objects` and `refs`.
- It is a linked worktree: its `.git` is a file that names the record Git keeps of it, and that record names this folder's `.git` back and the repository it belongs to.
- Its repository is kept elsewhere, as a submodule's is: its `.git` is a file that names a repository, and that repository's `core.worktree` is this folder.

Each needs something written in a Git folder that names this very folder. A `.git` file that points at nothing, at a folder with a file called `HEAD`, at the repository of the folder around it or at another worktree's record makes no checkout. Such a folder is read as a part of the folder around it.

Each of these files is read as Git reads it, from its first byte. A `HEAD` or a `.git` file that starts with an empty line or a space makes no checkout, and neither does a `.git` file that goes on after its one line. Team never takes more for a checkout than Git does. It takes less where a repository kept elsewhere doesn't plainly name the folder in its own `config`: `git init --separate-git-dir` writes no `core.worktree`, and Git also reads one from `config.worktree` or with a comment after it. Such a folder is read as a part of the one around it.

Submodules don't depend on that reading. Git itself is asked what each checked-out submodule holds, so a submodule is looked through however its repository is set up.

| What is in the folder | The look through its files | Its snapshot |
| --- | --- | --- |
| A linked worktree of the same repository | Passed by | Left out, and what an earlier snapshot held at that place is taken out. A commit there changes nothing in the folder around it |
| A worktree Git still lists, removed by hand, with the project's own files there again | Looked through | Its files |
| A worktree Git still lists, with a clone, a submodule or another repository's worktree in its place | As the row for what stands there | As the row for what stands there: it isn't this repository's worktree |
| A repository cloned there, or a worktree of another repository | Passed by | One entry, its commit, as before |
| A submodule, also one inside another submodule | Looked through, whatever is in it: Git records it in the index of the checkout it belongs to, and each is read | One entry, its commit, as before |
| A folder Git tracks a file in, though a checkout now stands there | Looked through | As the rows above say of what stands there |
| A folder with a `.git` that names nothing | Looked through | Its files, as before |

What is the folder's own is looked at as before: the files git tracks there, wherever they are, any file that is deleted, and every file that always needs the owner.

A look holds no file of a checkout it passed by, so two looks never differ in one. Where a folder is made a repository or a worktree between two looks, the files seen in it before read as deleted, which asks the owner: neither hides what was seen there. That holds for a file the snapshot held (it is taken out, and so reads as deleted) and for one the look through the folder found. A checkout that is one no longer has its files read as the folder's own from then on. The first look after an engine that didn't pass checkouts by is the same case: a task under way then, in a folder with worktrees inside, is shown once that their entries are gone, and asks the owner about files in them that always need the owner. The entries are taken out of the snapshot's own index whatever has happened in the worktrees since. No file of a worktree is touched.

A session at work in the folder around a checkout can still write into that checkout. A look at the folder doesn't show that. A look at the checkout does, and one is made for every session that works there.

The owner accepted this boundary on 27 December 2026: a folder's look ends where a checkout of its own begins, and each checkout is looked at by itself. A change that makes a folder's look read into the checkouts inside it, or that stops looking at a checkout on its own, needs the owner's decision again.

#### Why a look at a folder fails

The limits are as they were, and the time counts for every folder that is opened, also one that is then passed by: 100,000 files and folders and 10 seconds for the look through a folder, 30 seconds for each git command of its snapshot, and 5 seconds that an offer waits for a look. With the checkouts inside passed by, a main checkout with 285 worktrees and 217,000 files and folders in it reads as the 22,000 that are its own, in under 2 seconds, and its snapshot takes under a second where it took 12.

A look that fails says which it was. The task's state has it as `folder`, while the task waits for a look or is listed for one:

| `folder.code` | What stopped the look | What the owner is told to do |
| --- | --- | --- |
| `too-many-entries` | The folder holds more than `limit` files and folders outside dependency folders, build output, caches and the checkouts inside it. `most` names the folder right inside it that held the most of what was read | Move what fills it out of the folder, or open a session in a checkout of its own and name that session |
| `too-slow` | A step took longer than it may (`ms`): reading the folder (`files`), the snapshot's git command (`snapshot`) or git's list of tracked files (`git`). With `wait` nothing failed: the last offer waited for a look that wasn't over, and none has been made on a look there since | Nothing at first: Team tries again. If it stays so, a checkout of its own |
| `unreadable` | A folder inside it couldn't be read (`path`, with the system's `error` code) | Check that it is there and can be read |
| `snapshot-failed` | Git couldn't take the snapshot, for another reason than time (`error`, what git said) | Nothing at first: Team tries again |
| `failed` | The look failed for another reason (`error`) | Nothing at first: Team tries again |
| `unplaced` | Which project the folder is in couldn't be read | Check that the folder is in one of the projects |

Each names the folder that was looked at, since a session can be at work in more than one. The Team page says it in words on the task's card, in place of "Its folder can't be looked at".

**A lock left on a snapshot store.** Git writes a lock beside the index of a folder's snapshot store while it changes it (`snapshots/<id>.index.lock` in Agent Connector's data folder), and takes it away when it is done. When git is ended in the middle, because the engine stopped or the command ran out of its 30 seconds, the lock stays, and git then refuses every later snapshot of that folder. A snapshot takes such a leftover off before it begins, and only what is surely one. All of these must hold:

- It is the lock on the index of that folder's own store. No lock of the project's repository, of another folder's store or inside the store's Git folder is looked at.
- It is the same file, unchanged, that a snapshot first saw 60 seconds ago or longer, twice what a git command of a snapshot may take. The time is counted by the engine itself from when it first saw the lock, not read from the file, so a clock that was set makes no difference. A lock that was written again or replaced is watched anew, and so is every lock after the engine starts.
- None of the programs called `git.exe` that ran when the lock was first seen still runs. Whoever wrote the lock was one of them. That also keeps the lock of a git command that outlived the command that started it and has closed its lock to put it in the index's place. The list of programs counts only when all of it could be read and the engine itself is in it.
- No program has it open in a way that forbids its deletion. Git for Windows has its lock open that way while it works. A program that has it open and allows its deletion doesn't keep it.
- The file that is deleted is the file that was watched. One handle is opened on the lock, what the handle holds is compared with what was watched (the file's number on its volume, its size, and when it was written and made), and the same handle deletes it. A lock that another command wrote in its place meanwhile is neither deleted nor kept from anything. Node can't delete by a handle, so Windows PowerShell makes the three system calls.

All of this is checked on Windows only. On another system no lock is removed. A lock that stays is said as `snapshot-failed` with which case it is: found less than 60 seconds ago, a git program from then still running, a program that has it open, or one of which it can't be told (the programs couldn't be listed, the lock isn't a plain file, or the deletion gave no answer). Two limits follow from the rules. Only programs called `git.exe` are taken for possible writers. And a `git.exe` that keeps running for long, whatever it does, keeps a lock that was first seen while it ran: the card says so, and the lock clears once that program has ended. Team's own passes try again, so a leftover clears at the first look after its 60 seconds. The engine's log has a line for each lock it removed.

Where a session works in several folders, the task shows the one that waiting changes least: a folder that holds too much, then a look that failed otherwise, then one an offer only waited too long for.

A plan's card says the same before anybody is named: for each session the plan names to do a task, the folders it is at work in, the one its client lists it in among them, are looked at when the card is read, at most once a minute, and a look that failed is listed with what that session can't do yet. A look that takes long and ends well is not: an offer can wait for it. No folder is looked at for a session that only reviews. Each reading of the card asks anew, also of a session that a plan replaced meanwhile now names to do a task. What the card asks is tried and not kept: the snapshot and the look through the folder are made as a look makes them, but no look is counted, stored, compared with the one before or held against anybody's turn, and a folder that turns out to hold too many files isn't noted as one Team skips. Sessions that work in the same folder share one try. The card waits a second and a half for such a look. One that takes longer is said once it is over. That doesn't stand in the way of approving. The owner can open a session elsewhere and name it on the task afterwards.

A look that is made is used by every offer and completion that waits for that folder at the same moment, and two looks at one folder never run at once. A snapshot reads only the files whose size or time changed since the last. The look through the folder's files reads every folder each time; it isn't kept between looks, because a file that needs the owner is found by what is there now.

A finding names the session when one turn alone covers the change. Another session at work anywhere in the same checkout means that none does, unless the turn's own tool calls named the file. What named a session says nobody once it is known that another was at work there too. Where a turn began within 10 seconds of the look before, with no other turn in the checkout, what changed in between names its session too, with `around`: it is said to be around that session's turn, never that the session changed it. Otherwise `session` is null: someone working in this checkout.

**Another session beside a turn.** One place answers whether another session was at work during a turn, and where (`src/team-beside.ts`). Both the files that count as the turn's own and the session a finding names go by it. The turn's own measurement says `shared` only for what the engine knew when the turn ended. The turn records know more:
- a turn that has ended or whose session has moved on since, in the folder it began in. While it goes on, the folder its session is in now counts too;
- a turn with no model call in that time, such as one long command;
- a turn from before an engine restart;
- a turn whose log was read only after the other one was measured.

A turn is work until the end its log tells. Where no log tells one, the record may be open or have been closed by something else. Then it is work for half an hour after its last sign of life, the same limit as for a wake-up, so a record nobody closes doesn't count for ever. A turn whose client was found idle is over from then. A turn of which no folder is known counts as being there. So does a model call that no record holds, by a session that named no folder.

The turn's own measurement also counts each turn in the folder that nothing ended. Team leaves its word aside where every turn it counted was over before this one began (`team_turn_checks.counted`). What each project's page shows of the turn stays as measured.

A turn that was over before this one began stays over. Which ones were is noted when this one ends (`left_turns`), because a client that is at work again no longer says that it had left. Only the session's own log changes that: by an end of that turn after this one began, or by a model call of it during this one.

In the folder the turn ran in, only the files its own tool calls named are its own. The rest is `unassessed` (`shared-folder`). The calls are read from the newest 2,000 entries of the session's log. A file named further back, or in a log that is gone, isn't known to be its own. In another folder of the same checkout, the other session takes nothing from ordinary work, and only the name off a sensitive change.

What becomes known only after the rule completed the task is a late change. For that only the other turn's own record counts, with the folder it began in, never where its session is by then. The completion keeps which turns of others each assessed turn was held against, and which of those were over (`beside` in `team_task_work.completed`). What was known then is no late change, also after a restart, or once the calls can't be read any more.

**Which turns lie in that time.** A turn does if its times say so, or if the order it was recorded in does (`team_hold_turns`, migration 43). Storage marks where each claim and offer begins and ends among the turn records, so a clock set back leaves out no turn that has a record. It also notes, in `team_hold_gaps`:
- each turn record removed that lay in such a time, whatever removed it;
- each time the clock went back during one, because a turn of that time may have no record at all. It sees that when the session's log is read, or the claim or offer ends, at an earlier time than the log was read before.

Either note makes the task `unassessed`.

**From before the turn began.** The engine notices a turn up to two seconds after it starts, and a turn's own measurement begins there. So in a project with Team on, `src/team-baselines.ts` looks at folders itself:
- right before anything is handed over to a session there, whoever sent it. This is one place, in the billing guard, after every other wait and before the last look for a pause. A message waits up to 5 seconds, then goes without it. The engine's own wake-up doesn't: it is held back at the last look, costs no turn and is tried again a minute later, then two and four minutes later. Only after three such tries in a row does it go without (`TeamBaselines.unseen`), so a busy computer leaves no task to the owner, and a folder that always takes long stops nobody;
- when a turn is noticed, and when it ends.

Each time it looks at every folder the session was seen in since it was offered a task it still has, not only the one the turn runs in. If one of them can't be looked at when a turn starts or ends, the turn is `not-measured`: what was put back since would never be known. What is found in another checkout than the turn's own is stored with the task, not with the turn.

A turn's check begins at the latest look finished before its own start mark and ends with the one at its end. It is what differs from each look to the next on the way, so what a look in the middle saw counts though it was put back before the turn ended: a deleted file, or a changed secret. What needs the owner in that is stored for the turn in `team_turn_checks`, whoever changed it. If two of those looks can't be compared, the turn is `not-measured`. With no look from before the turn the finding is `no-baseline`. A turn the owner starts in the agent's own window has no message before it, so it is compared from the last look at that folder, or not at all.

**After a restart.** The last look at each folder is in the ledger (`team_folder_looks`), for the 100 folders looked at last. It names a state in the snapshot store, and holds what the next paragraph lists and the length of each log of the folder's sessions. The next engine compares clocks with nothing: a turn began after that look if its log had been read past that length when the engine started, because all it reads there was then written later. A log it hadn't read that far shows no order, and the turn is `no-baseline`. A turn that was going on when an engine stopped is the next paragraph's.

**A turn over a restart.** A turn that was going on, or had just ended and was still being compared or measured, goes on with the next engine. When a turn is noticed and with every look at its folders, the engine writes down what it goes by (`team_turn_checks.goes_on`, ledger step 68): the state of the folder before the turn, where Git's record stood, what each look has shown, which folders it covers, and who else was at work there. The next engine reads that when it starts and looks at those folders at once. The turn is then compared, and its own changes are measured, from before it began to the first look after it. What that covers is never less than the turn. Files changed right after it, while no engine ran, may be listed with it, and its measurement says so. What is the owner's stays the owner's: what an earlier look saw counts, though it was put back since. A turn that began and ended while no engine ran is compared from the last look before it, where the paragraph above shows that it was before. Nothing is guessed. The turn is `not-measured` or `no-baseline`, as it was for every such turn before, where the earlier engine wrote nothing down or what it wrote is of another turn. One beside another session's work in the same folder keeps its check, and its own changes stay unmeasured. `test/team-baselines-restart.test.ts` goes through each.

**A turn whose first call was quicker.** An agent can answer its prompt within a second, before the engine has read the folder for the turn's own measurement, and a short turn can be over by then. Such a turn was measured late, or not at all, and its task waited for the owner. Where Team's own look was finished in the 10 seconds before the turn began, and no other session was at work in the folder, the turn is measured from that look (`TurnChanges.earlier`, `TeamBaselines.stateBefore`): all it changed is then in its record. Another session in the folder, or a session that works in a folder inside its checkout, leaves the turn `measured-late` or `not-measured` as before, but for a turn right after another.

**A turn its client began by itself.** A command that a worker left running ends, and its client gives the session a turn of a few seconds. No message came before it, so the last look at the folder can be from long before. Where nobody else was at work in the folder from that look to the turn's end, by every session's log and turn records, the turn is measured from there. That is at least all it did. Its measurement says so, and the files that stood so when the folder was first read for the turn are marked (`before: true`), as in the next paragraph. One of them that always needs the owner still does, as a change by anyone. The command itself may have made it, or the owner.

**A turn right after another.** A message that waited for the end of a session's turn begins the next one at once. The answer to it can be over in two seconds, while the folder is still being read for the end of the turn before, and the last look at it is from before that. Where such a turn began within 10 seconds of the end of the session's turn before it, in the same folder, that one was measured in full, and no other session did anything in the folder since it began, the two are measured together, from before the first (`TurnChanges.complete`). So nothing of the second is missing. Its measurement says so, and the files that stood so at the end of the turn before are marked (`before: true`): they don't count as what the second turn did when it is asked whether a session moves its work on.

**A file that leaves with its branch.** A worker with two tasks in one worktree commits the first on a branch and begins the next one's branch from `main`. The first task's files leave the folder, and nobody deleted them. That the same file stands somewhere in a branch's history shows nothing. What shows it is Git's own record of where this checkout's HEAD went (its reflog, `src/branch-files.ts`). With each look the engine notes how far that record reaches. Where HEAD moved while the look was made, the look is made once more, because its files may be those of the branch that was left. Between two looks the record then says at which commit each branch was left. A file that is gone is no change of the turn's or the task's where all of this holds:
- The branch the checkout was on at the first look was left, and **the commit it was left at still has the file**. So nobody had deleted it there.
- It is there with the content the folder held at the first look. Or it was changed in a commit before the branch was left, and then that change counts as one of the turn's.
- A branch of the repository, local or remote, still has that commit. So nothing of the file is lost.
- The commit the checkout came to its present branch at doesn't have the file, and the one both branches come from doesn't either. Or the present branch had lost it before the work began that is looked at, by the times of its commits: then others took it out. So nobody took it out of this branch meanwhile. A deletion that was committed in another worktree counts once this checkout goes to its branch, because the record of its HEAD says nothing of that.

**A file that is back as it was** because such a branch was left is no change either, where its path is on the owner's list and the branch had changed, added, deleted or renamed it. The rule is stricter here. The commit the branch was left at holds just what the folder held at the first look, or has no such file where the folder had none, and a branch still has that commit. The folder now holds what the present branch had when the checkout came to it. And that is what both branches began with: what somebody changed on the present one since then comes with it, and waits for the owner. A deletion that an earlier look told isn't told again when it is committed and its branch left for one that has the file.

**What a merge left out counts.** A worker that merges another branch and keeps its own side of a file drops what the other side had changed or added there. The folder shows nothing of it, and merged back it would take that work away. So where a merge made here has such a file as its own side had it, it counts as changed, or as deleted where the other side had added it. Each branch and tag that has the merge is asked, and the one checked out: one that has the other side's file by now after all left nothing out, and a merge that none of them has any more counts for nothing.

**What was committed on a branch before it was left counts,** though the folder doesn't show it any more: a file added, changed or deleted there is judged as one changed in the folder would be, also one that no look ever saw. So does a file that came in with a branch or a merge between two looks and was deleted before the second, on the branch the checkout is still on too: in a commit made here, or from the folder alone. A deletion that was made before and only comes along isn't one: an older commit that a branch or a merge brings, a commit that a rebase replays, or a file that was made here and taken out again. And so does what a commit made here added, changed or renamed on the branch the checkout is still on, where the folder doesn't show it: it held the same at the first look, from the branch it was on then, or it was put back without a commit. That branch has something it didn't have. The same holds for every other branch, local or remote, and every tag that has a commit made here, wherever the checkout's own branch stands by then: one it was put on or pushed to before its own was reset, begun anew or reverted. What is there counts, a deletion too, but not what others put on top of it in other files. A commit that no branch and no tag has any more isn't told. What the folder held at the first look in no commit yet, and was only committed since, was told when it was written.

Every other file that is gone counts as deleted: one that was never committed, one changed since without a commit, one deleted on its branch before that was left, a copy of a file another branch has, one on `main` that the next branch deletes, one whose branch was deleted too, and one the snapshots leave out. So does every one of them where more than 1,000 files are gone at once, or where Git keeps no such record. Where the record was written anew between two looks, or Git takes more than 10 seconds, what changed in between isn't known, and the task waits for the owner (`folder-gap`). In the record of a turn's changes the files that only went or came back with a branch keep their status, with `branch: true`.

**Files the snapshots leave out.** They take in nothing the project's `.gitignore` names, no dependencies or build output, no secrets (`.env*`, key files) and no logs, archives, databases or other large files. Each look therefore also lists two kinds of file:
- **A file whose path is on the owner's list**, by its size and modified time alone.
- **Every other file git tracks and the snapshot doesn't hold**, only as being there. The deletion of a file under version control goes to the owner whatever kind of file it is: a database, a committed `dist/app.js`, a file in a submodule. So does one that was committed, and a file git no longer tracks counts as deleted. A rename or a move of such a file counts as a deletion, because only its name is known. A changed database is not reported.

The names come from the checkout's own git index (`git ls-files`), without reading any file. The look goes through at most 100,000 entries, for at most 10 seconds, and follows no link. A checkout that is larger, slower or unreadable gives no look, also for a session in a small folder of it. Neither does one whose list of tracked files git can't read. Where the checkout's `.git` is gone nothing is tracked, so each file listed as being there counts as deleted.

Still not watched:
- what git doesn't track in dependency folders, build output and caches (`node_modules`, `vendor/bundle`, `.venv`, `dist`, `build`, `out`, `target`, `coverage` and the others in `SKIPPED_FOLDERS`), and anything in `.git`;
- a change to a left-out file whose path isn't on the list, such as a log or a database, and its deletion where git doesn't track it;
- ordinary files in a repository nested in the folder that isn't its submodule;
- a file the snapshots hold that was only taken out of git (`git rm --cached`) and is still in its place;
- a file changed and changed back before any look saw it, or changed with its size and modified time kept;
- a commit that was taken back and that only a stash, the reflog or another repository still has, such as one pushed to an address that is none of the checkout's remotes;
- files outside the checkout the session works in: in another worktree of the repository, in a project registered around it, or anywhere else on the computer.

**With Team off** in a project none of this runs there: nothing is looked at, nothing is stored, and a message waits for nothing new. Everything written about a folder reads the setting in the transaction that writes, so a look under way when Team is turned off leaves nothing. A folder whose project can't be told at that moment, such as a worktree whose `.git` file is gone, is taken for the project it was last seen in.

**A task in another project.** The owner can move a run's task away while the run goes on. Nothing is noted about it there: no claim, folder, lost record or late change. One view says which tasks the rules hold for (`team_ruled_tasks`, migration 43), and every statement that writes about a task reads it. Nobody can say afterwards what happened to it meanwhile, so once it is back its completion is the owner's (`unassessed`, `task-moved`), once for each time it was away.

### Needs the owner

A mark on the task, with one or more reasons. While there is any, no review completes it. The owner confirms or declines, or clears the reasons, one in each request.

| Reason | Set when |
|---|---|
| `plan` | The plan says the task's completion needs the owner. Marked when the plan is approved, and read from the approved plan again whenever the task is decided. Marked as well for a task the run's leader adopted under the owner's policy: its completion is the owner's ([Adoption by the run's leader](team-adoption.md#by-the-runs-leader)) |
| `sensitive-change` | While the task was offered or held, a file in its folder was deleted, or one changed that is on the short list in `src/team-sensitive.ts`: migrations, billing, authorization (key files too) and releases. Not one that only went or came back with its branch ("A file that leaves with its branch" above) |
| `unassessed` | What was changed can't be known in full: a holder with no turn recorded, a record gone since, the clock set back meanwhile, no look at the folder from before the turn, not measured, measured late, changes in a shared folder that aren't its own, work in a session's log outside its recorded turns (`no-record`), two looks at a folder that can't be compared (`folder-gap`), a log or a folder that couldn't be read for as long as a review may stay open, or a time the task spent in another project (`task-moved`) |
| `unassignable` | As above. Naming a session or offering the task again clears it |
| `disagreement` | Two counting change requests in a row on one claim, at whatever revision each was given. Marked at the second, and worked out from the verdicts again whenever the task is decided. The engine sends nothing more for the task. Not marked for a second change request that was recorded as its leader's to manage when it was given, under a policy that stood right then ([Review rounds](team-review-rounds.md)). Marked as well for a task held there once its leader handed it over or the policy stopped allowing it |
| `late-change` | As above. The task stays done |

The list matches whole words of a path and never reads a file. It errs toward the owner, and is no security boundary.

**One reason at a time.** `reason` is `plan`, `owner`, `sensitive-change`, `unassessed`, `disagreement` or `late-change`. That reason goes, with what was `found` for it, and every other one stays. So a completion the plan or the owner reserved stays the owner's until they confirm it, or clear that very reason, which says that the review may complete it. A request that names no reason, or more than one, is refused as `invalid`. `can` keeps `clear-mark` while such a reason is left. `unassignable` isn't one of them: offering again, naming another session or releasing the task answers that.

Clearing sends back `mark`, which names what the page showed: the event that last changed the mark, and everything it says, with each file. So a request sent twice or late never clears another mark. Anything new in what was found gives it another name, also more of what was found before, and so does a late turn whose files are measured only now. Then the request is refused as `mark-changed`, and the page shows what stands. What the owner accepted doesn't mark the task again. They accepted it as it was shown: a late turn cleared while its files weren't known marks the task again once a measurement names any. With Team off in the project a mark isn't cleared (`team-off`), nor while the task is in another project (`task-moved`).

**Nothing that needs the owner is left out.** `found` has every file that was deleted or is on the short list, however many there are. Only ordinary files changed in a shared folder are shortened, to 20, and `more` says how many others there were. A late turn (`late`) has every file it is known to have changed: by its own measurement, and by the looks at its folders, which also see secrets and other files a snapshot leaves out. `partly` says that one of the two is missing or doesn't cover the whole turn, and `around` marks a file that somebody else may have changed.

**A confirmation is for what was shown, too, from wherever it is sent.** `proposal.shown` names the proposal, the mark with all it says, and the verdicts on it. The page sends it back with `confirm`. With any of that changed since, nothing is confirmed (`changed-since-shown`), and nothing is without it (`not-shown`). The project's plan and board carry it too (`shown` on the board's proposal), and their card shows what it stands for: each verdict, and why the run left the task to the owner (`runFound`). The board names it for a run's task only, also once the run has ended or Team is off. While the run's rules hold, the plan and the board don't show what a run found. So a task with something found about it isn't confirmed there (`team-findings`), and its card says that the Team page is the place for it (`onTeamPage`). Each of them sends the name it drew, so a board read that arrives behind a press changes nothing of what the press confirms. A press begun on one isn't taken once a board read drew another under it: the owner sees what is there now, and presses again. Declining needs only the proposal.

**The owner's own edit is held to it as well.** Setting a run's task to Done while a proposal of it waits settles that proposal. So the form shows the proposal's verdicts and what the run left to the owner, or that the run found something which the Team page shows, and sends the same name. The edit makes the look a confirmation makes. With anything changed since, or without the name, it isn't saved, and the answer says so in words. It needs nothing else a confirmation does: no review, and no wait for an open turn.

**A confirmation makes its own look, as an attempt does.** The logs are read to their end, the folders are looked at, and what that finds is part of what the owner has to have been shown: a file deleted a moment before they press is `changed-since-shown`, and the page then shows it. With nothing found the one act confirms. A log that can't be read to its end, or a folder that can't be looked at, doesn't keep the owner waiting. Their own press records it as `unassessed`, the page shows it (`changed-since-shown`), and the next press confirms with it shown. Only the engine's own attempts wait for one as long as a review may stay open.

**A turn that may still change files is waited for.** While one of the task's sessions is in a turn, or its last turn is still being measured, nothing is confirmed: `changes-unread`, with what it `waits` for. The page and the board say whose turn it is where the button would be (`confirmNeeds`, `confirmationNeeds`, `openTurn`). That ends by itself, or once the proposal has waited as long as a review may stay open, counted as for a completion or, with no verdict that counts, from when it was made. Then it is a finding like any other (`unassessed`), and the owner decides with it. This holds under either completion setting while the run's rules do.

**Once the run has ended** nothing more is looked at, and the board confirms the task as it does any other, by what its card shows. What the run had found by then and the owner never settled is said beside that confirmation, with each file (`runFound`). It decides nothing.

`offer-again` works the same way. It sends back `held`, the `listed.id` the page showed, and is refused as `listing-changed` when another offer or claim has ended since.

### What wake-ups read

The engine raises a cause in the transaction that made it (`TeamCauses.arise`): `task-offered`, `review-ready`, `changes-requested` and `work-open` for the named session; `plan-requested`, `plan-decided`, `task-blocked`, `task-done` and `task-stalled` for the leader. "Causes" above says when, and what each needs to stand.

### What the page reads and does

`GET /api/v1/working-state/runs` gives each run a `work` list (`TeamTaskView`). For each task it has the approved revision and the one now, the sessions it is reserved for, `phase`, `queued`, `waits`, `listed`, the offer, the claim, the proposal, `needsOwner` with what was `found`, each criterion with the worker's report and the reviewer's findings (only those written for the criteria shown) and the last word on it in any report (`latest`, with the session it is from), how many verdicts sent it back (`sentBack`), who completed it, and `can`: what the owner can do now, each let through as things stand. One can still be refused: `give-role`, while the reviewer's session isn't open, which is asked of its app only when the role is given. The page doesn't offer it for a session it shows as closed. `proposal.confirmNeeds` says what the owner's confirmation still needs, with `evidence-full` for a proposal whose evidence the task has no room for. `proposal.by` is the session that made the proposal, which may not be the one that holds the task now.

Each entry of `reviews` says which decision it counts for. `counts` is completion by the project's rule, which reads only the reviewer the task names now, from its naming on. `countsForOwner` is the owner's own confirmation where the project wants a review first, which reads the latest verdict of any reviewer the project trusts, also of one named before.

| `can` | Route |
|---|---|
| `approve-task`, `name-worker`, `release`, `name-reviewer` | `POST /api/v1/working-state/runs`: `approve-task`, `set-agent`, `set-reviewer` |
| `offer-again` | `POST /api/v1/working-state/runs`: `offer-again`, `task`, `held` |
| `clear-mark` | `POST /api/v1/working-state/runs`: `clear-mark`, `task`, `mark`, `reason` |
| `confirm`, `decline` | `POST /api/v1/working-state/proposals`: `action`, `proposal`, and to confirm also `shown` |
| `end-claim` | `POST /api/v1/working-state/claims`: `revoke` |
| `give-role` | `POST /api/v1/working-state/designations`: for the whole project directly, for a workstream with `scope-preview` and then `scope-apply` |
| `delegate-task` | `POST /api/v1/working-state/designations`: `scope-preview` with `kind: "delegate"`, and then `scope-apply`. Named only for a suspended task with nothing open, while its workstream is active and the project's folder can be read |
| `edit-task` | The task's own route, `POST /api/v1/working-state/tasks`: set it back to open or into the project, or change what it depends on. To set it to Done while its proposal waits, also `shown` |
| `stop-run` | `POST /api/v1/working-state/runs`: `stop` |

**What the tools say.** The descriptions of `claim_task`, `report_progress`, `release_task` and `review_task` say what an approved plan decides in a team run: accepting the plan's offer takes effect at once, an approving review can complete the task, and a reserved task that is given back goes to the owner. A tool list is made before any session is known. So these words appear in every project's list, and only while some project has Team on, by the same condition that lists `propose_plan`. With Team off everywhere, each description is what it was, to the letter. The known limit of `propose_plan` holds here too: a client that ignores the notice of a changed list keeps the earlier words until it reconnects. Each call's own answer says what holds.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
| M2 | Runs, the turn limit, the pause of one run and Pause all, with the owner's routes. No agent tool, and nothing gives a run tasks yet. |
| M3 | The leader's view and the loops of waiting sessions, and the rule that only a Team leader leads a run. The view is read-only, and nothing changes where Team is off. Migration 41 records where a task joined its run. Nothing gives a run tasks yet, so a leader sees them only in tests. The Team page shows the loops and asks for the leader to be appointed again (M7). |
| M4 | Plans. A run's leader proposes with `propose_plan`, and the owner approves, edits or declines through the owner's routes. Approval creates the workstream and the tasks in one transaction. What happens to those tasks then is M5. |
| M5 | Assignment and completion. An approved plan's tasks are reserved, offered once and claimed without a card, reviewed by the session the plan names, and completed by the project's rule or marked for the owner. The engine is wired for it. The Team page shows each task's state and what the owner can do about it (M7). |
| M6 | Wake-ups, with the owner's routes. Every reason is raised by its own event and wired in `src/compose.ts`. The Team page shows what waits and what is uncertain (M7). |
| M7 | [The Team page](#the-team-page), on the routes of M2 to M6. |

## The Team page

Team is a destination of its own in the app's top bar, between the Task workspace and Statistics, from the first launch: the button is there whatever any project's `team` setting. It opens the Team room of a project that has Team on, and the setup of one that has it off (see "Setting Team up" below). A project's own page in the workbench has an "Open Team" button where that project's setting is on. A visit never starts there: only that button, the top bar or an address with `?view=team` opens it. The app reads nothing to offer the button, and with Team off in every project it makes the requests it made without Team and writes nothing of the room in the browser: the setup is drawn from the board the workbench reads anyway. What the room wrote there while Team was on stays (see "What the browser keeps" below).

### Setting Team up

For a project with Team off, the Team destination shows that project's setup in the room's place (`web/src/TeamSetup.tsx`, with its rules in `web/src/team-setup.ts`). It names the project, says what Team is, and shows what is saved for the two settings a team run needs: agent claims and Team. Opening it changes nothing and sends nothing. Each setting is changed by a step the owner presses and then confirms, with the confirmation Project details uses under "Edit policies": the same words for what the change does, the same route, and "Keep Off" to leave it. Where agent claims are Off the setup says why a run needs them and offers Ask first. Team can be turned on without them, as in Project details, and the confirmation then says that a run also needs them. The room that opens then has the claims step at its top for as long as claims are Off (`ClaimsOff` in `web/src/TeamPage.tsx`): why a run needs them, and "Set agent claims to Ask" with the same confirmation, made the way the room makes every change. That press too is made only while what is saved is still what the confirmation said: the room's sender reads the board first, and where claims are no longer Off (set to Ask or Allow in another window; from Allow, Ask would end the claims made under it) or Team was turned off, it writes nothing and the room says what is saved now (`claimsStepRefused`). So either order finishes in Team, and nothing sends the owner to Project details. Only `mode: "ask"` and `team: "ask"` are ever written from the setup, and only `mode: "ask"` by that step of the room. Offers, reviews, session organization and a claims setting that is already Ask or Allow are left as they are, and stay in Project details.

A project whose settings were never saved is set up like any other. The board lists only the projects with saved settings, and every other project is Off in both by the engine's defaults, so a project without a row is shown as Off and both steps are offered (`setupState`). That is not an older engine. An engine that keeps no Team setting is told by saved settings that carry none; where nothing was saved anywhere, as on a first launch, the setup asks a Team route of the engine's own (`GET /api/v1/working-state/runs/pause`, a read): an answer means Team is kept, no such route means the page is newer than the engine, and until it is heard from no step is offered (`teamKept`).

A confirmed step is saved only while what is saved is still what the setup showed: the board is read again first, and where another window changed the setting since, nothing is written and the setup says what is saved now (`saveIfStill`). After a save, a refusal or a failure the board is read again, so what the setup shows next is what the engine has. Once Team is on, the project's room opens in the setup's place without a reload.

Which project the destination opens on (`teamProject`): the one the owner chose in this visit; else the task workspace's current project, whatever its setting: its room, or its setup where Team is off; and where the workspace has no project, a room: the one they were in last, else the first that has one; else the first project's setup. Every project the workbench lists is in the project choice, in the room and in the setup, and one with Team off says so ("· Team off"): choosing it shows its setup, and nothing of another project's room, because that project's page is gone with the choice. Only a room is remembered for the next visit. With no project at all the setup offers "Add a project", which opens Messaging settings where a project folder is added.

In a room whose project has no session of its own to lead, the leader's dialog offers "Start a session": the workspace's own New session dialog, opened on that project. Starting a session sends it nothing and gives it no role.

The page reads and changes everything through the owner's routes described above. It decides nothing itself: every rule is the engine's, and a refusal is shown in the engine's words. Drawing it asks no model anything.

### The Team room

The room has three columns. The conversation is the page; the other two stand beside it while the room is wide enough (the left one from 760 pixels, both from 1100) and open over it, from the header, when it isn't.

| Column | What it shows and does |
|---|---|
| Left | The project, where more than one has Team on. Every workstream that isn't archived, a run's task in it or not, with its progress and how many things in it wait for the owner, and "New workstream". An archived one stays, marked "archived", while the run still has a task in it, something of it waits for the owner, or it holds words of the owner's that weren't sent: a draft, or a message that didn't go through (`unsentIn` in `web/src/team-room.ts`). Such a one stays open until the owner leaves it. Every session with a part in the project, each once, open or closed: whoever leads, holds a role, is named by a task of the run or holds one, and everyone else the engine says is in the open run (`sessions.now` of the run: a session a task was offered to, a session that took a review). Each has its status dot, its name, its part (Leader, Worker, Reviewer, a role's label, "Offered a task", "In this run"), what it does now, a mark on the one that leads, and a button that opens its own, complete conversation in the Workbench. Sessions are grouped under their primary workstream, with "Whole project" for those with a part in all of it and "Not organized yet" for the rest; other workstreams a session works in are named on its row. Each agent has a heading with its mark, even for a single session. The first five sessions per agent are visible, along with any selected or waiting sessions. A folded agent shows its waiting count. Choosing a workstream opens its thread and narrows the overview. Choosing a session, or an agent's row, shows what it did in Team and makes it whom the composer writes to ([The Team conversation](team-conversation.md)); it never changes who leads. Return to Team from the Workbench to resume the same thread. "What leaders can read" opens each workstream's purpose and whether it is hidden from agents. |
| Centre | The project feed or the selected workstream conversation, and under it a composer that is always there. The header chooses what is shown (Conversation, Plan, Tasks and rubrics, Activity; from all workstreams of a project that runs them independently, Conversation and Activity), who leads, and has the search and the button that hides the overview. |
| Right | The overview: the state in a word and Pause all, on a button that names its reach ("Pause all projects"); who leads what is shown, with "Change leader" and "Open session", or from all workstreams the project's coordinator; what needs the owner; progress for all tasks and for each workstream, with its tasks on request; and the run's status with its limit, pause and stop. Its width can be dragged, and it can be hidden; the header then says how many things wait. Starting a run, a leader's details and what leaders can read open as dialogs over the room. |

**How a run stands** is one word in the header and at the top of the overview, with a sentence of why under it there, and the same in a workstream's row (`web/src/team-standing.ts`). The first that holds is said:

| State | When |
|---|---|
| "Run completed", "Run stopped" | It ended. "Stopped" says by whom or what, and how many of its tasks aren't done |
| "Everything paused", "Run paused", "Turn limit reached" | The owner's pause or limit holds it. Turns already running finish |
| "Working" | A session whose move it is is in a turn: the leader, or whoever has an open task, is offered it, reviews it or rules on it. Any other session's turn says nothing of the run. "May be working": its agent says so, and nothing was heard of that turn for a while. What waits for the owner all the same is counted beside it |
| "Waits for you" | Nobody is, and something is under "Needs you". What an earlier run left doesn't count, nor does a closed session while another is taking its place, nor a blocked or held task that its leader or an arbiter is asked about first: the run waits for that agent, and the owner may answer all the same |
| "Recovering" | The leader is gone and the owner's policy lets another session take over (`handoff` is `grace`), or a task passes from one session to another |
| "Held by billing", "Low on memory", "Low on disk space", "Waits for a free place", "At a usage limit", "Waits for a provider" | What a wake-up is held for, or how the last turn of a session whose move it is ended |
| "Waits for CI", "Waits for its tests", "Waits for a build", "Waits for background work" | A holder said that it started that, and until about when |
| "Waits for an agent", "Waits for another task", "Goes on by itself" | Whose next turn it is, or what begins without anyone |
| "Nothing to do" | None of its tasks is open. One that waits for a task outside the run is open |

In a workstream's row what stops the run is said first, as before ("Needs a leader", "Blocked", "Needs you", "Plan waiting"), and then the sentence says who works on it all the same.

**Workstream conversations.** Each workstream shows its own messages, replies and task updates, even before a run starts. From a workstream the composer writes to its leader, named over the field. Each thread has its own draft and read position. Queued messages, retries and edits keep their original thread. All workstreams shows these exchanges with workstream labels alongside project messages and run events. Older messages without a thread stay in the project view.

The native session still has a single history and model context. A workstream message carries an opaque thread code on its first line (`web/src/team-thread.ts`). This is visible in the native conversation. The code stays stable across renames and contains no name or purpose. Team recognizes codes for this project's workstreams and groups the leader's answer with the preceding tagged user turn. Another user turn, including an automated message, ends that association. A code grants no access and identifies no author. Missing or unrecognized labels leave the turn in the project view. The usual transcript limits apply. A turn that goes on across the start or the end of a run keeps its thread. Each thing the leader says is in the message's thread only if nobody else led between the message and that moment (`ledByOthers` in `web/src/team-compose.ts`): also not in a run that came and went while the leader kept the project, and a run that kept no record of who led it counts as led by somebody else. A moment in which nobody led changes nothing.

**The conversation** is drawn as a feed. The owner's goal and messages are on the right. A goal the project's coordinator wrote is a line of its own on the left, "Run goal · written by … under its authority, not by you", with none of the actions of the owner's messages. A leader's answer and each session's update name the session, its part, the workstream and what Agent Connector recorded (Progress, Blocked, Ready for review, Approved, Changes requested), with "Needs you" where the task waits for the owner and a "Review" button that goes to its card. An update's report, its full note and a review's findings open in place. An update that only replaces the one before it from the same session about the same task is folded under the newer one ("2 earlier updates on this"). Nothing of a folded update is cut: it opens there to its full note and its report, as it did before, and the search finds it by them (by the note's words and by what the report says: its summary, each criterion with its state and reason, its evidence, what the agent ran, what comes next and the limits it named; `reportWords` in `web/src/team-view.ts`). Where a filter or the search leaves nothing of the updates that were read, "Show earlier updates" is still offered while the run has more. A line of Agent Connector's that repeats the one before it is dropped. The part named beside an update is what its session was then: a verdict is a reviewer's, and a report is the leader's only where the run's record says the session led at that time, so choosing another leader changes nothing about earlier lines. While the owner reads back, a line that arrives moves nothing: "Jump to latest" says how many are new, in a row of its own under the feed. What arrived since the owner last read to the end is marked once. Opening or folding something moves nothing either, and a feed that was at its end doesn't follow it. Folding what is taller than the view, or the feed's last message, can leave nothing to hold the place by: then the feed goes back by the least that shows the button again.

**One of the owner's messages** (`web/src/TeamOwnerMessage.tsx`) is its words and one line: when it was sent and how it stands ("4:07 PM · Delivered"), with the session it was written to once another one leads, and its workstream where several are shown. Only what the engine said went into the session is called delivered (`SENT_STATE` in `web/src/team-room.ts`). The line opens to the recipient, the workstream, all that is known of the delivery, "Copy message" and "Use as run goal…". Why a message wasn't delivered, "Send again" and "Edit it" are always in sight. The words are drawn as Markdown, about 75 characters to a line, and folded with "Show more" where they are long. That is for reading only: what is copied, sent again, edited, made a run's goal or matched to a line of the session's log is the text as it was written, character for character.

**A background task's notification** is an entry of its own, and nobody's message (`background` in `web/src/team-contract.ts`). Claude Code writes one into the session's log when something the session ran in the background ends or reports. It is recognized by the marker of the client's own record (`origin.kind` is `task-notification`), never by its text: the same text in somebody's message, fenced or not, stays that message. The adapter reads the outcome, the name and the exit code (`src/agents/claude-notification.ts`), from the client's part of the record alone and not from what the task wrote. What it can't read is "Background task update", and never a success. That includes a record with a tag of the client's twice in it: a second block, or a task whose name holds the summary's own end. The row is closed at first and has no markup, ids or temporary paths in it (`web/src/background-task.ts`), also where a folder's name has a space or a variable stands for the folder. Opened, it says the exit code, which is that of the command and no word on what it found, and "View raw notification" shows the record's text unchanged. A notification that arrives in the middle of a turn, and one the client marks as its own metadata, are not shown, as before. The Workbench's transcript shows them as it did.

**The conversation goes on between runs.** Whose words are the team's, and for which time, is the engine's record and nothing else (`projectLeaders` and `composeTeam` in `web/src/team-compose.ts`). During a run it is the run's own list of who led it and when (`leaders`). Outside every run it is whoever led the whole project: each of the project's designations that may lead, live or ended, from when it was made until it ended, as the board lists them. So what a workstream's leader said before its run began isn't shown, nor what the project's leader said while another session led a run, nor anything a session said after it was replaced. A change of the project's leader between runs is marked "Leader changed to …" at the time the board gives. Earlier runs keep their goal, their start and end, and what their leaders were told and said while they led. The board lists a project's live designations and its three newest ended ones, and one read takes the conversations of at most six sessions that led earlier runs: an older leader's words from between runs are no longer shown. The browser keeps nothing of who led.

**The composer** writes to exactly one session, which the row over its field names: whoever leads what is shown, or the session the owner looks at or chose ([The Team conversation](team-conversation.md)). A draft begun for one leader is held, not moved, when another leads. It goes through the same route as the reply box of that session's own conversation (`POST /api/sessions/<key>/reply`), so billing, pauses and every other check are that route's. With each message it says as what that session is written to, and the engine refuses the message when that isn't so ("Every message says as what its session is written to", below). A message goes into that session's own conversation, as one typed there would. It is never a run's goal and never an approval, and the composer says so while a plan waits. Enter sends, Shift+Enter starts a new line, and the draft is kept if the page is left. Quick prompts only fill the field. Its two buttons say what can be done with the words: "Send", which is what Enter does, and "Start a team run…", there while no run is open, which opens the form that starts one. How a message stands is said beside that message in the feed, and only announced here to a screen reader. Where nothing can be written it says why and what to do: nobody leads, the leader is closed, or the app can't write into that session.

A reply only clears the delivery reminder in its own thread. The activity strip shows the leader's session activity and the run's assignments across workstreams. A leader has one log for every conversation, so the work it is on is looked for among all of the owner's messages, and the line names the conversation where the message was sent in another one ("Since your message from 3:12 PM in Checkout reached it"). What it says of a message that still waits, and of assignments for a message, is about the selected conversation. A run goal belongs to the project. Starting a run from a draft clears only the matching draft in the original conversation.

**What the leader is doing and who has work** (`web/src/TeamNow.tsx`, with its rules in `web/src/team-activity.ts`). A strip over the composer answers what the owner asks after writing to the leader. It is there in every tab, with a run open or not, once somebody leads or a run is open. It has two lines that change in place, and none of it is worked out from another part: a message that was delivered is no reply and no task, a session that works is assigned nothing by that, and an assignment is only ever the run's own record.

| Question | Where it is answered | From what |
|---|---|---|
| Did the leader get my message? | Under the message: "Not picked up yet", "Queued" or "Delivered". The line opens to the rest: "Queued. Not confirmed as delivered yet", how long ago it was sent, and the session it was written to, which stays when another one leads, with a button that opens that session's conversation | The reply route's own answers, as before. Nothing is sent again by itself |
| What was the leader last seen doing? | The strip's first line: its state, the time since the newest line of its own log, and what that line was ("Running tests", "Last step: editing team.css") | The conversation the page already reads (`lastSeen`). Only the kind of step is said, in the page's words, with a file's name: never a command, its output or the agent's text, nor whether it worked |
| Who has work? | The strip's second line, and "Who has what" with the tasks that aren't finished | The run, its plan and its tasks (`assignments`) |

- *A step is said to be going on* ("Running tests") only while its agent says that it works, the line is less than two minutes old, and its call is the newest line of a log that records results. Otherwise it is the "Last step": the newest call since something was last said to the session. A log shows that a call was made and that something came back, and not whether it worked, so no step is ever told as done or failed. "Running tests" is said only of a short list of commands that are known to run tests (`TEST_RUN`), and any other form is "Running a command". A script is "Running a script", whatever calls its text names. With presence alone it is "Working · No activity details available".
- *Silence is told as the time since the last line* ("Last activity 3m ago, at 11:55 · Nothing seen since"), and as nothing else. A session whose agent says it is in a turn, and of which nothing was heard for two minutes, is "Not known whether it is still working" there and "May be working" in the left column.
- *An activity is tied to a message* only where the leader's log shows it after that message and before anything else was said to it. While a message isn't confirmed as delivered the line says that it isn't tied to that message, and the message's own row says how it stands. Otherwise it is "Session activity, not tied to a message of yours".
- *With no run open* the second line is "No Team run · No Team assignments", whoever works in the project. How many work in it is said in the header, as the project's.
- *In a run* it says that the leader is planning and what is in the way where the engine reports it, that the plan waits for approval and nobody is assigned before it, or how many tasks are offered, claimed, worked on, in review, blocked and complete. A task is "Claimed" until its session has reported anything on it. From then on it is "Working" while that session is in a turn, and otherwise says what it waits for: "Waits for CI" (or for its tests, a build or other background work), "At its usage limit", "Its session is closed", or "Between turns". Only a report of that session's own counts: updates that weren't read are none. What waits for the owner first is named, with a button that goes to its card.

Nothing of this is kept, so another leader, project or run has none of the last one's. Nothing asks a session or a model, and no request is made for it: ages come from one clock in the page (`web/src/team-clock.ts`). The strip is no live region, so an age that changes is never read out.

**In a short window** (or one that is zoomed in) the conversation keeps its place. Whatever else is shown, at least 120 pixels of it are there with nothing over them (`.team-scroll-wrap` in `web/src/team.css`): the strip gives way first and scrolls in itself, then the draft in its field, which takes what the page measures is left for it (`--team-field`), and a notice over the conversation is never cut. Where the room is lower than 600 pixels (`isShort` in `web/src/team-view.ts`), its parts take less by themselves: the header one line, with "Tasks" for "Tasks and rubrics", the recipient in the composer's foot instead of over its field, and the strip one line with how the leader stands and what waits for the owner first, the button that goes there, and one that opens the whole of it. What was last seen of the leader follows whose message it belongs to ("Since your message in Checkout"), so activity is never shown without it. The hint under the field is only read aloud then, what keeps a message from being sent is still shown, in one line, and "Jump to latest" is a button beside the words. Where even that is too much, at any height, with notices, a long draft or the strip opened, the middle column scrolls as a whole (`useShort` in `web/src/TeamPage.tsx`). It opens with all of the conversation in view, and scrolls to its end only for an owner who is writing. The strip, opened in a short room, folds again once the owner is in the composer and it doesn't fit there; nothing moves while the mouse is down. Whatever changes its height, the strip, a notice or the window, an owner who reads back keeps the line they are at where it is in the window.

**From a message to a run.** While no run is open, each of the owner's messages has "Use as run goal…", in what its line opens. It opens the form that starts a run with the message's words as its goal, and the composer's "Start a team run…" does the same with what is typed there. Opening and closing the form sends nothing, and what was typed stays in the composer. A goal the owner had typed in the form is kept beside it, however many messages take its place, until they press "Put it back" or "Discard it". Where the leader was already sent the same words, or the goal was taken from a message and changed since, the form says which, and that a run with the same request can do that work twice. A message can be longer than a goal: the form then says by how much, and cuts nothing.

**Nothing is sent or changed by data that isn't current.** The rule is in one place (`Currency`, `currencyStep` and `freshOf` in `web/src/team-room.ts`). The room's data is current only when all three hold:

1. No change the room sent is on its way. Between sending a change and its answer nothing is current, whatever is read meanwhile: such a read may be answered from before the change or from after it, and the room can't tell which.
2. What it shows was read by a read that began after its last change was answered. A read that began earlier may not have the change, however late its answer comes.
3. Its last read was answered.

"What it shows" is one read and nothing beside it. Who leads during a run is the run's record; outside an open run, and for every role, it is the board. The room's read asks for both together (`loadTeam` in `web/src/team-source.ts` reads `GET /api/v1/working-state/board?context=workbench` with the runs), and `composeTeam` takes the board from that read alone (`TeamAnswers.board`). The workbench holds a copy of the board for its own views, read at another moment; the room takes nothing from it, so a copy from before a change can't stand beside runs read after it. "Try again" is therefore one read that covers both, and a failure of either is a failure of the read. The price is one more request for the board on each of the room's reads.

While 1 or 2 doesn't hold the room is `reading`; when a read isn't answered ("Team not updated") it is `stale`, and it stays so until one is. A read that isn't answered within 30 seconds counts as not answered, and while the room is stale it asks again every 5 seconds. The parts it can do without (who could lead, whether messaging is on, a conversation, a session's name, the organization of sessions where that is off, the coordinator) each have 8 seconds of their own: one that fails or hangs is left out, and the room stays current without it. What the coordinator asks the owner is never left out in silence: "Needs you" says that it couldn't be read, and the room asks again. While it isn't current, the leader, the run and the tasks it shows may be others by now, so:

- the composer keeps taking text and sends nothing, by Enter or by the button, and says why, with "Try again" once a read failed (`Recipient.held`, `outgoing`);
- "Send again" isn't offered for a message that wasn't delivered ("Edit it" stays);
- every control that writes through the window's sender is disabled (`control` in `TeamPage.tsx`: the leader's menu and dialog, Pause all, the run's pause, stop and limit, Start run, the plan's and the tasks' buttons, the roles, what leaders read, the wake-ups), and the sender itself refuses a change that reaches it all the same (`whenCurrent` in `web/src/team-sending.ts`), with the reason shown where a refusal is shown.

A new workstream is the one write that doesn't go through that sender. It names only the project and the name typed, and nothing the room read, so it isn't held.

**The rule is the window's, and a drawn room only reads it** (`web/src/team-window.ts`). The room is drawn anew when the owner chooses another project and when they come back from another view, and a change sent before that is still on its way after it. So the changes on their way, the count of what was written, the one change under way in each project with the reasons of those that weren't made, and a workstream that is being created are kept for the whole window, outside every component, as the record of what was sent is. A room that is drawn shows nothing that was read yet: it is not current while a change of the window's is on its way, nor before a read of its own that began after the last answered change has come back, whatever the drawing before it had read. A read told by a drawing that is gone counts for nothing. When a change is answered, by whichever drawing sent it, the room on the page reads again. One change at a time is made in a project, and none anywhere by data that isn't current, so a press in one project while another project's change is on its way is refused and says why. A workstream is created one at a time in a project, and why one wasn't created is said in the room that is drawn next.

What else a later press relies on was looked at for the same reason. What the owner typed (the message, a plan's edit, a new workstream's name, a workstream's purpose) was already kept for the window (`web/src/team-unsaved.ts`), and so was the record of what was sent, with the messages that failed. The data is not kept: a drawn room shows nothing, and so offers nothing to press, until its own first read is answered. A press that is held belongs to the control it began on, and a new drawing has new controls, so no press carries over. How many earlier updates are shown, which dialog is open and the mark of what is new begin again with each drawing; no change is decided by them.

A window that is loaded again keeps none of this, and nothing in the browser can tell it when a change that was on its way has been answered: the answer went to a page that no longer exists. The room doesn't guess with a timer. After a reload it is current once its first read is answered, and what keeps a message from a former leader then is the engine's own check.

**Every message says as what its session is written to, and the engine holds it to that.** The rule above keeps the room from sending by what it knows to be old. It can't know everything: the leader may have been changed in another window, the window may have been loaded again while a change was on its way, and events can come in an order nobody thought of. So the reply route takes one optional field, and the composer and "Send again" always send it:

```
POST /api/sessions/<key>/reply
{ "text": "…", "leading": { "project": "<project>", "run": "<run id>" or null } }
```

It reads: this message is for the session that leads that project, in that run, or outside a run (`null`). Just before the route sends, it asks one function where the owner's messages to that project's team go at that moment (`TeamRuns.messagesTo` in `src/team-runs.ts`), and refuses the message when the answer isn't this session and this run (`leadingRefusal`):

| Answer | When |
|---|---|
| 400, `invalid` | `leading` is anything but exactly a project and a run: a non-empty string, and a run's id or null. Nothing is guessed |
| 409, `team-off` | Team is off in that project, or this engine has no Team: nobody leads it |
| 409, `not-leading` | Another session leads now, or nobody does |
| 409, `run-changed` | The session leads, but the run named isn't the project's open run: it ended, or one started since the message was written outside a run |

That is the ledger's answer: who leads. The ledger doesn't say whether the session that leads is still open in the project, in a folder that is verified, on the channel the message was accepted for. So a message for a leader is also held to its session as the engine reads it when the message arrives, and again at the channel's last step, exactly as a message to one named session is (`TeamRecipients.holdNow` in `src/team-recipient.ts`; [the unified conversation](team-conversation.md) lists the `recipient-…` codes). A leader that closed, left the project's folder or is on a channel registered anew while a message waited gets nothing. What the message is held to is read before the engine waits for the listing of sessions, so a change during that wait is refused too.

Each answer carries the reason in words (`error`) and the code (`code`), and nothing is sent. The room shows the message as "Not sent" with the engine's reason and reads the team again at once: such a refusal counts as a change it hasn't read, so nothing more is sent until it has. The message keeps "Edit it". Once the room is current it says who the message was written to and who leads now, and "Send again" is offered only where the same session leads.

The field only narrows what is delivered. Without it the route does exactly what it did: a session's own conversation writes to that session as itself, whoever leads (`web/src/ReplyBox.tsx`). With it, every other check of the route is made first and answers as before: the field is taken out of the request before those checks read it, and it is asked last. That includes the desktop owner's confirmation, which still requires exactly `text` and `attestation`, and which `leading` neither meets nor replaces. A condition that holds gives nothing: whoever may send the message may send it without one.

`messagesTo` follows the rule the room shows its leader by (`composeTeam`), so the two can't be different answers: while a run is open, the session of the designation that leads it, a workstream's leader included, and nobody when it has none; otherwise the session of the project's own leader, the oldest live designation for the whole project that grants offering or proposing. It is deliberately not `WorkClaims.leadsProject`, which answers another question for the agents' tools (`list_tasks`, `team_overview`, `organize_sessions`): whether a session that calls may oversee the whole project at that call's trust, whatever run is open. They differ in three places. During a run led for one workstream the owner's messages go to that workstream's leader, which doesn't lead the project. A leader appointed before Team is written to outside a run and oversees nothing. And how well a session's calls are identified decides what it may do, not whether the owner can write to it. `leadsProject` is unchanged.

Looking and sending are two steps. If the leader changes between them, the message went to the session that led when the engine looked: no check before a send can say more than that.

The page still works out by itself who leads, from the run's record and the board, by the same rule; the engine's answer is not part of the room's read. The two disagree only where the page is behind, and then the message is refused and the room reads again.

What the room still takes from the workbench is read at other moments, and no change the room sends is decided by it alone: the session list (a session's title, whether it is open, whether the app can write into it), the owner's placement of tasks in workstreams, the open permission requests, and which projects have Team on. A session list that is behind can show a closed leader as open; the reply route then refuses the message and the room says that it wasn't delivered. It can't make the room write to another session than the one that leads.

The send button follows its press like every button that acts for the owner (`subject`, `web/src/ui/press-state.ts`): a press that began while the composer wrote to one session sends nothing once it writes to another. So does every row of the leader's menu: its subject is the project, the run, the designation that leads now and the change the row would send, so a press that began under one run or one leader chooses nobody for the next. A key that is held down since before the composer had the focus sends nothing either.

**What a press writes is fixed when it begins.** A press, a question that is open (`Confirm`) and a row of an open menu each belong to what they stood for when they began, and that is everything the request will carry: the project, the run that is open or none, the session, and the thing itself. One function says it for every control of the room that writes: `pressOn(data, request, shown)` in `web/src/team-view.ts` is the project, the open run's id or null, the request whole as it would be sent now, and what else the owner was shown with it. `pressSends` and `confirmSends` in `web/src/TeamParts.tsx` make a button's subject and what its press sends from the one request, so the two can't come apart. A run that ended, began or was replaced under a held press therefore sends nothing, also under the same leader, and a question that was open closes and says that what it asked about changed.

A message is the case the fifth review found. Send's subject is the message as it would leave (`sendOn` in `web/src/team-room.ts`): the project, the run, the workstream if any, the session and the words. What a press or Enter sends is what the composer drew (`outgoingAs`), and "Send again", with the question it asks first for a message that may have arrived, sends what its button drew (`againAs`). Nothing of a message is made anew at the release: what stands then, by data that is current, can only refuse it. The engine's own check (below) can't see this case, because a room that made the message anew would name the run that is open now. A message that wasn't delivered stays in the feed with the reason, and with "Edit it", which takes it back into the composer. "Send again to …" names the session it goes to, and is offered only while that session is still who the composer writes to. After a change of leader the message says who it was written to and that this session doesn't lead now; nothing is sent to a former leader, and nothing to the new one that the owner didn't send.

The record of what was sent is kept outside the page's components (`web/src/team-sent.ts`). A message that is on its way when the owner leaves Team still gets its answer recorded, and is followed again when the room is next shown, for as long as the engine knows the delivery. A message is "not known" when nothing can say what became of it: the page was closed or read again before the engine answered, or the engine no longer knows the delivery, as after a restart. It is never shown as sending again, so it never keeps the composer from sending, and it can be taken back or sent again like one that failed.

**"Not sent" is said only when the engine said so.** A message is "Not sent" when the engine answered the request with a refusal (a status from 400 to 499, with its reason). Anything else leaves it not known whether the message was delivered, because the request may have reached the engine: the answer never arrived (a network failure after the request left), it didn't come within 20 seconds, the engine failed while it handled the request (500 and above), or it answered that the message was taken in words the page couldn't read. If the answer arrives after all, the message becomes the delivery it names and is followed from there. For a message that isn't known to have been delivered, "Send again to …" asks first, and says that a second copy gives the session the same instruction twice; where the same text stands in that session's conversation since the message was written, it says that the message very likely arrived. "It arrived: remove this" takes the message out of the feed without sending anything. The engine's reply route has no way to ask about a request by anything the browser chose, so the room can't check the delivery itself: that is written down under Not built.

The engine keeps no author for what is written into a session's conversation. The browser therefore keeps the messages it sent from the room (the newest 100 for each project), and the feed shows a line of the leader's conversation as "You" only where the engine said that the message went into that session (`started`) and the line has the same text in the same thread of the same session, and isn't dated before the message was written. The same text is exactly the same characters (`sameText` in `web/src/team-room.ts`): spaces, tabs, indentation and blank lines inside the text all count, so a line that differs from the message by its indentation alone is somebody else's. Two things are not counted, because a client may write them down differently without changing what was said: how a line's end is written (CR LF and a lone CR are a line feed), and line ends after the last character. A space before the text or after it does count; the composer sends a message without them. A line that is the owner's is shown as the owner sent it, not as the transcript wrote it down. The same words written there earlier are somebody else's. A message that was refused, wasn't sent or still waits stands for no line: it is shown at its own time, as it stands. Anything else written to a leader stays a "Message to the leader", with no author. In another browser the owner's own messages show that way too.

**Choosing the leader** from the header sends the existing designation, and during a run the same one request that makes the session the run's leader. Nothing else changes: the conversation, the workstreams, the tasks and the sessions stay, and a line says "Leader changed to …". Two sessions that would read the same in the menu carry the start of their ids, as everywhere else on the page. That mark is drawn as a part of its own, beside the name and never cut, however long the title is: in the menu the title takes two lines and is cut after them, and in the left column, the header's leader button and the composer's "To the leader" line it is cut on one (`sessionParts` in `web/src/team-view.ts`, `SessionName` in `web/src/TeamParts.tsx`). The whole name is the row's `title`. A closed select shows one line as the browser draws it, so a chosen name longer than 36 characters is written out under it ("Chosen: …"). The menu is moved until all of it is in the window, however narrow, and the arrow keys reach "Leader details…" under the sessions. "Leader details…" opens what the Leader section held: the other sessions, the field for a session's key, and "Appoint again as Team leader".

**A window never writes back what it read earlier.** The browser's storage is every window's of the app. Each write reads what is stored at that moment and puts its one change into it: `changeSent` in `web/src/team-room.ts` applies one thing that happened to one message, by the message's id, and `changeRoom` one change of the room's preferences. Neither the record of what was sent (`web/src/team-sent.ts`) nor the page has a way to store a whole list. So a delivery update in one window leaves the other window's message that wasn't sent where it is, with its words and the reason, and a message taken out in one window ("It arrived: remove this", "Edit it", "Send again") isn't put back by the other's next update. A window shows what another recorded when the browser tells of it (the `storage` event) and whenever it records something itself. A message's id is made with a part of the window's own, so two windows that send in the same millisecond keep two messages. What a window shows of the room (its filter, its columns) stays its own; how far the owner read is taken from the other windows too, and is never set back. Where the browser keeps nothing (no storage, or it is full), the record lasts for the visit, in the window. A message that another window is sending at that moment is shown here as not known until that window records the answer: only the sending window awaits it.

**What the browser keeps:** `agent-connector.team-room` (the project, each project's filter, what was read, and the overview's width and whether it is shown) and `agent-connector.team-sent` (the messages sent from the room, with how each delivery stands). What is typed and not sent or saved is in neither: it is in the window's memory (`web/src/team-unsaved.ts`), which no other window reads or writes. Both are written only by the room, which is drawn only for a project with Team on, so a browser in which Team was never on has neither. Neither is read before a project has Team on, also when the address asks for the room (`TeamRoom.tsx`). Switching Team off removes neither: they stay in the browser's storage, are not read, shown or changed while no project has Team on, and are read again when Team is switched on. Clearing the site's data in the browser removes them; the engine has no copy.

**Nothing inside a dialog opens another surface behind it.** The room's dialogs (Start a run, Leader, What leaders can read, New workstream) are modal by the browser's own means, and what is behind a modal dialog can't be reached by pointer or keyboard. So whatever leaves the room from inside one, or opens something that isn't drawn over it, closes the dialog first (`leaving` in `web/src/TeamPage.tsx`): "Open Messaging settings" in Start a run, and "Open its conversation" in Leader. What was entered in a dialog is the window's and not the form's, so it is there when the dialog is opened again: the goal, the turn limit and the leader of Start a run (`goal:`, `start-limit:` and `start-leader:` in `web/src/team-unsaved.ts`), the session chosen and the key typed in Leader, a new workstream's name, and what leaders read of a workstream. A run that started forgets its three, and a choice is dropped by the rule every choice follows (`web/src/team-pick.ts`) when what it was made over changed.

**"New workstream"** asks for a name in a dialog. The name is kept with the page's other unsaved texts (`web/src/team-unsaved.ts`) until the workstream exists, and the page holds how the save stands (`makeStream` in `web/src/team-room.ts`), so the form stays through the save: busy while it is on its way, and after a failure with the name and the reason, ready to be tried again. The workbench takes no second change of the grouping while one is being saved; the form then says that it waits and keeps what was typed. If the dialog was closed meanwhile, a failed save is said at the top of the room, with "Open the form".

The left column is filled through one adapter, `rosterOf` in `web/src/team-roster.ts`, from a plain `RosterInput`: workstreams also without a run's task, and each session once with its primary workstream or none (`place.workstream`, taken as given and never worked out there), whether it has a part in the whole project, and the other workstreams it has a part in, named on its one row. That module imports nothing. `rosterInput` in `web/src/team-room.ts` fills the input from what the page already has. Where [session organization](session-organization.md) is on, or places it made still stand, `organizedInput` in `web/src/team-organized.ts` fills it from the engine's answer instead, with the run's own counts and words kept on top. See [In the Team room](session-organization.md#in-the-team-room).

### Sections

| Section | What it shows and does |
|---|---|
| Leader | Who leads, whether it assigns directly or proposes for approval, and whether it's ready. The sessions to choose from: the project's own first, then the others the workbench knows, and a field for the key of one that no list has, as in the project's roles. And "Appoint again as Team leader" when the leader's role lacks something. |
| What leaders can read | Each workstream's purpose, and whether it's hidden from agents that plan. |
| Conversation | All workstreams shows the goal, what was written to each leader and what it said in its own conversation while it led the run, the run's events, and updates from agents. Only the goal, and a message the owner sent from the Team room in this browser, is shown as "You". Everything else written to a leader is a "Message to the leader", with no author: a client's log can hold another agent's message in the same shape as the owner's typing, and the engine keeps no record of who sent it. A change of leader is marked, and so is a time without one. Where a leader's words can't be shown, or not all of them, the page says so. Text Agent Connector or another agent put there is left out, so nobody's words appear as someone else's. |
| Updates from agents (in the conversation) | Each note, completion proposal and review of the run's tasks. The newest 200 are read, and the page says how many came before them, with "Show earlier updates". It shows the report's summary, or the first two lines when there is none, with the full text and the whole report underneath: criteria, evidence, what the agent ran, what comes next and the limits it named. What an agent wrote is drawn as it formatted it, and a long answer is folded (docs/ui-components.md, "An agent's words"). No model is called. |
| Plan | The revision that waits, with its tasks, everything the card says about each session it names, its notes and its conflicts. Approve, Edit and Decline. Earlier revisions underneath. |
| Tasks and rubrics | Where each task stands with the engine. Its criteria, the last word on each in any report, with the session it is from where that isn't the one that has the task now, the evidence with the name of the session that proposed it, and what the review that counts found: of a criterion that a request for changes doesn't name, that nothing was said of it. That it was sent back earlier, once it no longer is. Everything the owner can do with it now, and who does and reviews it. Under them, the tasks of earlier runs that still wait for the owner. |
| Workstreams | A thread for each workstream, with its task updates, progress and the count that needs the owner. |
| Needs you | A run without a usable leader, or whose workstream is hidden from agents. Agent messaging that is off. Plans to approve, permission requests, sessions a wake-up waits for that the owner has to open, blockers and sessions that wait on each other. Each task the engine leaves to the owner, and each uncertain wake-up. What still waits in the project's earlier runs comes last, with the run it belongs to. Every card says why in a sentence and has the control that settles it. |
| Run status | Turns used of the limit and how many are left ("1 / 30 used", "29 left"), with "What counts as a turn?" a press away. For the last three, and at the limit, it says in words what is held. "Edit limit" opens a dialog (`web/src/TeamTurns.tsx`): a whole number from the turns used to 1,000, with steps and what would be left. Both follow the run while it is open, and a save that fails keeps the number. If the run ends meanwhile, the dialog says so in place of the number. The rules of the number are in `web/src/turn-limit.ts`, and the engine decides as before. Then every turn of the run's sessions that didn't finish, the run's wake-ups, pause or stop this run, and starting a run with a goal and a limit. "Not in this version yet" names what an earlier engine doesn't report. |

Text an agent wrote is shown as a quotation with its author's name. It is never rendered as a control or a link. Where a line of the page names a task or a new workstream, the name stands in quotation marks.

The conversation is put together from what the run did and its sessions sent, its state now, and what each leader said. Each part keeps its own order. Between the parts only the times say what came first, so after the computer's clock was set back a leader's words can stand a little too early or too late among the updates.

### How it is put together

| File | What it does |
|---|---|
| `web/src/team-source.ts` | The only module between the page and the engine. It reads the routes and sends each change. A 404 from the runs route means this engine has no Team, and the page says so. |
| `web/src/team-contract.ts` | The shapes of what the routes answer and take, and `TeamPageData`, the one object the page draws. Types only. |
| `web/src/team-compose.ts` | `composeTeam` joins the routes' answers, the board among them, with the sessions, the placements and the requests the workbench already has. It is one pure function. What the engine doesn't report becomes `null`, never an empty list. |
| `web/src/team-view.ts` | The words and the rules of the page: states, needs, notices, what choosing a leader sends, and what a control that writes is a press on (`pressOn`). |
| `web/src/team-room.ts`, `team-roster.ts`, `team-sent.ts` | The room's own rules, with nothing of the browser in them: the feed, the left column and its adapter, whose line a message is, what a press on Send and on "Send again" sends, and how one change is put into what the browser's storage holds (`changeSent`, `changeRoom`). `team-sent.ts` holds the record of what was sent for the page's whole visit, outside every component, and shows what other windows recorded. |
| `web/src/team-window.ts` | What else outlasts a drawing of the room, for the whole window: how current it is, the change under way in each project and why one wasn't made, and a workstream being created. The page reads it and tells it of its reads. |
| `web/src/TeamPage.tsx`, `TeamPlan.tsx`, `TeamSetting.tsx` | The page, the plan card with its editor, and the setting's control in Project details. |

Choosing a leader is a designation, so it uses the designations route with the role the board names in `teamRoles` for the project. With a run open, the request names the run as well. The engine then designates the session and gives it the run in one transaction, or changes nothing. A run led for one workstream takes only a leader designated for that workstream, so the page says so and appoints nobody. If the engine doesn't say which part a run is led for, the page also says that and appoints nobody.

The page sends only what the owner changed. Saving a workstream's purpose doesn't send "Hide from agents", so a mark set in another window stays.

A card and its buttons are one answer of the engine. The page reads the board and the run at different moments, so what a task's buttons act on (its proposal, verdicts, claim and revision) is taken from the run's answer alone. While the board shows the task otherwise, the page offers nothing for it and says that it just changed (`settling` in `TeamTask`).

Where agent claims are on Ask, a run's offer is the exception: the session that accepts it claims the task at once, because approving the plan was the approval. The setting says so while Team is on, and so does the text beside Approve. The review settings say then that in a team run an approving review that counts completes a task by itself, and that only reviews given after the owner chose a level count from it there: one given before stays advice. The page says so of each such verdict beside the confirmation (`beforeSetting` in the run's answer), and the task is the owner's to confirm.

A confirmation belongs to what stood when it was opened: a plan's revision, or a run. If that changes while the question is open, the question closes, says so, and does nothing.

What is saved is what is shown. The page reads its data again on every change, so what the owner chose can stop being a choice before they save it. A leader, a worker, a reviewer or a workstream that is gone is said to be gone, and nothing is saved until the owner chooses again, also if it comes back meanwhile. A choice or a limit over a value that was changed elsewhere is dropped, and the page says so. These rules are in `web/src/team-pick.ts`, and in `withoutGone` for a plan's edit. A workstream's line that was changed elsewhere while the owner wrote their own is shown beside theirs before they save.

One change is sent at a time in a project (`web/src/team-sending.ts`, kept for the window in `web/src/team-window.ts`). While it is under way its own fields take nothing, so nothing typed then is lost, and another change pressed isn't sent and says so. The engine's reason for a refusal stands beside the control that was pressed. If that control is gone by then, it stands at the top of the page until the owner has read it. A button whose meaning changes, such as Pause and Resume, ignores a press that began on its earlier meaning.

Pause all holds agents' messages in every project, so the app shows it under the top bar on every view while it is on, with "Resume all", whatever any project's Team setting (`web/src/PausedNotice.tsx`). While it is off, nothing is added.

The page's parts are written in the order they are shown, so the keyboard follows the eye: side by side the workstreams come first, and one under another "Needs you" does. A control that shows a plan, a task or the leader elsewhere takes the focus there and puts it in sight at once, without any motion.

An edit of a plan is kept until it is saved or discarded, also while the page reads its data again, while the owner looks at another view, and while the engine doesn't answer (`web/src/team-unsaved.ts`). So are the goal of the next run and the line leaders read of a workstream. An edit names the run and the revision it began from, so it can't replace a revision the owner hasn't seen. Loading the app again forgets them.

Before a run starts, the form that starts it says which agents billing would refuse deliveries to now: that of the leader chosen, listed at the moment or not, and those of the project's sessions and of everyone with a role in it (`startBilling` in `web/src/team-view.ts`). Where that can't be told of the leader's agent, or the project's sessions couldn't be read, it says so.

### What the owner is asked

A task is under "Needs you" when the engine does nothing more with it by itself. The page takes the reasons from `work` in the runs route (`TeamTaskView`) and offers only what its `can` list names.

| Why | What settles it |
|---|---|
| It changed after approval, also once it was done | "Approve as it now stands", at the revision shown |
| The owner cancelled it, moved it out of the project, or set it to Blocked or In progress | "Open in Plan" and open it again or put it back, then approve it as it stands. Or "Stop the run" |
| Its offer or claim ended | "Offer it again", or name another session in the task |
| Nobody took it | Name a session in the task |
| Its session was told twice and ended both turns without answering the offer, doing the work or making the changes a review asked for | "Open its worker's conversation" and ask it there. Or "End its claim" and name another session |
| Its reviewer was told twice and ended both turns without a verdict | "Open its reviewer's conversation", name another reviewer, or "Confirm it's done" |
| Its session couldn't be offered it (`unassignable`) | Open that session and "Offer it again", or name another |
| For some time nothing has said whether its session is there (`session-unread`), or no look at that session's folders could be made (`folder-unread`) | It is offered by itself once that can be done, so "Offer it again" isn't shown. Or name another session. For a folder the card says what stopped the look, which folder it is, and what to do |
| Its worker is blocked | "Open its worker's conversation". While its leader is asked first, the card says so. Once nobody else will act (`worker-blocked`), it says why and also offers "End its claim" |
| Its worker waits for a task that waits for it (`worker-blocked` with `circular`), or it depends on such a task (`waits-in-circle`) | Answer that worker in its conversation, or "Open in Plan" and change what the task comes after |
| It comes after a task that was cancelled, in the run or outside it (`dependency-cancelled`) | "Open in Plan" and change what it comes after, then approve it as it stands. Or reopen the cancelled one |
| Its session holds it and can't hand in its work (`worker-cannot-report`) | "End its claim", then offer it again or name another session |
| Its review rounds stopped making progress (`no-progress`) | Its leader looks into it, asks an arbiter or hands it to you. Naming another reviewer or worker ends the hold. Once it is yours, "Let them go on" does too |
| It was offered to a session that can't take it (`worker-cannot-claim`), such as one whose client isn't given the tool | Name another session in the task. It leaves the list by itself once that session can take it |
| Its part of the project was suspended, or can't be verified (`delegate-task`) | "Delegate it again", once nobody holds it. That makes another revision, so it stands before "Approve as it now stands": one approval after it is enough. A part that wasn't suspended still has the task: then its workstream is restored, or the project's folder made readable, and the page says that instead |
| Its named reviewer hasn't the role to review in the task's part of the project (`give-role`) | "Give its reviewer the role", for the whole project or that one workstream. With that session closed, the page says to open it first and doesn't offer the control. Or name another reviewer, or confirm the work |
| Its work needs the owner: the plan or the owner said so, a sensitive or unassessed change, a verdict that is advice only, no reviewer, a reviewer that can't take it, an approval that waited too long to complete (`completion-waiting`), or one the rule can never act on (`rule-cannot-complete`), each with why | "Confirm it's done" or "Decline it". Where a mark is the reason, each has its own control: "Accept the changed files", "Accept it unmeasured", "Drop the plan's mark" or "Drop your own mark" |
| Two reviews in a row asked for changes | "Let them go on", after settling it with them |
| Something about its work was found after it was completed | "Accept the change" |

What a task waits for that needs nobody (`waits`) isn't under "Needs you". The task itself says it in a sentence.

A session that works on the run again takes such a task off the list by itself: the engine ends the entry.

A run that ended can still leave something for the owner: a change found late, two reviews that asked for changes, a blocker, a claim that waits for an answer, or work proposed as done. The page lists each the same way while that run is the last one and once another has started (`earlier` in `TeamPageData`). Work proposed as done is then the project's own again, so it is confirmed or declined in Plan. The runs route always answers a run in which something waits, however many came after it. Its limit counts the others.

A request that was answered already isn't under "Needs you", though the engine still lists it until its session has the answer (`unanswered` in `web/src/waiting.ts`). A session's question and its own plan are called that, and not a permission.

A leader that was asked for a plan twice and wrote none (`runs[].planStalled`) is also under "Needs you", with its conversation and the choice of another leader. The page then no longer says that the leader is asked for one.

A sentence names up to 5 files. With more it says how many there are and of which kinds, such as "changed 21 files (20 billing, 1 migrations)", and a list under it, closed at first, has every one of them. Where ordinary files were left out, the list says how many.

Each control that clears a mark names one reason, sends that one alone, and says beside it what is left: "you will still confirm it, because the plan marked it as yours", or that its review can then complete it, once the owner names a reviewer where nobody is named. For a change found late it says that the task stays done, or stays cancelled where it was cancelled since, unless the task was reopened. Where the work can't be confirmed yet, the page says what comes first, also when that is a task outside the run or that the task has no room for the evidence. No sentence on the card then tells the owner to confirm it: with a mark it says only what they can do about the mark. The project's plan says the same. A finished task asks nothing for a mark, unless something was found late. While work is sent back it is its worker's, and what it is marked with waits until it is proposed again.

Beside the confirmation the page also says what each review that is advice only said of the work: that it was approved, or that changes were asked for and where to read which. A finished task that the owner has to approve as it stands lists what was found about it, unless they confirmed that work with it shown.

A run open since before plans, whose leader can't propose one (`planBlocked`, code `run-leader-role`), is asked about on the card that appoints the leader again, in the engine's words. The same card asks for another leader when the leader's client isn't given the tool that proposes a plan (`run-leader-tool`): appointing that session again would change nothing. Any other `planBlocked` has a card of its own with its message.

A session whose client isn't given that tool (`planless`) isn't offered to lead a run that needs a plan. The page says why, in the form that starts a run and beside the choice of a leader.

The leader is called ready only while nothing the owner may have to lift holds a wake-up to it. Otherwise the Leader section says what holds it, such as "Tools not loaded" for a client that hasn't loaded the task tools (`not-ready`).

Sessions that wait on each other have a card with each one's conversation, where the owner tells one of them how to go on. Their tasks can be ones outside the run, which have no card of their own.

Clearing a mark sends back the mark the page showed, and "Offer it again" sends back what ended (`listed.id` as `held`). The engine refuses either when something happened since. Decline and "End its claim" ask first.

What was found about a task names the session it is about. An offer counts like a claim there, so that can be a session that never took the task, and the line then says that it had the task before or was offered it. With no session it is "someone working in this task's folder". What changed right before a turn (`around`) is said to be around that turn, and that nobody knows whether the turn did it.

Why a named reviewer can't review is the engine's word alone (`reviewer-cannot-review`). In a run led for one workstream, the tasks belong to that workstream, so its reviewer needs the role there. A role for the whole project doesn't reach them.

A role for one workstream and a delegation go through the same two requests as in the workstream's details: what it would do is read first (`scope-preview`), then it is made (`scope-apply`). The page asks only for changes that end nothing else. One that would, or a task with something still open, isn't made, and the page says why.

### What the page takes from where

The board and the workbench's lists are made for other views, and are cut to fit them. What a run needs is taken from the run's own answers instead:

| What | From | Not from |
|---|---|---|
| Who is in the run, for its permission requests and its billing | `runs[].sessions` | The sessions its plan names |
| The last word on each criterion | `work[].rubric[].latest` | The board's notes: the newest 5 of a claim |
| What the sessions sent | `runs/updates` | The board's notes, its newest 3 ended claims and its newest 6 earlier reviews |
| The name and state of a session of the run, or with a role in the project | `GET /api/sessions/<key>`, for each one the workbench's list doesn't have | That list alone: the newest 300 sessions |
| What a leader said, and whether its log could be read | `GET /api/sessions/<key>/conversation?read=1` answers `items` and `unreadable` | The same route without `read`: a list, empty for both |
| Sessions that wait on each other | The board, which lists up to 20 loops for each project and names a project that has more | |
| Who leads outside an open run, every role, and the board's word on a task | The board as the page's own read was answered it (`TeamAnswers.board`) | The copy of the board the workbench holds, which is read at another moment |
| Whose conversation is read, and which sessions are looked up | Worked out inside the read, from the board it was just answered: everyone who led the project, and everyone who holds a role | What an earlier read showed |
| Whether the session a message is written to still leads when the message arrives | The engine, asked by the reply route at that moment (`leading`, `TeamRuns.messagesTo`) | What the page read, however current it is |
| How current the room is, the change under way, and why one wasn't made | The window's own record (`web/src/team-window.ts`) | A drawn page's state, which goes with the page |
| What a press sends | What the button was drawn with: its `subject` is that request, whole, with the project and the open run (`pressOn`, `sendOn`) | What stands at the release, which may be another run |
| What the browser's storage holds of the room | What is stored at the moment of each write, with the one change put into it (`changeSent`, `changeRoom`) | A list or preferences this window read earlier |

### Wake-ups and agent messaging

"Wake-ups" in Run status lists each one that waits with why, each that was sent and not read, the last unanswered one of each session, and each event no wake-up stands for yet, with the session it is for. What only the owner can lift is marked. A wake-up that waits for another session's turn in the same folder names that session (`heldBy`). A hold or a reason the page has no words for still says that it waits.

A wake-up that only the owner can let go is also under "Needs you", since what its session has to do stands still until then: its session is closed (`closed`), or its client hasn't loaded the task tools (`not-ready`). So is one that couldn't be sent for 10 minutes for a reason that may pass by itself (`not-permitted`), unless it is only about what its leader can't be told now: the task's own card says that and why. The card opens that session's conversation, which says how to open the session in its agent. Agent Connector opens none by itself. The other ways on are another leader or another session for the task. Billing and agent messaging that is off have words of their own.

An uncertain wake-up is under "Needs you" until the owner dismisses it or its session reads its tasks. Dismissing it raises what still stands again. A session gets one wake-up at a time, whichever run it is for, so an uncertain one of an earlier run can hold a later run's. The page shows those as well (`earlierWakes`), whether or not a run needs that session now, and also while no run is open. Any other wake-up of an earlier run that isn't finished holds later ones to its session too. It is in Run status with the run it was for, since there is nothing to dismiss.

While agent messaging is off, the app's default, the engine sends nothing for a run. The page says so in the form that starts a run and under "Needs you" while one is open. Both open Settings at Messaging. The page never turns it on.

### With an earlier engine

`taskStates`, `wakes`, `billingHeld`, `moreUpdates` and `planBlocked` in `TeamPageData` are `null` when the engine doesn't report them. The page then names what is missing, says "This version offers no task by itself", and tells the owner which tasks are ready to start.

An engine that doesn't say which agents' sessions can't propose a plan (`planless`) refuses none of them either, so all are offered.

Anything the page reads that an earlier engine leaves out, or answers in an earlier shape, is worked out from what it does answer or left unsaid. It never breaks the page: `test/team-page-work.test.ts` takes each such field away, alone and all together, and draws every part.

The conversation shows only the pause that stands now. Earlier pauses are in the run's history, and no route answers them yet.

### Sample data

`?team-sample=<state>` in the address shows invented data, for screenshots of many states at once. The states are `run`, `no-run`, `no-leader`, `leader-closed`, `reappoint`, `subscription-only`, `paused`, `paused-all`, `limit`, `nothing`, `waits-agent`, `waits-ci`, `waits-memory`, `recovering`, `ended` and `stopped`, and `same-names`, a run with two sessions whose long title is the same. The page is then titled "Sample project", carries a "Made-up data" badge and a border, and says nothing on it is real. A control pressed there sends nothing. The sample module is loaded only when the switch is present, and it shows nothing where Team is off.

### Checking it

`test/team-requests.test.ts` runs the page's modules against a real server on a private in-memory ledger, and checks each request the page sends. `test/team-page-work.test.ts` brings a run's tasks and wake-ups into each state that needs the owner, on the same server, and presses the control that settles it. `test/team-run-record.test.ts` checks what the routes say of a run's leaders and turns, that appointing its leader is one decision, and that a turn can be stopped while everything is paused. `test/team-page-render.test.ts` draws the page's parts, and the whole page in each state, and checks that each thing the page has to show is written there. It also checks the plan card, the setting, the leader's select, the pause and the fields during a save as rendered. `test/project-settings.test.ts` checks that turning agents or Team off names the run it ends. `test/team-pick.test.ts` checks what happens to a choice, a text and a press when something changes under them.

`test/team-activity.test.ts` checks what the room says after the owner writes to the leader: the rules by themselves, and on a private engine a message its session's client holds until a turn ends, a turn that goes silent, two sessions that work with no run open, another leader, and a run from its goal to a blocked task. `node experiments/team-page/capture.mjs --only room --room feedback` presses the same in the built page and takes its pictures (`feedback.cjs`).

`test/team-room.test.ts` checks the room's own rules: what it remembers, who is in the left column, how the feed is built, folded, filtered and marked, what becomes of a message, who the composer writes to and what the leader's menu offers. `test/team-room-findings.test.ts` holds what the room's first independent review found, each as it was reproduced: a refused or waiting message taken for words written earlier, a send that outlives the composer, a press on Send under which the leader changed, two sessions with one title, a menu outside a narrow window, a reviewer's past review after it was made leader, a folded update's text, and a session the engine has in the run that the left column left out. `test/team-room-round2.test.ts` holds what the second review found, played through the rules the page asks: a line that differs from the owner's message by its indentation, a leader changed and a read that wasn't answered, a press on the leader's menu held while another run started, two sessions with one long title, a workstream that couldn't be created, and a message whose answer was lost. `test/team-page-render.test.ts` draws each of them. `test/team-room-round3.test.ts` holds what the third review found, against a real server: a leader chosen outside a run while the workbench still holds the board from before, with no run and after one ended, and a read that is answered while the change of leader is still on its way. Each asserts the reply request that was made, or that none was. `test/team-room-round4.test.ts` holds what the fourth review found, against the same server, with the room kept as the page keeps it (the window's record, a drawing's reads, the store of what was sent): another project looked at while a change of leader is on its way, and Enter and "Send again" on coming back; the same after another view; a room that is behind without knowing it, where the engine's refusal is what the owner sees; a run that ended in another window; and the window's record by itself. `test/team-reply-leading.test.ts` checks the reply route's condition on a real engine: the leader of an open run, the session that led before, a workstream's leader, outside a run, after a run ended, Team off, every shape that isn't read, the route without the field, and the desktop owner's confirmation. `test/team-room-round5.test.ts` holds what the fifth review found. It draws the composer and the feed as the page does, before and after a run ended, began or was replaced under the same leader, and carries a press from one drawing to the next with the subject and the handler each drawing gave its button: Send, "Send again", and the question about a message that may have arrived. It draws Start a run again after its dialog closed, and plays two windows over one browser's record: a refused message and the other window's delivery update, and a message taken out in one window while the other records a delivery. Its sweeps read the sources: every place a change is sent from, every dialog, and every write to the browser's storage.

`test/team-conversation.test.ts` checks the turns, background tasks and the owner's messages by themselves. `node experiments/team-page/capture.mjs --only room --room conversation` presses through them in a hidden window at 1440×900, 640×360, 480×321 and 200% zoom, in both themes: the limit's dialog by keyboard, with turns used and the run ended while it is open and with a save that fails, each kind of notification and its raw text, and a long message opened, folded, copied, refused and sent again. `--states turns`, `background` or `messages` runs one part, and `--themes light` or `dark` one theme, so they can run side by side. `--pictures --web <folder>` takes the same pictures of another build and checks nothing.

`node experiments/team-page/capture.mjs --out <folder> --only room` opens the Team room in a hidden window on a private engine whose sessions take the owner's replies. With Team off it checks that the top bar offers Team, that its address shows the project's setup, and that nothing of the room is drawn or kept. On made-up data it takes each state at 1920×1080, 1440×900, 1280×720, 900×800 and 390×800 in light and dark, and presses the leader's menu, an update's details, a workstream's and a session's filter, the search, the quick prompts, the plan and the tasks, the overview's toggle, the start dialog and both drawers. On the engine's own data it walks from no leader to a leader chosen in the header, a message typed and answered before any run, a run started from the dialog, its plan approved, two reports that fold into one update and open to all of both, a long conversation that keeps its place while lines arrive, a pause, another leader, a closed leader and the ended run. Then it leaves Team while a send is unanswered and comes back, has the leader's client refuse a message whose words somebody else wrote there before, and holds a press on Send while another leader is appointed. Then it plays the second review's steps with the page's requests watched: Space held on a row of the leader's menu while another run starts, a message whose answer is lost and one press on "Send again", a leader changed with the next read unanswered and Enter pressed, and a workstream the engine refuses. Then the third review's two: a change of leader kept on its way while the room reads and Enter and Send are pressed, and, after the run ended, a leader chosen while the workbench's own read of the board is answered late. Then the fourth review's: another leader chosen by a request kept on its way, the task workspace opened and Team opened again from the app's navigation, Enter and Send pressed in the room that was drawn again, and, once the change is answered, the message sent to the new leader with as what it is written to. On made-up data (`?team-sample=same-names`) it measures that the part of a long name that tells two sessions apart is drawn uncut in the menu and the left column, at 1440 and 390 pixels. Then the fifth review's steps, with real key presses: Space held on Send while the run ends in another window under the same leader, and while one begins; the question before a message is sent again, open while the run ends; a message that another window couldn't send (written by a frame of the same origin, as another window writes), shown here and still in the browser's record after this window's own delivery update; and "Open Messaging settings" pressed in Start a run with a goal, a limit and a leader entered, after which Settings has the keyboard, and the form opened again has all three. It checks that nothing is wider than the window, that the leader's menu is inside a 390-pixel one, and that Tab reaches every control with a visible focus. `--room real` leaves the made-up data out.

`node experiments/team-page/capture.mjs --out <folder> --only setup` walks through setting Team up on a private engine that starts as a first launch does, with one made-up project and no settings saved, and adds two more projects on the way: one with claims on Ask, and one that is registered and never given a setting (`experiments/team-page/setup.cjs`). It records every request of the page that isn't a read. It checks that Tab alone reaches the setup's steps in their order; that the project without saved settings gets both steps; and that turning Team on first leaves the claims step in the room, also after leaving and returning, where confirming it writes `mode: "ask"` alone; and that a room whose confirmation fell behind, with claims set to Allow elsewhere and a task claimed under it, writes nothing, keeps Allow and the claim, and says why. It checks that Team is in the top bar between the Task workspace and Statistics with Team off everywhere, and that the button and `?view=team` open the same setup; that opening the setup, pressing a step, keeping what is saved and leaving write nothing and change no policy; that confirming agent claims and then keeping Team off leaves exactly that saved and shown; that the whole setup makes two writes, `mode: "ask"` and `team: "ask"`, and opens the room without a reload; that a room with no leader offers no send; that a project with Team off is listed in the room, shows its own setup with no part of the other's room, and is set up on its own; that "Start a session" opens the New session dialog on the room's project and creates nothing by being opened; and that with Team turned off everywhere again the button stays and opens the setup. It takes the setup, the confirmations and the rooms in light and dark at 1440×900 and 390×800, and with `--against <another build's dist/web>` two pictures of that build first. `test/team-setup.test.ts` checks the rules without a window.

The other modes of that command (`off`, `real`, `work`, `moves`, `files`, `sample`, `keys`) drive the page as it was before the room, through the project page's "Project view" control and the sections' old places. They have not been moved over to the room yet, and stop where they open the Team view. What they pressed is still checked without a window by the tests above. As they were written: `node experiments/team-page/capture.mjs --out <folder>` opens the built page in a hidden window on the same private engine. It presses the owner's part of a whole run in the page, and settles one task of each kind the engine leaves to the owner. It closes a session between its choice and the save, settles a task in another window while a press is under way, and settles what an earlier run left once the next has started. It checks that nothing is wider than the page, that Tab, the arrow keys, Enter and Escape work, that Tab goes down a narrow page and never back up, that a Decline opened on one revision doesn't decline the next, and that Pause all can be lifted with Team off. It saves each state in light and dark at 1440, 1024 and 390 pixels. With `--against <dist>`, a build of the page from another commit, it also checks that a project with Team off looks the same in both, pixel for pixel. That includes "Edit policies" when it is open, with the Team control taken out: it is the one thing added. Run `npm run build:web` first.

### Not built

- Words as they are written. A leader's answer is shown once its turn wrote it to its log; nothing streams.
- A reason and a time for a change of workstream or assignment. The feed shows what the run's sessions sent and the run's own events; the engine has no list of such changes for it to show.
- Who wrote to a leader, as the engine's own record. It is the browser's (see "The Team room"). Who led between runs is the board's record of the project's designations, which lists the live ones and the three newest that ended.
- Removing what the room kept in the browser when Team is switched off. It stays there, unread.
- Asking the engine whether a message whose answer was lost was delivered. The reply route gives the delivery's id only in the answer that was lost, and takes nothing from the browser to find it by. The room says that it isn't known, and asks before a second copy is sent.
- The engine's word on who leads as part of the room's read. The page works it out from the run's record and the board by the rule the engine's `messagesTo` follows, and the reply route refuses a message where the two differ.
- Knowing in one window that a message another window is sending is still on its way. It is shown there as not known until the sending window records the answer.
- Keeping what is typed and not sent when the window is loaded again or closed. It is the window's memory, not the browser's storage.
- Knowing, after the window was loaded again, that a change sent before it is still on its way. The room is current once its first read is answered; a message for a session that no longer leads is refused by the engine.
- Answering a permission request on the page. The card points to the session's conversation.
- Designating a leader for one workstream. That is done in the workstream's details; the page can then give such a leader its run.
