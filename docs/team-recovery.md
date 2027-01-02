# Team recovery and background waits

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.**

A team run keeps going when something is interrupted. Most of that was already there. This page says which part
does what, and describes the one new part: a holder can say it is waiting on something that finishes by itself.

## What recovers what

| What happens | What handles it | New here |
| --- | --- | --- |
| A worker started tests, a build or a CI check and ended its turn | Background wait, below | Yes |
| A turn was interrupted, or ended with nothing reported | The owed-work rule asks again, then lists a stall for the leader ([team.md](team.md)) | No |
| An agent stops answering | The stall is listed and the leader is told. With a policy, a session that is gone is replaced ([team-autonomy.md](team-autonomy.md)) | The replacement |
| A reviewer is unavailable | With a policy, another designated reviewer is named after the grace period | Yes |
| The leader is gone | With a policy that lists a standby, the run goes to it | Yes |
| The engine restarts | Wake-ups, stalls, waits and the run's state are in the ledger and are read again at start | The waits |
| A delivery's outcome is unknown | The wake-up is held as ambiguous and never sent twice ([team.md](team.md)) | No |

Work that doesn't depend on what is interrupted goes on. A task waits only for its own dependencies, its own
holder and its own reviewer.

## Background waits

A worker that started something long has nothing to do until it finishes. Without a word from it, ending its turn
looks like a stall. So it says so:

```json
{ "claim": "…", "progress": "in_progress", "note": "Started the tests.",
  "waitingOn": { "kind": "tests", "minutes": 20, "note": "The task's test run." } }
```

`report_progress` takes `waitingOn` only for a task of a team run. `kind` is `tests`, `build`, `ci` or `other`.
`minutes` is 1 to 240.

While the wait lasts:

- The task shows `waits: "background"` with the kind, the note and the time it is due.
- Nothing asks the holder for the task, no stall is counted, and the leader is told of none.
- The holder's own `list_tasks` shows the wait on its claim, with `due: false`.

When the time has come the holder is woken for the task, as for any work it owes. It checks the result and reports.
If it ends that turn without a report, the ordinary rule applies from then on: it is asked again and then listed as
stalled.

Any other report ends the wait. A new `waitingOn` replaces it. The wait also ends with its claim, in the same
statement.

Agent Connector doesn't run or watch the tests, the build or the CI check. The agent started them with its own
tools and reads the result itself. The wait is only a promise to come back, with a time.

### Bounds

- One open wait per claim, at most 240 minutes each, and at most 12 per claim. After that the holder reports
  progress or a blocker like anyone else.
- Not with a completion proposal and not with `blocked`: those already say what the task waits for. And not while
  the claim is still blocked from an earlier report, or while its proposal waits for a review: when the wait ended,
  nothing would be the holder's to do.
- Only the holder's own `list_tasks` read that shows the wait as due counts as having been told of it. Reading the
  task while the tests still run settles nothing.
- A holder that started its tests and closed its session isn't replaced while they run. With a policy, the grace
  time for a session that is gone counts from when the wait is due.
- A wait pauses nothing but the question to its holder. The claim's own lapse time, the run's turn limit and its
  pause all work as before.
- A wait costs no turn while it lasts. The wake-up when it is due is one delivery, counted like any other.

### After a restart

Waits are rows in the ledger (`team_waits`). An engine that was down when a wait came due asks for the task once
after it starts. Nothing is started a second time.

## Limits

- A wait is the holder's estimate. A check that finishes early is noticed only when the wait is due, unless the
  holder's own client wakes it sooner.
- Reviewers have no wait of their own. A review is short, and a reviewer that needs longer is covered by the
  replacement rule.
- A session that is closed when its wait comes due is handled as any closed session: the wake-up is held, and with
  a policy the session is replaced after the grace period.

## Where it is

- [src/team-waits.ts](../src/team-waits.ts): the table and its rules.
- [src/team-owes.ts](../src/team-owes.ts): a wait that isn't due is a reason not to ask, in the one rule everything
  reads.
- [src/working-claims.ts](../src/working-claims.ts): `report_progress` takes and ends a wait.
- [test/team/recovery.test.ts](../test/team/recovery.test.ts): a wait, a restart in the middle of one, independent
  work going on beside one, and the bounds.
