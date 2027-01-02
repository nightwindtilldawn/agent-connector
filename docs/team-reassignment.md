# Proactive reassignment: a leader hands a task to another session

**Status: built on `claude/overnight-execution` (PR #367), and off. Not merged, not deployed. No owner can turn it on:
an engine that Agent Connector starts refuses it, whatever a run's policy or a ledger says. Run with test agents on
disposable data only: no real agent has used it.**

This is the later part of decision 5 of the owner's Team autonomy decisions
([ADR 0011](adr/0011-team-autonomy-decisions.md), "Proactive reassignment"). The part that is in use is described in
[Team autonomy](team-autonomy.md): the engine names another worker from the owner's list when the named one is
**gone**. This page is about the other case: the worker is **there**, and the run's leader decides that the task
should go to somebody else.

## It is off

The owner decided that this stays off until all of the following exist and an independent reviewer has reviewed the
tested revision:

1. repeatable offline fault injection at each step of a handoff: reconnection before, during and after takeover,
   restart, leader failover, withdrawn permission, pause, exhausted quota, an expired deadline;
2. randomized event sequences with reproducible failure traces, and a regression test for each failure found;
3. real file writes in isolated workspaces, so a passing claim check cannot hide overlapping edits;
4. an evaluation of the decision itself against keeping the original worker, including cases where the right answer
   is to leave the task alone: unnecessary switches, lost work, completion time, turns used.

All four were built with the behaviour, and are described below. **None of it has been independently reviewed yet.**
Until it has, and until the owner then says so, the behaviour is not available.

### How it is kept off

There is one switch, and it is not a setting. `composeEngine` in `src/compose.ts` takes an argument
`qualified.proactiveReassignment`. `src/main.ts`, which starts the engine the owner uses, does not pass it. Only the
rehearsal harness in `test/team/harness.ts` does. Nothing reads it from a file, an environment variable, a setting or
the ledger. `test/team-handoffs.test.ts` holds all of that against the source.

Without the argument:

- the owner's policy can't say the term. A policy with `reassignments` above 0 is refused with `not-qualified`, on
  every route that writes a policy;
- the act is refused with `not-qualified` before it reads anything, also where a ledger row says the term (a ledger
  that was written by an engine that carried it, or by hand);
- the leader's tool `team_run` is shown to a client exactly as before: no `reassign` action, no `handoffs` action, no
  `from`, `to` or `claim` fields;
- the leader's status says nothing about handoffs;
- the Team page offers no such term. Nothing in `web/src` names it.

Turning it on later is a change to the source, with its own review: pass the argument in `src/main.ts`, and add the
term to the page's policy form.

## What a handoff is

The run's leader asks, through `team_run`:

| Field | What it is |
| --- | --- |
| `action` | `reassign` |
| `run`, `designation` | The run, and the designation the caller leads it by |
| `task` | A task of that run |
| `from` | The session the task names, as the leader read it |
| `claim` | The claim that session holds the task by. Left out where it holds none |
| `to` | The session it should go to |
| `reason` | The leader's own words, up to 400 characters. Shown to the owner and to the successor as information |
| `request` | The leader's own id for this act, up to 100 characters. The same id again answers what was recorded and does nothing twice |

`action: "handoffs"` lists what the policy that stands allows now, and every handoff of the run with where it stands.

The owner allows it in the run's [autonomy policy](team-autonomy.md), in one more term:

| Field | What it allows | Bounds |
| --- | --- | --- |
| `reassignments` | `0`: off. Otherwise how many handoffs the run's leader may make under this revision of the policy | 0 to 12. Off when left out |

The successor must be in the policy's `workers` list: the same list the engine itself replaces a gone worker from.
A handoff counts against the revision it was made under. A new revision from the owner is a new allowance.

### One write

The engine does a handoff as one write to the ledger. In it:

1. the former worker's claim ends, as `revoked` with the reason `reassigned`;
2. the task names the successor, through the same path the owner's own "name another worker" uses, so the same
   checks hold;
3. the engine's one offer of the task to the successor is made;
4. the handoff is recorded: who asked, under which revision, from whom, the claim it ended, to whom, why, and when.

Either all of it is there or none of it. So there is one accountable session at every moment: the former worker up to
the write, the successor from it on. Until the successor takes its offer, the handoff is shown as `pending`, with what
it waits for. It is `taken` once the successor has claimed the task, and `over` when the task has gone elsewhere or is
no longer open. These three are read from the task and its claims each time: nothing stores a second state.

A handoff is never changed and never removed. Storage holds that itself, and also that a handoff is only ever recorded
under a revision that stands at that moment and says the term (migration 63, `src/team-handoffs-schema.ts`).

The successor is woken at once, as for any offer. The former worker is not woken.

### When it is refused

Everything is checked again inside the write, from the ledger as it stands then. A refusal changes nothing and is
answered with a code:

| Code | Why |
| --- | --- |
| `not-qualified` | This engine does not carry the behaviour. Every engine an owner starts |
| `not-leading` | The caller doesn't lead that run under that designation, or the run is over |
| `request-reused` | The request id was used for a different handoff in this run |
| `not-allowed` | No policy stands that says the term: none written, withdrawn, its time passed, the run or everything paused, or its steps used up |
| `reassignments-used` | Every handoff the revision allows was made |
| `turn-limit` | The run has used its turn limit. A successor that could never be woken is given nothing |
| `unknown` | Not a task of this run. Another run's or another workstream's task gets the same answer |
| `stale` | The task isn't as the leader read it: who it names, who holds it, its revision, or it is no longer open |
| `needs-owner` | The task waits for the owner's decision on something that was found. A handoff clears no such mark |
| `held` | The task is held after review rounds without progress, or is before an arbiter. Those steps come first |
| `wait-open` | The holder reported that it waits on something it started, and hasn't reported since. That may still write |
| `proposal-waiting` | The holder delivered the work, and it waits for its verdict or has an approving one |
| `worker-busy` | The holder is in a turn, or a wake-up may be on its way to it |
| `not-eligible` | The successor can't take it. `lacks` says why: `self` (the former worker or the leader itself), `not-listed`, `reviews-it` (the task's reviewer), `had-part` (it reviewed or arbitrated this task), `was-removed` (the task was taken from it before), `not-there` |
| `worker-unread` | The holder's log can't be read to its end right now, so whether it is at work can't be told |

