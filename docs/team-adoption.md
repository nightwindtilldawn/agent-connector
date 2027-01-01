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

## How it is built

- `TeamRuns.adoptTask` in `src/team-runs.ts`, on the existing owner route for a run's acts in `src/server.ts`.
- It writes one working-state event (`adopt-task`), records the task with that event's number as its review cutoff,
  and adds `adopt-task` to the run's history with the claim it found.
- `src/team-work.ts` treats a task the owner adopted as part of the plan. Without that the engine holds every task
  the plan didn't create for the owner.

No new table and no migration.

## Tests

`test/team/adoption.test.ts`, with test agents and a real engine:

1. A task made before any run, claimed with the owner's approval and reported on, is adopted after the plan is
   approved. It finishes with the plan's three tasks under its one claim, with one completion proposal, its earlier
   history in place, and the reviewer's verdict after the adoption counting. The owner acts three times: goal, plan,
   adoption. A second task of the project is left as it was.
2. A workstream's run refuses a whole-project task (`scope`) and another run's task (`in-run`).

Refusals `no-plan`, `unknown`, `busy`, `independent-review` and both `invalid` key cases are in the first test.

## Limits

- **No control on the Team page.** The act is the owner's route only.
- **After the plan, not before.** The leader plans without the adopted tasks in its plan, and a plan's task can't
  depend on an adopted one.
- **One run per task.** A task of an ended run can't be adopted into a new one.
- **One task per act.** There is no "adopt everything in this workstream".
- The refusals for a done task and for another project's task are not covered by a test.
- A proposal that waited for review before the adoption is reviewed after it. That path is not rehearsed: the
  rehearsal adopts a task that was in progress.
