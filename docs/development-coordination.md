# Development coordination

**Status: in development on `claude/devops-coordination`, off by default. Not merged, not deployed.** The decisions are in
[ADR 0010](adr/0010-development-coordination.md).

## Plan

Each milestone goes in this order: measure what happens without it, reproduce the failure, build, repeat the same measurement, keep the experiment and a regression test.

| # | Milestone | Code | Experiment |
|---|---|---|---|
| 1 | Conflict detection | `src/development/git.ts`, `branches.ts` | `experiments/development/overlap.ts` |
| 2 | Integration manager | `src/development/integration.ts` | `experiments/development/integration.ts` |
| 3 | CI monitoring | `src/development/ci.ts`, `ci-github.ts` | `experiments/development/ci.ts` |
| 4 | Deployment history | `src/development/deployments.ts` | `experiments/development/deployments.ts` |
| 5 | Rollback | `src/development/checkpoint.ts`, `rollback.ts` | `experiments/development/rollback.ts` |
| 6 | Page, agent tool, acceptance rehearsal | `web/src/Development*.tsx`, `src/development/tools.ts` | `test/development-rehearsal.test.ts` |

## Checklist

**Not started**, **in progress**, **built** (its tests pass here), **reviewed** (an independent reviewer approved it).

| Feature | Status |
|---|---|
| Conflict detection | in progress |
| Integration manager | not started |
| CI monitoring | not started |
| Deployment history | not started |
| Rollback | not started |
| Page and agent tool | not started |
| Acceptance rehearsal | not started |