### What a handoff leaves as it was

- **Turn counts and bounds.** The act is no turn. It moves no turn limit, no count and no time of the policy. The
  successor's wake-up counts as any wake-up does.
- **Other runs and workstreams.** A leader moves only tasks of the run it leads. A session that works in another run
  is refused by the same check the owner's own naming has. Nothing in another run changes: the rehearsal compares its
  rows before and after.
- **The reviewer.** The task's reviewer, and anybody who reviewed or arbitrated the task, is never its successor. A
  session that held the task never reviews it: that was so before, and the rehearsals check it after each handoff.
- **A decision that is somebody else's.** A task marked for the owner, held for its leader, or before an arbiter is
  not moved.

## What the successor reads

`list_tasks` shows the session that holds or is offered the task a `handoff` object with it, and the answer carries
a `handoffNote` that says how to read it. Nobody else is shown it. It is computed when it is read, from records that
exist anyway:

- `reason`: the leader's words;
- `changes`: what the former worker's turns were measured to change while it held the task, turn by turn, with the
  files;
- `changedSince`: the same for its turns that ended **after** the handoff. Normally empty;
- `notes`: its notes on the claim;
- `proposals`: what it proposed, with the evidence and the report, and what became of each;
- `checks`: what it said it had started that finishes by itself, and how each wait ended;
- `openFindings`: the blocking findings of the last change request on its work.

All of it is data. The note says so, and that the files as they are now come first.

## The former worker

