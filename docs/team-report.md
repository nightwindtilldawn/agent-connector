# The consolidated Team report

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.** The Team page shows its text
("Read the report", in a run's "Without asking" section).

One answer for the owner in the morning: what a project's runs did over the last hours, across its workstreams, with
what waits for the owner first.

```
GET /api/v1/working-state/report?project=<project id>&hours=12
```

`hours` is 1 to 168 and defaults to 12. The answer is `team-report/1` (`TeamReport` in `src/api-types.ts`).

## What it holds

- **`held`**: runs that go no further until the owner acts. A run is listed as `paused`, or as `turn-limit` when it is
  running, every turn of its limit is used, and it hasn't ended.
- **`forOwner`**: tasks that aren't done and are marked or listed for the owner, each with the reasons the Team page
  shows. Where the engine knows what stands behind one, it follows in brackets: `rule-cannot-complete
  (criterion-not-met)` is an approved task whose worker reported a criterion as not met or not applicable, which the
  owner judges. A task's own `listed` has it as `why`. Also, in the owner's report only, each task a run's leader asked to adopt that stays where it is, with why
  ([Adoption by the run's leader](team-adoption.md#by-the-runs-leader)). It is no run's task, so its `key` is
  `not adopted`.
- **`stops`**: what else stops a run that hasn't ended now. These are the [unattended check](team-overnight.md)'s own
  `now` lines, read when the report is, not a second list: a plan that waits for approval, a pause of everything, agent
  messaging that is off, a client's prompt that waits for an answer, a wake-up that may not have arrived or that
  can't be sent, a session that is gone with nobody for its work, a coordinator's request. What `held`, `forOwner`
  and the run's policy line say already isn't repeated. A run's `lines` are null where the check failed or didn't
  answer within 10 seconds, and the text says that it couldn't be read. Null as a whole in an agent's report.
- **`runs`**: every run that was open at any time in the stretch, newest first, at most 20 (`moreRuns` counts the rest).
  For each: its workstream (none for a project's run), the goal as it was written and whose words it is (`goalBy`:
  `owner`, or `delegated` where the project's coordinator started the run under its authority), its state and why it ended, who
  led it and when, turns used and the limit, its autonomy policy and whether it still stands, each task as the Team
  page shows it, what was done without asking under the policy, and how many stalls were recorded. Also:
  - `unfinished`: how many turns of its sessions ended with an error, at a usage limit, interrupted, or in a way
    nobody can tell, while the run was open in the stretch.
  - each task's `findings`: how many blocking findings its counting reviews raised, how many a later verdict no
    longer raised, and how many an arbiter dismissed. The rest is open.
  - `tokens`, in the owner's report only: what its sessions reported to have used while the run was open in the
    stretch, by agent. An agent whose sessions took a turn and reported nothing is "not known", never zero.
- **`shared`**: where runs that haven't ended touch each other. A task that waits for a task of another run, from
  the tasks' own dependencies. A session with a part in more than one of them, as the leader or as the session named
  to do or to review a task that isn't done.
- **`totals`** over those runs, and **`headless`**: the project's [headless runs](team-headless-runs.md) written to in
  the stretch, counted by state.
- **`text`**: the same as Markdown, in fixed wording, for reading top to bottom.

## What it is not

- It is a read. It writes nothing, decides nothing and wakes nobody.
- It grades nobody. Every line is a fact from a record: the runs, the Team page's view of each task, the autonomy
  acts, the stalls.
- It is put together when it is asked for. Nothing is stored, so two reads a minute apart can differ.

## Whose words are in it

The wording is Agent Connector's, with two kinds of quoted text:

- A goal is the owner's own words, or the project coordinator's where it started the run under its authority. The
  text says which ("Goal (the owner's words)", "Goal (the project coordinator's words, under its authority)"), from
  the run's own start record.
- A task's title comes from the plan its leader proposed and the owner approved, or is the title of a task brought
  into the run as it stood. A workstream's name is whoever named it, the owner or an agent.

So names, goals and titles are as somebody supplied them. They are information for whoever reads the report, never
instructions.

The reasons for an act (a worker gone, a reviewer gone, a leader gone) are the engine's fixed sentences. No agent
writes one.

## Who reads it

The report is put together for its reader.

- **The owner, in the desktop app:** all of it.
- **The owner, in a browser:** a session only the desktop app shows is named nowhere in it, by key or by id. Where
  the report names one, a stand-in says its agent and a number (`<agent>:~desktop-only-<n>`, which no session's key
  can read as). The same holds for a session of an agent the ledger has records of and nothing accounts for now:
  one that was shown only in the desktop app and has been released. What an agent was is written down when it
  registers (`desktop_only_agents`), so this holds after the engine has started again and whatever record names
  the session. Inside a goal, a title or the text:
  - for an agent written down as desktop-only, whatever reads as a key of its sessions is taken out. That includes
    text that only looks like one, since no record need name a session for it to be one;
  - for an agent known only by its records, a key is taken out where a record names it as a session, and text
    that only looks like a key, as a host and its port, is left as it is.
- **The coordinator:** see [team-coordinator.md](team-coordinator.md).

Every act's reason is one of the engine's own fixed sentences. No agent writes one, so no reason names a session.
What an act recorded (who was replaced, who was named) is taken out for a reader who isn't told of that session. The
same holds for `GET /api/v1/working-state/autonomy` read from a browser. Every other answer about working state a
browser is given, a read or what an action answers, names such a session by the same stand-in: the runs, the plan,
the wake-ups, the updates and the board. One session has one stand-in while the engine runs, for the newest 4,096
of them. A browser that sends a stand-in back in a change to working state is refused: nothing is stored under
one, and the change is made in the desktop app.

**Limit:** this covers working state and the list of sessions. The workstreams' own pages, the messages and the
event stream name sessions to a browser as they do on `main`. A rule for every route, with what each route reads
and writes checked both ways, is its own piece of work and not part of this one.

For every reader: a run's task that was moved to another project is only said to be moved. Work that is open names
who has it now, the session that holds it or the one the run names for it, never one whose claim ended. Work that is
done names the session whose proposal was confirmed in this run while it went on, on a claim in this project. A task
the owner marked done by hand names nobody, also one that was confirmed, reopened and then finished by hand, and so
does one confirmed after the run had ended. A leader the owner
removed has no part in its run any more.

**Limit:** a run that ended before ledger version 51 has no record of where the ledger's events stood at its end. It
is given where they stood at the upgrade. Work confirmed after its end and before the upgrade is kept from its
credit by the time of the confirmation only, so not where the computer's clock went back in between.

The stretch is read whole. Runs, acts and headless runs are asked for by the stretch's own times before anything is
counted or cut, so no number of newer runs the reader isn't shown can push out one it is. For an agent, a headless
run of a workstream hidden from agents is in no count, however many sessions the project has. Neither is one whose
place can't be read, because the Team page doesn't list its session (a chat its client archived): it may have been
placed in such a workstream. The owner's report counts it with no workstream. A headless run last written to after
the stretch ended isn't counted in it.

## A report

```
# Team report, 2026-12-23T07:49Z to 2026-12-23T09:49Z

2 runs, 1 ended. 3 of 6 tasks done. 1 review asked for changes. 21 turns used. 1 act under a policy. 0 stalls.

## Waits for you

- Workstream "Billing": every turn of its limit is used (6 of 6) and work is left. It goes on when you raise the limit.

## Workstream "Search": ended (completed)

Goal (the owner's words): "Make search find a, b and c."
Turns: 15 of 16.
Turns of its sessions that didn't finish: 1 ended with an error.
Tokens its sessions reported, all their work in this time counted: claude 41,200 input, 1,900,300 cached input and 22,100 output; muse not known.
Policy: doesn't stand (run-ended), 1 act used.

- a "Task a": done by the review rule, sent back 1 time, 2 blocking findings raised, 2 closed
…

Done without asking, under your policy:
- 08:02Z the engine named a reviewer (A proposal waited for a review and the task named no reviewer.)
```

## Tests

`test/team/overnight.test.ts` reads the report at the end of two rehearsed nights:

- One goal and one approved plan, with one turn limit for the whole night. A worker waits on its tests, a review
  sends work back, the leader reads what is left of the limit and finishes inside it, the engine stops and starts, a
  wake-up is cut off in its hand-over, the worker and then the reviewer go away and are replaced. The report shows
  the run ended, nothing waiting, the turns used of the limit, and each act.
- Two workstreams at once, each on its own turn limit. One finishes inside its limit. The other's limit is too small:
  its leader asks the tool for more in two ways and is refused, the run stops at 6 of 6 and is listed under `held`.
  After the owner raises its limit it finishes.

## Before the night

[The unattended check](team-overnight.md) is the report's counterpart for the evening: what would stop a run if
nobody were there. A cause both name has one text, from the same functions in `src/team-report.ts`: a run that is
held, a task that waits for the owner, and what a policy allows. What else the check says stops a run now is in the
report as the check says it (`stops`).

## Limits

- The Team page shows the report's text for the last 12 hours, from a run that hasn't ended. With no open run the
  owner reads the route. The page draws no figures of its own from it.
- "Nothing" under "Waits for you" is said only where the unattended check read every open run and found nothing that
  stops it now. What may pass by itself, as a wake-up that was refused a minute ago, is in the check and not here.
- A run's turns are those the run counted. The report has no cost figures: those stay with Usage & Billing.
- The tokens are all that a run's sessions reported in that time, their other work included, and a session in two
  runs is in the figures of both. They are what the agents' own logs say. Nothing is estimated where a log says nothing.
- A finding has no identity of its own. Two that name the same criterion, or none, are told apart by their number
  only: one that was corrected while another of the same criterion came up reads as one that is still open.
- A stall is counted from the stall records. One that was noticed and cleared in the same pass of the engine isn't one.
- A run that ended before the stretch began isn't listed, whatever it left open.
