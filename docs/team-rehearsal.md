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

## Time and wake-ups

The engine's own wake-ups start every turn of a Team rehearsal. The harness runs their pass beside the engine's other timers' work, as `src/main.ts` does, and moves its clock on while nothing is queued.

- **Work takes time on that clock.** Writing a file takes a test agent a minute. With no time at all, one worker does three tasks in 40 seconds and meets the engine's limit of 10 task writes a minute. One variant does exactly that.
- **Memory never holds a wake-up.** The harness gives the engine a fixed reading of free memory, so a rehearsal doesn't depend on the computer it runs on.
- **Messaging is on,** and the owner is asked before two agents first write to each other, as in the product. Wake-ups don't ask. The variants where agents write to each other turn that question off.

## What a rehearsal never touches

The engine's server looks for running Claude Code and Grok sessions and for the providers' caches by itself, whichever agents it was given. So `test/team/homes.ts` points every home and cache of every provider into an empty folder of the process's own, before any part of the engine is loaded. It is the first import of every file in `test/team/`, so that holds for each test file by itself, the demo and `--serve`. Every other test file that starts a server imports it first too, except the older ones that `test/team/homes.test.ts` lists, and nothing is added to that list. A test that sets homes itself names their folder in `AC_TEST_HOMES`, and what points into that folder stays as the test set it. `test/team/homes.test.ts` runs a rehearsal in a process whose real homes are decoys with marked sessions in them. It fails when any path there is asked for, when a marked session is shown, when an agent the engine knows looks anywhere else, when a file in `test/team/` or a new one that starts a server imports anything before `homes.ts`, when a file that loads one of those loads `src/config.ts` before it, and when `src/` reads a place from a variable that `homes.ts` doesn't name.

Only the built page is served as a website. Without one there is none, and `--serve` stops with "Run npm run build:web first".

An error in a script, or in a check a test makes inside a turn, ends that turn as an agent's own error does. The harness then throws it when it closes, so the test fails.

## What runs today

The files run side by side, each test with an engine and a folder of its own:

