# Team's left column: workstream, agent, session

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.** Partly built: see Limits.

The Team page lists a project's sessions in three levels:

1. **Workstream.** As before: each session once, under its primary workstream, with "Whole project" for a session
   that has a part in all of it and "Not organized yet" for the rest.
2. **Agent.** Under each workstream, its sessions by the agent they belong to. An agent with two or more sessions
   there has a row of its own, with the number of sessions. An agent is listed once in a group, where its first
   session comes.
3. **Session.** Under the agent's row, the sessions themselves, as they were listed before. An agent's only session
   in a workstream is listed as before, with no row above it: it already carries its agent's mark and name.

## One conversation per agent

Pressing an agent's row narrows the Team conversation to that agent's sessions in that workstream: what any of them
reported, what the leader said if it is one of them, and what was written to any of them, in the order it happened.

- **Attribution stays.** Every line is still under the session it is from. Nothing is merged or summarized.
- **Contexts stay apart.** This is a view. No session is shown another session's words because of it, and nothing is
  sent anywhere.
- Lines that are nobody's in particular (a run starting, a plan proposed, the owner's goal) are left out, as they are
  when one session is picked.
- Reading it marks nothing as read. Pressing the row again, or "Show everything", shows the whole thread.

The fold beside the row hides and shows that agent's sessions. A session's own row opens its complete conversation,
as before, and its filter control narrows the feed to that one session.

## Who a message goes to

Unchanged, and said under the field: a message written in Team goes to the leader that stands now, and to nobody
else. It is never sent to every session of an agent. To write to another session, open its own conversation from its
row.

## How it is built

- `web/src/team-roster.ts`: each group carries `providers`, its sessions by agent. A session's agent is the one it
  came with. Nothing is worked out.
- `web/src/team-room.ts`: a place can name an `agent`, and `feed` takes it as a filter beside the workstream and the
  session.
- `web/src/TeamRail.tsx` draws the rows from the shared `ListRow`, `Avatar` and icon button.

## Tests

`test/team-room.test.ts`: the groups by agent hold every session once; the feed narrowed to an agent keeps that
agent's lines in order, each under its own session, alone or with a workstream or a session; the place keeps the
agent and forgets it when none is picked.

## Limits

- The conversation is Team's own: reports, the leader's words and what the owner wrote from Team. A session's full
  transcript is in its own conversation, not here.
- A message can't be addressed from Team to a session that doesn't lead. That needs the engine to hold a message to
  its recipient the way it holds one to the leader, which isn't built.
- Headless runs ([team-headless-runs.md](team-headless-runs.md)) aren't listed in the column yet.
- Which agents' sessions are folded is kept for the visit only.