Its claim is over. Any call it makes on that claim afterwards is refused as for any ended claim, so it can't report
progress, deliver or complete the task. A session that looks before it writes sees that the task is no longer its
own.

**The engine cannot stop a process from writing a file.** A session that goes on writing without asking is not
prevented. Two things are done about that:

- the handoff is refused while the worker may still write as far as anything can tell (`wait-open`, `worker-busy`,
  `worker-unread`, `proposal-waiting`);
- when the task is to be completed, the engine looks at what the former worker's turns were measured to change after
  the handoff. If that touches a file the task's holders changed, the task is not completed by the rule: it waits for
  the owner, with the former worker's name and the files, as "changes in a shared folder" (`unassessed`). It also
  waits while a turn of the former worker is open or not measured yet.

What stays open is in "What remains" below.

## Going back to a checkpoint

The owner can put an earlier ledger back ([ADR 0010](adr/0010-development-coordination.md)). Where that one is from before a
handoff:

- The handoff's record stays, as every act under a policy does. It still counts against what the owner allowed, and
  the same request sent again is answered by it and hands nothing over a second time.
- The policy is over. A new handoff is refused until the owner allows it again.
- The former worker's claim, active in the checkpoint, ended since. It stays ended.
- The task waits for the owner as an edited one ("task edited"), and nobody is offered it before the owner approves
  it as it stands.
- No file is touched. What the successor or the former worker wrote is still there.

What does not come back is what the turns after the checkpoint were measured to change: those records belong to the
session logs, which go back with the ledger. So a late write of the former worker that the engine had seen is not held
against the completion any more. The owner's approval of the task after a restoration is where the files have to be
looked at.

## What the owner sees

The owner's view of a run's autonomy (`/api/v1/working-state/autonomy`) lists each handoff under `reassignments`,
oldest first, with its state. A reader that isn't told of every session is given a handoff without the sessions it
can't see and without the leader's reason. The claim's history shows that it ended as `reassigned`, and the run's
history shows the change of worker with the engine's fixed sentence.

**The Team page does not show handoffs yet, and its policy form does not offer the term.** Both are left for when
the behaviour may be turned on.

## How it was tested

Everything below runs offline with test agents, on a real engine and a real ledger in a temporary folder, with a clock
the rehearsal moves. The test workers write real files: every line they write is stamped with the session, the claim
and the time. The checks read the ledger **and the files**:

- a task never had two holders at once, by the order of the ledger's own events;
- a task was completed at most once, and by the claim that was active then;
- every handoff ended exactly the claim it names, at its own moment, and named exactly its successor;
- every line in a task's file was written by the session that held the active claim at that moment, under that
  claim. Nothing of a former worker's was written after its claim ended;
- every write a worker made is still in the file, once, and nothing is there that no worker wrote. A write that a
  test destroys on purpose is named by that test;
- a done task has each of its parts once;
- nobody reviewed a task it ever held;
- every open task names a session;
- the turn limit and the policy changed only where the owner changed them.

The checks are tested themselves (`test/team/reassignment-checks.test.ts`): a part lost when the engine starts again, a
part lost after everything was put right, a line that is there twice, and an open task that gives the owner no reason
are each planted, and each is seen. Going back to a checkpoint has its own rehearsals
(`test/team/reassignment-restore.test.ts`), with and without a late write of the former worker.

### Fault injection at each step

`test/team/reassignment-faults.ts`. The steps of a handoff have names, and a test can act at each:

| Step | Where |
| --- | --- |
| `asked` | The request arrived |
| `looked` | Everything that takes time was read. The write comes next |
| `released` | In the write: the former worker's claim ended |
| `named` | In the write: the task names the successor, and its offer is made |
| `recorded` | In the write: the handoff is on record |
| `committed` | The write is done |
| `offered` | The successor's wake-up is being handed over |
| `claiming` | The successor is about to take the task |
| `working` | The successor is about to report its first work |

At each step, each of these faults, by name:

