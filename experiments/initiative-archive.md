# A1–A5 experiment archive

The owner retired these optional experiments on 27 December 2026. [ADR 0008](../docs/adr/0008-session-organization.md) governs session organization. The historical results remain evidence for the earlier design only.

[Full source and evidence at 67d2ddd939f3fdecd86ba71df515e46d9d4d4093](https://github.com/nightwindtilldawn/agent-connector/tree/67d2ddd939f3fdecd86ba71df515e46d9d4d4093) include the following paths.

| Path in that revision | Purpose |
|---|---|
| `experiments/initiative-decisions` | Optional injected owner inbox and settings in a disposable Workbench |
| `experiments/initiative-qualification` | Offline evidence checks, schedules and synthetic paired workloads |
| `experiments/initiative-scheduler` | Isolation and recovery harness, observations and recovery traces |
| `experiments/initiative-timing` | Synthetic dispatch and timing rehearsal |
| `test/initiative-*`, `src/initiative-*`, `web/src/Initiative*` | Matching fixtures, seven test files, protocol, ledger and UI |

For historical reproduction, create a detached worktree at that revision. Use its locked dependencies and a disposable profile. Run the original offline tests there with Node 24 or later.

```powershell
git worktree add --detach .worktrees/initiative-history 67d2ddd939f3fdecd86ba71df515e46d9d4d4093
Set-Location .worktrees/initiative-history
npm.cmd ci
node --test "test/initiative-*.test.ts"
```

The retained reports and JSONL files in this directory are unchanged evidence. Instructions in the historical reports refer to that checkout. Keep the earlier engine away from current data. No live client, grant or provider qualification is needed to inspect the records or run the tests.
