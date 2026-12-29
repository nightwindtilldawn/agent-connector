# The unattended check

**Status: in development on `claude/team-overnight-readiness`. Not merged, not deployed.**

One answer for the owner before leaving a run alone: would this run go on by itself until its policy ends, and if
not, what stops it first?

```
GET /api/v1/working-state/overnight?run=<run id>
```

The answer is `team-overnight/1` (`OvernightReadiness` in `src/api-types.ts`). It is a reading. It grants nothing,
changes nothing, starts nothing, wakes nobody and costs no turn. A check that finds nothing in the way allows nothing:
every act is still decided by the engine at the moment it is made, under the rules of
[Team autonomy](team-autonomy.md), and what is so now may not be so an hour later.

## What it says

- **`goesOn`**: `no` when something stops the run now, `unknown` when nothing does but something couldn't be told,
  `yes` otherwise.
- **`first`**: the first thing that stops the run: what stops it now, or else the first thing that comes by the clock.
- **`window`**: when the run's policy ends, and **`open`**: how many of its tasks aren't done.
- **`lines`**: every condition under which the run would stop and wait for the owner, in the order in which they
  would stop it. Each line has the condition in plain words (`says`), what the owner can do about it (`can`), the
  tasks it is about by their keys, a time where it comes by the clock, and a session where it is about one.

The order of the lines:

| `when`    | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| `now`     | It stops the run now. The run waits for the owner already.                     |
| `at`      | It comes at a known time, earliest first: the policy's end, a delegation's end. |
| `if`      | It would stop the run if something happened: a session gone, a review held.    |
| `unknown` | It couldn't be told. The line says what couldn't, and nothing is guessed.      |
| `holds`   | It was looked at and is in order. These are kept apart from the rest.          |

Nothing estimates how long the work takes. The check says what is open, what is left of the turn limit and of the
policy's steps, and when the policy ends.

## What it looks at

Every line comes from the part of the engine that decides the matter, read through that part's own reader. The
check holds no rule of its own.

| Part          | What is read                                                                                                                                                                                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`         | Whether the run has ended, is paused, or waits for a plan's approval, and whether everything is paused.                                                                                                                                                                                   |
| `turns`       | The owner's turn limit and what is left of it. Nobody but the owner raises it.                                                                                                                                                                                                            |
| `policy`      | Whether a policy stands, why not, when it ends, and how many steps it has left.                                                                                                                                                                                                           |
| `leading`     | Whether the leader's session is there, and who would take over today under the policy's succession: the same choice the engine makes when the leader is gone ([Team autonomy](team-autonomy.md), "When the leader is gone").                                                              |
| `tasks`       | Tasks that wait for the owner now, with the reasons the Team page and the report give.                                                                                                                                                                                                    |
| `workers`     | For each open task, whether another listed session could stand in for its worker, whether a gone worker's claim may be ended, and the run's [worker delegations](team-workers.md): when they end, what is left of them, and whether they are the present leader's.                         |
| `reviews`     | Whether another session could review, whether the leader manages [review rounds](team-review-rounds.md), which reviews are held, and whether an independent arbiter exists for each reviewed task.                                                                                        |
| `waits`       | The run's [background waits](team-recovery.md): which are overdue, and whether a wait on CI ends at its result or only at its time ([development coordination](development-coordination.md)).                                                                                             |
| `sessions`    | For each session with a part in the open work: whether it is there, whether it can be reached and has the tools, whether it waits at a prompt, and whether wake-ups for it are held.                                                                                                      |
| `coordination` | Whether the [coordinator](team-coordinator.md)'s authority covers the run's workstream and until when, and what the run's leader asked the coordinator that isn't answered.                                                                                                               |

Where a reader has no answer (a session of which nothing can be told, a client that didn't answer) the line is
`unknown` and says so.

## The same words as the morning report

A cause that the check names and the [morning report](team-report.md) names too has one text. Both take it from
the same functions in `src/team-report.ts`: a paused run, a used turn limit, a policy that no longer stands, and a
task that waits for the owner each read the same in the check before the night and in the report after it.

## Who reads it

Three places, and no other:

- **The owner's Team page**, for a run that hasn't ended: "Before you leave", between "Without asking" and the
  report. What stops the run now, what comes by the clock and what couldn't be told are always shown. What would
  stop it if it happened, and what was looked at, open on request. "Check again" reads it again.
- **The route above**, beside the run's other routes and under their rules: the desktop app and the owner's signed-in
  browser. A browser is told a session's identity only where the page it reads may show that session. A run that
  doesn't exist answers 404.
- **The run's leader**, in `team_run` `status` under `unattended`: only the lines the leader can do something about,
  without sessions' identities, and nothing of another workstream. A leader reads its own run only.

No agent is given the whole check, and nothing in it is an instruction.

## Limits

These are how the parts behave together when nobody is there. The check says each of them. None is changed by it.

- **Nothing gives an arbiter a turn.** A held review that the leader hands to an arbiter is ruled on when the
  arbiter next has a turn of its own ([review rounds](team-review-rounds.md), "Limits"). A leader can't write to an
  arbiter that has no part in a run. With an arbiter that has nothing else to do that night, the task waits until
  somebody gives the arbiter a turn. The check says so wherever an arbiter could be asked.
- **Nothing gives a coordinator a turn** either ([coordinator](team-coordinator.md), "Limits"). What a leader asks
  it is recorded and stops nothing. It is answered when the coordinator next has a turn.
- **A worker delegation is the leader's it was given to.** After another session took over as the leader, the new
  leader can take no worker under it, and an offer the earlier leader made that the worker hasn't taken ends. The
  owner gives the delegation again.
- **A worker taken under a delegation claims its task by itself.** Where the project has every claim wait for the
  owner (Ask), that claim waits for the owner too, and the check says so. Where the project lets sessions claim
  (Allow), a session the engine can't tell apart from others still asks. The check can't say that beforehand: how far
  a session is trusted is known only when it calls.
- **Who would take over is the choice of this moment.** Among sessions that know the work, the one that held a task
  most recently comes first ([Team autonomy](team-autonomy.md), "When the leader is gone"). As the work goes on, another
  session can come before the one the check named.
- The check reads a moment. It doesn't follow the run, and it isn't read again by itself.
- It doesn't know what the agents' own clients will do: a sign-in that ends in the night, or a provider's limit.

## Tests

- `test/team-overnight.test.ts`: each condition from readers that answer what the test says: listed with its cause,
  absent without it, the order, what couldn't be told, what a browser and a leader are told.
- `test/team/unattended.test.ts`: the same over a real engine: what stops a run as it stands, that reading changes
  no row of the ledger and costs no turn, the route's access rules, the same words as the report, and that a
  workstream's leader reads only its own run.
- `test/team/overnight.test.ts`, the third night: the check read before a night in which the engine restarts, a
  wait ends at its CI result, the leader takes a worker under a delegation and goes away, a session that knows the
  work takes over, a review is held and an arbiter rules, and a request waits for the coordinator. The night then
  brings what the check said and nothing it didn't.
- `test/team-overnight-view.test.ts`: how the Team page groups the lines.

## Where it is

`src/team-overnight.ts` (the check), `src/compose.ts` (its readers), `src/server.ts` (the route),
`src/team-autonomy-tools.ts` (the leader's part), `web/src/TeamOvernight.tsx` and `web/src/team-overnight-view.ts`
(the page).
