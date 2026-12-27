# Team autonomy

**Status: in development on `claude/team-next-gen`. Not merged, not deployed, and off until an owner writes a policy.**

A Team run stops and waits for the owner in a handful of well-known places: its turns run out, a worker's
session is gone, nobody is asked to review a proposal, the named reviewer can't review, the leader is gone. Each
has a button on the Team page. Team autonomy lets the owner press those buttons beforehand, for one run, inside
bounds the owner sets and until a time the owner chooses.

Agents provide the intelligence. Agent Connector provides the governance. Nothing here decides what work to do.

## The policy

One policy per run. The owner writes it with the goal, or later. It has:

| Field | What it allows | Bounds |
| --- | --- | --- |
| `minutes` | How long the policy lasts | 5 minutes to 24 hours |
| `turnCeiling`, `turnStep` | The leader may raise the run's turn limit up to the ceiling, by no more than the step at once | Up to 1000, both or neither |
| `workers` | Sessions that may be named in place of a worker that is gone, in the owner's order | Up to 12 |
| `reviewers` | `off`, `any`, `prefer-cross-provider` or `require-cross-provider` | Only sessions the owner already designated to review |
| `standby` | Sessions that may take over leading, in the owner's order | Up to 4 |
| `endGoneClaims` | The claim of a worker that is gone may be ended, so that a stand-in from `workers` can be named | Off unless set |
| `graceMinutes` | How long a session must have been gone before another is named | 1 to 60, default 10 |
| `actsMax` | The most acts under this revision | 1 to 200, default 40 |

Every field is off when it is left out. A policy with only `minutes` allows nothing.

A policy ends by itself at its time, when the run ends, and while the run or everything is paused. The owner can
withdraw it at any moment. Each change is a new revision, and the earlier one is withdrawn in the same statement.
The ledger itself refuses an act under a revision that no longer stands
([src/team-autonomy-schema.ts](../src/team-autonomy-schema.ts)).

Writing a policy creates standing authority, so only the desktop app's owner can. A browser page can read a policy
and withdraw it.

## What is done under it

| Act | Who | When | Through |
| --- | --- | --- | --- |
| `raise-limit` | The run's leader, with `team_run` | Whenever it judges more turns are needed | `TeamRuns.setLimit` |
| `end-claim` | The engine, only with `endGoneClaims` | The session that holds the task is gone for the grace period and the task waits for it | `WorkClaims.revokeClaim` |
| `replace-worker` | The engine | The named worker is gone for the grace period, holds no live claim, and the task waits for it | `TeamRuns.setAgent` |
| `appoint-reviewer` | The engine | A proposal waits and the task names no reviewer | `TeamRuns.setReviewer` |
| `replace-reviewer` | The engine | The named reviewer can't review, ended its turns without a verdict, or is gone for the grace period | `TeamRuns.setReviewer` |
| `failover` | The engine | The leader is gone for the grace period while something waits for it | `WorkClaims.designate` |

Each act goes through the code path the owner's own button uses, so every check that path makes still holds:

- A live claim is never taken away unless the owner set `endGoneClaims`. Without it, a worker whose session closed
  mid-task keeps the task until its claim ends by the project's own rule, which is a day by default. With it, the
  claim is ended as the owner's **End claim** button would end it. A proposal that waits for its review needs
  nothing of its worker, and its claim is left alone.
- A reviewer stays separate from the worker and from every earlier holder. The engine never names the worker.
- A verdict from before a reviewer change no longer completes the task, exactly as when the owner changes it.
- A failover keeps the run, its approved plan, its tasks, claims, reviews and history. A plan the earlier leader
  proposed and the owner hasn't decided goes stale, as with any change of leader.

Each act is recorded with its reason and the revision that allowed it. Every history names the engine for it, with
the session whose call it was for a raise. None names the owner.

"Gone" is the session's own integration saying, as a verdict, that the session isn't there, or its access being
revoked. "Couldn't tell right now" is no verdict, and nobody is replaced on it.

Cross-provider means the reviewer's agent bills to a different provider than the worker's
(the integration's billing declaration, or the agent's id where it declares none).

## What it never does

- It never spends anything and never changes billing. A turn limit counts deliveries. Whether a delivery may cost
  anything is still billing's decision at each one, and Subscription Only still refuses what it refused.
- It grants no access to memory, files or tools.
- It opens no session, and designates no session the owner didn't name in the policy.
- It completes no task and approves no plan.
- It does nothing for a run without a policy.

## The leader's tool

`team_run` is offered only while some run has a policy. It needs a corroborated identity.

- `status`: the turns used, the limit, what a raise could reach now, and what the policy allows until when.
- `raise-limit`: the new `turnLimit` and a short `reason`.

A run at its limit wakes nobody, so a leader raises before the turns run out. It gets a turn whenever a plan is
decided and whenever a task is done, which is when it checks.

## Limits

- A leader that isn't woken before its run reaches the limit can't raise it. The run then waits for the owner, as
  it does today.
- A run for one workstream (ADR 0009) has no failover: its leader holds a scoped grant, which the owner reviews in
  a preview of its own.
- Grok's tool lists are reviewed by themselves and don't declare `team_run`. A Grok leader can't raise a limit.
- The Team page doesn't show or edit a policy yet. See [team-next-gen.md](team-next-gen.md).

## Where it is

- [src/team-autonomy.ts](../src/team-autonomy.ts): the policy, the leader's part and the engine's pass.
- [src/team-autonomy-schema.ts](../src/team-autonomy-schema.ts): the tables and the rules the ledger keeps.
- [src/team-autonomy-tools.ts](../src/team-autonomy-tools.ts): `team_run`.
- `GET` and `POST /api/v1/working-state/autonomy`, and `autonomy` on the run's `start` action.
- [test/team/autonomy.test.ts](../test/team/autonomy.test.ts): each act rehearsed with test agents and a real engine.
