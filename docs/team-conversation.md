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

The tree is searchable by a session's name, its agent, its role and the start of its id. From 25 sessions it folds.
Each agent has a heading, even for one session. Each agent starts with up to five sessions
per workstream plus any selected or waiting sessions beyond those five. “Show more” expands only that group.
A folded agent or workstream shows how many of its sessions are waiting for you. This count is separate from
the workstream's Team decisions. Search shows the number of matching sessions out of the total and reveals all matches without changing
your folds. Choosing the agent still opens its full conversation in that workstream. Two sessions with
the same name are told apart by the start of their ids, which never changes
(`web/src/team-nav.ts`, `web/src/TeamRail.tsx`).

A search asks for every word, wherever it is found: "stream 17 codex part 2" leaves the Codex sessions of Stream 17
whose name has "part" and "2". A word is also looked for in a session's id, so the start of an id finds its session
alone.

`node experiments/team-page/capture.mjs --only room --room large` holds this in a hidden window on a private engine
with 40 workstreams and 604 sessions, where every name is shared by two sessions of one agent in a workstream
(`experiments/team-page/large.cjs`). It checks that no session of a folded workstream is drawn, that a search shows
what it found within a second (it took under 70 ms where it was measured), that a message written to one of two
same-named sessions reaches that session and no other, from the session and from its agent's group, and that the
column and its search are there in a 390-pixel window and at 150 and 200 percent. `test/team-nav.test.ts` and
`test/team-page-render.test.ts` hold the same rules without a window.

Where the own conversation of more than two of an agent's sessions can't be read, the page says so in one line that
opens to name each of them, and not in a line for each.

Combining what several sessions did is a view of the owner's page only. No session is shown another session's
conversation, and nothing here is sent to an agent.

## Who a message is for

The row above the composer always names the recipient: its name, its agent, its role, the start of its id and the
workstream it is in. "Change" opens a searchable list of the sessions that can be written to from this view. A message
goes to one session. There is no way to write to a group.

- A recipient that is clear lets the owner send at once, with the button or Enter. Shift+Enter starts a new line.
- Where there is none, or it can't be written to now, the composer says why and sends nothing until the owner chooses.
- Each view keeps its own draft and its own chosen recipient. Moving to another view and back changes neither.
- A session has one view and one draft, however it was reached. Where workstreams run on their own, a session is shown
  in its own workstream, and one in none as itself, whatever workstream was open (`placeFor` in
  `web/src/team-place.ts`). From all workstreams, a session or an agent's row in no workstream opens its own
  conversation, and the suggestion among an agent's sessions goes by that conversation.
- A draft is for whoever it was begun for. If that session is no longer what it was (another leads, it was appointed
  again, its roles changed, it closed), the draft stays, nothing is sent, and the owner confirms or chooses the
  recipient again. The page never moves a draft or a waiting message to another session by itself
  (`web/src/team-address.ts`). A run that begins or ends under the same leader, appointed as it was, is no other
  recipient: the draft the owner typed goes out as what stands when they send it, and a press on Send that began
  before the change sends nothing.
- A draft begun while nobody could be written to is nobody's. When a recipient appears, the owner picks it before
  anything is sent. So are words that stand in a draft with no recipient kept for them (`keptFor`).
- With nothing typed, nothing is held: the view follows its own recipient, and only a session the owner chose stays.
  Starting a run from the draft clears who the draft was for with its words.
- A session or an agent's row that is no longer listed keeps its view while it holds a draft or a chosen recipient
  (`looking`). The draft stays in sight, the composer says "Session unavailable. Choose another recipient.", every
  session of the project is offered, and nothing goes to the workstream's leader or the coordinator in its place.
- Confirming the view's own recipient is no choice against the view. The draft is held to that session as it is now,
  and once it is sent the view follows its own recipient again, so one confirmation doesn't make every later change of
  leader ask again (`keptAfterChoice`). A session the owner picked instead of the view's own stays the view's until
  they change it. Among an agent's sessions the view's own recipient is only a suggestion, so a session picked there
  is always the owner's choice, also when it was the one suggested.

### Sending again and editing

A message that didn't go through keeps what it was written with: the session's stamp, the workstream's whole target,
or for the leader of a project with one run the run and the leader's designation (`SentMessage` in
`web/src/team-room.ts`, recorded by `web/src/team-sent.ts`).

