# Team rehearsal

**Status: being built with [Team](team.md), switched off.** This page says how Team is tested end to end without live agents, and what runs today.

The rehearsal runs a real engine on a real ledger in a folder of its own. Test agents stand in for live ones. No agent is started, no provider is asked anything, and no test waits on the clock.

## Test agents

A test agent (`test/team/agents.ts`) is an agent like any other to the engine. It has no model: each session runs a script.

| The engine's interface | What the test agent gives it |
|---|---|
| Transcript adapter (`src/agents/types.ts`) | Each session writes its own log. The engine reads the session, its folder, its turn marks and how each turn ended from it. `test-routed` also names each turn, as Codex does |
| Turn evidence | Whether the session's process is there and in a turn. A turn cut off by its process going is recorded as interrupted |
| Identity | `test-steady` is corroborated, as Claude Code. `test-routed` is named only by each call, as Codex, so it has routing trust |
| Sessions | Open sessions are eligible. A closed one is refused, and nothing opens it |
| Delivery | A message handed over starts a turn. It is observed from the session's own log of what its turns took |
| The owner's replies | The owner's message through the composer's route starts a turn |
| Billing | It attests included usage with no paid fallback, or nothing at all, per agent |

- **A turn** starts when a message arrives. The session writes a start mark, runs its script and writes an end mark.
- **Tool calls go through the real relay client** (`src/relay/relay.ts`) and the agent API, with a grant the session bound for. A script never touches the engine's objects.
- **One turn at a time, in the order queued.** The same scripts give the same run every time, to the millisecond.

## Roles

Each role is a small script (`test/team/scripts.ts`). It calls `list_tasks` first and acts only on its own view.

| Role | What it does each turn |
|---|---|
| Worker | Fixes a proposal that was sent back, does a task it holds, accepts an offer, or claims a Ready task when told it may. It writes one file per task and proposes completion with a report that meets every criterion |
| Reviewer | Takes each proposal it may review and reads the worker's file. It approves when every criterion has a line, and asks for changes when one is missing |
| Leader | While `list_tasks` shows it a run that needs a plan, makes one of the owner's goal and calls `propose_plan`. Its other turns only read |

A worker can be told to leave a criterion out of its first try at a task, so one review is sent back and then fixed.

What `propose_plan` is told is put together in one function, `proposal()` in `scripts.ts`: the run and the designation, both from the leader's own view, and the plan. It gives those the tool's schema says it takes.

## The harness

`test/team/harness.ts` runs the parts `src/main.ts` runs. Both call `composeEngine()` in `src/compose.ts`, which builds the parts and wires them, so a part added there is in the rehearsal too. The billing gate is around every delivery and reply.

- **The owner acts only through the workbench's routes,** with the workbench credential. Every owner action is counted.
- **What `main.ts` runs on timers runs when the harness says:** reading logs, settling deliveries, housekeeping, open turns. A new timer in `main.ts` needs a line in `tick()`.
- **A rehearsal is hands off.** From the goal to the end the test can't reach the engine's parts (`handsOff()`). Only the owner's routes, the agents' tools and the engine itself act.
- **The clock is the test's.** Every `Date` in the process reads it, and it moves only when the harness moves it.
- **The engine can be stopped and started again** on the same ledger, with the same test agents, for crash tests.

A test can inject faults: stop the engine before any tool call of a turn, end an agent's process mid-turn, and refuse a delivery, answer it uncertainly or stop the engine inside it.

## What runs today

`test/team/rehearsal.test.ts`:

| Test | Result |
|---|---|
| Baseline with Team off: three dependent tasks, one review sent back and fixed | The owner acts 18 times after set-up |
| The same run twice | Identical, times included |
| Engine stopped between turns, mid-turn and right after a delivery | The work resumes, and nothing is sent twice |
| An agent's process ends mid-turn | No end mark. The session stays closed until opened |
| Team up to milestone M4: the owner's goal, the leader's plan through `list_tasks` and `propose_plan`, one approval | Three dependent tasks exist, each with its named worker and reviewer |
| The reading of a run's end | Names each thing that isn't as Team promises. Given the baseline, it names what the owner had to do |
| Team rehearsal: one goal and one approval | Marked todo until M5 and M6 land |
| Six failure variants of the Team rehearsal | Marked todo, each naming what it waits for |

Until wake-ups are built (M6) nothing starts the leader's turn. The M4 test has the owner write to the leader, which is a third owner action. The Team rehearsal itself never does.

The baseline's 18 owner actions are: create the tasks, then for each task a message to the worker, an approval of its claim, another message to the worker, a message to the reviewer and a confirmation. The task whose review is sent back takes two more messages. The Team rehearsal must reach the same end with two actions: the goal and one approval.

## How a finished run is judged

`finish()` in `test/team/team.ts` reads the end from the owner's routes and the ledger's history. `problems()` says in words what is wrong with it. The Team rehearsal passes only with none:

- The owner acted exactly twice: the goal and the approval.
- Every task is done, each after the tasks it depends on, and completed once.
- Each completion has a counting approval as its last counting verdict, from a session that never held the task.
- The owner completed nothing and started no turn.
- The run ended as completed, and used fewer turns than its limit.

## The demo command

```
npm run team:demo
npm run team:demo -- --waiting
npm run team:demo -- --baseline
npm run team:demo -- --serve
```

- It fills the folder named by `AGENT_CONNECTOR_DATA` with the Team rehearsal, by the same steps as the test, as far as the engine goes. It then prints what isn't as Team promises yet.
- `--waiting` stops where the plan waits for the owner's approval. `--baseline` fills the run with Team off.
- It refuses to run when that variable is unset, when it names Agent Connector's own data folder or a folder around or inside it, when the folder holds anything the command didn't make, and when an engine is running from it.
- It prints the project, the sessions, the tasks and each owner action.
- With `--serve` it keeps its engine running on `AGENT_CONNECTOR_PORT`, test agents included, until stopped. `npm run open` with the same `AGENT_CONNECTOR_DATA` signs a browser in.
- A folder it filled before is never filled again. `--serve` opens it as it is.
