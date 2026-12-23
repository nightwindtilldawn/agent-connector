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

**Which turn a mark belongs to.** Codex names each turn in its log, and that id is used: two ids are two turns, however close, even in the same millisecond. Other logs are told by time. A second start within two seconds of an open turn's start is the same prompt in parts. A start inside a turn already recorded is that turn read again, never a second turn. An end at the very moment the open turn began, when the turn before ended then, is that earlier end read again.

**How a turn is closed, in this order:**

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too.
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. The turn ends at the moment that is established, never earlier, so what the session did after its log's last line is still inside the turn. There is no timer: a quiet turn stays open however long it runs.

Evidence that couldn't be had closes nothing. A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes, and a trigger holds the table to that. The ending and the turn's claims are one write.

**Read to its end** means the engine consumed everything in the log that can hold a mark. It isn't read when no log is known for the session, when the file is gone from where it was or changed since the engine's last read, or when it ends in a whole line with no newline yet, which the engine hasn't taken and which may be the end mark. A last line torn in the middle holds no mark, so a log that ends in one is read.

**One session doesn't hold up the others.** Each open turn is looked at on its own. If its evidence or its log can't be had, nothing is concluded about it and the rest are still looked at.

**A mark with no time of its own makes no record.** It can't be placed among the session's turns, or told from the same mark read again.

| Ending | When |
|---|---|
| `finished` | The log marks a normal end. Claude Code writes the turn's duration. Codex writes a completed task with no error. |
| `stopped` | Someone stopped the turn. Claude Code writes its own stop notice, which names the message it cut short. Codex writes an aborted turn with the reason `interrupted`. |
| `usage-limit` | The plan's limit ended the turn. Claude Code writes a failed request with the error `rate_limit`. Codex names the error `usage_limit_exceeded`. |
| `error` | Any other failed request in Claude Code, or a completed Codex task that carries any other error. |
| `interrupted` | The process or thread went while the turn was open. Only Claude Code and Codex give this evidence today. |
| `unknown` | The turn ended and nothing says how. Grok Build and DeepSeek Harness logs mark an end without a manner, so their turns end this way. |

**Claude Code's stop notice is told by the log's structure, not its words.** A prompt can quote "Request interrupted by user". Only a line that names the message it cut short is the client's notice. The same words in a line the client marks as sent by someone are an ordinary prompt. With neither mark, the line can't be told from an older client's notice, so it is neither an end nor a start.

**A background task's result starts a turn** in Claude Code, whether or not the log marks the line as metadata. Claude Code starts that turn itself to continue the work.

**File changes.** Each record says where the turn's measured [file-change record](../src/turn-changes.ts) stands. The two share one start time, so they can be joined on session and start, and a measurement is named by that pair.

| `changes` | Meaning |
|---|---|
| `pending` | The turn's files are being measured. The turn may be open or already ended. |
| `recorded` | The `turn_changes` row is written. The record names it. The row and the link are one write. |
| `none` | There will never be a row: no folder or a folder that isn't tracked, a turn read as history, or a measurement that failed. A measurement the engine left unfinished when it stopped also becomes `none`. |

A turn closed because its process is gone has its file changes measured at that moment.

**Reading.** `lastTurn` gives a session's most recent turn. `turnsBetween` gives every turn of a session that overlaps a time range: one still open, and one that began before the range and ended inside it, included. Both read only the ledger. No agent tool and no page shows turn records yet.

**Expiry.** Turn records are removed with file-change records, 30 days after they end. A first read of old logs keeps a turn by the same rule: by its end, not its start. The daily upkeep leaves open turns alone, because at startup it runs before the logs are read. An open turn that began more than 30 days ago is dropped by the recorder itself, once its log is read to its end with no end for it and its session isn't seen alive.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
