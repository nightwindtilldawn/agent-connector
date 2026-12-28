# The Team conversation

One Team page, one composer, and exactly one recipient for every message. The design and its reasons are in
[ADR 0012](adr/0012-project-coordinator-and-team-conversation.md) (Decision 10). This page says how it works and where
each part lives. The Team engine itself is in [Team](team.md), and the coordinator's authority in the ADR's Decision 9.

## What the owner looks at

The left column is a tree: the project, its workstreams, each workstream's agents, and each agent's sessions. Sessions
of the whole project and sessions in no workstream have branches of their own. Choosing a row changes what the centre
shows and who the composer writes to. It never changes who leads anything.

| The owner looks at | The centre shows | The composer writes to |
|---|---|---|
| All workstreams | Project coordination and decisions across workstreams | The project's coordinator, if the owner designated one |
| A workstream | Its leader, tasks and conversation | The workstream's leader |
| An agent's sessions | What those sessions did, in one line of time, each line with its source | One of them, which the page suggests and says it suggested |
| One session | That session's own conversation | That session |

The tree is searchable by a session's name, its agent, its role and the start of its id. From 25 sessions it folds, and
a branch shows eight rows before "Show more", so a project with hundreds of sessions stays readable. Two sessions with
the same name are told apart by the start of their ids, which never changes
(`web/src/team-nav.ts`, `web/src/TeamRail.tsx`).

Combining what several sessions did is a view of the owner's page only. No session is shown another session's
conversation, and nothing here is sent to an agent.

## Who a message is for

The row above the composer always names the recipient: its name, its agent, its role, the start of its id and the
workstream it is in. "Change" opens a searchable list of the sessions that can be written to from this view. A message
goes to one session. There is no way to write to a group.

- A recipient that is clear lets the owner send at once, with the button or Enter. Shift+Enter starts a new line.
- Where there is none, or it can't be written to now, the composer says why and sends nothing until the owner chooses.
- Each view keeps its own draft and its own chosen recipient. Moving to another view and back changes neither.
- A draft is for whoever it was begun for. If that session is no longer what it was (another leads, its roles changed,
  it closed), the draft stays, nothing is sent, and the owner confirms or chooses the recipient again. The page never
  moves a draft or a waiting message to another session by itself (`web/src/team-address.ts`).

Sending a message is only that. It starts no run, approves no plan, changes no leader and grants nothing.

## What the engine holds a message to

The page works out the recipient early so it can refuse early. The engine decides.

Every message from the Team page names who it is for, in one of two ways, never both:

| The message says | Meaning | Checked by |
|---|---|---|
| `leading` | "To whoever leads this": the run and the leader's designation the page showed, or in a project that runs its workstreams independently the workstream's target with its epoch | `leaderNow` and `leadingRefusal` (`src/team-runs.ts`) |
| `recipient` | "To this session as you listed it": the project, and the stamp the engine gave for the session | `TeamRecipients.hold` (`src/team-recipient.ts`) |

The owner's page reads who can be written to from `GET /api/v1/working-state/recipients?project=`. Each session there
carries a stamp the engine made: a digest of this session on this registration of its agent's channel, in this project
as its folder is verified now, placed where it is placed, with these live designations, taking part in this run or in
none. The stamp stands for a generation of the session, not only its name.

The message is delivered only while the engine reads the same again: when the request arrives, and at the reply
channel's last reversible step. Otherwise nothing is sent, and the answer says which:

| Code | Status | Meaning |
|---|---|---|
| `recipient-gone` | 409 | The session is closed, or is no longer in this project |
| `recipient-changed` | 409 | It is there, and no longer what the page showed: its roles, its place, its run or its channel changed |
| `recipient-unknown` | 409 | It can't be read now and what was read on arrival is older than a minute. Not knowing is never treated as unchanged |
| `invalid` | 400 | The message names no recipient the engine can read, or names both kinds |

The condition only narrows. Whoever may send the message may send it without it, and a condition that holds gives
nothing more. A message is never delivered to another session in a recipient's place.

One limit is the adapter's and not the engine's: a client that puts another conversation behind the same session id,
with nothing to observe, after the last check. The ADR lists it with what would close it.

## What is recorded

Each message the owner sent from the page is kept with the view it was sent from, the recipient as it was named then
and how the delivery stands: sent, held with its reason, or refused with the engine's code. A held or refused message
keeps its text, and sending it again is a new decision by the owner about a recipient the page names again.
