# Adopting existing work into a team run

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.** Built for tasks, with no control on
the Team page yet: see Limits.

A team run's tasks have so far been only the ones its approved plan created. Work that was already under way stayed
outside the run, or was planned a second time. Adoption brings a task that exists into a run as it is.

## What the owner does

One act, after approving the run's plan:

```
POST /api/v1/working-state/runs
{ "action": "adopt-task", "run": "<run id>", "task": "<task id>", "revision": 3, "claim": "<claim id>",
  "reviewer": "<agent>:<session id>" }
```

`revision` and `claim` say what the owner read: the task's revision, and the id of the claim on it, or `null` where
nobody holds it. Both are required. The owner approves that revision by adopting, so a task that was edited since, or
whose holder changed, is refused and read again. `reviewer`, `agent` and `key` are optional. Only the owner can do
this. No agent tool adopts a task.

## What stays as it was

- **The task.** Same id, same text, same revision, same place on the board, same workstream. Nothing is created.
- **Its history.** Every earlier event, note and report stays where it is. The adoption is one more line.
- **Its claim.** The session that holds the task goes on holding it under the same claim, and is the session the
  run names for it. The work it did is not started again.
- **Its sessions and branches.** A session joins a run by being named for a task or designated for a role, as before.
  A branch or worktree is tied to a workstream by its checkout binding, as before. Adoption changes neither.

## What changes

- The run records the task after its plan's tasks, under the key `adopted-1` (or the one given), at the revision it
  has now. That revision is what the owner approved by adopting.
- The Team rules apply to it from then on: the engine wakes its holder and its reviewer, and completes it on an
  approving independent review, as for the plan's own tasks. The run ends when it is done too.
- **Review starts over.** A verdict given before the adoption is not the run's, so it completes nothing here. The
  named reviewer reviews the work as it stands. A review another session had taken up before the adoption ends, as
  when the owner names another reviewer.

## What is refused

Each refusal writes nothing.

| Code | When |
| --- | --- |
| `no-plan` | The run's plan isn't approved yet. |
| `unknown` | There is no such task. |
| `task-moved` | The task is in another project. |
| `invalid` | The task isn't open (done, cancelled or blocked), the revision or the claim read wasn't given, or the key is malformed or taken in the run. |
| `stale-revision` | The task was edited since the owner read it. |
| `stale` | Who holds the task changed since the owner read it: another claim, or none. Claims that had run out are ended first, so one of those reads as none. The claim is read once more at the end of the adoption: one that ran out inside it adopts nothing. |
| `in-run` | The task is or was a run's task. A task belongs to one run. |
| `scope` | The task isn't delegated to the part of the project the run is for. Delegate it first: adoption moves nothing. |
| `busy` | Another session than the one named holds the task (it is adopted with its holder, or after the claim ends), or an offer of the task or a request to hold it is still open. Answer that first. |
| `independent-review` | The reviewer named is the session that does the task. |

## By the run's leader

ADR 0011, decision 11. Off unless the owner allows it for a run.

### Discovery

A run's leader reads what is under way in the part of the project it leads and isn't its run's:

```
team_run { "action": "discover", "run": "<run id>", "designation": "<the designation it leads by>" }
```

It answers the open tasks its designation reaches that are not this run's, work under way first, 50 at most with the
rest counted in `more`. A workstream's leader reads its workstream's tasks only. For each task: its title and revision,
the claim on it (`id`, `progress`, `since`), who holds it, the proposal that waits, how its review stands and who
reviews it, and whether it is another run's. With them the sessions working there (`sessions`), whether the leader may
adopt now (`adoption`), and what it already asked and waits for the owner (`waiting`). `waiting` and a task's `asked`
name only tasks the leader's designation reaches now. A question about a task it doesn't reach is in the run's
history, on the owner's page and in the owner's report, and the leader's reading says nothing of it.

- Reading writes nothing, settles nothing, and needs no term of the policy. It costs no turn beyond the call.
  `team_run` is offered only while some run has a policy, as before.
- It names a holder or a reviewer as `team_overview` does: never for a task the leader could review itself. There it
  says `heldByAnotherSession`, and names no session for a branch either.
