# Team autonomy

**Status: in development on `claude/team-next-gen`. Not merged, not deployed, and off until an owner writes a policy.**

A Team run stops and waits for the owner in a handful of well-known places: a worker's session is gone, nobody is
asked to review a proposal, the named reviewer can't review, the leader is gone. Each has a button on the Team page.
Team autonomy lets the owner press those buttons beforehand, for one run, inside bounds the owner sets and until a
time the owner chooses.

Agents provide the intelligence. Agent Connector provides the governance. Nothing here decides what work to do.

## The turn limit is the owner's

A run has one turn limit: the most turns the whole run may use. The owner sets it with the goal and can change it at
any time on the Team page. Nobody else can: no policy, no leader and no tool moves it. The leader uses any number of
turns up to it, hands them out among the agents by what it asks of them, and finishes early when the work is done.
The limit is a ceiling, never a number to reach. A run that reaches it stops and waits for the owner, as before. The
policy's time and each provider's billing limits apply by themselves, whatever the turn limit says.

An earlier version of this branch let the leader raise the limit in steps, inside a ceiling the owner gave. The owner
decided against it on 27 December 2026 (decision 1A in [ADR 0011](adr/0011-team-autonomy-decisions.md)): one number,
set once, is simpler to reason about, and a staged raise added an approval that protected nothing the ceiling didn't.

## The policy

One policy per run. The owner writes it with the goal, or later. It has:

| Field | What it allows | Bounds |
| --- | --- | --- |
| `minutes` | How long the policy lasts, from the moment it is written. `null` on a change: the end stays where it is | 5 minutes to 24 hours |
| `workers` | Sessions that may be named in place of a worker that is gone, in the owner's order | Up to 12 |
| `reviewers` | `off`, `any`, `prefer-cross-provider` or `require-cross-provider` | Only sessions the owner already designated to review |
| `standby` | Sessions that may take over leading, in the owner's order | Up to 4 |
| `endGoneClaims` | The claim of a worker that is gone may be ended, so that a stand-in from `workers` can be named | Off unless set |
| `graceMinutes` | How long a session must have been gone before another is named | 1 to 60, default 10 |
| `actsMax` | The most acts under this revision | 1 to 200, default 40 |
| `reviewRounds` | The leader manages review rounds, and a task is held after this many in a row without measurable progress ([Review rounds](team-review-rounds.md)) | 0 (off), or 2 to 5 |

Every field is off when it is left out. A policy with only `minutes` allows nothing.

A policy ends by itself at its time, when the run ends, and while the run or everything is paused. The owner can
withdraw it at any moment. Each change is a new revision, and the earlier one is withdrawn in the same statement.
A write names the revision the page showed and says whether that policy stood then (`standing`). Withdrawing and
running out leave the revision as it was, so a form opened before either is refused as stale: it would have put back
everything that ended.

A change keeps the end the policy has. The page sends `minutes: null` unless the owner typed hours, so changing which
reviewers may be appointed five minutes before the end leaves five minutes, however many times it is done. A new end
is only ever one the owner asked for, counted from that moment. With no policy standing there is no end to keep, and
`null` is refused.
The ledger itself refuses an act under a revision that no longer stands
([src/team-autonomy-schema.ts](../src/team-autonomy-schema.ts)).

Writing a policy creates standing authority, so only the desktop app's owner can. A browser page can read a policy
and withdraw it.

### Overnight worker delegation

