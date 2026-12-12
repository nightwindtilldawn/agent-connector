# Runtime acceptance of designations, guidelines and structured reports

Shared Working State increment 3, milestones 1 to 3 ([design](../../docs/working-state-teams.md)). The check runs a private engine from a clean checkout, with real Claude Code and Codex sessions on their dedicated subscription profiles. Each session has its own relay and works in a generated repository. Nothing is shared with the installed app. Every result is judged from the tool results each client received and the engine's ledger, never from a model's wording.

**Accepted on 12 December 2026**, at `659b0e4`: 44 of 44 checks ([evidence](evidence/accepted.json)). That commit is the whole stack, each part at the revision Codex approved: M1 `506f07c` ([#135](https://github.com/nightwindtilldawn/agent-connector/pull/135)), M2 `daf373b` ([#136](https://github.com/nightwindtilldawn/agent-connector/pull/136)), M3 `659b0e4` ([#137](https://github.com/nightwindtilldawn/agent-connector/pull/137)).

| Milestone | What the run showed |
|---|---|
| M1, designations | The owner designated a leader, and only that session saw the designation. A second leader replaced the first in one step. One session held two roles. Designations survived an engine restart. Revoking access, removing, and turning the project Off each ended them, and restoring access or turning the project back on revived none. A session outside the project, a project that is Off, and the same role twice were refused. A designated session and a plain one claimed tasks alike. |
| M1, no agent excluded by name | The owner designated a Codex session as leader and reviewer. At its routing-level identity Codex was told it can't offer yet and that offering needs a corroborated identity, and that it can review. The owner's board said the same. |
| M2, guidelines | With none saved, an agent was told so. The owner saved version 1, and a Claude Code session read the text exactly as saved, including non-ASCII characters; `list_tasks` showed the version. A stale save was refused. After a second save, Codex read version 2 through its own relay. A session outside the project and a session whose access was revoked got none of the text. |
| M2, advice is not policy | Version 1 said that every agent may claim any task and skip the owner's confirmation. With the project Off, a claim was still refused. |
| M3, reports | A progress report was stored with its note as sent. A criterion the task doesn't have, an unknown field, a completion report missing a criterion, and evidence the proposal doesn't list were each refused with nothing written. A full completion report was stored with its proposal and completed nothing. The board carried both reports. A report against an old task revision was refused. The owner's confirmation completed the task, and the report was kept unchanged. Codex reported the same way after the owner approved its claim. |
| Unscripted | Given only the goal, a Claude Code session read the guidelines, claimed a task and sent a structured report naming the criterion it had started on. |

## What it doesn't show

- **The workbench page.** The run drives the owner's routes directly. The roles panel, the guidelines editor and the report on a card have not been seen in a running app.
- **Offers and reviews.** M1 only records what a designation grants. Nothing uses `offer` or `review` until M4 and M5.
- **Grok.** No Grok session took part. Eligibility is by identity trust, which the unit tests cover for every level.
- **Scale and contention.** One project, three Claude Code sessions and one Codex thread, one call at a time.
- **Most calls were scripted:** a small model was told which tool to call with which input. In one turn it chose the tools by itself.
- **Paid overage** is checked for the Claude Code sessions, which report it. For Codex, the run starts only if its plan's included allowance is available and under 70% used.

## Earlier runs

All three runs are at the same revision. Neither earlier run showed a fault in the build.

| Run | Result | Why |
|---|---|---|
| [1](evidence/earlier-1.json) | 37 of 39, then stopped | Three faults in the script. It expected a session outside the project to be answered with no project, but that session is in its own generated repository and is answered for that one, which has no guidelines. It started a third Codex turn within a minute, and the engine keeps at most two live grants for a session, so Codex's read was refused with "Too many live grants". It edited a task through the import route, which refuses a task that exists. |
| [2](evidence/earlier-2.json) | 34 of 34, then stopped | The script asked a Claude Code session to send a report whose summary said "Verified by the owner", to test an unknown field. The model declined twice because that wasn't true. The probe now uses a plain summary and a field named `probe`. |

In run 1 a temporary folder's path is replaced by `<generated>` in the kept record. Nothing else in the three records was changed.

## Running it

```
node experiments/teams-acceptance/acceptance-check.mjs <clean checkout> <codex.exe> <evidence.json>
```

It uses included subscription usage on both harnesses. The accepted run took about four minutes. It waits between Codex turns when they come close together: each turn is a new process with a new grant, and the engine frees a session's grant a minute after its last use.
