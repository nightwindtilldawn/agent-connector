# Headless sessions a leader manages, and the same reviewer across rounds

**Status: in development on `claude/overnight-execution` (PR #367). Not merged, not deployed. Tested only with test agents
and stand-in adapters: no real adapter declares headless sessions yet, so nothing here starts a real client today.**

This is the later part of decision 8 of [ADR 0011](adr/0011-team-autonomy-decisions.md). The first part,
[Headless runs](team-headless-runs.md), only shows sessions that a command started. This part lets a run's leader
ask the engine for such a session, and lets the engine take a reviewer's session up again for the next review round
instead of naming another reviewer.

Everything here is off unless the owner gave a [worker delegation](team-workers.md) for the task. There is no second
grant, no second way to create a session and no new table. A headless start is a delegated worker creation, and a
resume is one more start under the same delegation.

## What an adapter declares

An adapter that can run sessions with nobody at them says so in the contract every delegated start already goes
through (`NativeStart.headless`, `src/native-start.ts`):

| Part | What it does |
| --- | --- |
| `open` | Starts a new headless session in the reviewed folder, with the reviewed model and settings |
| `resumable` | Says whether a session is one of its headless ones and its conversation is still there |
| `resume` | Starts the client again on that same conversation |
| `end` | Optional. Told when the leader ends a session, so the adapter can let go of what it kept for it |

The engine reaches these only through the reviewed start the owner's delegation holds, so each call passes the same
checks as any delegated start: billing, the project, the installation, the grant's lifetime, and the caller's own
check right before the client is reached. What the adapter declared is read when the owner reviews the choice. An
adapter that declares none, or changes what it declares afterwards, has no headless sessions for that delegation.
Provider names, command lines and locations stay in the adapters.

## What a leader can ask

The leader uses `team_run`, the tool it already has. The three actions are listed only while a worker delegation
stands. Each takes the run, designation, task and revision from `list_tasks`, the grant from `team_workers list`, and
a request id of the leader's own.

| `action` | Also takes | What happens |
| --- | --- | --- |
| `start-session` | `provider`, `model` | A delegated creation on a choice that `team_workers list` marks `headless` |
| `resume-session` | `creation` | The same session is started again. Nothing new is made |
| `end-session` | `creation` | The session is released once it is idle and holds nothing, and its adapter is told |

A start is a worker creation by every rule in [Delegated workers](team-workers.md): the same grant, both bounds, the
same reviewed choices and model rules, the same receipt, and the same rules after a restart. That includes the rule
that nothing is created while the task's named worker is available. A resume counts one against the grant's total
starts. It needs no place among those at once, because its session holds one already.

A request is refused with a code and a sentence that says why. The ones that are new here:

| `code` | Why |
| --- | --- |
| `headless-unsupported` | The choice's adapter declares no headless sessions |
| `not-headless` | The creation named is an ordinary worker |
| `session-ended` | The session was ended or released. An ended session is never taken up again |
| `session-held` | Its start, or a resume of it, is held as uncertain until the owner has looked at it. Until then it is neither taken up again nor ended |
| `session-resuming` | Another resume of it is on its way to its client. Until that one has answered it is neither taken up again nor ended |
| `session-gone` | Its client no longer has that conversation |
| `session-open` | The session is there now, so nothing is resumed |

The rest are the worker tool's own, such as `grant-expired`, `worker-limit`, `worker-available` and `request-reused`.

Only the session that leads the run, under that run's delegation, can resume or end a session, and only one that
delegation started. A session from another run or another workstream is refused.

## The same reviewer across rounds

When a proposal waits for the reviewer its task names and that session is gone, the engine first tries to take the
same session up again. It does so only if all of these hold:

- the task has a worker delegation that stands and that the engine holds (after a restart, only once the leader's
  next call had it compared again);
- one of its choices is for the session's own adapter, as the owner reviewed it, and that adapter says the session is
  one of its headless ones and can be resumed;
- the delegation's bounds leave room for one more start.

Then the session is resumed. Nobody is named in its place, no role changes, and the resume counts as one start. With
no delegation for the task, nothing of this applies and nothing is recorded.

If the session can't be resumed, what happened before still happens: after the owner's grace time another designated
reviewer is named under the [autonomy policy](team-autonomy.md), or the task waits for the owner. The reason goes
with the record.

The run's history says which it was, in an event named `reviewer-round` with the task, the proposal, the session,
`outcome` (`resumed` or `not-resumed`) and, for the second, a `reason`:

| `reason` | Meaning |
| --- | --- |
| `gone` | Its client no longer has that conversation |
| `no-capability` | Its adapter declares no headless sessions |
| `choice-unavailable` | The delegation has no usable choice for the session's adapter now |
| `grant-ended` | The delegation was revoked, ran out, or is for another state of the task |
| `grant-inactive` | The delegation stands and was not compared again since a restart |
| `run-not-ready` | The run can start nothing now |
| `worker-limit`, `resource-limit` | The delegation's bounds, or the computer's own limit on starts, are reached |
| `start-refused` | Its client refused the start three times |
| `start-cancelled` | A restart cancelled the attempt before it reached the client |
| `start-uncertain` | A resume of this session is held for the owner: this round's, another round's, or one the leader asked for |
| `already-resumed` | It was resumed once for this round already |
| `model-differs`, `model-not-accepted` | The choice's model rules stop a start on it |

When a replacement follows, the `replace-reviewer` act keeps the reason as `notResumed`.

## Asked twice, done once

- A leader's request is found by its caller and request id in `team_worker_requests`. The same request again is
  answered its receipt and starts nothing. The same id with other input is refused (`request-reused`).
- The engine's own resume is written under the caller `engine`, which is no session's key. Its request id is made
  from the proposal and the session, so one round has one resume, also after a restart. Only an attempt that the
  client refused before it was reached is asked for again, three times at most.
- A restart cancels a start or resume that never reached its adapter. One that may have reached it is held for the
  owner and is never started again by the engine. A resume the owner releases from that state is not counted as
  resumed.
- Every check is made again inside the write that reserves the start, and again right before the client is reached.

## One resume of a session at a time

A session's client is reached for one resume at a time, whichever request id asks and whoever asks: the leader, or
the engine for any round. This is read from `team_worker_requests` inside the write that decides, so it also holds
after a restart.

- While a resume of a session is on its way to its client, another resume of it is refused (`session-resuming`), the
  session is not ended by `end-session` or by `team_workers retire`, and the owner's own release of its creation is
  refused until that resume has answered. The engine's round for it does nothing and records nothing meanwhile.
- While a resume of a session is held as uncertain, another resume of it is refused (`session-held`), and so is
  ending it. The engine's round for it is recorded as not resumed, `start-uncertain`. Nothing reaches the client and
  nothing more is counted.
- A resume can be held as uncertain while its client is still being reached: the leader cancelled the resume itself,
  or its delegation was revoked or ran out. The ledger then says held, and the adapter's call has not come back.
  Until it has, the owner releases neither that attempt nor the session's creation. Once the client has answered,
  both are the owner's to release, in either order. The attempt stays held: nobody says it was made.
- When the owner has looked and released the uncertain attempt in Worker delegation, a new request takes the session
  up or ends it. A request that was refused meanwhile stays refused under its own id.
- While a session's client is being told that the leader ended it (`end-session`), the engine takes that session up
  for no round. Its place is given back already. When the client has answered, a round for it is decided as before.

So a resume always ends with its session's creation still standing, an attempt the owner has to check is never
followed by a second one for the same client, and nothing of a session is released while an adapter's call for it
has not come back.

What the engine knows of a call that has not come back, it knows only while it runs. After a restart a resume that
was on its way is held as uncertain, and the owner decides about it and about the session with the client in view.

The engine's own row puts nobody on the author's side of a review: review separation is read from sessions' rows only.

## On the page

In a task's row on the Team page, once the task has had two review rounds, each round is listed with its reviewer,
its verdict and one of: first review, same reviewer session, same reviewer session resumed, or reviewer replaced. A
replacement the engine tried to avoid also says why the earlier session wasn't resumed. The run's tasks carry this as
`reviewRounds`. It is read from the verdicts and the `reviewer-round` events and decides nothing.

In Worker delegation, a resume appears as a request of its own, marked with the session it resumed and whether the
leader or the engine asked.

## Limits

- No real adapter declares headless sessions. Each one needs its own qualification with the owner present before it
  does.
- A delegation is for one task, as before. The engine resumes a reviewer only for a task that has one.
- A leader starts a headless session only where it could create a worker, so not while the task's named worker is
  available.
- The engine's resume is not counted against the autonomy policy's number of acts. It counts against the delegation.
- `team_workers retire` on a headless creation releases it and does not tell the adapter. `end-session` does.
- `team_workers cancel` on a headless creation still holds it for the owner while a resume of it is on its way. The
  resume then ends as made, with its creation held and its place kept.

## Tests

`test/team-workers.test.ts` (the section on headless sessions), `test/native-headless.test.ts` (the adapter
contract), `test/team/headless-review.test.ts` (rehearsals: two rounds with the same resumed reviewer, a reviewer
that must be replaced, and a leader's request through `team_run`), `test/team-view.test.ts` (the page's words).
