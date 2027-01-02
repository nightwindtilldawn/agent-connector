# Team recovery and background waits

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.**

**A wait on a CI check that ends at the result, and the hold on further offers during a local wait, are in development
on `claude/team-background-ci` (Decision 6 of [ADR 0011](adr/0011-team-autonomy-decisions.md)). Not merged, not
deployed, and not yet run with real agents or a real CI service.**

A team run keeps going when something is interrupted. Most of that was already there. This page says which part
does what, and describes the one new part: a holder can say it is waiting on something that finishes by itself.

## What recovers what

| What happens | What handles it | New here |
| --- | --- | --- |
| A worker started tests, a build or a CI check and ended its turn | Background wait, below | Yes |
| The CI check a worker waits on ends before the time it gave | Development coordination's monitor has the result, and the wait is due at once ([below](#a-wait-on-a-ci-check)) | Yes |
| A check fails | Development coordination tells the branch's session, and the leaders after repeated failures ([development-coordination.md](development-coordination.md)) | No |
| Nothing can see whether the thing finished | The time the holder gave is the check-in: it is asked, and nothing is concluded ([below](#when-the-result-cant-be-seen)) | No |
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

Agent Connector doesn't run the tests, the build or the CI check, and it doesn't watch a test run or a build. The
agent started them with its own tools and reads the result itself. The wait is a promise to come back, with a time.
A CI check is the one thing it can see end, where the owner has development coordination follow the project's checks.

### A wait on a CI check

[Development coordination](development-coordination.md) already reads the checks of each branch's commit. A wait of
kind `ci` uses what it found, and adds no monitor of its own.

The worker commits, registers its branch for the task with the `development` tool (`register`, with `task`), then
reports the wait. The engine writes down what the wait is on: that branch, at the exact commit it was registered at
(`team_waits.branch` and `head`, which never change). The answer to the report names both as `follows`. From then on
the wait is due at whichever comes first:

- the time the holder gave, as for any wait, or
- the moment the monitor has a new, ended result **that the CI service says is of that branch at that commit**: no
  check of it still runs, and none failed that is the branch's to correct.

Then the holder is woken for the task through the ordinary wake-up pass: once, with every hold a wake-up has, and for
one turn of the run. Its `list_tasks` shows the wait as `due`, with what was found:

```json
"waitingOn": { "kind": "ci", "note": "…", "until": "…", "due": true,
  "follows": { "branch": "work-a", "commit": "…" },
  "checks": { "branch": "work-a", "commit": "…", "state": "passed", "passed": 3, "failed": 0, "excused": 0, "at": "…" } }
```

`state` is `passed`, `failed`, or `no-result` when every check was cancelled or skipped. A failure that was found not
to be the branch's own (it fails on the target too, or it is the runner's) is counted in `excused`, and is still shown
as failed.

What counts, and what doesn't:

- Only the one branch that the holder's own session registered for this very task, with a commit of its own. Another
  session's branch, a branch registered for another task and a branch nobody registered say nothing to this wait.
- **With two branches registered for the task, which one is meant can't be told, so the wait follows neither.** That
  holds at the report and at every later read: a second branch registered afterwards stops the wait from being told
  anything more.
- **Only runs their service says were for that branch.** Two branches can be at one commit, and a run for one says
  nothing of the other: workflows differ by branch. So a run counts only where its service names this repository's
  branch for it (GitHub's `head_branch`, of this repository and not of a fork). A run for another branch at the same
  commit neither ends the wait nor holds it up, and isn't counted in what the holder is shown. Development
  coordination's own summary of a commit is every run of the commit, as before: only the wait asks more.
- **If a run of the commit is on record without the branch it was for, nothing is said of the branch.** That is a run
  whose service didn't say, a fork's, or one recorded before ledger version 60. It may be this branch's or another's, so
  the wait is the time its holder gave.
- **The owner's own checks never end a wait.** What an integration ran locally is of a commit and of no branch, and it
  isn't what the holder started. It is left out, whether it passed or failed.
- **Only the commit the wait began on.** Once the branch has moved, the earlier commit's checks say nothing, and the
  new commit's checks aren't what the wait said it is on. After another commit the worker registers the branch again
  and reports the wait again. A commit made after the last registration isn't known when the wait begins.
- **Only a result that is new to the wait by the CI service's own word.** The time a run was read is not the time it
  ended: a check that had passed before the wait began, and is first read afterwards, doesn't count. Both must be
  later than the wait's beginning: when the service says the last check ended, and when the engine read it. An earlier
  attempt's result doesn't count either, and where the service gives no end time nothing counts.
- While one check of the commit still runs, or runs again, nothing is known yet. Each run counts by itself, by its own
  last attempt. Where the same check was started twice for the branch and commit, as for a push and for its pull
  request, both must end, and `checks` counts both. The one that began later doesn't stand for the other. A workflow
  run that hasn't ended counts as running also while none of its jobs is open: it may wait for its turn, and GitHub
  lists a job that needs others only once those are over.
- Whatever can't be told this exactly (no `follows`, two branches, a moved branch, a run of unknown branch, an old
  result) leaves the wait at the time its holder gave. It is never reported as a result.
- **A failed check that is the branch's to correct doesn't end the wait.** Development coordination tells the
  branch's session of it in the same pass, once for each commit, and the leaders after the corrections the owner
  allows. A second wake-up from Team for the same failure would be a second turn for one result. The holder's
  `list_tasks` still shows the failure in `checks`, and the time it gave still comes. **Where it tells the session
  nothing more of it, the wait ends** (`checks.untold`): the same commit was run again and failed again, or the
  corrections the owner allows are used up. Otherwise nobody would tell the holder until the time it gave.
- The result is evidence about a commit. It completes nothing, approves nothing and grants nothing. The task is
  completed as always: by a proposal, a review and the owner or the project's rule.

The owner allows this with switches that are there already: Team on with an approved run, and for the project
development coordination on **Coordinate** with **Wake sessions for this**, and a CI service that is read (**Follow
GitHub Actions**). The two are asked at different moments:

| Switch | When the wait begins | Each time the wait is looked at |
| --- | --- | --- |
| **Coordinate** with **Wake sessions for this** | Asked. Off: the wait records no branch and commit (no `follows`), and stays the time its holder gave even if the owner turns it on later. The holder can report the wait again | Asked. Off: nothing is told, whatever is on record |
| **Follow GitHub Actions** | Not asked. The wait records its branch and commit either way | Asked. Off: nothing is told. What GitHub said earlier stays in the ledger and ends no wait, and GitHub isn't asked again. On again: a result that ended and was read after the wait began counts |

So a wait that began with **Follow GitHub Actions** off is told a result once the owner turns it on and a new result
is read. A wait that began with waking off is not. With either off, a wait on CI is the time its holder gave, as it
was before.

#### A holder that says in words that it waits

A session keeps the description of a tool as it was when the session began. One that is older than its project's Team
never reads there that it can report `waitingOn`. So the answer to a report that names no wait says how, as
`ifYouWait`, until the holder has reported one on that claim. Seen with real sessions: a worker started a run of 20
minutes, said so in a note, was asked again every minute, and its task was listed as stalled.

Some agents don't report `waitingOn`. They write in a note that they wait for the checks, and end the turn. Such a
session was asked again every minute, until its task was listed as stalled, and then nobody told it of the result. Two
things prevent that, for the one branch the holder registered for the task, while a check of its commit still runs:

- **The report's answer says how to wait.** It carries `checksRunning` with the branch, the commit, how many checks
  run and the `waitingOn` to report. That costs no turn.
- **The engine notes the wait itself** once a turn had nothing to show: the holder was asked for the task, moved
  nothing and changed no file. It is a wait like any other (`ci`, 60 minutes), and its note begins with "Noted by Agent
  Connector". The holder is woken when the checks end. A turn that changed a file begins no such wait, and the holder
  is asked a minute after it as before.

#### When no result is shown

A holder that is asked at its time and sees no `checks` is told why, in one fixed word, so that it can tell checks
that still run from checks nobody reads:

```json
"waitingOn": { "kind": "ci", "note": "…", "until": "…", "due": true,
  "follows": { "branch": "work-a", "commit": "…" }, "checksUnknown": "source-off" }
```

| `checksUnknown` | What it says |
| --- | --- |
| `running` | A check of the branch at that commit hasn't ended. The only one that says something still goes |
| `no-checks` | Nothing is on record that was run for the branch at that commit |
| `source-off` | No CI service is read in the project now. What was read earlier isn't looked at again |
| `unattributed` | A run of the commit doesn't say which branch it was for |
| `not-new` | What is on record ended, or was read, before the wait began, or gives no end time |
| `branch-changed` | The branch moved, or isn't the one branch registered for the task any more |
| `target-changed` | Another target was chosen and the branches haven't been looked at since |
| `waking-off` | The owner doesn't let findings start a session's turn in the project now |
| `not-followed` | The wait recorded no branch and commit when it began |

With any word but `running` the holder looks at its checks itself. The word comes from the same read of the ledger
that decides whether the holder is asked: no CI service is asked for it, and no wake-up is sent because of it. It is
shown whenever a wait on CI has no `checks`, before its time too.

The first time a wait is found due by a result, that is put on record (`team-wait-result` in the audit log: the claim,
the commit and what its checks came to). The wake-up is recorded like any other. It goes at the result: the cause that
waited for the time the holder gave takes the earlier time, and a wait of one minute whose checks pass at once is told
then, not when the minute is over. Nothing else is told sooner by that: a cause that a turn of the session's own raised
again keeps its minute.

### When the result can't be seen

Tests and builds run on the agent's own computer, and many checks are followed by nobody. For those the time the
holder gave is an estimated check-in:

- When it comes, the holder is asked to look. That is a question. It says nothing of how the thing came out.
- Elapsed time never counts as a failure. If the holder doesn't answer it is asked once more and then listed as
  stalled: that says the session didn't answer, not that its job failed.
- The engine starts no job, so it never starts one twice. A holder whose job still runs reports the wait again.
  The skills for workers and leaders say the same ([team-skills.md](team-skills.md)).

### Other work during a wait

A worker that waits can do other work that doesn't depend on its task: the plan's dependencies and the limit on
claims for one session decide what it may be offered, as before. One thing is added, because the engine can't see
what a job in a session's folder touches:

- While a session waits on `tests`, a `build` or `other`, the engine offers it no further task of the plan. The task
  shows `waits: "room"` and is offered when the wait is due or has ended.
- A wait on `ci` runs elsewhere and holds nothing back.
- An offer the session already has, the owner's own offers and a leader's assignments aren't held: those are
  someone's decision. A session that accepts one during its own test run decides that itself.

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
- A wait pauses the question to its holder and, for a wait in the session's own folder, further offers of the plan
  to that session. It pauses nothing else. The claim's own lapse time, the run's turn limit and its pause all work as
  before.
- A wait costs no turn while it lasts. The wake-up when it is due is one delivery, counted like any other. In a
  paused run, or one with no turn left, it isn't sent, and the wake-up shows why it waits.

### After a restart

Waits are rows in the ledger (`team_waits`). An engine that was down when a wait came due asks for the task once
after it starts. Nothing is started a second time. The checks' results are rows too (`development_runs`): a result
that came while the engine was down is read at its next pass and told once, however often it is read again.

A turn that was going on when the engine stopped is compared and measured to its end by the next one, so the task it
worked on completes as it would have ([docs/team.md](team.md), "A turn over a restart").

## Limits

- A wait on tests, a build or anything else is the holder's estimate. One that finishes early is noticed only when
  the wait is due, unless the holder's own client wakes it sooner.
- A CI result ends a wait only for the one branch registered with its task, at the commit the wait began on, and only
  one that ended and was read after the wait began. A check that had already ended when the wait was reported doesn't
  end it: the holder reads that itself. A worker that commits again without registering and reporting again is asked at
  the time it gave.
- Only GitHub Actions names the branch a run was for. Another source of checks that doesn't say leaves every wait at
  its time. Runs that were on record before ledger version 60 name none either, so a wait on a commit that has one of
  those is its time.
- Where another branch at the same commit ran the same check later, development coordination's summary of the commit
  goes by that later run. If this branch's own run failed, development coordination may then tell nobody of it. The
  wait isn't ended early by a failure either way: the holder is asked at its time and sees the failure in `checks`.
  The same holds for two runs of one check for this branch: where the one that began earlier fails and the later one
  passes, the wait shows the failure and, unless development coordination excused it, lasts until its time.
- What the wait is on is two columns that ledger version 59 adds to `team_waits`, and the branch a run was for is one
  column that version 60 adds to `development_runs`. A ledger restored to an earlier version keeps its waits and its
  runs and loses those values: such a wait is the time its holder gave.
- Whether a check went from running to ended while the wait lasted isn't kept by the monitor, which holds each run's
  latest state. So the rule is the stricter one above, by the service's own end time.
- The monitor reads the checks about once a minute, and less often while a source fails. A result is noticed at the
  next reading.
- For a failed check the holder hears from development coordination, whose notice doesn't pass the Team wake-up
  pass's holds (it does count against the run's turns and its pause). A failure it tells nobody of again (the same
  commit failing once more, or one that was escalated to the leaders) leaves the wait at the time the holder gave.