- `branches` come from [development coordination](development-coordination.md) alone: the branch, its state, how it
  was attributed, its pull request, the session that registered it, and the checks that were run for that branch at its exact commit (a run for
  another branch at the same commit isn't this branch's, and where a run doesn't say its branch nothing is said). Where
  development coordination isn't set to `coordinate` for the project, the list is empty. Nothing here reads a
  repository or asks a service.
- A workstream the owner hides from agents is shown to none, its leader included.
- Each task says `adoptable`, or lists in `leftToOwner` why it would stay where it is.

### Adoption

```
team_run { "action": "adopt", "run": "...", "designation": "...", "task": "<task id>", "revision": 3,
           "claim": "<claim id>", "request": "<an id of the leader's own>" }
```

One task at a time, and only where the run's policy says `adoption` ([Team autonomy](team-autonomy.md)). It is the
owner's adoption above, made by the engine: the same checks, the same records. What differs:

- **Only work under way.** `claim` is required. A task nobody holds is not adopted: the leader plans it.
- **Nothing is restarted and nobody is replaced.** The task keeps its claim, its holder and its proposal. A review
  that is under way goes on, by the session that took it: the run names that session the task's reviewer. No other
  reviewer or agent can be named by the leader.
- **Its completion stays the owner's.** The engine completes only what the owner's plan or the owner's own adoption
  brought in. A task the leader adopted is marked for the owner once its review approves, and the owner confirms it.
- **The run's limits are as they were.** No turn limit, time or number of acts is reset or raised, and the adoption
  isn't counted as one of the policy's acts.
- **It is recorded as the engine's.** The run's history has `adopt-task` with the actor `engine`, the policy revision
  that allowed it, the leader's session and designation, and the request's id. The task's own history says the
  engine did it. The audit log has the request under `team-adopt`.

Everything is read again inside the one write that adopts: that the caller leads the run by that designation, that
the policy stands and says the term, that the run goes on, has an approved plan and has turns left, the task's
revision and claim, and every dispute below. The ledger itself refuses a leader's adoption under a revision that
doesn't say the term or no longer stands.

Refused, with nothing written but the audit entry: `not-leading`, `not-allowed` (no policy, the term off, withdrawn,
past its time, the run or everything paused, every act of the revision used, or a hidden workstream), `turn-limit`,
`no-plan`, `unknown`, `not-open`, `in-run`, `stale-revision`, `stale`, `request-reused`, `asked-before` (below), and
anything the owner's adoption refuses.

`request` makes the act repeatable. There are two answers that say `ok`: `adopted` and `left`. Each is written into
the run's history under the request's id in the same write that decides it, and no other answer says `ok`.

- **An answered request answers the same when it is sent again.** The same id for the same task, revision and claim
  answers what was recorded, with `repeated: true`. That holds after a restart and whatever has changed since: the
  policy withdrawn, the dispute ended or become another, the task adopted by another request. A request that was
  answered `left` never adopts anything, however often it is sent.
- **An answered id is good for nothing else.** The same id for another task, revision or claim, or under another
  designation, is refused as `request-reused`.
- **A refusal binds nothing.** It records nothing under the id, and says so. The same request sent again is decided
  as the ledger stands then, like any new request. So a request refused as `not-allowed` adopts once the owner allows
  it, and one refused as `asked-before` adopts once nothing about the task is disputed.

### Disputed work stays where it is

A task with any of these is not adopted. The answer is `outcome: "left"` with the reasons, the run's history gets one
`adopt-left` line, and everything else goes on.

| Reason | The task |
| --- | --- |
| `scope` | is not in the part of the project the run is for, or that part is suspended |
| `other-run` | is or was another run's task |
| `holder-outside` | is held by a session the run doesn't name: not one of its tasks' agents or reviewers, and not in the policy's `workers` |
| `holder-elsewhere` | is held by a session that has a part in another run, where runs go side by side |
| `own-task` | is held by the leader itself |
| `changes-requested` | has a review that asked for changes |
| `awaits-confirmation` | has an approving review that waits for the owner's confirmation |
| `held` | is held after review rounds without progress ([Review rounds](team-review-rounds.md)) |
| `arbitration` | is under an open arbitration |
| `request-open` | has an offer or a request to hold it that isn't answered |
| `reviewer-outside` | is under review by the leader or by a session the run doesn't name |
| `several-reviewers` | has more than one review under way |
| `several-branches` | has more than one registered open branch |
| `branch-of-another` | has an open branch that another session than its holder registered, or nobody did |

The owner is asked once. The item shows under "Without asking" on the Team page and as a line of the report's
"Waits for you", `not adopted "<title>": <reasons>`. No message is sent and no wake-up is made for it.

Another request for the same task in that run, while anything about it is disputed, is refused as `asked-before`. It
is not answered `left`: nothing is recorded under its id, so it is never said to be done. The request that was
answered `left` goes on answering that, with the reasons that held when it was recorded. Those are the reasons the
owner was asked with, and they stay as written if the dispute becomes another. `discover` says in `leftToOwner` what
holds now.

Once nothing about the task is disputed, a request for it adopts it, under a new id or the id of a request that was
refused. The id of the request that was answered `left` still answers `left`.

The question ends by itself: when the task is done or dropped, when the run ends, or when the task becomes a run's.
The owner answers it with their own adoption above, or by leaving the task where it is.

## How it is built

- `TeamAdoption` in `src/team-adoption.ts`: the reading, the disputes, and the leader's request. It calls
  `TeamRuns.adoptTask` with who asked and under which revision, and `TeamRuns.recordLeft` for a task left.
- `adoption` on the policy: the column `team_autonomy.adopts`, migration 62 (`teamAdoptionSchema`). No new table. The
  leader's lines are rows of `team_run_events`, where the owner's adoption already is. Two unique indexes hold a
  request's id to one use in a run and a task to one question in a run, and a trigger holds an engine's line to a
  revision that says the term and stands.
- `TeamRuns.adoptTask` in `src/team-runs.ts`, on the existing owner route for a run's acts in `src/server.ts`.
- It writes one working-state event (`adopt-task`), records the task with that event's number as its review cutoff,
  and adds `adopt-task` to the run's history with the claim it found.
- `src/team-work.ts` treats a task the owner adopted as part of the plan. Without that the engine holds every task
  the plan didn't create for the owner.

The owner's adoption needed no new table and no migration.

## Tests

`test/team/adoption.test.ts`, with test agents and a real engine:

1. A task made before any run, claimed with the owner's approval and reported on, is adopted after the plan is
   approved. It finishes with the plan's three tasks under its one claim, with one completion proposal, its earlier
   history in place, and the reviewer's verdict after the adoption counting. The owner acts three times: goal, plan,
   adoption. A second task of the project is left as it was.
2. A workstream's run refuses a whole-project task (`scope`) and another run's task (`in-run`).

Refusals `no-plan`, `unknown`, `busy`, `independent-review` and both `invalid` key cases are in the first test.

For the leader, `test/team/discovery.test.ts` rehearses two tasks under way before a run: the leader reads both,
adopts the one its own worker holds with its claim, proposal and review as they were, and the one a session outside
the run holds waits for the owner while the plan's tasks are finished. The engine restarts in the middle and both
requests answer what was recorded. The owner confirms the adopted task. A second rehearsal has the term off, then
allowed, then withdrawn. `test/team-adoption.test.ts` has each refusal, each dispute, what a workstream's leader
reads, and what storage holds whoever writes. `test/team-report.test.ts` has the report's line.

Replays have a test of their own there: a task left for a branch another session registered, a second request for it
refused, the dispute changed and then ended, three engines on one ledger, and each id sent again at every step. The
two-workstream test holds that a leader's reading names no question about a task it doesn't reach while the owner's
view of the run has it.

## Limits

- **No control on the Team page for the owner's own adoption.** The act is the owner's route only. The page shows
  what a leader adopted and what waits, and has no button that adopts a waiting task.
- **A leader names nobody.** A task with no review under way is adopted with no reviewer named. The owner names one,
  or reviews it, as for any task marked for them.
- **No number of adoptions.** The policy says yes or no. A leader may adopt every undisputed task under way in its
  part of the project.
- **A question can't be dismissed.** It ends by itself, as above.
- **Discovery reads 50 tasks.** The rest are counted.
- `several-reviewers` is not reached by a test: the engine lets one session review a proposal at a time.
- No real client was driven. Whether a real leader reads before it adopts, and how it words what it found, was not
  measured.
- **After the plan, not before.** The leader plans without the adopted tasks in its plan, and a plan's task can't
  depend on an adopted one.
- **One run per task.** A task of an ended run can't be adopted into a new one.
- **One task per act.** There is no "adopt everything in this workstream".
- The refusals for a done task and for another project's task are not covered by a test.
- A proposal that waited for review before the adoption is reviewed after it. That path is not rehearsed: the
  rehearsal adopts a task that was in progress.
