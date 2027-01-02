# ADR 0013: Agent Connector calls that only report, without a card

**Status:** proposed on 1 January 2027. None of it is built or switched on. Every Agent Connector call of a managed
Antigravity, Muse or Grok session still needs the owner's card. Only the [measurement](../../test/observational-calls.test.ts) exists.

## Problem

A managed session asks for a card for each Agent Connector call, also for one that only answers a question. The first thing a
Team session does when the engine wakes it is call `list_tasks`. So it can't see what it was woken for until the owner presses a
button. A worker's turn is often `list_tasks`, `claim_task`, `report_progress`: one of the three cards decides nothing. The more
such cards there are, the less carefully the ones that matter are read.

## What counts as such a call

All four have to hold:

1. It answers with what this session may see already, and its arguments can't widen that.
2. It changes no task, claim, message, place, setting or file, and sends nothing.
3. Whatever it writes is bookkeeping that its definition names: a mark about the caller itself, or the settling of something
   that is over anyway and that the engine's own pass settles within a minute.
4. That was measured, and a test holds it.

"Read-only" isn't the test. `list_tasks` writes to the ledger on nearly every call, and for good reasons.

## What was measured

Each call ran on the engine as it is composed for real, on a synthetic ledger. Every row was compared before and after it. None
of the calls sent a message.

| Call | What it writes | About whom |
|---|---|---|
| `whoami`, `list_sessions`, `team_overview` | Nothing | |
| `get_guidelines` | When the owner's text was first and last served, to the minute | No session is named |
| `list_tasks`, always where Team is on | When the session last looked and how far it was trusted (`team_sightings`, `work_designations`) | The caller |
| `list_tasks` after a wake-up | The wake-ups this answer showed are marked as seen (`team_wake_causes`, `team_wakes`) | The caller |
| `list_tasks` where sessions are organized | A reminder is counted, at most three for the same facts (`session_reminders`) | The caller |
| `list_tasks` when something is overdue | Lapsed claims, offers, proposals and reviews are ended, with their records | Anyone, but only what time or a revocation has ended |

The last row is the only one that touches the work of others. The engine does the same every minute with the same function
(`settleDue`). Once it has run, `list_tasks` writes only the caller's own marks. After a `list_tasks`, it finds nothing left to do.

**Acknowledging a wake-up** depends on the answer, not on the card, so leaving the card out changes nothing about it. Seen isn't
done: the offer, task or review still waits. If a turn ends with an accepted task unfinished, the engine wakes the session again.

## Which calls

`whoami`, `list_sessions`, `get_guidelines`, `list_tasks` and `team_overview`. The first four take no arguments and the last only
a page's cursor. Any other argument gets a card.

Everything else keeps its card:

- **`get_replies`** hands a reply over once. It then reaches the session in no other way.
- **`development` and `team_workers`** read and act through one tool. `development` also marks its notices as told.
- **Calls that change or send something:** `send_message`, `publish_plan`, `claim_task`, `report_progress`, `release_task`,
  `assign_task`, `review_task`, `propose_plan`, `organize_sessions`.
- **A new tool,** until somebody has measured it and declared what it writes.

## How it would work

Every part exists. Three get one addition each.

| Question | Who answers it | Addition |
|---|---|---|
| What does the call do? | The tool's definition (`AgentTool`) | A field that names its bookkeeping. Without it: a card |
| May this client do without the card? | The Capability Registry, by the review of this exact client, profile and session type | The operation `observation`. Without current evidence: a card |
| Does the owner want it? | The session's execution profile, decided in the desktop app, audited and withdrawn there | An option for this session, off by default. Automatic startup never turns it on |
| Is it the call that was asked for? | The one-use match of tool and arguments in each client's session (for Antigravity and Muse, `refuseCall`) | None |
| May the session make it now? | The checks of grant, identity, access, trust and revocation in `agent-api.ts` | None |

The Registry still can only block. The definition only describes. Only the owner's decision leaves a card out, and nothing else
is left out with it: each check runs as it does today, in the same order, and again right before the call. If the profile, the
review or the definition can't be read, there is a card.

Each call without a card gets its own line in the conversation and an entry in the audit log that names the tool. After ten in one
turn the next one needs a card, so a loop can't go on unseen.

## What the owner gives up

- **A say in when this leaves the computer.** An answer goes to the client's provider. Today's card shows the tool and its
  arguments and never the answer, but it is a moment at which the owner can say no. Without it, the titles, goals, notes and
  blockers of the project's tasks, the names of its sessions and the owner's guidelines can go there in any turn. That includes a
  turn that another approved agent's message started. The option has to say so where it is chosen.
- **A brake on spending.** Each answer can lead to one more billable step of the model.

So it is a choice for one session, and not a default.

## Before it may be switched on

- The text the owner accepts for a Team session of Antigravity or Muse says that each Team tool is reviewed separately. It would
  have to change. The Registry ties its evidence to that text, so **current Team reviews of both would end and need repeating**.
  An old review never turns into consent.
- Tests that there is a card: without the option, without evidence or with evidence that is withdrawn or out of date, for an
  undeclared tool, for another argument, after a changed client, account or folder, after the option is withdrawn while a call is
  on its way, and for the eleventh call of a turn. Evidence for one client, session type or operation never counts for another.
- Tests that everything else still refuses: a call other than the one announced, a repeated one, a revoked session, an ended
  grant, a lost role.
- Tests of a call's whole way: authorization, dispatch, what it writes and its audit entry. The measurement above runs the
  tools themselves, without the dispatcher. It shows what they write, and not that only an allowed call reaches them.
- An independent review of the change, and then the owner's decision.

## Not part of this

Approving edits for a whole session, longer sessions and editing in Muse are separate decisions. Nothing here touches edits,
commands, credentials, billing, sign-in, the limits of a workspace or the checks of a client's file.

## For the owner to decide

1. Whether to build it. Recommended: yes, for these five calls.
2. Whether the choice is made for each session or kept for a project. Recommended: for each session.
3. Whether the five may all go without a card. If session names and blockers should not go out unasked, `whoami` and
   `get_guidelines` alone could start, but that leaves the card that a wake-up waits for.
