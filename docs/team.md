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

- **Claims.** Every claim the session held at any time during the turn, oldest first, at most 16. While the turn is open, the record names the claims held when it started.
- **Branch and commit.** Read from git's own files, never by running git. An open turn shows them as they were when it started. An ended turn shows them as the turn left them, read when the engine saw it end. They are empty where they can't be read, and for a turn that ended while the engine was down, because the folder may have moved on since.

**A turn is saved when it starts.** The engine keeps it in the ledger, so a restart doesn't lose the turns that were open.

**How a turn is closed, in this order:**

1. **The agent's own log.** An end mark closes the record with the log's time. A mark read later, after a restart, counts the same. Where the log says how the turn ended, the record says it too.
2. **A new turn in the same session.** If the last turn is still open, it ended by then. The log didn't say how, so the ending is `unknown`.
3. **The session's process or thread is gone.** With no end in the log, and the log read to its end, the turn is `interrupted`. This needs the runtime's own evidence, seen twice about 20 seconds apart, with the log unmoved in between. There is no timer: a quiet turn stays open however long it runs.

Evidence that couldn't be had closes nothing. A session that is still there, with a turn the log never closed, keeps its record open. An ended record never changes.

| Ending | When |
|---|---|
| `finished` | The log marks a normal end. Claude Code writes the turn's duration. Codex writes a completed task with no error. |
| `stopped` | Someone stopped the turn. Claude Code writes its "Request interrupted by user" notice. Codex writes an aborted turn with the reason `interrupted`. |
| `usage-limit` | The plan's limit ended the turn. Claude Code writes a failed request with the error `rate_limit`. Codex names the error `usage_limit_exceeded`. |
| `error` | Any other failed request in Claude Code, or a completed Codex task that carries any other error. |
| `interrupted` | The process or thread went while the turn was open. Only Claude Code and Codex give this evidence today. |
| `unknown` | The turn ended and nothing says how. Grok Build and DeepSeek Harness logs mark an end without a manner, so their turns end this way. |

**File changes.** Each record says where the turn's measured [file-change record](../src/turn-changes.ts) stands, and the two share one start time, so they can be joined on session and start.

| `changes` | Meaning |
|---|---|
| `pending` | The turn's files are being measured. The turn may be open or already ended. |
| `recorded` | The `turn_changes` row is written. The record names it. |
| `none` | There will never be a row: no folder or a folder that isn't tracked, a turn read as history, or a measurement that failed. A measurement the engine left unfinished when it stopped also becomes `none`. |

A turn closed because its process is gone has its file changes measured at that moment.

**Reading.** `lastTurn` gives a session's most recent turn. `turnsBetween` gives every turn of a session that overlaps a time range: one still open, and one that began before the range and ended inside it, included. Both read only the ledger. No agent tool and no page shows turn records yet.

**Expiry.** Turn records are removed with file-change records, 30 days after they end.

## Built so far

| Milestone | State |
|---|---|
| M0 | The decision record, the record shapes in `src/api-types.ts`, and the setting. The setting is stored and read. Nothing acts on it yet, so `ask` changes no behavior. |
| M1 | Turn records. Each turn is saved when it starts and closed with how it ended. Nothing reads them yet except two small read functions for later milestones. |
