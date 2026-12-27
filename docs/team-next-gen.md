# Team, next generation: plan and checklist

**Status: in development on `claude/team-next-gen`, switched off. Nothing here is merged, deployed or qualified with a live provider.** This page is the working plan and the persistent checklist for fourteen features the owner asked for on 27 December 2026. It extends [Team](team.md), [ADR 0007](adr/0007-team-coordination-loop.md) and [ADR 0009](adr/0009-team-workstream-independence.md), and changes none of their rules for a run without an autonomy policy.

## The one idea

Agents provide intelligence. Agent Connector provides governance.

Every new authority is one of two things:

- **A bounded act the owner allowed beforehand.** The owner writes one **autonomy policy** for a run: a turn ceiling, a time window, which sessions may stand in for a worker, whether a reviewer may be appointed, who may take over leading. It is off until the owner writes it, ends by itself, and can be withdrawn at any moment.
- **An act the owner's own page already offers.** The engine's part reads the same view the owner is shown and takes the step the owner would take there, through the owner's own code path, so every check that path makes still holds. Each act is recorded with its reason and the policy revision it was allowed under.

Nothing here spends money, grants memory access, merges, deploys or opens a provider session the owner did not authorize. A turn allowance is a count of deliveries. Billing still decides every delivery by itself.

## What already existed, and is reused

| Need | Existing part |
|---|---|
| Runs, the turn limit, pauses, leaders | `src/team-runs.ts` |
| Plans, approval, tasks | `src/team-plans.ts` |
| Offers, reviews, completion by the rule, the owner's view of each task | `src/working-claims.ts`, `src/team-work.ts` |
| Wake-ups and their reasons registry | `src/team-wakes.ts` |
| Worker grants and native creation adapters | `src/team-workers.ts`, `src/native-start.ts` |
| Roles and designations | `src/working-roles.ts` |
| Guidelines | `src/working-guidelines.ts` |
| Turn records, restart recovery | `src/turn-records.ts` |
| Session index with each session's client | `src/engine.ts` |
| The rehearsal harness and test agents | `test/team/` |

## Plan

1. **M1 · Autonomy core** (features 1, 2, 3, 4, 6): migration 51, `src/team-autonomy.ts`, the leader's `team_run` tool, the owner's route, the engine's pass.
2. **M2 · Persistence** (features 7, 8, 9, 10): review history, background waits, default skills, headless sessions.
3. **M3 · Acceptance**: the unattended overnight rehearsal and the morning report.
4. **M4 · Experience** (features 11, 12, 13, 14): coordinator, adoption, conversational start, grouping on the page.
5. Checks, screenshots, hosted CI, independent review, draft pull request.

## Checklist

Status words: **not started**, **in progress**, **built** (code and tests exist and pass here), **verified** (also exercised in the overnight rehearsal or by an independent review). Nothing is marked beyond what was run.

| # | Feature | Status | Evidence | Limits |
|---|---|---|---|---|
| 1 | Leader-controlled turn increases within an owner ceiling, with reasons | built | `test/team/autonomy.test.ts`: raises inside step and ceiling finish a run that started with 6 turns; refusals past the step, past the ceiling, for a non-leader, after withdrawal | A leader not woken before the limit is reached can't raise it. Grok's lists don't declare `team_run`. No page for the policy yet |
| 2 | Overnight delegation window | in progress | The policy's own window (5 minutes to 24 hours) is built and tested with feature 1 | Worker-creation grants still end after 60 minutes |
| 3 | Automatic replacement of unavailable workers | built | `test/team/autonomy.test.ts`: a closed worker is replaced from the owner's list after the grace period and the run finishes; a live claim is never taken; nothing happens without a policy | Only sessions that already exist and that the owner listed |
| 4 | Automatic independent reviewer selection, cross-provider preferred | built | `test/team/autonomy.test.ts`: appointment where no reviewer is named, another provider's first; `require` appoints nobody when only the same provider is there; a gone reviewer is replaced and its findings stay | Only sessions the owner designated as reviewers |
| 5 | Claude Code native worker creation through provider adapters | not started | | |
| 6 | Leader failover | built | `test/team/autonomy.test.ts`: a closed leader's run goes to the standby with one run and one plan throughout | Not for a run of one workstream (scoped grant) |
| 7 | Reviewer continuity | not started | | |
| 8 | Background-task-aware recovery | not started | | |
| 9 | Default Team behavior skills | not started | | |
| 10 | Headless Codex exec sessions | not started | | |
| 11 | Workstream → Provider → Session grouping | not started | | |
| 12 | Project-level coordinator | not started | | |
| 13 | Adopt existing work into Team | not started | | |
| 14 | Conversational run initiation | not started | | |

## Independent review

| Round | Scope | Reviewer | Result |
|---|---|---|---|
| | | | |
