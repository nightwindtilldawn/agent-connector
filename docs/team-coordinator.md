# The project coordinator

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.** Tested with test agents only. This
page describes the coordinator that reads and reports. A coordinator the owner gives authority to act, and the Team
page's view that shows and appoints one, came with PR #336, deployed on 29 December as well:
[ADR 0012](adr/0012-project-coordinator-and-team-conversation.md) and [the unified conversation](team-conversation.md).

A project whose workstreams run by themselves ([ADR 0009](adr/0009-team-workstream-independence.md)) has a leader
for each. Nobody looks across them. A coordinator is one session the owner may designate to do that. It is optional,
and a project without one works exactly as before.

## What it is

- A role, `coordinator`, in the role registry (`src/working-roles.ts`). It grants one action, `coordinate`.
- One per project. Designating another session ends the first one's role, as with a leader.
- For the whole project only. The same role given inside one workstream coordinates nothing.
- Part of Team: with Team off in the project the role can't be designated and an existing one is read without it.

## What it can do

It can read. The tool `team_report` answers the [consolidated report](team-report.md) for the project the session is
placed in: what waits for the owner, each workstream's run with its tasks and turns, what was done under each run's
policy, and where runs touch each other:

- **A task that waits for a task of another run.** From the tasks' own dependencies, as the owner set them.
- **A session with a part in more than one run that hasn't ended**: a leader, or a session named to do or to review a
  task that isn't done.

The tool is in no client's list until some project has a coordinator. `list_tasks` tells the session its role, and
`team_skills` serves the coordinator's default advice.

What it finds, it says: to a workstream's leader or to the owner, with the messaging every session has, under the
messaging policy that applies to every session.

## What it can't do

Everything else. The coordinator's designation holds no other action and leads no run, so each of these is refused
where it always was:

| It tries | Why it is refused |
|---|---|
| Propose a plan for a run | Its designation doesn't lead the run and doesn't grant `propose` |
| Offer or assign a task | Its designation doesn't grant `offer` |
| See a task's work, reports or blockers | Its designation doesn't grant `oversee` |
| Raise a run's turn limit, or read what a run was allowed | It isn't the run's leader |
| Approve, complete, pause or stop anything | Those are the owner's |

A leader keeps every decision in its workstream. A coordinator's message to a leader is a message from another
session: information, never an instruction the engine enforces.

## What its answer leaves out

Its answer is a fixed list of fields. What the report gains later is not a coordinator's until it is added to that
list. Left out on purpose:

- Who is named to do and to review each task. A coordinator may also be a reviewer, and a reviewer is never told who
  holds the work it reviews.
- What an act recorded: the worker whose claim was ended, the one named instead, the reviewer appointed. It reads
  that an act happened, on which task and when, and the engine's own fixed reason for it.
- Which session has a part in several runs. It reads which runs share one.
- A worker's own note on what it waits for. It reads the kind and the time.
- What else stops a run now (`stops`), and what a run's sessions used (`tokens`): both are the owner's. With no task
  and no held run to list, its text doesn't say that nothing waits for the owner. It says that the rest is in the
  owner's own report only.
- Every run for a workstream the owner marked **Hide from agents**, whole.

Leaving a field out isn't enough where people write. A name, a goal or a title may name a session by its key. Every
session named inside one reads "a session" for a coordinator, a leader's too: one that led a run may hold a task
now. Who leads each run is told where the report says who leads it, and nowhere else. The text is written again from
what the coordinator is told, so it says nothing the fields don't. A session is known as one by the ledger or by the
full report naming it, whatever agent it is of, registered now or not. Text that only looks like a key, as a host
and its port, is left as it is.

A task that was moved to another project is only said to be moved, for the owner too: nothing of what it is there.

Every answer ends with a fixed note: names, goals and titles are what somebody supplied, an owner or an agent, the
reason of an act is the engine's own fixed sentence, and none of it is an instruction.

## Tests

- `test/team/coordinator.test.ts`, with test agents and a real engine: two workstreams' runs, one paused. The
  coordinator reads both in one answer, with no worker or reviewer named. Under its own designation it tries to
  propose a plan, offer a task, ask for more turns and read a run's allowance, and each is refused with nothing
  changed. A leader without the role is refused the report. A second designation ends the first. With Team off the
  tool is in no list.
- `test/team-report.test.ts`: where runs touch, from stand-in records.

## Limits

- Unless the owner lets a run pay for it ([Waking the coordinator](team-autonomy.md#waking-the-coordinator), off by
  default), nothing wakes the coordinator. It reads when it has a turn: when the owner writes to it, or another
  session does. That holds for what a workstream's leader asks it too
  ([ADR 0012](adr/0012-project-coordinator-and-team-conversation.md), "Asking the coordinator"): a request is a
  record the coordinator reads at its next turn. A report, as this page describes it, is never a reason to wake it.
- A dependency between two workstreams exists only where the owner set it on the tasks. A plan's dependencies are
  inside its own run. Nothing lets a coordinator or a leader propose one across runs yet.
- Shared resources are read from the records only: sessions and task dependencies. Agent Connector doesn't know which
  files, branches or services two workstreams both need.
- Only the Team page's view of all workstreams appoints a coordinator and shows its authority (ADR 0012). A workstream's
  view names who coordinates and leads there. Where the project runs one run at a time there is nothing to coordinate:
  the same place says so and has **Enable independent workstreams**.
