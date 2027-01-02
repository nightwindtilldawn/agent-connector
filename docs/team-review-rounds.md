# Review rounds a leader manages, and arbitration

**Status: in development on `claude/team-review-arbitration`. Not merged, not deployed. Off for every run until its
owner turns it on. Run with test agents only: no real agent has used it.**

This is decision 4 of the owner's Team autonomy decisions
([ADR 0011](adr/0011-team-autonomy-decisions.md), "Review rounds, progress and arbitration").

## What changes, and for whom

Until now, two change requests in a row on one claim stopped a task for the owner: it was marked `disagreement` and
nobody was asked again until the owner said so. That is still what happens, in every run whose policy says nothing
else.

The owner can now allow the run's leader to manage review rounds. That is one more field of the run's
[autonomy policy](team-autonomy.md):

| Field | What it allows | Bounds |
| --- | --- | --- |
| `reviewRounds` | `0`: off. Otherwise the leader manages review rounds, and this is how many rounds in a row may go without measurable progress before the task is held | 0, or 2 to 5. Off when left out. The page offers 2 |

With it on:

- Two change requests in a row no longer wait for the owner by themselves. The worker corrects, the reviewer reviews
  again, and so on, inside the run's turn limit and the policy's time.
- The engine measures each round. After the owner's number of rounds in a row **without measurable progress** it
  holds the task: nobody is asked for another round of the same.
- The leader is told, and has to do something else about it: look into it, change the approach, ask an independent
  arbiter, or hand it to the owner. The owner can always name another worker or reviewer, which ends the hold.
- A task that stays held is listed with its reason, `no-progress`. Every other task of the run goes on.

## When a change request is the leader's

This is decided once, when the verdict is given, in the same write that records it. The engine reads the run's
policy as it actually stands at that moment, by the same reading as everything else the policy allows
(`TeamAutonomy.leaderRounds`, which uses `standing`). The moment is read from the clock inside that write, not
taken from when the reviewer's call began: a policy whose time ran out while the verdict was being written allows
nothing, and that change request is the owner's. The change request is the leader's to manage only if the
policy says a number and

- it isn't withdrawn and its time hasn't passed,
- its steps aren't used up (`actsMax`),
- the run is running, and nothing is paused.

Then a row is written for the verdict in `team_review_rounds`, by the verdict's id, with the policy revision, the
owner's number and whether the round made progress. Storage refuses the row under any other condition, whoever
writes it.

A change request without such a row is the owner's, by the rule there always was. That is never worked out again
from dates: a policy that is written, withdrawn and written again changes nothing about a verdict given in between,
and neither does a restart. So the owner's stop can't be taken away after the fact.

## Measurable progress

The engine compares each round with the one before it on the same claim, from the task's own records: the reviewer's
verdict and its findings, and the worker's proposal with its report and evidence. A round made progress when at
least one of these holds:

- **A finding was closed.** A blocking finding that was open is no longer raised, in a verdict that still names at
  least one blocking finding. That is the reviewer's own word.
- **A criterion is newly met.** The proposal reports an acceptance criterion met, with evidence, that no earlier
  proposal of the claim reported so.
- **A finding was answered.** For a finding that was open, the proposal gives evidence the proposal before it
  gave nowhere. For a finding that names a criterion, that is such evidence cited for that criterion where the
  report shows it met. For a finding that names none, it is new evidence anywhere in the proposal. Evidence the
  proposal before already gave, now cited for another criterion, is the same evidence.

Each of these counts once for a finding or a criterion on a claim. A finding that is closed, comes back and is
closed again counts once.

These are not progress:

- a new proposal by itself;
- other words in a note or a summary;
- the same evidence in another order, or cited for another criterion;
- a criterion that went from met to not applicable;
- a change request that names no blocking finding. It says nothing about what was open, so it closes nothing, and
  what was open stays open.

The count of rounds without progress starts again after a hold has ended.

## What a hold is

A hold is a row in `team_review_holds`: the verdict that made it, the policy revision, and how it ended. While it
stands:

- the worker is not asked for a correction and the reviewer is not asked for a review;
- `review_task` refuses to take a review of the task (`review-held`);
- the leader is told by the wake-up for a task nobody goes on with (`task-stalled`), and `list_tasks` shows it under
  `needsAttention` with `reason: "no-progress"` and `next: "review-rounds"`;