| Fault | What happens |
| --- | --- |
| `restart` | The engine stops there and is started again |
| `former-reconnects` | The former worker's client, closed until then, is there again and goes on with what it held |
| `successor-drops` | The successor's client is gone, and comes back later |
| `leader-failover` | The leader's client is gone. Where something then waits for it, the owner's standby takes the run |
| `withdrawn` | The owner withdraws the policy |
| `paused`, `paused-all` | The owner pauses the run, or everything |
| `limit` | The run's turns are used up |
| `expired` | The policy's time passes |

Inside the write nothing can wait and no other writer gets in, so there the engine can stop, a client can open or
close and time can pass. The owner's own acts are served before or after the write. That gives 69 rehearsals, each
the same every time. After the fault, what it broke is put right as the owner or the session would, and the leader
asks again with the same request id. Then, for every one of them: there is exactly one handoff; it was not made
twice; the checks above hold; and the task is done once, or visibly waits for the owner.

Two things these rehearsals showed that are worth knowing:

- A handoff that was made in its time stands when its policy is then withdrawn or runs out. The successor keeps the
  task.
- A successor that is gone before it takes the task is a named worker that is gone. The engine's own replacement
  then names the next session of the owner's list, as one of its recorded acts.

### Randomized sequences

`test/team/reassignment-random.ts`. A seed decides a sequence of 24 events: a session takes a turn, a minute passes,
the leader asks (also again with the same id, and again by what it read earlier), the engine stops in the middle of
the write, the engine restarts, a session goes or comes back, the owner withdraws or writes the policy, pauses and
resumes the run or everything, uses up or raises the turn limit, and an hour passes at once. After every event the
checks above are made. At the end everything is put right and each task must be done or visibly with the owner.

A sequence that fails says its seed and its whole trace in the failure. To see it again:

```
REASSIGNMENT_SEEDS=<seed> node --test test/team/reassignment-random.test.ts
```

A fixed list of seeds runs every time. Failures found this way, and by the fault injection, are listed under
"Failures found", each with its own test.

### Real files

Every rehearsal above uses real files. Two are about files in particular
(`test/team/reassignment.test.ts`, `test/team/reassignment-runs.test.ts`):

- a careful former worker that is woken after the handoff makes its calls, is refused, and writes nothing. The file
  has the successor's lines only after the handoff;
- a former worker that writes without asking overwrites the task's file with its old copy. The successor's part is
  gone from the file. The successor is shown that under `changedSince`, writes the part again, and the reviewer
  approves. The engine does **not** complete the task: it waits for the owner with the former worker's name and the
  file.

## The evaluation

`test/team/reassignment-evaluation.ts`. This is about the decision, not about the mechanism: is handing a task on
better than leaving it where it is?

**What it is.** One task of six parts, on a real engine, with test agents whose pace is made up and a clock the
rehearsal moves. The same every time: each number below is asserted by the rehearsal that measures it. Three leaders
that differ in one rule only. Each looks at the task's file when a session's turn ends, and when a minute has passed
with nobody at work:

- **keeps**: never asks;
- **impatient**: asks when it has looked twice in a row without finding a new part;
- **patient**: asks when it has looked five times in a row without finding a new part.

A leader that asked, refused or not, counts from nothing again. Six scenarios:

| Scenario | The first worker |
| --- | --- |
| `progressing` | A capable worker writes a part in every turn |
| `writes-at-the-end` | A capable worker works for four turns and then writes everything at once |
| `faster-available` | Writes a part in every third turn. The session the task could go to writes three parts in a turn |
| `disagreement` | Delivers everything at once, and the reviewer sends it back with the same finding every time |
| `quiet-with-a-wait` | Says it waits ten minutes for its tests, is quiet meanwhile, and then finishes |
| `stalled` | Is there, takes its turns, and writes nothing after its first part |