| File | What it holds |
|---|---|
| `test/team/rehearsal.test.ts` | The whole run, and the engine or the harness stopped and opened again |
| `test/team/owner-decides.test.ts` | The tasks the rule must leave to the owner |
| `test/team/wakes.test.ts` | Lost wake-ups, both pauses, the turn limit, a worker whose process ends |
| `test/team/sessions.test.ts` | Sessions that wait on each other, a blocked worker, a replaced leader |
| `test/team/turns.test.ts` | Turns that meet in one folder, or end with work left |
| `test/team/restarts.test.ts`, `test/team/restarts-in-turns.test.ts` | Restarts at random points |
| `test/team/stops.test.ts` | A stop at each of the ledger's commits, right after each handoff to an agent, and around each call of an agent |
| `test/team/harness.test.ts` | The test agents, the harness and the baseline |
| `test/team/homes.test.ts` | That nothing of this computer's real agents is read |
| `test/team/scenarios-*.test.ts` | What no other file shows of [the 36 scenarios](#the-36-scenarios) |

Without Team:

| Test | Result |
|---|---|
| Baseline with Team off: three dependent tasks, one review sent back and fixed | The owner acts 18 times after set-up |
| The same run twice | Identical, times included |
| Engine stopped between turns, mid-turn and right after a delivery | The work resumes, and nothing is sent twice |
| An agent's process ends mid-turn | No end mark. The session stays closed until opened |
| The reading of a run's end | Names each thing that isn't as Team promises. Given the baseline, it names what the owner had to do |

With Team on:

| Test | Result |
|---|---|
| The owner's goal, the leader's plan, one approval | Three dependent tasks exist, each with its named worker and reviewer, and the first is offered |
| **The whole run** | Two owner actions, and 12 turns, each started by a wake-up. Task b is sent back once and fixed. The project's rule completes each task and offers the next, and the last one ends the run |
| The engine stopped and started after every step | The same end, still two owner actions |
| The engine stopped and started at random points between steps, sometimes twice in a row, and as a wake-up is handed over | The same end, still two owner actions |
| The same, and inside turns too | The same end. Only a task whose worker had a turn cut off may also wait for the owner's confirmation |
| The harness closed after task b was corrected, and another opened on the same folder | The sessions' turns are numbered on. The run ends by itself, each task completed by the rule |
| A task the plan leaves to the owner, its worker and then its reviewer cut off | Both are asked again and finish. The owner's one confirmation is the third owner action, and the run completes |
| A worker changes a billing file, a workflow file or `.env.local` | The reviewer approves, and the rule still doesn't complete the task. The owner is told which file and confirms it |
| A worker deletes a file while it holds the task, with harmless work in its next turn; or before it accepts the offer | The same |
| A worker deletes a file as its turn starts, before the engine's next poll | The same. The owner is told that the change came around that turn, not that the session made it |
| The first worker deletes a file and never accepts, and another worker does the task | The same, and the owner is told it was the first worker |
| The engine stops mid-turn, and is back during the turn or after it | The run goes on. That turn's changes couldn't be measured, so its task is marked `unassessed` and the owner confirms it. Nothing else needs the owner |
| A worker's process ends mid-turn, and it is opened again | It is woken for the claim it left unfinished, and the run finishes with two owner actions |
| The engine stops right after a wake-up was sent | It is `uncertain` and never sent again. If the session has it, the run finishes with two owner actions. If it never arrived, the run waits until the owner writes to that session or dismisses the wake-up. A new one then goes for the offer that still stands |
| Paused (one run, and everything), across a restart | The reviewer's wake-up waits, and a message between agents is refused. The owner's own message works. The running turn's records count. Resumed, the run finishes |
| The turn limit | Wake-ups wait, a message between agents is refused, and the run doesn't end. With a raised limit it finishes |
| Two sessions waiting on each other | The board and the leader's view both show the loop, and both tasks are listed for the owner at once. No wake-up goes to the leader for it. It reads its tasks once the plan is decided, sees the loop, and its two messages get both going, with two owner actions |
| A worker blocked for good. Its leader never answers, answers and gets the same blocker back, or answers and gets another one each time | The worker takes one, two or three turns, and the leader is told once, once or twice. Then the task is in the owner's list (`worker-blocked`), and half an hour later nothing more was sent. One message from the owner gets it going, and the run finishes |
| The leader's answer to a blocked worker waits for the owner's approval (first contact) | It isn't an answer: the worker isn't asked again, and the owner's list says `unanswered`. The same holds once the message has expired, after 15 minutes. When the owner lets it go, or writes to the worker, the run finishes |
| The leader replaced halfway | The new one is woken for the blocked task and gets it going. No new plan is needed |
| The leader replaced while its plan waits | The plan is stale and can't be approved. The new leader is asked for its own, once |
| The next task offered while the reviewer's turn is open in the same folder | The worker's wake-up waits as `folder-busy`, the owner is shown for whom, and nothing needs the owner |
| That turn doesn't end for half an hour | The worker is woken anyway, and its task goes to the owner, since the changed file can't be told from the reviewer's |
| Four independent tasks for a worker that takes one a turn | All done, with two owner actions |
| A worker is refused for writing too often in one minute, and ends its turn | It is woken again a minute later and finishes its task, with two owner actions |
| The leader's or the reviewer's turn ends without the plan or the verdict, because the engine stopped or it only read | It is asked again, and the run finishes with two owner actions |
| A leader, worker or reviewer that only ever reads | Woken twice, then stalled. The owner is shown who stopped, and the leader is told once of the other two, with the task, the item and the session in its `list_tasks` |

The random restarts are written in `test/team/restless.ts`, with fixed seeds. A failure prints its seed and where the engine was stopped. `AC_RESTART_SEEDS=21,22,23 node --test "test/team/restarts*.test.ts"` runs other seeds in their place.

**A stop at every step.** `test/team/stops.test.ts` plays a short run: two dependent tasks, one review that asks for changes, one blocker its leader answers. It plays the run once per stop. The engine ends at one of its ledger commits and starts again, or an agent's client closes around one of its calls and is opened again. Each time the run must end completed, with no message sent twice, no turn charged twice and no cause left waiting. A fixed part of the stops runs with the other tests. `AC_STOPS=every node --test test/team/stops.test.ts` plays each of the run's 280 or so commits and its 27 calls, in about half an hour.

The engine also ends right after something reached an agent's client and before it records that: each wake-up, the leader's message, and the owner's reply from the app. That is played with a leader that answers its worker's blocker, and with one that only reads, so that the owner answers it. None of these stops costs the owner anything, and what the owner sent a blocked worker is recorded as its answer.

What a stop may cost the owner, one act each:

| The stop | What the owner is asked |
|---|---|
| The engine, after a send was allowed and before its result | To dismiss the uncertain wake-up |
| The engine, in a worker's turn | To confirm that task (`unassessed`) |
| The engine, while the leader has its turn to answer a blocker, and back only after it | To answer the worker (`worker-blocked`) |
| A worker's client, before it accepted its offer | To offer the task again (`unassignable`) |
| A worker's client in its turn, before the engine's look every 20 seconds saw it at work, or opened again before two looks found it gone | To confirm that task |
| The leader's client, before it answered a blocker | To answer the worker |
| The leader's client, right after its answer started the worker's turn in the same folder | To confirm that task |
| Any other | Nothing |

The main rehearsal prints a short account when it passes: the owner's actions, the turns used, and for each task its worker, its reviewer, the verdicts and who completed it. To read it:

```
node --test --test-name-pattern="one goal and one approval" test/team/rehearsal.test.ts
```

`npm run team:demo` prints the same.

A limit of these rehearsals: test agents run one turn at a time unless a test says otherwise, so overlapping turns are seen only where a test makes them.

The baseline's 18 owner actions are: create the tasks, then for each task a message to the worker, an approval of its claim, another message to the worker, a message to the reviewer and a confirmation. The task whose review is sent back takes two more messages. The Team rehearsal must reach the same end with two actions: the goal and one approval.

## How a finished run is judged

`finish()` in `test/team/team.ts` reads the end from the owner's routes and the ledger's history. `problems()` says in words what is wrong with it. The Team rehearsal passes only with none:

- The owner acted exactly twice: the goal and the approval.
- Every task is done, each after the tasks it depends on, and completed once.
- Each completion has a counting approval as its last counting verdict, from a session that never held the task.
- The owner completed nothing and started no turn.
- The run ended as completed, used fewer turns than its limit, and counted every turn a delivery started.

## The 36 scenarios

The owner named 36 failures that unattended execution must survive. `test/team/scenarios.ts` is their register: for each, the initial state, the expected behavior, the recovery action, the final state, and the tests that assert it, in whichever file they are. What is expected and has no test yet is named there as missing, with its gap's number.

```
npm run team:scenarios
npm run team:scenarios -- 9 26
npm run team:scenarios -- --out <new folder> --lanes 2
```

- It runs exactly the tests the register names, through `test/run.ts`, a few files at a time. With three at a time it took 14 minutes on the computer it was written on.
- It writes `scenarios.md`, `scenarios.json` and each file's output to `dist/team-scenarios/<time>/`: what was expected, what the tests asserted and measured, and how each ended.
- **Pass** means that every named test ran and passed, and nothing is missing. A test that isn't there, was skipped or didn't run makes the scenario **not proven**, and so does anything missing, however many of its tests passed. The command then fails.
- `test/team/scenarios.test.ts` runs with the other tests. It fails when the register names a test that doesn't exist or is skipped.
- A test can note what it measured with `measured()` (`test/team/scenarios-evidence.ts`). Without the command, notes go nowhere.

To add a proof, read the test's body first, and say in `shows` what it asserts. When a gap is closed, take it out of `missing` and name the test that shows it.

What these tests can't show:

- **Context exhaustion (20).** The engine reads the end of such a turn from the logs of Claude Code, Codex, Grok and DeepSeek Harness, and can't tell it from another error. It never learns of a compaction. For Antigravity and Muse it reads no end of a turn at all. The tests' log lines are made up after each client's format: no real session was driven into its limit. Afterwards `list_tasks` shows the session its claim and progress, and not its own earlier notes.
- **A turn that hangs (4)** can't be told from one that works in silence. Its task is listed after an hour, and its session is never replaced for that.
- **Interrupted upgrades (28)** are tried at every ledger step from 55 on.
- **The page (30)** is tested by its own reading code, with a clock and answers of the test. No browser shows it.
- **A full disk (31)** is the ledger's: `test/team/scenarios-disk.test.ts` refuses its commits as SQLite does for want of space. What the engine writes to other files isn't tried. The scenario isn't proven yet: the run recovers, but `src/main.ts` has timers that don't catch such a failure, and the engine's process would end at one.
- **Real clients.** The agents are test agents here as everywhere on this page.

## The demo command

```
npm run team:demo
npm run team:demo -- --waiting
npm run team:demo -- --baseline
npm run team:demo -- --serve
```

- It fills the folder named by `AGENT_CONNECTOR_DATA` with the Team rehearsal, by the same steps as the test. It then prints what isn't as Team promises yet.
- `--waiting` stops where the plan waits for the owner's approval. `--baseline` fills the run with Team off.
- It refuses to run when that variable is unset, when it names Agent Connector's own data folder or a folder around or inside it, when the folder holds anything the command didn't make, and when an engine is running from it.
- It prints the project, the sessions, the tasks and each owner action.
- With `--serve` the page must be built. If it isn't, the command stops before it writes anything.
- With `--serve` it keeps its engine running on `AGENT_CONNECTOR_PORT`, test agents included, until stopped. `npm run open` with the same `AGENT_CONNECTOR_DATA` signs a browser in.
- It holds its folder from before its first write to its end, with the lock the app's engine takes on a data folder. A second demo or an engine on the same folder is refused.
- It marks the folder as a demo when it is filled, and not before. One that was stopped on the way is refused, and the command says what to do.
- A folder it filled before is never filled again. `--serve` opens it as it is.

## Next steps

- **Keep the engine test files short enough for CI.** CI runs the tests in eight parts at once (`.github/workflows/ci.yml`), and a part takes at least as long as its slowest file. `test/team-baselines.test.ts` and `test/team-work.test.ts` were the two that set that, and are split into seven files and three. If another file grows to several minutes, split it the same way: cut between tests, and move what the parts share to a file beside them.
