# Team autonomy

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December, and off until an owner writes a policy.**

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
| `succession` | `listed`: only the standbys may take over. `familiar`: after them, a session that knows the run's work may | `listed` unless set |
| `workstreamHandoff` | For a workstream's run only: that it may be handed on at all, to a successor given the role its leader holds (`role`), and whether that may end the offers and undecided reviews open under that leader (`endOpen`) | `null` unless set. Refused for a whole project's run, and for any role but the leader's |
| `endGoneClaims` | The claim of a worker that is gone may be ended, so that a stand-in from `workers` can be named | Off unless set |
| `replaceStopped` | A worker or leader that is there but has stopped is replaced as one that is gone is ([A session that has stopped](#a-session-that-has-stopped)) | Off unless set |
| `graceMinutes` | How long a session must have been gone, or have stopped, before another is named | 1 to 60, default 10 |
| `actsMax` | The most acts under this revision | 1 to 200, default 40 |
| `reviewRounds` | The leader manages review rounds, and a task is held after this many in a row without measurable progress ([Review rounds](team-review-rounds.md)) | 0 (off), or 2 to 5 |
| `coordinatorWakes` | For a workstream's run: the most times it pays a turn to wake the project's coordinator ([Waking the coordinator](#waking-the-coordinator)) | 0 (off), or up to 20 |
| `arbiterWakes` | The most times the run pays a turn to wake an arbiter its leader asked. Does nothing without `reviewRounds` ([Waking an arbiter](#waking-an-arbiter)) | 0 (off), or up to 20 |
| `adoption` | The leader may bring a task that is already under way into the run, as it is, one at a time. A disputed task stays where it is and waits for the owner ([Adoption by the run's leader](team-adoption.md#by-the-runs-leader)) | Off unless set |

Every field is off when it is left out. A policy with only `minutes` allows no act. It changes one thing about who is
asked: while any policy stands, tasks that wait for each other are the leader's to sort out before they are the
owner's ([A blocked worker](team.md#a-blocked-worker)).

One more term is built and **not available**: `reassignments`, which would let the run's leader hand a task to
another session while its worker is there. No engine that Agent Connector starts accepts it: a policy that says it is
refused with `not-qualified`. It stays so until its testing has been independently reviewed and the owner then turns
it on ([Proactive reassignment](team-reassignment.md)).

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

It ends with its leader. Only where the owner ticked it in the delegation does it go on, with the same limits and
end, and only with the session this policy makes the leader
([When the leader changes](team-workers.md#when-the-leader-changes)).

## What is done under it

| Act | Who | When | Through |
| --- | --- | --- | --- |
| `end-claim` | The engine, only with `endGoneClaims` | The session that holds the task is gone for the grace period and the task's own work waits for it | `WorkClaims.revokeClaim` |
| `replace-worker` | The engine | The named worker is gone for the grace period, the time before the engine ended its claim on this task included. It holds no live claim, and the task waits for it as its worker | `TeamRuns.setAgent` |
| `offer-again` | The engine, only with `replaceStopped` | The named worker declined the task's offer or let it expire, the grace period is over, nobody of `workers` can take the task, and that worker is there, in no turn, and holds and is offered nothing in any project. Three times at most for a task and its worker | `WorkClaims.offerAgainUnder` |
| `appoint-reviewer` | The engine | A proposal waits and the task names no reviewer | `TeamRuns.setReviewer` |
| `replace-reviewer` | The engine | The proposal still waits for the named reviewer's verdict, and for the grace period it could never review, ended its turns without a verdict, was silent with a request that may not have reached it, or was gone | `TeamRuns.setReviewer` |
| `failover` | The engine | The leader still leads and is gone for the grace period while something waits for it as the run's leader. With `replaceStopped`, also one that has stopped. For a workstream's run, only with `workstreamHandoff` | `WorkClaims.designate`, or `WorkClaims.succeed` for a workstream's run |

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

A worker whose claim the engine ended has been gone for that time already. The count goes on over that, and its task is
given to another one at the next pass, not after a second grace period. If the worker is seen again in between, it
starts anew, and a claim that was ended earlier shortens nothing.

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

### A session that has stopped

A session can be there and still do nothing more. Without `replaceStopped` its work waits for it, or for the owner.
With it, a worker or a leader has stopped when one of these is so, and has been for the grace time:

- Its provider stopped its last turns, and what the run waits for is held for that
  ([When a provider stops a session](team.md#when-a-provider-stops-a-session)). The time runs from the first of them, but
  never from before the session got this part: what stopped it earlier doesn't cost one you name now its grace time.
- It was asked twice and left the work, so the task is listed as `stalled`.
- It has been silent with a wake-up that may or may not have arrived, as when the engine ends while it hands one over.
  That one is never sent again and nothing else reaches the session until it reads its tasks, so its part would wait
  without end. It may be at work in a turn that no record tells of, so it is left alone for half an hour after the
  wake-up, whatever the grace time and whatever other turn it had since. Nothing is done twice if the message did
  arrive: the session may no longer take what was given to another. A pass that can't tell whether the session is there
  replaces nobody.
- It went away with such a wake-up. This needs no `replaceStopped`: the session is gone.

A reviewer that is silent so is replaced under `reviewers`, as one that ended its turns without a verdict is. Nobody
takes the place of the project's coordinator or of an arbiter: what such a wake-up holds there waits for the owner.

A worker whose hands are full may turn a task down that is offered to it. That task would wait for the owner although
its worker has time an hour later. So it is offered to the same session again once that holds nothing and is offered
nothing any more, where nobody the owner listed can take it first. The owner approved that session for that task, and
this names no other. After the third time the task is the owner's. An offer that the owner or a leader ended, and a
task that was claimed since and given back, or whose claim ended, are never offered again by this.

What is then done is what is done for a session that is gone, by the same acts, with the same checks, limits and
record. A live claim is ended only with `endGoneClaims`, and only if a listed session can take the task at that
moment. A session in a turn is never taken to have stopped, by its turn records or by what its client shows when it is
asked, right before the act once more. That holds for a reviewer too: one that was listed for ending its turns without
a verdict, or whose provider had stopped it, and that is at work again keeps its review. Once it has taken the review
up, its grace time begins there.

Nobody is named who can't help. A session whose own provider stopped it is passed over while it waits, and one that a
wake-up may not have reached is passed over until that is settled. So is every
session of an agent whose last known turn ended at a usage limit: it is likely the same account. To keep a run going
over a limit, list sessions of another provider. Which account a session uses, and what it may spend, stays as it is.

A session that was replaced keeps its access and its role. Its claim ended and the task names another, so a late
report or proposal of its own is refused.

## Who can lead

Leading a run asks the same things of every session, whichever agent it is a session of
([src/team-leadership.ts](../src/team-leadership.ts)). Nothing in that list names an agent, a version or a file.
Each requirement is answered from what the engine already knows of the session, as met, missing, or not known now:

| Requirement | Met when | Read from |
| --- | --- | --- |
| `open` | Its agent lists it as an open session now | The session source's own verdict, the one a failover goes by |
| `access` | The owner hasn't revoked its access | The access record every call is asked |
| `scope` | Its folder is in the run's project, and for a workstream's run the workstream is active, not hidden from agents, and the project's folder can be verified | The project's folders and the scoped grant's own checks |
| `tools` | Its client is given every tool that leading this run takes (`list_tasks` always, `propose_plan` while the run has no approved plan, `assign_task` where the project lets a designated session offer tasks), and its own client reported a tool list that is the engine's list as it stands now and has each of them | The dispatcher's reading of what a call would be let through to. Then what the session's own client reported ([MCP readiness](mcp-readiness.md), `advertised`). The Capability Registry's record of its agent's clients only words the answer |
| `identity` | Its calls were last identified at the level a leader's calls need | The identity the engine last observed for it |
| `free` | It has no part in another run, and no handoff that isn't settled | The same records a change of leader checks |
| `apart` | It doesn't judge this run's work: it isn't named to review one of its tasks, took no review of one, arbitrates no dispute over one, isn't designated to review in this part of the project, doesn't coordinate the project, and approved no plan of the workstream | The run's tasks, reviews, designations and the coordinator's approvals. Who arbitrates is read through one seam (`LeadershipDeps.arbitrates`), filled where decision 4's record exists |

"Not known now" is no verdict on a session. A session that never called has no observed identity.

That a client is given a tool is not that it has it. A client that listed no tools, or listed them before the list
changed, calls none of the newer ones, and Team's tools are among those that come and go. So `tools` is met only on
evidence of that very session: a relay tied to it reported a list, lately, that is the engine's list as it stands.
A current list without a tool the run takes is missing, and so is a connected client that listed nothing. Everything
else isn't known: no report tied to the session, a report gone stale (90 seconds), or a list from before the tools
changed. A connected client reports by itself, every 30 seconds, and lists again when it is told the list changed.
A session whose client isn't running now therefore isn't known to have the tools. The Capability Registry's record is
of an agent's clients on this computer and never of one session: it makes nobody eligible, and neither does a file
check or a version result, which aren't asked.

The reading refuses nothing. `GET /api/v1/working-state/leadership` answers it for the owner, for a run (`run`) or
for the part of a project where one would be started (`project`, `scope`), with the session asked about (`session`)
and up to eight sessions of the project that meet every requirement now. Those that know the run's work come first
and are marked. The owner may still name any session: the write that gives a run makes the checks it always made,
and no new one. A project coordinator reads the same for the sessions the owner listed for it to name, with
`team_coordinate` called with `eligibility: <workstream>` and no act. Naming a leader under its authority refuses
exactly what it refused before.

## When the leader is gone

A failover considers, in this order:

1. The owner's `standby` sessions, in the owner's order.
2. Only with `succession: "familiar"`: the sessions that know the run's work, most familiar first.

A session knows a run's work by the run's own records, in this order. Which agent it is of plays no part, and
neither does where the page shows it:

1. It led this run before, and the engine handed the run on when it was gone. Newest first.
2. It holds or held a claim on one of the run's tasks while the run went on. Newest claim first.
3. The plan names it as the worker of one of the run's tasks. In the plan's order.
4. For a workstream's run: it has or had a role for that workstream. Newest first.

A session that led this run and stopped leading it in any other way than the first is in no place at all, whichever
record would put it in one: the owner named another in its place, a coordinator did, or its role ended (removed, its
access revoked, its workstream suspended). The engine doesn't put back what anybody else changed. The records of
places 2 to 4 keep such a session, so the bar is on the whole order. A reviewer of the run's work can be in the last
place by its role, and is never named, because it isn't `apart`.

Each session considered must be there now and must miss none of the requirements above. For a session the owner
listed, what isn't known now doesn't count against it, with one exception: the owner named it for exactly this, and
the write still makes every check of its own. The exception is `tools`. A run handed to a session whose client
can't call what leading takes is a run nobody leads, so that takes evidence whoever listed the session, and a standby
whose client hasn't reported the current tool list is passed over and shown as such. For a session the engine chose
because it knows the work, whatever isn't known now counts as missing: the engine names nobody on a guess. One that
falls short leaves the next its turn.

Readings are made again at the last moment. The successor's tool list is asked for once more before the write, and the
gone leader once more after it: one that came back keeps its run. And everything that can be read without waiting is
read again inside the write that gives the run. What the successor's client reported of its tools is part of that, so
a report that went stale while the leader was asked for, or a list from before the tools changed, gives no run. Nor is
a session named that lost its access, took a review or joined another run meanwhile. A session the owner didn't list
must also still know the run's work in that write: if its only connection ended meanwhile, such as a task the owner
gave to another, nobody is named and the next pass reads the order anew.

The successor continues the same run. The approved plan, the tasks and who is named for each, every claim, review
and open finding, the turns used and the turn limit, the policy's end and its count of acts all stay as they are.
Nothing is copied and nothing is started again. One statement ends the earlier leader's designation, makes the
successor's and gives it the run, so the run has one leader before it and one after it, also when the engine stops
at any point. A leader that returns after the handoff leads nothing: its designation ended, and its calls under it
are refused. It is then the first that knows the run, should the run pass on again.

### A workstream's run

A workstream's run is handed on only on the owner's word for that run: `workstreamHandoff` in the policy that
stands. A list of standbys alone never handed such a run on, and still doesn't. A policy written before this term
existed has none, so upgrading changes nothing for it: the run waits for the owner, and nothing is said to wait.

The word is explicit because of what the handoff ends. The successor is given the owner's scoped grant for that
workstream, and that grant ends the gone leader's role for it. Offers and undecided reviews open under that role end
with it. So the owner says two things, and the page shows both before they tick:

- **The role.** The write names the role the run's leader holds (`AutonomyView.scoped` reads it). The engine
  refuses any other, keeps the role's actions as they are then, and hands the run on only while the leader's role is
  still that one with those actions. Otherwise the run waits, and the view says `held: "role-changed"`.
- **What may end.** With `endOpen: false`, the run isn't handed on while an offer or an undecided review is open
  under its leader: it waits, with `held: "open-work"`, and nobody is considered. The write checks it once more, so
  an offer opened in between holds the handoff too. With `endOpen: true` they end with the role, on record as the
  engine's act.

The run stays in its workstream. The grant is for that workstream alone, for that run, and only if the designation it
would end is exactly the one that led the run when it was read. A session that leads another workstream's run isn't
`free`, so it isn't taken. The start form sends no such word: a run that doesn't exist yet has no leader whose role
could be named. The owner allows it in the run's own "Without asking" section.

**No session is created to lead.** When nobody that exists can lead, the run keeps its leader and waits for the
owner. The policy view says so while it lasts (`handoff`): who leads and is gone, since when, whether the grace time
still runs (`grace`) or nobody could be named (`no-successor`), each session that was passed over with what it
lacks, `held` where a workstream's run is held whoever would be named, and `fresh: "not-authorized"`. A policy has
no term that allows creating a leader, and a [worker delegation](team-workers.md) is not one: the run's leader asks
for it, for workers, and a restart ends it. What it says is of the policy revision and the leader it was found under:
once the owner writes another policy, nothing of the one before is shown, also by a pass that was still looking. The
handoff view is kept in memory like the grace count. After a restart
it is absent until a pass has looked.

## Waking the coordinator

Off unless the owner sets `coordinatorWakes` for a run. Without it a [project coordinator](adr/0012-project-coordinator-and-team-conversation.md)
reads what waits for it when it next has a turn. With it, a run may start that turn, and pays for it: one of the run's
own turns for each wake-up, within its turn limit. The number is the most this run pays for, over the whole run. One
that definitely never arrived gives its turn and its place back. One nobody can tell of keeps both.

**What wakes it.** Only a decision that is the coordinator's to make at that moment, under an authority that stands
and covers the run's workstream:

| Reason | Arises when | Gone when |
| --- | --- | --- |
| `coordination-asked` | The run's leader records a request with `ask-coordinator` | It was answered, taken back or lapsed |
| `coordination-plan` | An agent proposed a plan, and this coordinator may approve it (`plans`, and it has had no part in the workstream) | The plan was decided or replaced. It waits while the run is paused, the workstream is hidden from agents, or the plan couldn't be created as it is written |
| `coordination-turns` | The run has one or two turns left and unfinished work, the authority has `turns`, and another run in scope has a turn to give. Not for a run at 1,000 turns, the most a run may have | The limit changed, the work is done, or nobody has a turn to give |

A plan the owner wrote or edited is the owner's to decide: it wakes nobody, and the coordinator neither reads nor
approves it. Nor does progress, a note, a finished or a stalled
task, CI, or a notification: those stay in what the coordinator reads anyway. When the coordinator answers a request,
the leader that asked is told the same way (`coordination-answered`), as with any other of its own run's wake-ups.

**No polling.** Each reason arises inside the write that creates it: the request, the plan, the turn that was counted,
the policy, the authority, or what gave another run turns to spare (a limit, a move, a new run, a turn given back).
What the coordinator's own move leaves its two runs with is no reason. No model is asked whether there is something to do. The engine's pass only delivers what
has arisen.

**One wake-up for many.** What comes within a minute goes together. A decision is told once. A coordinator in a turn
isn't sent a second prompt: `list_tasks` and `team_coordinate` show what waits, in the same turn, also beside each
act's answer. What was shown there is settled in every run of the project and costs nothing. What the coordinator
couldn't decide at that moment isn't settled by being named: it is told once it can be decided. That is so for a
plan of a paused run or a hidden workstream, for one that couldn't be created as it is written (it names a session at
work in another run, say), for turns only a paused run could give, and for everything while everything is paused. Only what it never saw is sent after the turn. Nothing is steered into a turn that is already running.

**Little to read.** The wake-up is a fixed sentence that names `team_coordinate`, whose reading has what the
coordinator decides by: the ids, the numbers, what leaders ask, and the tasks of a plan it may approve, with nobody in
them named. Plans share 12,000 characters of one reading. The tasks of one that doesn't fit are read by calling the
tool with its id as `plan` and no act. What may be read and what may be approved is one rule, asked at that moment: no
plan is shown, and none approved, under an authority that was withdrawn, has expired or is stopped for now. What
stands in the way of creating a plan is asked of the module that approves it, as the owner's page asks it. The
coordinator is told that something does, and the owner's page says what. The wake-up doesn't send the session through the project's whole task list. A
session whose client doesn't offer that tool isn't woken: the wake-up waits as `not-ready`.

**What stops it.** The reason, the authority at its revision, the coordinator's designation and the run's policy are
read again when the wake-up is decided, when the turn is reserved and right before the handoff, and storage refuses the
charge where they don't hold. A pause, the run's turn limit, billing, the session's access and its folder hold it as
they hold any wake-up. It raises no limit, and nothing here spends anything a provider's own settings don't allow.

**What it came to.** The Team page's "Coordinator wake-ups", and `wakeups` in `GET /api/v1/working-state/coordination`,
say how many each run paid for and why one waits, and for the last 24 hours how often the coordinator and the leaders
were woken and the tokens of the turns that followed: input, input from the cache and output, as each client's own log
counts them. A turn whose tokens aren't known is counted as not measured, never as none. One is measured once it is
over: when its log says so, or, where a client's log has no end for a turn, as soon as that client is seen idle. What is
counted at the moment the session's next turn begins is that turn's.

## Waking an arbiter

Off unless the owner sets `arbiterWakes` for a run, next to the coordinator's term in the form. An
[arbiter](team-review-rounds.md#arbitration) has no part in the run that asks it, so without this it reads what it is
asked when it next has a turn of its own. With it the run may start that turn and pays for it, by the rules of the
coordinator's wake-ups: one of the run's own turns for each, within its turn limit, at most the number over the whole
run. One that definitely never arrived gives its turn and its place back. One nobody can tell of keeps both, and is
never sent again. It works in both modes, for a whole project's run and for a workstream's.

| Reason | Arises when | Gone when |
| --- | --- | --- |
| `arbitration-asked` | The leader asked this session to rule. Once for each request. A policy that allows it asks again for the requests that are open then | It was ruled on, its time passed, its hold ended or went to the owner, or the session could no longer rule. It waits while the run is paused, and while the session has a part in another run |
| `arbitration-answered` | For the run's leader: the arbiter ruled, or its time passed. An ordinary wake-up of the leader, which doesn't count against `arbiterWakes` | The leader read it, or, after a time that passed, the task is no longer held or somebody else was asked |

- **The arbiter gets nothing by being woken.** It isn't added to the run, leads nothing and may do what it could do
  before: read the request and rule on it. The wake-up is a fixed sentence that names `team_run`. A session whose
  client doesn't offer that tool isn't woken: the wake-up waits as `not-ready`.
- **What is asked is asked again** when the wake-up is decided, when the turn is reserved and right before the
  handoff: the request, the policy, the count, and that the session still holds the role and had no part in the work.
  Storage proves at the charge that the turn belongs to the run that asked. Where one of these doesn't hold, nothing is
  sent and the turn comes back.
- **A session at work isn't sent a second prompt.** `list_tasks` says what waits under `arbitration`, in the turn it has.
- **The leader is told at once what to expect.** The answer to `arbitrate` says in `wakesArbiter` whether the arbiter
  is woken and how many wake-ups are left, or why it isn't.
- **A time that passes is written by the engine's own pass**, for every run, whatever its policy says of wake-ups, and
  also after a restart.

## What it never does

- It never spends anything and never changes billing. A turn limit counts deliveries. Whether a delivery may cost
  anything is still billing's decision at each one, and Subscription Only still refuses what it refused.
- It never changes a run's turn limit.
- It grants no access to memory, files or tools.
- It opens and creates no session. It designates no session the owner didn't name in the policy, unless the policy
  says a session that knows the run's work may lead.
- It completes no task and approves no plan. A task the leader adopted is completed by the owner.
- It does nothing for a run without a policy.

## The leader's tool

`team_run` is offered only while some run has a policy. It needs a corroborated identity. Its action `status` reads
and changes nothing: the turns used, the limit, the turns left, and what the policy allows until when. Its other
actions are for review rounds the leader manages and for an arbiter, and do nothing unless the run's policy says
`reviewRounds` ([Review rounds](team-review-rounds.md)). `discover` reads what is under way outside the run in the
part of the project the leader leads, and changes nothing. `adopt` brings one such task into the run, only where the
policy says `adoption` ([Adoption by the run's leader](team-adoption.md#by-the-runs-leader)). `status` says under
`allowance.adoption` whether it does. Any other action, and any argument an action doesn't take, is refused as
invalid.

`status` also answers, under `unattended`, what would stop the run if nobody were there, as far as the leader can do
something about it ([The unattended check](team-overnight.md)). It is a reading of that moment and allows nothing.

A run at its limit wakes nobody. A leader that sees the turns left won't cover the work left says so in its report,
which the owner reads. It gets a turn whenever a plan is decided and whenever a task is done, which is when it looks.

## Limits

- No session is created to lead a run. Where nobody that exists can lead, the run waits for the owner.
- A successor isn't given the [worker delegation](team-workers.md) the earlier leader had, unless the owner ticked
  that in the delegation itself ([When the leader changes](team-workers.md#when-the-leader-changes)). Otherwise it
  asks the owner again.
- A session's identity is the one last observed for it, within the time those records are kept. One that hasn't
  called within it isn't known, and the engine doesn't choose it by itself.
- A run is handed only to a session whose client is connected and has reported the current tool list. A session
  that is open but whose client isn't running, or a client that doesn't list again after the tools changed, isn't
  handed a run, listed or not. A relay several sessions share is tied to one of them only by that session's own
  call, so such a session is known to have the tools only for as long as that call's grant lasts.
- Which clients report their list, and how soon after a change, was rehearsed with test agents only. No real
  client's behaviour was measured for this.
- A workstream's run can't be allowed to be handed on with the goal. The owner allows it once the run exists.
- The grace time and the handoff view are kept in memory. A restart starts the count again and shows no handoff
  until a pass has looked. So with restarts less than a grace time apart, nobody is ever replaced for being gone. The
  time a session has stopped for is read from its turn records, and goes on over a restart.
- Which account a session is signed in to isn't known. Two sessions of one agent count as one account.
- A succession order of the owner's own for every run ("personal succession lists") isn't built. The standby list is
  per run.
- Who arbitrates a run's work (ADR 0011, decision 4) is read through one seam, `LeadershipDeps.arbitrates`. Until
  that decision's record is connected to it, nobody is known to arbitrate. It is tested with a stand-in.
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
  stand-ins for a worker and for the leader, or withdraw it. Where a later read fails, the section says "not updated"
  beside its title and when it was read, and reads again every 5 seconds until it is answered.
- **How it stands, in one word.** "Allowed", "Paused" (the run is paused, and it goes on when the run does), "Used up"
  (every step was taken), "Time passed", "Withdrawn", "Run ended", or "Off" where nothing was ever allowed. The word
  is there before the section is opened: the runs' answer carries it (`autonomy` below).
- **The order.** Once somebody is named to lead next, the section lists whom the run would pass to, in the order they
  are tried, and what each lacks now. In the form the order is the one the boxes were ticked in, and it is shown.
- **Who may lead next.** Under the standby list the form has one more box, "Then a session that knows the run's
  work", off unless ticked. A ticked standby that couldn't lead now is said under the list, with what it lacks,
  while it can still be changed.
- **A workstream's run.** For a run led for one workstream the form has two more boxes, both off unless ticked:
  "This workstream's run may be handed on", which names the role the successor is given and says that the gone
  leader's role ends, and under it "Also when the leader has open offers or undecided reviews". What is allowed
  reads back as a line of its own. Where the leader's role has changed since, the line says so and the box opens
  unticked.
- **The coordinator.** For a workstream's run the form has "Wake the project's coordinator for this run", off unless
  ticked, and with it the most times.
- **A session that has stopped.** The form has "Also replace a worker or leader that has stopped", off unless ticked,
  and what is allowed reads back as a line of its own.
- **A handoff that waits.** While the leader is gone and nobody leads in its place, the section says who is gone,
  since when, and for each session passed over what it lacks.
- **Adoption by the leader.** The form has one more box, "Let the leader adopt work that is already under way", off
  unless ticked, and what is allowed reads back as a line of its own. The section lists what the leader adopted, with
  who, when and under which revision, and under one notice the tasks it asked for that stay where they are, each with
  why. A waiting task has no button: the owner adopts it by their own act, or leaves it.
- **Naming a leader.** In the Leader dialog, a session about to be named that couldn't lead now is said with what
  it lacks and who could instead. The button stays the owner's: the reading refuses nothing.
- **Changing one thing changes nothing else.** The form shows everything the policy says, both of its limits
  included (how long a session must be gone, and the most steps), and sends all of it back. Its hours are empty,
  which keeps the end the policy has: only hours the owner types set a new end. Over a policy the owner withdrew or
  whose time passed it opens with nothing allowed: what was withdrawn is never offered back as chosen. A session the
  policy names that the page no longer lists is still shown, so it can be taken out.
- **The report.** A "Report" section of its own, beside it, shows the project's last 12 hours
  ([team-report.md](team-report.md)). It stays after the run has ended.
- **Before you leave.** For a run that hasn't ended, a section between the two says whether the run would go on by
  itself until its policy ends, and what would stop it first ([team-overnight.md](team-overnight.md)). It reads and
  changes nothing.

Allowing and changing work in the desktop app only, as the engine says where it refuses. Withdrawing works anywhere.

### What the page reads

For whoever draws this next. Each of these is the engine's own word, so a page never has to work it out:

| Field | Where | What it says |
| --- | --- | --- |
| `autonomy` | Each run of `/working-state/runs` | `why` (null while it allows something), `revision`, `until`, `actsUsed`, `actsMax`. Null: nothing was ever allowed. It names no session |
| `leads` | `/working-state/autonomy` | Who leads, whether that session is `here`, `gone` or `unknown`, and when it was asked (`readAt`). Null: nobody leads. Absent: the run has ended, or this reader isn't told of that session |
| `succession` | The same | `order`: whom the run would pass to, in the order they are tried, each with `listed` (the owner's standby, or one that knows the work), `presence` and `lacks`. `off` says why it passes to nobody, `held` why nobody could be named now. Only with a policy that wasn't withdrawn and isn't past its time |
| `handoff` | The same | A handoff that waits, as the last pass found it, with when that was (`readAt`). It is left out as soon as the leader is there again, before the next pass |
| `handoff` | Each run of `/working-state/runs` | The same in one word, for a list: `grace` or `no-successor`. It names no session, asks no agent, and is only as new as the last pass. Absent: nothing waits, or this reader isn't told of that leader |
| `hold` | Each task of `/working-state/runs` (`work`) | A task held after review rounds without progress: since when, after how many rounds, and `with`: whose step it is ([Review rounds](team-review-rounds.md)) |
| `arbitration` | The same | The latest arbitration asked for on the task, open or over |

`leads` and `succession` are asked for when the route is read, the leader last. They decide nothing: the handover
asks everything again when its time comes. A page has to read them again itself, since the engine says nothing when a
session opens or closes or a time runs out: the section does it when it is opened, when the page's own data says that
something changed, and every 30 seconds while it is open. A browser is told of no session it doesn't see elsewhere,
and isn't given an arbiter's `summary` where one with a part in the task is a session it isn't told of.

## Where it is

- [web/src/TeamAutonomy.tsx](../web/src/TeamAutonomy.tsx) and
  [web/src/team-autonomy-view.ts](../web/src/team-autonomy-view.ts): the page's section and its words.

- [src/team-autonomy.ts](../src/team-autonomy.ts): the policy, the leader's read and the engine's pass.
- [src/team-autonomy-schema.ts](../src/team-autonomy-schema.ts): the tables and the rules the ledger keeps.
- [src/team-autonomy-tools.ts](../src/team-autonomy-tools.ts): `team_run`.
- [src/team-leadership.ts](../src/team-leadership.ts): what leading asks, who knows a run's work, and the owner's
  reading.
- [src/team-coordinator-wakes.ts](../src/team-coordinator-wakes.ts) and its
  [schema](../src/team-coordinator-wakes-schema.ts): what wakes the coordinator, who pays, and what it came to. The
  wake-ups themselves are those of [Team](team.md#wake-ups).
- `GET` and `POST /api/v1/working-state/autonomy`, and `autonomy` on the run's `start` action.
- `GET /api/v1/working-state/leadership`.
- [test/team/autonomy.test.ts](../test/team/autonomy.test.ts): each act rehearsed with test agents and a real engine.
- [test/team/succession.test.ts](../test/team/succession.test.ts) and
  [test/team-leadership.test.ts](../test/team-leadership.test.ts): who can lead, and who leads when the leader is gone.