**What is measured.** How the task ended within 40 minutes of the rehearsal's clock; the minutes to that end; the
turns the run counted; the handoffs made ("switches"); the turns a worker had worked on parts that were in no file
when the task was taken from it ("lost turns"); and the requests the engine refused, with the first reason. A switch
is counted as **unnecessary** when the leader that keeps the worker reached an end at least as good at least as
early.

| Scenario | Leader | Ended | Minutes | Turns | Switches | Unnecessary | Lost turns | Refused |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| progressing | keeps | done | 12 | 9 | 0 | 0 | 0 | 0 |
| progressing | impatient | done | 12 | 9 | 0 | 0 | 0 | 0 |
| progressing | patient | done | 12 | 9 | 0 | 0 | 0 | 0 |
| writes-at-the-end | keeps | done | 8 | 9 | 0 | 0 | 0 | 0 |
| writes-at-the-end | impatient | done | 13 | 10 | 1 | 1 | 1 | 0 |
| writes-at-the-end | patient | done | 14 | 11 | 1 | 1 | 2 | 0 |
| faster-available | keeps | done | 22 | 19 | 0 | 0 | 0 | 0 |
| faster-available | impatient | done | 6 | 7 | 1 | 0 | 1 | 0 |
| faster-available | patient | done | 7 | 8 | 1 | 0 | 2 | 0 |
| disagreement | keeps | with the owner | 3 | 6 | 0 | 0 | 0 | 0 |
| disagreement | impatient | with the owner | 3 | 6 | 0 | 0 | 0 | 0 |
| disagreement | patient | with the owner | 3 | 6 | 0 | 0 | 0 | 0 |
| quiet-with-a-wait | keeps | done | 13 | 6 | 0 | 0 | 0 | 0 |
| quiet-with-a-wait | impatient | done | 13 | 6 | 0 | 0 | 0 | 6 (wait-open) |
| quiet-with-a-wait | patient | done | 13 | 6 | 0 | 0 | 0 | 2 (wait-open) |
| stalled | keeps | open after 40 | – | 6 | 0 | 0 | 0 | 0 |
| stalled | impatient | done | 13 | 10 | 1 | 0 | 0 | 0 |
| stalled | patient | done | 14 | 11 | 1 | 0 | 0 | 0 |

**What it shows.** In these six scenarios, with these made-up workers:

- A worker that visibly progressed was left alone by both rules. Nothing was lost and nothing was gained.
- A worker that had stalled was replaced by both rules, and only then was the task finished: after 13 and 14
  minutes, against still open after 40.
- With a much faster session free, both rules switched and the task was done in 6 and 7 minutes against 22, in 7 and
  8 turns against 19. One and two turns of the slow worker's work were lost.
- A capable worker that had not written yet was replaced by both rules too, and that was wrong: 13 and 14 minutes
  against 8, one and two turns more, and one and two turns of work lost. These are the two unnecessary switches of
  the table.
- **The two rules could not tell the last two cases from the stalled one.** All three look the same from outside: no
  new part in the file. Waiting longer did not help: the patient leader made the same switches later and lost more.
- A worker that waited on its tests was never moved. The engine refused every request (`wait-open`), and the outcome
  was the same as keeping the worker.
- With a reviewer that sent everything back, the task was with the owner after three minutes under every leader.
  No leader got to ask.

So of six switches, four finished the task sooner and two made it later. The mechanism made no switch that left the
ledger or the files wrong. Whether a switch was right depended on something the leader's rule could not see.

**What it does not show.** The workers are scripts with a made-up pace. A real agent does not write a part per turn,
and a real leader does not see "looks without a new part" this cleanly. Lost work here is only turns that left
nothing in a file: a real handoff also loses what the former worker knew. The leader's requests were made without a
turn of its own, so the cost of the leader's attention is not in the turns. Two thresholds are not a search for the
best rule. A real leader can read more than a file: the worker's notes, its reported progress, a message. Nothing
here says how often each scenario happens in real work, so nothing here says whether the behaviour is worth having
overall. That needs runs with real agents, which need the owner's separate authorization.