- the Team page says that the task is held, and whose step it is ("On the Team page" below).

A hold stops standing when the leader ends it (below), when the claim ends, when the owner names another reviewer,
when the owner lets the round go on, or when the run ends. Nothing has to be undone for any of these.

If the worker proposes again by itself while the task is held, the hold stays. The new proposal is not reviewed
until the hold has ended, and every way out below still works.

## What the leader can do

The leader uses `team_run`, the tool it already has while a policy stands:

| Action | What it does |
| --- | --- |
| `rounds` | Reads the run's holds: the task, the rounds, and which of the actions below are open |
| `resume` | The leader says it looked into it (`investigated`) or changed the approach (`changed-approach`), with its reason. The round goes on. Once for a claim |
| `arbitrate` | Asks one named session to rule on the verdict the task is held by. One at a time for a task, and once for a claim if it is ruled |
| `escalate` | Hands the task to the owner, with the reason. Also possible while an arbiter is asked, which ends that request |

Each needs the hold's id as the leader read it. A hold that no longer stands, or that belongs to another task or
another run, is refused as `stale`. A step that isn't open is refused as `no-way`. Without a policy that stands and
says a number, every step is refused as `not-allowed`.

After a `resume`, the next hold of the same claim can't be resumed again: the leader asks an arbiter or hands it to
the owner. After a ruling, the next hold of that claim can only go to the owner.

When the leader hands a task over, or when the policy stops allowing it (withdrawn, past its time, or its steps
used), a held task is marked `disagreement` and waits for the owner like any dispute. The owner's "Let them go on"
ends the hold. A pause changes nothing: the hold is its leader's again when the run goes on.

The leader's steps are recorded with its session and its words. They are not counted against the policy's `actsMax`,
which counts what the engine does by itself.

## Arbitration

An arbiter is a session the owner gave the **Arbiter** role (`arbitrate`, in `src/working-roles.ts`). The role is
needed, and it is not enough. The session must also be independent of the dispute. The engine refuses a session
(`not-independent`) that

- holds or held the task, took a review of it, or is named as its worker or reviewer;
- leads the run, led it before, or is on the policy's list to take it over;
- coordinates the project;
- approved a plan of the run's workstream as its coordinator;
- is the session that asks;
- isn't as separate from the work as the project requires of a reviewer. Where reviews must come from another
  agent than the work, so must a ruling.

This is checked when the arbiter is named and again in the write that records its ruling. Storage checks the parts
it can read at both points too, so an arbiter that lost the role or gained a part meanwhile rules nothing.

The arbiter reads what it is asked with `team_run` and `action: "arbitrations"`: the acceptance criteria as the
owner approved them, the disputed verdict with its findings numbered, the verdicts before it, and the proposal's
report and evidence. It rules with `action: "rule"`: for every blocking finding of the disputed verdict, `upheld` or
`dismissed`. A dismissal needs the evidence that shows nothing supports the finding. The ruling is stored with the
arbitration and can't be changed.

What a ruling does:

- **Every blocking finding dismissed.** The disputed verdict and those before it no longer decide anything. The
  reviewer is asked for a verdict again, on the proposal that waits. Nothing is approved. That holds for the owner's
  own rule too: the next change request on that claim is a first, not the second of two in a row, also where the
  policy no longer lets the leader manage rounds. Two in a row after it wait for the owner as always.
- **Anything upheld.** The verdict stands. The worker is asked for the change.

Whoever is shown the disputed verdict is shown the ruling with it: the worker on its own proposal
(`claim.proposal.verdicts`), and the worker and the next reviewer among the earlier rounds (`earlierReviews`,
`review.history`). The verdict itself is shown as the reviewer gave it. Its `ruling` says, for each blocking
finding by its position, `upheld` or `dismissed`, with the arbiter's evidence for a dismissal and its summary. So
after a ruling that dismissed one finding and upheld another, the worker can tell which one it still has to
answer. Who ruled is never said.

What a ruling never does:

- It approves nothing and completes nothing. A task is completed only by a reviewer's own approving verdict, under
  the same rule as before.
- It changes no acceptance criterion.
- It overrides nothing in the owner's policy. If the policy stopped allowing leader-managed rounds meanwhile, the
  ruling is refused (`not-allowed`).