- "Send again" is offered only while that still stands, and sends that form again. The same session appointed again,
  a run that began or ended, or another run is another recipient: nothing is made anew for it, the message says why,
  and the owner edits it. A record from before the page kept this never matches.
- "Edit it" puts the words back for who they were written to (`putBack` in `web/src/team-place.ts`). One written to a
  session as itself goes into that session's own view. One written to a leader goes into the view of what it leads.
  The draft is held to the recipient as the message named it, the run it was written in included, so a recipient or
  a run that changed since is confirmed first.
- What is typed in the view the owner looks at, and who that is for, is never touched. Words are added to a draft only
  when it is for the same recipient as it was then. Otherwise the message stays, with its words, and says that a
  draft for another recipient waits there. The message leaves the record only once its words are in a draft.

In a short room (under 600px, `SHORT_ROOM` in `web/src/team-view.ts`) the composer is two rows, so the conversation
keeps its lines: the recipient row stays over the field and shares its line with the prompts, Send stands beside the
field, and the keyboard hint isn't drawn (`dense` on the shared `Composer`). The recipient is named with the start of
its id and "Change" beside it at every size. Where the short room is narrow too (the column of workstreams is a panel
there), the prompts are a mark without their words and the recipient has no picture, so the name and the id fit: the
smallest window at 200% is 360 by 240.

Sending a message is only that. It starts no run, approves no plan, changes no leader and grants nothing.

## What the engine holds a message to

The page works out the recipient early so it can refuse early. The engine decides.

Every message from the Team page names who it is for, in one of two ways, never both:

| The message says | Meaning | Checked by |
|---|---|---|
| `leading` | "To whoever leads this": the run and the leader's designation the page showed, or in a project that runs its workstreams independently the workstream's target with its epoch | `leaderNow` and `leadingRefusal` (`src/team-runs.ts`), then `TeamRecipients.holdNow` (`src/team-recipient.ts`) |
| `recipient` | "To this session as you listed it": the project, and the stamp the engine gave for the session | `TeamRecipients.hold` (`src/team-recipient.ts`) |

The owner's page reads who can be written to from `GET /api/v1/working-state/recipients?project=`. Each session there
carries a stamp the engine made: a digest of this session on this registration of its agent's channel, in this project
as its folder is verified now, placed where it is placed, with these live designations, taking part in this run or in
none. The stamp stands for a generation of the session, not only its name. While the project's folder can't be
verified there is nothing to make a stamp over: the list is empty, and no stamp is matched.

The message is delivered only while the engine reads the same again: when the request arrives, and at the reply
channel's last reversible step. Otherwise nothing is sent, and the answer says which:

| Code | Status | Meaning |
|---|---|---|
| `recipient-gone` | 409 | The session is closed, or is no longer in this project |
| `recipient-changed` | 409 | It is there, and no longer what the page showed: its roles, its place, its run or its channel changed |
| `recipient-unknown` | 409 | It can't be read now and what was read on arrival is older than a minute, or the project's folder can't be verified now. Not knowing is never treated as unchanged |
| `invalid` | 400 | The message names no recipient the engine can read, or names both kinds |

The minute is counted from before the engine asked for the listing, not from its answer. A listing that took long to
come is that old when it is used, and one that took over a minute refuses the message as it arrives.

A message for a leader is held to both. Who leads is the ledger's answer, with its own codes (`not-leading`,
`run-changed`, `team-off`). Whether that session is still open in the project, in a folder that is verified, on the
channel the message was accepted for, the ledger doesn't say. So after the leader's condition holds, the engine reads
the session as a stamp would name it, and at the last step asks that it reads the same, beside asking again who
leads. A leader that closed, left the project's folder or is on a channel registered anew gets nothing, and the answer
is one of the codes above. Such a message carries no stamp of the page's: what it is held to is the session as the
engine read it when the message arrived.

The condition only narrows. Whoever may send the message may send it without it, and a condition that holds gives
nothing more. A message is never delivered to another session in a recipient's place.

One limit is the adapter's and not the engine's: a client that puts another conversation behind the same session id,
with nothing to observe, after the last check. The ADR lists it with what would close it.

## What is recorded