A [worker delegation](team-workers.md) lasts at most an hour by itself. While a run has a policy, the owner can give
one for longer, up to the policy's own end. It is still the same grant with the same limits on starts, and it ends
with the policy, however short the policy's remaining time made it. A restart no longer ends a delegation that still
stands, and extends none: nothing is done under it until each of its choices was compared again with what the owner
reviewed, and nothing is started again on a guess ([After a restart](team-workers.md#after-a-restart)). A choice
that reads differently needs the owner again. Going back to a checkpoint is something else: it ends every delegation,
and what was started under one still counts ([After going back to a checkpoint](team-workers.md#after-going-back-to-a-checkpoint)).

## What is done under it

| Act | Who | When | Through |
| --- | --- | --- | --- |
| `end-claim` | The engine, only with `endGoneClaims` | The session that holds the task is gone for the grace period and the task's own work waits for it | `WorkClaims.revokeClaim` |
| `replace-worker` | The engine | The named worker is gone for the grace period, holds no live claim, and the task waits for it as its worker | `TeamRuns.setAgent` |
| `appoint-reviewer` | The engine | A proposal waits and the task names no reviewer | `TeamRuns.setReviewer` |
| `replace-reviewer` | The engine | The proposal still waits for the named reviewer's verdict, and for the grace period it could never review, ended its turns without a verdict, or was gone | `TeamRuns.setReviewer` |
| `failover` | The engine | The leader still leads and is gone for the grace period while something waits for it as the run's leader | `WorkClaims.designate` |

Each act goes through the code path the owner's own button uses, so every check that path makes still holds:

- A live claim is never taken away unless the owner set `endGoneClaims`. Without it, a worker whose session closed
  mid-task keeps the task until its claim ends by the project's own rule, which is a day by default. With it, the
  claim is ended as the owner's **End claim** button would end it. A proposal that waits for its review needs
  nothing of its worker, and its claim is left alone.
- A reviewer stays separate from the worker and from every earlier holder. The engine never names the worker, and
  never the run's own leader: it planned the work and handed it out. The owner can still name the leader.
- A verdict from before a reviewer change no longer completes the task, exactly as when the owner changes it.
- A reviewer that gave its verdict keeps it. A reviewer is replaced only while the proposal still asks it for one.
- A failover keeps the run, its approved plan, its tasks, claims, reviews and history. A plan the earlier leader
  proposed and the owner hasn't decided goes stale, as with any change of leader.
- A standby is judged by its session at the moment it is given the run. The engine's last look at the leader
  takes time, so the standby is asked about again inside the designation's own write, from what its agent can say
  without waiting (`openNow`): that the session is open, and in which folder. One that closed or moved meanwhile
  isn't given the run, and the next one is tried. An agent that can't answer without waiting gives no standby, and
  one whose answer is uncertain at that moment is passed over for that pass. Codex and Claude Code answer. Before
  the write the standby's own agent looks up afresh what that answer reads (`lookAgain`), so the run is given on a
  reading made for this decision and on no earlier one. Claude Code's answer needs a start time recorded for the
  session's process and a lookup of that process no older than five seconds. That lookup is one of its own: it asks
  Windows directly and shares nothing with the process checks the rest of the engine keeps. Any row of the session
  that can't be told, a lookup that failed or didn't cover a row, or a registry that couldn't be read whole, makes
  the answer uncertain. What is left is what any reading
  leaves: a process that ends, and whose number another program takes, between that lookup and the write. A run
  given on that goes to the next standby after the grace time. The owner's own designation reads nothing more
  than it did.
- Every act is recorded at a time the policy still stood. The policy is asked about before the act reads anything,
  and once more as the last thing, after the act's own reads and writes, at the time it is recorded at. One that
  ended in between undoes the whole act: nobody is named, no claim is ended, and no run is given.
- A standby leads that run and nothing else. Its designation reaches the run's own tasks only: it can't offer any
  other task of the project, and it doesn't count as leading the project for session organization. The designation
  ends in the statement that ends the run, so the policy leaves no role in the project behind. What was still open
  under it then (an offer, a request bound to one, a review) ends first, on record as the engine's act. To keep the
  session as leader, the owner designates it themselves.
- A leader that is also a worker or a reviewer keeps its run while only that other work waits for it. That task has
  its own replacement rule.
- A run nobody leads is left alone. The owner removed its leader or revoked its access, and the next leader is
  theirs to name.
- A task the owner edited since approving it is left alone until they approve the edit.

Each act is decided again inside its own transaction, at that moment's time and from the ledger as it is then. A
lookup that began before the policy's time was up never acts after it.

Each act is the engine's own. It is recorded with the revision that allowed it and a reason that is one of the
engine's fixed sentences: no agent's text is ever a reason, so a reason names no session. Every history names the
engine for it. None names the owner.

"Gone" is the session's own integration saying, as a verdict, that the session isn't there, or its access being
revoked. "Couldn't tell right now" is no verdict: nobody is replaced on it, and nobody is named on it. A stand-in
is named only when its integration lists it at that moment.

The grace period is of the absence itself. It starts at the first pass that finds the session gone and holds only
while every pass since finds it gone. How long a task waited before that doesn't count. One pass that sees the
session, or can't tell, starts the count again: only time the session was seen to be gone through is counted. The
count is kept in memory, so a restart starts it again too: a restart can delay a replacement and never hasten one.

The engine asks several things before it acts, and they take time. So the session to be replaced and the one to
take its place are both asked about once more after everything else, the session to be replaced last of all, right
before the act is written. A session that came back meanwhile keeps its task, and a stand-in that went is passed
over. Whether a session is there is asked of its integration and can't be read inside the ledger's own write, so
one such question always stands between the last answer and the act. For a failover that includes the lookups the
designation itself makes.

A holder that reported a [background wait](team-recovery.md) is asked for nothing until the wait is due. Until then
nothing waits for it, so it is not replaced and its claim is not ended, however long it has been gone.

A reviewer's grace time is counted for one naming. If the owner names another reviewer and then the first one
again, that is a new naming with a count of its own. The engine reads who leads the run once more inside the write
that names a reviewer, and never names that session.

A reviewer "can never review" when its access is revoked, it has no role that reaches the task, it isn't separate
from the task's holders, or its client has no review tool. Where separation can't be told right now, the reviewer
stays, whatever else the task is listed for. The time is counted for each reviewer by itself: one the owner names
in another's place starts its own. A stand-in passes the same checks, the review tool included, before it is named
and again in the transaction that names it.

Cross-provider means the reviewer's agent bills to a different provider than the worker's
(the integration's billing declaration, or the agent's id where it declares none).

## What it never does

- It never spends anything and never changes billing. A turn limit counts deliveries. Whether a delivery may cost
  anything is still billing's decision at each one, and Subscription Only still refuses what it refused.
- It never changes a run's turn limit.
- It grants no access to memory, files or tools.
- It opens no session, and designates no session the owner didn't name in the policy.
- It completes no task and approves no plan.
- It does nothing for a run without a policy.

## The leader's tool

`team_run` is offered only while some run has a policy. It needs a corroborated identity. Its action `status` reads
and changes nothing: the turns used, the limit, the turns left, and what the policy allows until when. Its other
actions are for review rounds the leader manages and for an arbiter, and do nothing unless the run's policy says
`reviewRounds` ([Review rounds](team-review-rounds.md)). Any other action, and any argument an action doesn't
take, is refused as invalid.

A run at its limit wakes nobody. A leader that sees the turns left won't cover the work left says so in its report,
which the owner reads. It gets a turn whenever a plan is decided and whenever a task is done, which is when it looks.

## Limits

- A run for one workstream (ADR 0009) has no failover: its leader holds a scoped grant, which the owner reviews in
  a preview of its own.
- Grok's tool lists are reviewed by themselves and don't declare `team_run`. A Grok leader isn't told its turns left.
- A leader of a run without a policy isn't offered `team_run` either, so it isn't told its turns left.
- The page's forms weren't driven in a browser test. Their rules are tested by themselves
  (`test/team-autonomy-view.test.ts`), and the routes they call are rehearsed.

## On the Team page

- **With the goal.** The start form has a "Without asking" part, off by default: for how many hours, and which
  reviewers may be appointed. It is sent with the goal as one decision. It is allowed for that goal and that leader:
  when another goal is put in its place (from another message, or an earlier goal put back) or another leader is
  chosen, it is off again until the owner ticks it for that one, and the form says so. The owner's own edit of the
  goal's words keeps it.
- **While the run goes on.** The overview has a "Without asking" section. Opened, it reads how the policy stands,
  what it allows, and each step taken under it with Agent Connector's reason. The owner can change it, name
  stand-ins for a worker and for the leader, or withdraw it.
- **Changing one thing changes nothing else.** The form shows everything the policy says, both of its limits
  included (how long a session must be gone, and the most steps), and sends all of it back. Its hours are empty,
  which keeps the end the policy has: only hours the owner types set a new end. Over a policy the owner withdrew or
  whose time passed it opens with nothing allowed: what was withdrawn is never offered back as chosen. A session the
  policy names that the page no longer lists is still shown, so it can be taken out.
- **The report.** A "Report" section of its own, beside it, shows the project's last 12 hours
  ([team-report.md](team-report.md)). It stays after the run has ended.

Allowing and changing work in the desktop app only, as the engine says where it refuses. Withdrawing works anywhere.

## Where it is

- [web/src/TeamAutonomy.tsx](../web/src/TeamAutonomy.tsx) and
  [web/src/team-autonomy-view.ts](../web/src/team-autonomy-view.ts): the page's section and its words.

- [src/team-autonomy.ts](../src/team-autonomy.ts): the policy, the leader's read and the engine's pass.
- [src/team-autonomy-schema.ts](../src/team-autonomy-schema.ts): the tables and the rules the ledger keeps.
- [src/team-autonomy-tools.ts](../src/team-autonomy-tools.ts): `team_run`.
- `GET` and `POST /api/v1/working-state/autonomy`, and `autonomy` on the run's `start` action.
- [test/team/autonomy.test.ts](../test/team/autonomy.test.ts): each act rehearsed with test agents and a real engine.
