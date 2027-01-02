# Headless runs

**Status: on `main` since 28 December 2026 (PR #322), deployed on 29 December.**

A headless run is a session that a command started with one prompt and nobody at it: `codex exec` from a script, for
example, which is how independent reviews are often run. Agent Connector already read those logs like any session's.
It now also says which sessions they are, where they belong, and how each one stands.

## What is shown

`GET /api/v1/working-state/headless`, with `?project=<id>` for one project's, answers the newest hundred:

| Field | Meaning |
| --- | --- |
| `session`, `agent`, `title` | The session, as everywhere |
| `project` | The project its folder is shown under, placed as every session is |
| `workstream` | The workstream the Team page shows the session in: by the owner's hand, a bound checkout or an automatic place. Null: none |
| `access` | The most any turn of it could do to its folder, by its own log: `read-only` or `write`. Null: the log didn't say |
| `kind` | `review` if every turn could only read. Otherwise `run` |
| `state` | `active`, `completed`, `interrupted` or `unknown` |
| `ended` | How its last turn ended, as the [turn records](../src/turn-records.ts) have it |
| `turns` | Turns on record. More than one where the run was resumed |

### State

The state is the session's last turn record, read as follows.

| Last turn | State |
| --- | --- |
| Open | `active` |
| Ended `finished` | `completed` |
| Ended `stopped`, `error`, `usage-limit` or `interrupted` | `interrupted` |
| Ended `unknown`, or no turn on record | `unknown` |

A turn is `interrupted` by the turn records' own rule: its log has no end and its process is known to be gone. A run
that was killed is therefore shown as active until that is known, and never guessed at from how long it has been
quiet. `unknown` is never shown as success.

A run that is resumed is the same session with one more turn. It is active again, then completed.

### Review or run

Agent Connector can't know what a prompt asked for. What it can read is what each turn was allowed to do. A run whose
every turn could only read is shown as a review. A run that could ever write is a run, and stays one if it is
resumed read-only later.

## How it works

- Each agent's adapter says which client names are headless ones (`Agent.headless`). Codex's adapter answers for the
  name `codex exec` writes into a thread's first record. Nothing outside the adapter names a client.
- The adapter reports each turn's access where the log has it. The engine keeps the most a session was ever given in
  a table of its own, `session_access` (migration 51). The sessions table is as it was.
- The rest is read from what the ledger holds: the session's folder, its place and its turn records.

It is a read. It authorizes nothing and nothing decides by it: a headless review's verdict reaches a task only if
that session gives it with `review_task`, under the same rules as any reviewer.

## Limits

- Only Codex's adapter names a headless client so far. Another agent's is one line in its adapter.
- A session the ledger already had when it upgraded is recorded as not known: its earlier turns were read before the
  record began and aren't read again, and it may have written. It is shown as a `run` with no `access`, also when
  its later turns can only read. Its first turn that can write is recorded as `write`.
- A run in a folder that no project covers has no project. One the owner or session organization never placed has no
  workstream.
- Where a session is placed is read from what the Team page lists. A session it doesn't list, such as a chat its
  client archived, is shown with no workstream and named in the answer's `unplaced`: its place couldn't be read,
  which says nothing of where it was placed. An agent's report counts none of those.
- Which task a headless review is about isn't recorded. Its folder, its title and its time are what link it.
- A listing looks at the newest 2,000 sessions of each headless client. The report's stretch is read whole, by its
  times.
- Nothing here starts a session. A leader asking for one, and the engine resuming a reviewer's, are in
  [Headless sessions a leader manages](team-headless-sessions.md).

## Where it is

- [src/headless-runs.ts](../src/headless-runs.ts): the read.
- [src/agents/codex.ts](../src/agents/codex.ts): the client name and each turn's access.
- [test/headless-runs.test.ts](../test/headless-runs.test.ts): hand-made logs through the real engine and turn records.