- The engine reruns nothing for a wait. The only rerun there is belongs to development coordination, as often as the
  owner set there.
- A failed check doesn't hold a completion. Only a failed verification in the worker's own report does
  ([team.md](team.md)).
- Reviewers have no wait of their own. A review is short, and a reviewer that needs longer is covered by the
  replacement rule.
- A session that is closed when its wait comes due is handled as any closed session: the wake-up is held, and with
  a policy the session is replaced after the grace period.

## Where it is

- [src/team-waits.ts](../src/team-waits.ts): the table and its rules, what a wait on CI is on (`followed`), when a wait
  is due (`dueBy`), and what a wait on CI is told or why it is told nothing (`lookedAt`).
- [src/team-owes.ts](../src/team-owes.ts): a wait that isn't due is a reason not to ask, in the one rule everything
  reads.
- [src/team-wakes.ts](../src/team-wakes.ts): `arise` with `sooner`, by which a waiting cause takes an earlier time.
- [src/working-claims.ts](../src/working-claims.ts): `report_progress` takes and ends a wait, and `list_tasks` shows
  it.
- [src/team-work.ts](../src/team-work.ts): `place` offers nothing further to a session that waits in its own folder.
- [src/development/ci.ts](../src/development/ci.ts): `found`, the one read Team has of the monitor: the runs of one
  commit that were for one branch. [src/development/ci-github.ts](../src/development/ci-github.ts) keeps the branch
  GitHub names for a run.
- [test/team/recovery.test.ts](../test/team/recovery.test.ts): a wait, a restart in the middle of one, independent
  work going on beside one, and the bounds.
- [test/team-wait-checks.test.ts](../test/team-wait-checks.test.ts): which results count for a wait, on development
  coordination's own parts.
- [test/team/background.test.ts](../test/team/background.test.ts): a wait on CI rehearsed with test agents and a
  simulated GitHub: a pass, a one-minute wait, a failure and its correction, a task that changed hands, a restart, a
  paused run, a run out of turns, waking turned off, another branch's run of the same commit, the CI service turned
  off during a wait, and the hold on further offers.
