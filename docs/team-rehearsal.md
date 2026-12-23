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
| Worker | Fixes a proposal that was sent back, does a task it holds, accepts one offer, or claims a Ready task when told it may. It writes one file per task and proposes completion with a report that meets every criterion |
| Reviewer | Takes each proposal it may review and reads the worker's file. It approves when every criterion has a line, and asks for changes when one is missing |
| Leader | While `list_tasks` shows it a run that needs a plan, makes one of the owner's goal and calls `propose_plan`. When it is shown sessions waiting on each other, writes to each to go on. Its other turns only read |

A worker can be told to leave a criterion out of its first try at a task, so one review is sent back and then fixed. It can also be told to report a task blocked first, and to change extra files.

What `propose_plan` is told is put together in one function, `proposal()` in `scripts.ts`: the run and the designation, both from the leader's own view of the run, and the plan.

## The harness

`test/team/harness.ts` runs the parts `src/main.ts` runs. Both call `composeEngine()` in `src/compose.ts`, which builds the parts and wires them, so a part added there is in the rehearsal too. The billing gate is around every delivery and reply.

- **The owner acts only through the workbench's routes,** with the workbench credential. Every owner action is counted.
- **What `main.ts` runs on timers runs when the harness says:** reading logs, settling deliveries, housekeeping, open turns. A new timer in `main.ts` needs a line in `tick()`.
- **A rehearsal is hands off.** From the goal to the end the test can't reach the engine's parts (`handsOff()`). Only the owner's routes, the agents' tools and the engine itself act.
- **The clock is the test's.** Every `Date` in the process reads it, and it moves only when the harness moves it.
- **The engine can be stopped and started again** on the same ledger, with the same test agents, for crash tests.

A test can inject faults: stop the engine before any tool call of a turn, end an agent's process mid-turn, start another session's turn inside a running one, and refuse a delivery, answer it uncertainly or stop the engine inside it.

## Nudges, until wake-ups are built

The engine offers, reserves, reviews and completes by itself. It sends no wake-up yet (M6), so nothing starts a session's turn. In a rehearsal the test starts it: a nudge (`test/team/nudges.ts`).

- **A nudge does nothing else.** It carries no text. The session finds its work in its own `list_tasks`, as a woken one must.
- **It is never hidden.** Its turn is marked `nudge` in the trace, every nudge is listed with its reasons, and `problems()` names a run that had any. It isn't an owner action, and it uses none of the run's turns.
- **It goes where a wake-up would:** the leader for a plan, a blocked or a stalled task, the worker for an offer or changes requested, the named reviewer for a proposal. One event is nudged for once.
- **It waits** while everything or the run is paused, when the run's turns are used up, and while another session's turn is open in the same folder, for at most 30 minutes.
- **What a session still owes the run is raised again.** When its turn ends, that is an offer it still has, a claim it left unfinished, a proposal it is named to review and gave no verdict on, or a plan it was asked for. It is nudged again if that turn made progress, or if that was never raised again before. Otherwise it is stalled and the leader is told, once. A stalled plan request is for the owner alone.

These rules are the stand-in's own. That the engine itself refuses a delivery while paused or at the limit is tested with real messages between agents.

## What runs today

`test/team/rehearsal.test.ts`:

| Test | Result |
|---|---|
| Baseline with Team off: three dependent tasks, one review sent back and fixed | The owner acts 18 times after set-up |
| The same run twice | Identical, times included |
| Engine stopped between turns, mid-turn and right after a delivery | The work resumes, and nothing is sent twice |
| An agent's process ends mid-turn | No end mark. The session stays closed until opened |
| The reading of a run's end | Names each thing that isn't as Team promises. Given the baseline, it names what the owner had to do |

With Team on, and nudges in place of wake-ups:

| Test | Result |
|---|---|
| The owner's goal, the leader's plan, one approval | Three dependent tasks exist, each with its named worker and reviewer, and the first is offered |
| The whole run | Two owner actions. Task b is sent back once and fixed. The project's rule completes each task and offers the next, and the last one ends the run |
| The engine stopped and started after every step | The same end, still two owner actions |
| The engine stops mid-turn, and is back during the turn or after it | The run goes on. That turn's changes couldn't be measured, so its task is marked `unassessed` and the owner confirms it. Nothing else needs the owner |
| The worker's process ends mid-turn | Its turn is recorded as interrupted. Opened again, it goes on, with two owner actions |
| Paused (one run, and everything), across a restart | A message between agents is refused. The owner's own message works. The running turn's records count. Resumed, the run finishes |
| The turn limit | The third message is refused and the run doesn't end. With a raised limit it finishes |
| Two sessions waiting on each other | The board and the leader's view both show the loop. The leader's two messages get both going |
| The leader replaced halfway | The new one is told of the blocked task and gets it going. No new plan is needed |
| The leader replaced while its plan waits | The plan is stale and can't be approved. The new leader is asked for its own |
| The next task offered while the reviewer's turn is open in the same folder | The worker's turn waits, and nothing needs the owner. After half an hour it starts anyway, and its task goes to the owner, since the changed file can't be told from the reviewer's |
| Four independent tasks for a worker that takes one a turn | All done, with two owner actions |
| The leader's or the reviewer's turn ends without the plan or the verdict, because the engine stopped or it only read | It is asked again, and the run finishes with two owner actions |
| A leader, worker or reviewer that only ever reads | Nudged twice, then stalled. The leader is told once of the other two |

Two are marked todo until M6 lands: the whole run with no nudge, and the engine stopping right after a wake-up was sent.

A limit of these rehearsals: test agents run one turn at a time unless a test says otherwise, so overlapping turns are seen only where a test makes them.

The baseline's 18 owner actions are: create the tasks, then for each task a message to the worker, an approval of its claim, another message to the worker, a message to the reviewer and a confirmation. The task whose review is sent back takes two more messages. The Team rehearsal must reach the same end with two actions: the goal and one approval.

## How a finished run is judged

`finish()` in `test/team/team.ts` reads the end from the owner's routes and the ledger's history. `problems()` says in words what is wrong with it. The Team rehearsal passes only with none:

- The owner acted exactly twice: the goal and the approval.
- Every task is done, each after the tasks it depends on, and completed once.
- Each completion has a counting approval as its last counting verdict, from a session that never held the task.
- The owner completed nothing and started no turn, and neither did the test.
- The run ended as completed, used fewer turns than its limit, and counted every turn a delivery started.

## The demo command

```
npm run team:demo
npm run team:demo -- --waiting
npm run team:demo -- --baseline
npm run team:demo -- --serve
```

- It fills the folder named by `AGENT_CONNECTOR_DATA` with the Team rehearsal, by the same steps as the test, nudges included. It then prints what isn't as Team promises yet.
- `--waiting` stops where the plan waits for the owner's approval. `--baseline` fills the run with Team off.
- It refuses to run when that variable is unset, when it names Agent Connector's own data folder or a folder around or inside it, when the folder holds anything the command didn't make, and when an engine is running from it.
- It prints the project, the sessions, the tasks and each owner action.
- With `--serve` it keeps its engine running on `AGENT_CONNECTOR_PORT`, test agents included, until stopped. `npm run open` with the same `AGENT_CONNECTOR_DATA` signs a browser in.
- A folder it filled before is never filled again. `--serve` opens it as it is.
