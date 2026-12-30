# ADR 0011 · Team autonomy: the owner's eleven decisions

Decided by the owner on 27 December 2026, with ten clarifications the same day. These are design decisions only. They authorize no spending, no merge, no deployment and no live provider use, and they change no running session. This record builds on [ADR 0007](0007-team-coordination-loop.md) and [ADR 0009](0009-team-workstream-independence.md). ADR 0006 and ADR 0008 still govern memory and session organization. Number 0010 is the development coordination record in draft PR #319.

The record says what each decision is, how much of it draft PR #322 already carries, and what is left for later milestones. #322 is kept to completing its existing foundation. Nothing below it marks "later" is built there.

## What holds for all eleven

- **Authority.** The owner sets the objective, the scope and the resource limits. Agents act inside them. A product decision, more authority, a wider scope or more resources goes to the owner. No agent approves its own access or its own implementation.
- **Resources.** A run has one turn ceiling, the owner's. Its deadline and billing limits apply independently of it. Worker creation stays under the existing worker grant: how many at once, how many in all, which reviewed choices, until when. Remaining resources may be moved between workstreams. The total the owner authorized never grows by it. Billing enforcement is unchanged. A turn allowance never authorizes spending.
- **Recheck at the act.** Whoever is given leadership, a task or a review is checked again at the write that gives it: its eligibility, its permissions, its scope, and that what it replaces is still as it was read. In #322 the write itself confirms the owner's allowance, the scope and what is replaced. Whether a session is open is its agent's to say, and an agent is asked with a wait. For a worker or a reviewer that question is the last thing before the write. For a standby it is asked again inside the write, where its agent can answer without waiting. An agent that can't gives no standby.
- **One accountable holder.** A handoff leaves one leader, one worker that may edit, or a handoff that is visibly pending. A late result cannot complete work twice or overwrite newer work.
- **History stays.** Review history, findings, evidence and answers go with the task through every change of worker, reviewer or leader. A change of reviewer erases no finding and makes no approval.
- **Reuse.** Existing waits, wake-ups, dependencies, restart recovery, the Capability Registry, provider adapters and #319's CI monitoring come first. Before anything is added, a concrete case the existing parts cannot handle is named. No second scheduler and no second source of task state.
- **Unattended.** The engine coordinates with no page connected. Nothing it decides waits for a Workbench poll. #322's rehearsals assert this from the approval of a plan to the end of the run.

## The decisions

