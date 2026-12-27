# Shared Working State: task records in Workbench

The first increment of Stage 9's Shared Working State, brought forward by the owner on 11 December 2026.
[Memory delivery](memory-delivery-recommendation.md) It stays useful on its own and doesn't depend on any memory
experiment.

## Progress in Workbench

Plan counts include every task in the workstream or milestone except cancellations. Filters change which
rows you see. For example, three finished tasks, two open tasks and two cancellations show **3 of 5 done ·
2 cancelled**. Choose **Cancelled** to inspect the history. A cancelled prerequisite still prevents a
dependent task from proceeding.

**Closed work** groups completed plans, plans closed with some cancellations and fully cancelled plans.
An empty workstream stays available for planning. A pending review, a decision for you or an open Team
run keeps the workstream visible even when every remaining plan task is done. The same rule controls
the initial selection, milestone folding and which workstreams can move next to each other.

Team tracks the approved run separately. A cancelled, moved or edited task may still prevent the run
from ending. Open Team to inspect it. The task list uses the engine's recorded reasons for a stall
and shows an owner hold separately. A claim without a reported active turn tells you only who holds
the task. Activity can be unavailable or concern another task.

These are read-only display rules. The owner's board with `context=workbench` includes optional
`planRuns` summaries. Older boards still supply planning counts and task decisions, but cannot show
run-only signals. Agent task lists, assignments, permissions and execution rules are unchanged.

## What it holds

A **task record** (`task/1`) has:

| Field | Meaning |
|---|---|
| `id` | A stable id the owner chooses: lower-case letters, digits, `.`, `_` or `-` |
| `title` | One line, up to 120 characters |
| `objective` | What the work is for, up to 2,000 characters |
| `acceptance` | 1 to 20 criteria, one line each |
| `assignee` | Who is meant to do it, as a description. Optional. |
| `dependencies` | Up to 20 other task ids. Each must exist, and dependencies can't form a cycle. |
| `status` | `open`, `in_progress`, `blocked`, `done` or `cancelled`. Default `open`. |
| `blocker` | Required for, and only for, a blocked task |
| `evidence` | Up to 20 `{ label, ref }` links to completion evidence, such as a commit or pull request. A done task needs at least one. |

The store is SQLite (migration 15), apart from Shared Knowledge and governance. Every revision is kept, and each
change is written to the audit log as the owner's.

## What it doesn't do

- **A task record describes work and never authorizes it.** An assignee, a status or an evidence link grants no
  agent any access, and records nothing as verified.
- **Only the owner writes records**, from the Workbench, and only the owner marks a task done. Agents in the task's
  project can list it. When the project's **Agent claims** setting, Off by default, allows it, they can also claim it,
  report progress and propose completion: [claiming](working-state-claiming.md). A session the owner designated can also offer or
  review tasks: [offers and reviews](working-state-teams.md), [roles](workstream-roles.md), [reviews in practice](passive-review.md).

## Using it

- **Task workspace.** Use the Plan view to find tasks. Saved `?view=board` and `?view=board-legacy` links open the Workbench.

  | Status | Includes |
  |---|---|
  | Ready | open tasks whose dependencies are all done |
  | Waiting | open tasks with a dependency not yet done. A cancelled dependency stays unmet. |
  | In progress, Blocked, Done | tasks with that status |
  | Cancelled | tasks available through the Cancelled filter |

  The task inspector shows its dependencies, the tasks that need it, the acceptance criteria, the evidence and the revision.
- **Adding tasks.** **Import tasks…** reads a `tasks/1` file and adds its tasks, all or none. A dependency may name
  a task in the same file. An id that already exists is refused. [Example](examples/tasks.example.json)
- **Changing a task.** `POST /api/v1/working-state/tasks` with `{ "action": "update", "task": {…},
  "expectedRevision": n }` replaces the whole record. A stale revision is refused, and an identical record changes
  nothing. The Workbench uses this route to edit tasks. To set a team run's task to Done while a completion proposal of
  it waits, the request also carries `shown` from the board's proposal ([docs/team.md](team.md)).
- **In the Workbench.** **New task** adds one task the way an import does. A task's details offer **Edit…**,
  **Cancel task…** (an unfinished task) and **Reopen…** (a done or cancelled one, back to `open`). Each form says what
  the new revision does to open offers, the active claim and its proposal. When the task changed meanwhile, nothing is
  saved until you load the latest record and choose between the two values of each field both sides changed.
  A new task goes into the chosen workstream only as it was made, and only while the shared grouping is as it was when
  you added it. Otherwise, or when the engine's answer was lost and another window may have added the task, you first see
  where the task is, and then place it or leave it there.

## Limits

500 tasks in all, and 200 in one import. The field limits are in the table above.
