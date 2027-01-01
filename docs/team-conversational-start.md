# Starting a run from the Team conversation

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.** Most of this was there before this
branch. What the branch adds is marked.

The owner describes a goal in their own words in the Team conversation. The leader proposes a plan. Nothing is
created or started until the owner approves it. Ordinary conversation stays what it was.

## The steps

1. **The owner writes.** The composer under the Team conversation takes any text. With no run going, it offers
   "Start a team run…" beside sending. A message that was already sent can be taken as a goal too ("Use as run
   goal…").
2. **One decision.** The start form opens with that text as the goal, the leader and the turn limit. *Added:* a
   "Without asking" part, off by default, for how long the run may go on unattended and which reviewers may be
   appointed ([team-autonomy.md](team-autonomy.md)). It is sent with the goal as one act, and it is for that goal
   and that leader: another goal put in its place, or another leader, starts with it off. The turn limit beside it
   is the one limit for the whole run.
3. **The leader proposes a plan.** The engine wakes the leader with the goal. Its plan appears in the conversation
   as a card: the workstream, the tasks, who does and who reviews each.
4. **The owner approves, edits or declines.** Approval creates exactly what the card showed. Until then nothing
   exists and no worker is woken.
5. **The run goes on.** Offers, reviews, corrections and completion follow the Team rules.

## Ordinary conversation

A message sent with "Send" is a message to the leader and nothing else. It starts no run, approves no plan and
changes no task. The page says so under the field while a plan waits ("Writing here doesn't approve it"). A goal is
never read out of a message by the engine: the owner chooses "Start a team run…" or "Use as run goal…".

## Who decides what

- The words of the plan are the leader's. Agent Connector checks its shape and its conflicts and shows it as the
  leader's proposal.
- Starting, approving and allowing anything without asking are the owner's acts, each on the owner's own route.
- A turn limit allows turns. Whether a delivery may cost anything is still decided at each delivery.

## Tests

- `test/team/overnight.test.ts`: one start act carries the goal and the policy, one approval follows, and the run
  ends by itself. The owner's acts are exactly `start-run` and `approve-plan`.
- `test/team-autonomy-view.test.ts`: the form's policy is the engine's own shape for a first policy, with its limits.
- `test/team-room-round5.test.ts` and `test/team-page-work.test.ts` (from before this branch): what is entered in the
  start form, the goal taken from a draft or a message, and the plan card.
- The messages a run's leader gets while it runs, and that they change nothing, are covered by the tests of the
  Team conversation from before this branch (`test/team-activity.test.ts`, `test/team-conversation.test.ts`).

## Limits

- The engine doesn't recognize a goal in a message. The owner says which text is one.
- The "Without asking" part of the start form is accepted from the desktop app only. In a browser the start is
  refused with that reason, and the same run can be started without it.
- The start form names no stand-in workers or leaders. Those are set on the run's own section once it has started.
- The new form fields were not driven in a browser test.
