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
| 1 | Leader-controlled turn increases within an owner ceiling, with reasons | built | `test/team/autonomy.test.ts`: raises inside step and ceiling finish a run that started with 6 turns; refusals past the step, past the ceiling, for a non-leader, for an uncorroborated leader, after withdrawal; a repeated request raises nothing twice | A leader not woken before the limit is reached can't raise it. Grok's lists don't declare `team_run`. No page for the policy yet |
| 2 | Overnight delegation window | built | The policy's own window (5 minutes to 24 hours): `test/team/autonomy.test.ts`. A worker delegation longer than an hour is given only up to the policy's end and ends with it: `test/team-workers.test.ts` | A restart still ends every worker delegation, so creating new workers after a restart needs the owner. The page's duration field still stops at 60 minutes |
| 3 | Automatic replacement of unavailable workers | built | `test/team/autonomy.test.ts`: a closed worker is replaced from the owner's list after the grace period and the run finishes; a live claim is never taken unless the owner set `endGoneClaims`; nothing on "can't tell", and time that couldn't be told isn't counted; a worker that comes back during the lookup keeps its task; nothing while paused; no more than `actsMax`; nothing without a policy | Only sessions that already exist and that the owner listed. The grace count restarts with the engine |
| 4 | Automatic independent reviewer selection, cross-provider preferred | built | `test/team/autonomy.test.ts`: appointment where no reviewer is named, another provider's first; `require` appoints nobody when only the same provider is there; a gone reviewer is replaced and its findings stay | Only sessions the owner designated as reviewers, and never the run's leader. No test yet of a reviewer that returns with its verdict during the engine's lookup, of a client without the review tool, or of the per-reviewer grace count (the checks are in the code) |
| 5 | Claude Code native worker creation through provider adapters | built, not qualified live | `test/native-start.test.ts`: Claude Code's adapter declares the blank-worker contract and a delegated start opens it with a new session id, the reviewed model and folder, and refuses a changed installation, billing, lease or authorization before any terminal; a terminal somebody used first, another folder and an id the adapter didn't make are not a blank worker | Stand-ins only: no real Claude Code terminal was started by a leader. A native prompt in that terminal waits for the owner. The model Claude Code really runs isn't verified before its first turn. The assignment path's own call of the blank check has no test of its own |
| 6 | Leader failover | built | `test/team/autonomy.test.ts`: a closed leader's run goes to the standby with one run and one plan throughout, and the standby's role ends with the run; the standby's designation reaches its run's tasks only, and its own call to offer another task is refused; a leader that only has a review waiting keeps its run; a run whose leader the owner removed is left alone | Not for a run of one workstream (scoped grant). The engine-attributed end of an offer or review still open under a standby at the run's end is in storage and has no test |
| 7 | Reviewer continuity | built | `test/team/review-continuity.test.ts`: a second review shows the first round, its findings, the worker's answer and what changed; a correction that breaks what passed before is found in the next round though the worker's account shows nothing; a reviewer that takes another's place sees the earlier round with nobody named; a worker that takes a task over sees what was found. [team-review-continuity.md](team-review-continuity.md) | Read from the ledger, so it doesn't depend on Shared Memory: memory is only pointed to in the reviewer's skill. Nobody marks an earlier finding resolved. Two send-backs in a row still go to the owner, by Team's existing rule |
| 8 | Background-task-aware recovery | built | `test/team/recovery.test.ts`: a worker reports a wait on its tests, is asked for nothing and counted as no stall meanwhile, and is woken for the task when it is due; an engine restart in the middle asks once and starts nothing twice; independent work goes on beside a wait; the bounds and storage rules. [team-recovery.md](team-recovery.md) says which existing part recovers what | Agent Connector doesn't watch the tests or the CI check itself: the wait is the agent's estimate. Reviewers have no wait |
| 9 | Default Team behavior skills | built | `test/team-skills.test.ts`: leader, worker, reviewer and coordinator each cover planning, reporting, delegation, review and recovery; no provider, model or client is named; roles come from the live run and the project's setting; `team_skills` is offered only while Team is on; `get_guidelines` is unchanged. [team-skills.md](team-skills.md) | Advice only. A session reads it only if it calls `team_skills`. The coordinator's skill describes feature 12, which isn't built yet: to be reconciled when it is |
| 10 | Headless Codex exec sessions | built, no page yet | `test/headless-runs.test.ts`, hand-made Codex logs through the real engine and turn records: a run is known by its log's own client name and an ordinary session isn't one; active, completed (also after a resume) and interrupted (stopped, failed, or process gone with no end in the log) are told apart, and what can't be told is `unknown`; a run that could only read is a review, one that could ever write is not; each is shown in its folder's project and its session's workstream. One read-only look at this session's own running review confirmed that `codex exec` holds the thread lock the turn records already use as evidence. [team-headless-runs.md](team-headless-runs.md) | The Team page doesn't show them yet (the route is `GET /api/v1/working-state/headless`). Which task a review is about isn't recorded. Sessions read before the change have no access on record and are shown as runs. Not run against the real Codex home |
| 11 | Workstream → Provider → Session grouping | not started | | |
| 12 | Project-level coordinator | not started | | |
| 13 | Adopt existing work into Team | not started | | |
| 14 | Conversational run initiation | not started | | |

## Independent review

Reviews are read-only Codex CLI runs (`codex exec -s read-only`), one reviewer session kept through the rounds. They are static: the reviewer ran no tests.

| Round | Scope | Reviewer | Result |
|---|---|---|---|
| 1 | Autonomy core at `5dbb8549` (features 1, 3, 4, 6) | Codex CLI session `01a2b6e7` | **Changes requested.** Six blocking, five should-fix. Blocking: a standby kept project leadership after its run; a policy's time was checked at the start of a pass, not at the write; a claim could be ended for something that waited for its holder in another part; a leader the owner removed was failed over; the grace period measured how long a task waited, not how long the session was gone; a task the owner edited during the lookup could still be changed. All eleven were answered in `e08a40dd` |
| 2 | `5dbb8549..e08a40dd` (the answers, the delegation window, Claude Code workers, skills) | The same session | **Changes requested.** Of round 1's eleven: six closed, five partly. Twelve new findings, five blocking: a delegation cut short by the policy's end outlived the policy; time that couldn't be told counted toward the grace period; a session that came back during the lookups was still replaced; a standby had the whole project's leadership while its run went on; Claude Code's blank-worker contract wasn't checked on the way to an offer. Answered in the commit after: findings 1 to 10. Finding 11 (skills that describe features not built yet) waits for those features. Finding 12 (migration 51 edited in place) is declined: this branch was never pushed and no ledger outside a test has that version. Not yet reviewed again |