| # | Choice | In #322 | Later |
| --- | --- | --- | --- |
| 1 | **A.** One turn ceiling for the run. The leader uses any number up to it and may finish early. | Built. The stepped raise built first is removed. `team_run` only reads: used, limit, left. The owner alone changes the limit. A run that reaches it waits for the owner. | Nothing. B (staged increases) and C (no ceiling) are deferred. |
| 2 | **C.** After a grace time, leadership goes to an eligible session, or to a fresh one within the owner's authorization. | The owner's standby list, the grace time, and a handoff that keeps the plan, tasks and history. The standby is checked again in the designation's own write, by its agent's reading of the session at that moment. | Built since: choosing an eligible existing session that knows the work ([team-autonomy.md](../team-autonomy.md), "When the leader is gone"). Not built: creating a fresh leader, which needs an authorization the owner hasn't given a shape. A and B are deferred. |
| 3 | **C.** The leader creates and replaces workers through the run, across authorized providers and models, and the grant survives a restart. | Worker creation under the owner's grant, Claude Code's blank worker through its adapter, and a created worker found ready by the engine itself. | Built since: the count told to the leader, an alternative among approved choices, the comparison after a restart, the end of every delegation at a restoration, the run's opt-in, the model read and the bar after a difference. Left: one delegation for a run's every task (the owner's), the page, live qualification. |
| 4 | **C.** The leader manages review rounds. An independent third agent arbitrates lasting disagreement. | Review history across reviewers, replacement of a reviewer that is gone, and a verdict taken only from the session that may review at that moment. Two change requests in a row go to the owner unless the run's policy lets its leader manage review rounds. Then the no-progress rule holds the task and an independent arbiter can rule ([team-review-rounds.md](../team-review-rounds.md)). | A wake-up for the arbiter. The leader naming another worker or reviewer itself (decision 5). |
| 5 | **C.** The leader replaces workers and may reassign proactively. | Replacement of a worker that is gone, from the owner's list. The claim of a worker that is there is never taken. The claim of one that is gone is ended by its replacement, as the owner allowed. A worker with a background wait isn't replaced for its silence until the wait was due. A claim's ordinary lapse applies during a wait as at any time. | Proactive reassignment, off until the testing below is done and independently reviewed. Built since, behind its tests and off: no engine an owner starts accepts the term or the act ([team-reassignment.md](../team-reassignment.md)). It awaits the independent review of the tested revision and then the owner's word. |
| 6 | **C.** Background commands and CI are tracked and the right agent is woken. | Waits a holder reports (`waitingOn`: kind, minutes, note), a wake when due, and no replacement on silence alone. | Built since: a wait on a CI check ends at the result of the exact commit it is on, read from #319's monitor, and the estimate is the check-in where nothing can be seen ([team-recovery.md](../team-recovery.md)). Not built: a watcher for local commands, and a failed check holding completion by rule. |
| 7 | **C.** One set of leadership requirements for every provider. Personal succession lists as a separate follow-up. | The same checks for every provider at designation, through each integration's own session source. No provider is named in the shared core. | Built since: eligibility with what is missing and eligible alternatives shown ([team-autonomy.md](../team-autonomy.md), "Who can lead"). Succession lists per user are designed only. A listed preference grants nothing. |
| 8 | **C.** Headless sessions for every capable agent, and the same reviewer session across rounds. | Headless runs told from their own logs, a review told from a run by what its turns could do, shown by project and workstream. Review history keeps the reviewer's session. | Built since: a leader's start, resume and end of a headless session through `team_run` under the worker delegation; the same reviewer session resumed across rounds, else replaced with the reason; shown on the page ([team-headless-sessions.md](../team-headless-sessions.md)). Not built: no real adapter declares headless sessions, so each still needs its own live qualification. |
| 9 | **C.** An optional project coordinator with authority, and a UI designed first. | A coordinator that reads: one consolidated report across workstreams. Its role lets it do nothing in any of them. | The authority below, after the owner reviews the prototype. |
| 10 | **C.** Sessions grouped by agent, and a message that goes only to the exact session shown. | The left column lists sessions by agent. Nothing else. | One prototype with decision 9: one Team page, one composer, a recipient row. Review finding R5-13 is answered there. |
| 11 | **C.** The leader discovers ongoing work and adopts it. | Adoption of a task by the owner, keeping its claim and review history, checked again at the act. | Built since: the leader reads ongoing work with `team_run` `discover` and, where the run's policy says `adoption`, adopts one undisputed task at a time. A disputed task stays where it is and is asked of the owner once ([team-adoption.md](../team-adoption.md#by-the-runs-leader)). Not built: a control on the page to adopt a waiting item. B is deferred. |

## Review rounds, progress and arbitration (decision 4)

A review round makes **measurable progress** when at least one of these holds against the round before it, on the task's own record:

- a blocking finding that was open is closed, with the reviewer's own word or with evidence;
- an acceptance criterion is newly reported met with evidence;
- the proposal answers a finding it had not answered.

A new proposal that changes none of these is not progress. After two rounds in a row without it, the leader does not ask for a third of the same. It investigates, calls for arbitration, changes the approach or replaces the worker. A task that stays blocked is parked with its reason, and independent work continues. The number two is a default to confirm when this is built.

**Arbitration** is by a session that did not implement the work, is not a reviewer in the dispute, and does not lead or coordinate the run. It judges against the original acceptance criteria. Its outcome is binding for a technical disagreement. It may dismiss a finding that nothing supports, and records the evidence for that. It cannot weaken an acceptance criterion, override the owner's policy, or produce an approval nobody gave. Routine re-review stays separate from it.

## The coordinator's authority and independence (decision 9)

Inside an objective, scope and resource limits the owner approved for the project, the coordinator may approve the plans of the workstreams under it, create workstreams, assign their leaders, order the work and move remaining resources between them. A wider scope needs the owner. So does anything that would raise the total authorized.

A coordinator that approves a workstream's plan does not lead, work, review or arbitrate in that workstream. Approval and judgment of the same work stay with different sessions. With no coordinator appointed, each workstream goes on as it does today.

## Claude Code's model (decision 3)

Claude Code's adapter cannot confirm which model a new terminal runs before its first turn. The owner accepts this by an explicit opt-in for each run, covering the choices approved for it. #322 carries the acceptance for each approved choice in the worker grant. Later: the opt-in is taken per run, the model is read after the first turn where the client says it, a difference is recorded, and no further worker is created on a choice that ran another model than approved.

## Proactive reassignment (decision 5)

It stays off until all of these exist and an independent reviewer has reviewed the tested revision:

- repeatable offline fault injection at each step of a handoff: reconnection before, during and after takeover, restart, leader failover, withdrawn permission, pause, exhausted quota, an expired deadline;
- randomized event sequences with reproducible failure traces, and a regression test for each failure found;
- real file writes in isolated workspaces, so a passing claim check cannot hide overlapping edits;
- an evaluation of the decision itself against keeping the original worker, including cases where the right answer is to leave the task alone: unnecessary switches, lost work, completion time, turns used.

## Real-agent qualification, recorded separately

Everything in #322 was exercised with synthetic agents, disposable ledgers and isolated folders. Before any of it is relied on with real agents, each of these needs its own run, and each such run needs the owner's separate authorization because it uses a live provider:

- a leader that reads its turns left and finishes inside the ceiling;
- failover to a standby while a real client is closed and reopened;
- a Claude Code worker started by a leader, and the model it reports after its first turn;
- a real reviewer session resumed for a second round;
- a real background command and a real CI run behind a reported wait;
- a headless review told apart from a run on each client's own logs.

## Later milestones

The owner's order: #322 first, the prototype for decisions 9 and 10 beside it, everything else after. The order proposed for the rest, each with its own independent review:

1. Review rounds, the no-progress rule and arbitration (4).
2. Failover to eligible sessions and common eligibility (2, 7).
3. Worker creation through the run, restart recovery and the model check (3).
4. Background monitoring with #319 (6).
5. Headless sessions under the leader (8).
6. Coordinator authority, grouping and exact recipients, after the design review (9, 10).
7. Adoption by discovery (11).
8. Proactive reassignment, behind its tests (5).

## Ledger versions

#322 adds schema 51. #319 adds 52 and #318 would take 53, if they land in that order. Whichever lands later takes the next free number. The three together were merged locally on 27 December 2026 and upgraded from 50, 51 and 52 to 53 with the same resulting ledger as a new one.

One retained trial ledger of the billing work already says 51 with that work's tables and none of Team's. A version number says what a ledger has only along one line of development. #322 refuses such a ledger as it stands, untouched. Its tested upgrade belongs with #318's renumbering and is not built.