Each message the owner sent from the page is kept with the view it was sent from, the recipient as it was named then
(its part and its place, as the row over the field said them), what the message said of itself to the engine (the
stamp, the target, or the run and the leader's designation) and how the delivery stands: sent, held with its reason,
or refused with the engine's code. A held or refused message keeps its text, and sending it again is a new decision by
the owner about a recipient the page names again ("Sending again and editing" above).

The record is this browser's: the last hundred messages sent from the page in each project, with the delivery id the
engine answered (`web/src/team-sent.ts`). It is evidence of what the page asked for and what the engine answered, not
a second ledger.

### Activity and delivery receipts

"Activity" is the fourth choice beside Conversation, Plan and Tasks and rubrics, and the second from all workstreams.
It lists, newest first, what the owner sent from the view shown and what the project's coordinator did without asking,
each coordinator act with its reason. With both kinds present a filter offers All, Sent by you and Automatic. Fifty
rows are drawn before "Show earlier" (`web/src/TeamActivity.tsx`, `web/src/team-receipt.ts`).

Each sent message has a receipt, opened from its row in Activity or from the message's own actions in the
conversation. It says first how many sessions the message reached, and never more than one:

| The delivery stands | The receipt says |
|---|---|
| Delivered | 1 recipient · 0 other sessions |
| Waiting, taken or on its way | 1 session named, with how it stands · 0 other sessions |
| Refused | 0 recipients: it was refused, and no session received it |
| Not sent | 0 recipients: it wasn't sent |
| Not known | 1 session at most · 0 other sessions |

Under it are the session with its agent, as what it was written to (itself, or the leader of a workstream or of the
project), how the row named it then where that was kept, the workstream, when and from which view it was sent, the
engine's reason where it was held or refused, the session's id, the delivery's id and the words that were sent. A
message written to a session as itself went into that session's own conversation and into no workstream's: the
receipt and the message's own facts say so, with the workstream it was sent from. While it waits it is said to wait
for the session, not for the leader. Closing the receipt returns the focus to what opened it.

What a run's leader or its stand-in did without asking stays in the inspector, under "Without asking", with the run
it belongs to. Activity doesn't repeat it.

## On the desktop

The app's window has no title bar of Windows' own: the page's top bar is the title bar, and Windows draws minimize,
maximize and close over its end (`app/titlebar.mjs`). So a control can be drawn where a press moves the window instead
of reaching it, which no picture and no scripted click shows. Three things keep the room clear of that:

- A panel that opens over the conversation in a narrow window (the navigation, the overview) has its own Close, takes
  the focus while it is open, and gives it back to the button that opened it. Escape and a press beside it close it
  too. Escape closes only what is on top: a dialog opened from a panel closes, and the panel stays. A panel that was
  open when the window grows stands beside the conversation, with nothing left over the page.
- A dialog is never as tall as to reach beside the title bar, in any window the app allows (720 by 480 at the least)
  and at any zoom, so no part of it moves the window (`.ui-dialog` in `web/src/ui/ui.css`). With a dialog open the
  top bar still moves the window.
- The recipient row keeps the session's short id and the composer's buttons whole. Where the row is too narrow, the
  name gives way first.

`node experiments/team-page/capture.mjs --only room --room desktop` holds it, on a private engine with made-up
sessions, in a window made with the app's own options and preload (`experiments/team-page/desktop.cjs`). At the usual
size, the smallest, a full screen, and at 100, 150 and 200 percent zoom, it asks Windows for every visible control
what is under its middle and under its upper edge (`WM_NCHITTEST`): the page, never the title bar or Windows' buttons.
It asks the same of each dialog and each open panel, and that the top bar's empty stretch still moves the window.
Then it walks the room with the pointer and the keyboard as Windows delivers them (`SendInput`): navigation, a draft
with Shift+Enter kept across views and across the top bar's pages, the recipient picker left by Cancel, Close and
Escape, a message sent with Enter to the one session chosen, its receipt, the panels and a dialog from one, and at
the end the title bar dragged and Windows' maximize.

It takes the pointer only while nobody is using the desktop and nothing covers the window, and says so otherwise.
`TEAM_DESKTOP_HANDS=none` makes the same walk without the pointer, the keyboard or the focus: Windows is still asked
what is under each control, and the presses are scripted. That run doesn't stand in for the other.