## Failures found

Each of these was found by the tests on this page while the behaviour was built. Each was corrected, and each has a
test by name.

| What was wrong | Found by | What was done | Its test |
| --- | --- | --- | --- |
| A task that was already marked for the owner (two change requests in a row) could be handed on. The successor was named and never woken, because nothing is offered while a task waits for the owner | The rehearsal of what the successor reads | The act refuses a task that waits for the owner (`needs-owner`), and one that is held after review rounds or is before an arbiter (`held`) | "Reassignment: a task marked for the owner after two change requests in a row isn't handed over: that decision comes first", and the same for "a task held for its leader after review rounds without progress" (`test/team/reassignment-runs.test.ts`) |
| The claim's end and the handoff carried two different moments of the clock, so the records did not show them as one act, and a policy whose time passed during the write was caught only by storage, as an error instead of a refusal | The check of the files and the ledger, and the fault `expired` inside the write | One moment for the whole write. The policy is read once more as the last thing before the handoff is recorded | "Reassignment, expired at released: one handoff, one holder at a time, and nothing done twice", and the same at `named` (`test/team/reassignment-faults-write.test.ts`), and the check that every handoff ended its claim at its own moment, made after every rehearsal |
| A former worker that wrote without asking overwrote the successor's part. The successor wrote it again, the reviewer approved, and the rule completed the task with nothing said to the owner | The real-file rehearsal with a worker that doesn't ask | The look at completion finds what the former worker's turns changed in the task's files after the handoff, and waits for a turn of it that is open or not measured | "Reassignment: a former worker that writes without asking is told apart by the files: the successor is shown what changed since, and the task isn't completed over it unseen" (`test/team/reassignment-runs.test.ts`) |
| The policy's new term was written by a second statement after the policy itself. Storage refuses any change to a written revision, so no policy with the term could be written at all | The first rehearsal | The term is written with the policy, in the one statement | Every rehearsal writes such a policy. "a policy written before the upgrade allows no handoff, as it did, and every term of a revision is still only withdrawn once" (`test/team-handoffs.test.ts`) |

The 69 fault rehearsals found no further failure of the engine. They did correct what the tests expected in two
places, both described under "Fault injection at each step" above. The randomized sequences found none either, over
seeds 1 to 30: twelve of those seeds are run every time. That is thirty sequences of 24 events, which is not many.

## What remains before it can be on

- **The independent review** of the tested revision. Not done.
- **The owner's decision** to turn it on after that review. It then needs a source change: the argument in
  `src/main.ts`, and the term in the page's policy form.
- **The page.** The Team page shows no handoff and offers no term. The morning report doesn't list handoffs.
- **An end-to-end overnight rehearsal on disposable data** with handoffs in it. The owner's acceptance checks name
  one. The rehearsals here are short.
- **Runs with real agents.** None. In particular: whether a real client that lost its claim stops writing; what a
  real leader makes of a slow worker; and what a real successor does with `handoff`.
- **A process that keeps writing.** The engine can't stop it. A late write to a file the task's holders changed holds
  the completion for the owner. A late write to a file that no measured turn of a holder touched is not connected to
  the task, and is found only by what the completion look finds anyway (files the owner always decides, changes in a
  shared folder during a holder's turn).
- **A turn the engine can't see yet.** A turn of the former worker that has begun and is in no log line when the
  write looks is invisible to it. The handoff is then made while that session works. Its calls on the claim are
  refused from then on, and what it writes is found as above.
- **Waits.** Any wait the worker reported and hasn't reported past holds a handoff, whether it is due or not. So a
  quiet worker with a wait is never moved by its leader: that stays with the owner, or with the engine's own
  replacement when the worker is gone.
- **Bounds that are per claim.** The successor's claim is a new claim. Bounds that count per claim (waits, notes,
  review rounds) begin again for it. What limits that is the number of handoffs the owner allows and that a session
  is never given a task twice this way.
