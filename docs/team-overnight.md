# The unattended check

**Status: in development on `claude/overnight-execution` (PR #367). Not merged, not deployed.**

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
| `run`         | Whether the run has ended, is paused, or waits for a plan's approval, whether everything is paused, and whether agent messaging is on. |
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

### A session's tools

For each session that is there, the check reads what its client reported, by the engine's own two readings:

- **The run's leader**: what leading this run takes, as the engine asks before it hands a run on
  ([Team autonomy](team-autonomy.md), "Who can lead").
- **Every other session**: the one tool a wake-up asks it to call, `list_tasks`, as the engine asks before it sends
  a wake-up ([Team](team.md), "Wake-ups and agent messaging").

A known no stops the run now (`session-tools`): the client started and never connected, it is connected and listed
no tools, or the list it reported lacks the tool. Everything else is not known (`session-tools-unknown`), and the
answer is then `unknown`, never `yes`: nothing is reported of the session, or the list it reported is no longer the
current one. A client that is tied to its session only by its first call is in this state until it makes one. The
engine still sends such a session its wake-ups, as before. The check only says that nobody can tell whether the
client can answer them.

### A wake-up that may or may not have arrived

A wake-up whose delivery couldn't be confirmed is never sent again, and a session gets one wake-up at a time,
whichever run it is for. Until the session reads its tasks or the owner dismisses that wake-up, nothing more is sent
to the session.

- `wake-uncertain`: one of this run's wake-ups is in that state. It stops the run now where the task it was sent for
  is still open, where another wake-up of the run waits behind it, or where it was for the run's leader and work is
  open. Where the policy gives all of that to others once the session has been silent for half an hour
  ([A session that has stopped](team-autonomy.md#a-session-that-has-stopped)), and somebody is there today who could
  take each part, the line is `if`. Where none of these is so, it is `unknown`.
- `wake-earlier-uncertain`: a wake-up of this run waits behind one of an earlier run. The line names the session and
  says nothing else of the other run.

The owner dismisses such a wake-up on the Team page, under "Needs you". A wake-up that was sent and taken is no
line: it ends by itself, answered or not. Neither is one that is settled or was dismissed.

### A wake-up that isn't allowed

The engine has one word, `not-permitted`, for several things that keep a wake-up from being sent: the session lost its
access, is in another folder or in one that can't be read, refused the last one, or has used its task writes for this
minute. Some pass by themselves and the wake-up is tried again either way. Once it has waited ten minutes, as long as
the Team page waits before it asks the owner to look, the line (`wake-not-permitted`) stops the run now. Before that
it is no line: a run that goes well holds wake-ups so for a moment. While agent messaging is off every wake-up is held
so, and the check says only why, once (`messaging-off`).

### A gone worker's claim

Under a policy that doesn't allow ending a gone worker's claim, nobody is named for a task while its holder's claim
stands, whoever the policy lists ([Team autonomy](team-autonomy.md)). The check says this for each task by itself:

- `claim-kept-gone`, now: the session that holds the task isn't there. The task waits for the owner, or until the
  claim lapses.
- `claims-kept`, if it happens: the holder is there, and its task would wait if it went.
- `session-gone` is about the session's other tasks only: those it is named for and doesn't hold, and those it
  reviews. For these another session can be named, where the policy has one.

## The same words as the morning report

A cause that the check names and the [morning report](team-report.md) names too has one text. Both take it from
the same functions in `src/team-report.ts`: a paused run, a used turn limit, a policy that no longer stands, and a
task that waits for the owner each read the same in the check before the night and in the report after it.

The report also lists every other line of the check that stops a run now, as the check says it
([`stops`](team-report.md#what-it-holds)). It reads the check at the moment it is put together.

## Who reads it

Three places, and no other:

- **The owner's Team page**, for a run that hasn't ended: "Before you leave", between "Without asking" and the
  report. What stops the run now, what comes by the clock and what couldn't be told are always shown. What would
  stop it if it happened, and what was looked at, open on request. While the section is closed, the
  title says how it stands and a line under it when that was read ("Read at 21:04."). It is read again when something the
  check goes by changes on the page (the run's state, its policy, its leader, a session that opened or closed, a
  task, a wake-up, a prompt), every 30 seconds while the section is open and the run goes on, and with "Check
  again". Time alone changes some lines, such as a wait that becomes overdue: a closed section may be behind on those,
  and its time says by how much. Where a read fails, it is tried again every 5 seconds, the title says "Couldn't be
  read", and one notice says why, with "Try again" in it, also while the section is closed. What was read before
  stays, said as what was read at its time: no line of it says "Now" or has the colour of a state.
- **The route above**, beside the run's other routes and under their rules: the desktop app and the owner's signed-in
  browser. A browser is told a session's identity only where the page it reads may show that session. A run that
  doesn't exist answers 404.
- **The run's leader**, in `team_run` `status` under `unattended`: only the lines the leader can do something about,
  without sessions' identities, and nothing of another workstream. A leader reads its own run only.

No agent is given the whole check, and nothing in it is an instruction.

## Limits

These are how the parts behave together when nobody is there. The check says each of them. None is changed by it.

- **An arbiter gets a turn only where the run's policy pays for it** ([Team autonomy](team-autonomy.md), "Waking an
  arbiter"). Without that, a held review that the leader hands to an arbiter is ruled on when the arbiter next has a
  turn of its own, and a leader can't write to one that has no part in a run. With an arbiter that has nothing else to
  do that night, the task waits until somebody gives the arbiter a turn. Wherever an arbiter could be asked, the check
  says which of these holds (`arbiter-own-turn`), that the allowed wake-ups are used (`arbiter-wakes-used`), or that
  the run would wake it (`arbiter-woken`).
- **A coordinator gets a turn only where a run's policy pays for it** too ([Team autonomy](team-autonomy.md#waking-the-coordinator)).
  Without that, what a leader asks it is recorded and stops nothing, and is answered when the coordinator next has a
  turn of its own.
- **A worker delegation is the leader's it was given to**, unless the owner let it go on in the delegation itself
  ([Delegated workers](team-workers.md#when-the-leader-changes)). Then the session the run's policy names as the next
  leader goes on with it (`delegation-goes-on`). Without that the new leader can take no worker under it
  (`delegation-leaders`) and the owner gives one again. Either way an offer the earlier leader made that the worker
  hasn't taken ends.
- **A worker taken under a delegation claims its task by itself.** Where the project has every claim wait for the
  owner (Ask), that claim waits for the owner too, and the check says so. Where the project lets sessions claim
  (Allow), a session the engine can't tell apart from others still asks. The check can't say that beforehand: how far
  a session is trusted is known only when it calls.
- **Who would take over is the choice of this moment.** Among sessions that know the work, the one that held a task
  most recently comes first ([Team autonomy](team-autonomy.md), "When the leader is gone"). As the work goes on, another
  session can come before the one the check named.
- **A session in several runs.** The check reads the wake-ups of its own run, and an earlier run's only where a
  wake-up of its own run waits behind it. Where something of this run waits for a session and no wake-up of this run
  stands for it yet, the check doesn't look at what holds that session's wake-ups in other runs.
- The check reads a moment, and says which. The route follows nothing: only the page reads it again by itself.
- It doesn't know what the agents' own clients will do, such as a sign-in that ends in the night. Of a usage limit it
  says what the account last showed, from 80% on. A limit that shows nothing beforehand is no line until it stops a turn.

## Tests

- `test/team-overnight.test.ts`: each condition from readers that answer what the test says: listed with its cause,
  absent without it, the order, what couldn't be told, what a browser and a leader are told.
- `test/team/unattended.test.ts`: the same over a real engine: what stops a run as it stands, that reading changes
  no row of the ledger and costs no turn, the route's access rules, the same words as the report, and that a
  workstream's leader reads only its own run. Also a wake-up that may or may not have arrived, until the owner
  dismisses it; a leader whose client stops reporting its tools; and a gone worker that holds one task and is named
  for two more.
- `test/team/overnight.test.ts`, the third night: the check read before a night in which the engine restarts, a
  wait ends at its CI result, the leader takes a worker under a delegation and goes away, a session that knows the
  work takes over, a review is held and an arbiter rules, and a request waits for the coordinator. The night then
  brings what the check said and nothing it didn't. The same night once more with an arbiter that has nothing else to
  do: the run wakes it once, as its policy allows. And once with a leader that goes away before it took the worker: the
  delegation goes on with the next leader, as the owner ticked.
- `test/team-overnight-view.test.ts`: how the Team page groups the lines, what it says after a read that failed, and
  what makes it read the check again.

## Where it is

`src/team-overnight.ts` (the check), `src/compose.ts` (its readers), `src/server.ts` (the route),
`src/team-autonomy-tools.ts` (the leader's part), `web/src/TeamOvernight.tsx` and `web/src/team-overnight-view.ts`
(the page).