- It can't clear a verdict that names no blocking finding. There is nothing to rule on, so such a hold can't be
  sent to an arbiter at all (`nothing-to-rule`).

A request the arbiter doesn't answer lapses after the time a review may stay open (24 hours by default). The engine's
own pass writes that, also when nobody calls and after a restart. It also ends when its hold stops standing or the
leader hands the task to the owner. The hold itself stays.

### Approval apart from judgment

[ADR 0012](adr/0012-project-coordinator-and-team-conversation.md) bars a coordinator that approved a workstream's
plan from taking any other part in that workstream. Arbitration is such a part, in both orders, and storage holds
it:

- `team_coordination_apart_team_arbitrations` refuses an arbitration asked of a session that approved a plan of the
  run's workstream.
- `team_arbitrations_part` records the arbiter in `team_coordination_parts` when it is asked, so the existing rule
  on approvals refuses it a later approval there. A run of the whole project has no workstream, and no row is
  written for it.
- After a ledger is restored from an earlier version, `endForbidden` ends an open arbitration of such a session
  with the rest of its part.

Who is or was an arbiter of a run is one read: `SELECT DISTINCT session FROM team_arbitrations WHERE run = ?`.

## On the Team page

- The autonomy form has "Let the leader manage review rounds" and, with it on, "Hold a task after … rounds".
- What a policy allows says either that the leader manages review rounds, with the number, or that two change
  requests in a row wait for the owner.
- A held task says whose step it is: "Held for its leader", "Held for an arbiter", or "Held: no progress" once it is the
  owner's. Only the last is under "Needs you" and counts as waiting for the owner in the morning report and in "Before
  you leave". It is the owner's from the start where the run has no leader or its leader isn't told of the task.
- The task's row says how its latest arbitration stands: who asked whom and until when, how many findings were upheld
  and dismissed, or why it ended without a ruling. The arbiter's own summary is shown as said by it.

The engine says both on the task (`hold` and `arbitration` in `TeamTaskView`). An arbitration whose time has passed is
said as `lapsed` from that moment, also before the engine has written its end.

The page decides nothing. It shows what the engine says.

## Limits

- **The arbiter is woken only where the run's policy says so** ([Waking an arbiter](team-autonomy.md#waking-an-arbiter)),
  on one of the run's turns. Otherwise it sees what it is asked when it next has a turn and calls `team_run`.
- **A woken arbiter isn't asked twice.** One that takes its turn and doesn't rule is not woken again for that request.
  The request lapses at its time, and the leader is told.
- **The engine can't judge evidence.** "Answered" means new evidence was given for the finding, not that it is good
  evidence. That is why each finding counts once: a worker that relabels its evidence defers a hold by one round
  for each open finding, and no more.
- **A named arbiter may be unable to rule.** Whether the session's identity is strong enough for the role is known
  only when it calls. The leader can hand the task to the owner while the request is open.
- **A later finding that repeats a dismissed one is not recognised as such.** It is a finding of a new verdict. If
  the rounds stall again, the hold after a ruling can only go to the owner.
- **The leader doesn't name another worker or reviewer by this.** Replacing one is what the engine and the owner
  could already do. Proactive reassignment (decision 5) is not built.
- **The Workbench board's own reading** of a disagreement on a claim is unchanged, and may still show one for
  rounds a leader manages.
- `team_run` is offered only while some run has a policy.

## Where it is

- [src/team-review-rounds.ts](../src/team-review-rounds.ts): the measure, the leader's steps and the arbiter's.
- [src/team-review-rounds-command.ts](../src/team-review-rounds-command.ts): the shape of those steps as `team_run` takes them.
- [src/team-review-rounds-schema.ts](../src/team-review-rounds-schema.ts): the three tables and the rules the ledger keeps.
- [src/team-work.ts](../src/team-work.ts): what is decided when a verdict is given (`roundGiven`), and what follows a step.
- [src/team-autonomy.ts](../src/team-autonomy.ts): the policy field and `leaderRounds`.
- [test/team-review-rounds.test.ts](../test/team-review-rounds.test.ts): the measure and the storage rules.
- [test/team/review-rounds.test.ts](../test/team/review-rounds.test.ts): rehearsals with test agents and a real engine.
