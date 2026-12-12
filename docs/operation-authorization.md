# Owner authorization of operations

**Status:** design for review. The owner approved the direction on 12 December 2026: the planning board is where
the owner authorizes an operation, and the engine's ledger holds the record and enforces it.

Some work may start only when the owner says so, for exactly what they were shown. The first case is Experiment
R1, which runs genuine agents. This replaces R1's signed-file mechanism, so there is one place to approve, one record
and one set of rules.

## Who may do what

| Who | Credential | May |
|---|---|---|
| Requester (R1's runner) | The hook key, plus a secret it makes for its own request | Ask, read its own request, record a step, end its own request |
| Owner, on the planning board | The workbench's | Approve, decline, revoke |
| Agents | Agent key and grants | Nothing. No agent tool or route touches an authorization |

A process holding the hook key can *ask*. Nothing it sends can approve, lengthen or widen anything.

## A request

1. The requester sends an operation, its scope, and the SHA-256 of a random secret that only its own process holds.
2. The engine checks the scope against its registry, stores the request as `pending`, and shows it on the board.
3. The board shows what the engine derived from the scope: each use by name, the revision, the digests, how long the
   approval lasts, and that only included usage may be spent. Nothing in it is the requester's own wording.
4. The owner approves or declines. The board sends back the digest of the scope it showed, and the engine refuses a
   decision on any other.
5. The requester records each step with the engine before doing it. No record, no step.

**States.** `pending` becomes `approved`, `declined`, `withdrawn` or `expired`. `approved` becomes `ended`, `revoked` or
`expired`. Every other state is final.

## Rules the engine enforces

1. **Only the registry's operations exist.** An entry fixes the scope's exact fields, the steps each use has, how many
   uses a request may name, and the approval's length. The requester can't choose the length or the billing rule.
2. **A scope never changes.** A different scope is a different request, with its own approval.
3. **A step needs a live approval**: approved, not ended or revoked, inside its window, and naming that use and step.
4. **Each step happens once, ever**, under any approval. A use's steps all belong to the request that began it, so an
   interrupted use can't be finished or repeated under another.
5. **An approval that isn't used expires.** A request waits 30 minutes for a decision. An approval lasts as long as its
   registry entry says, and at most 4 hours. Neither can be extended.
6. **The clock can't help.** A time earlier than the last recorded event is refused.
7. **One request at a time** per operation, pending or approved.
8. **Everything is recorded**: each request, decision, step, ending and refusal, in the same transaction as the change.

Rules 2 to 5 and 7 are also storage constraints (migration 19), as they are for claims: no code path can skip them.
If the engine can't be reached or answers unexpectedly, nothing starts.

## The registry's entries

| | `r1-execution` | `r1-rehearsal` |
|---|---|---|
| Purpose | The formal experiment | Runtime acceptance on synthetic cases |
| Uses in one request | One case attempt, **or** any of one harness's probes | One synthetic run |
| Steps | A case attempt: each arm's preparer and receiver. A probe: one run | The same four tasks, or one probe |
| Also in the scope | Runner revision, protocol digest, bundle digest | Runner revision, synthetic case digest |
| Length | The uses' own limits plus 15 minutes, at most 4 hours | The same |
| Billing | Included usage only | Included usage only |

The two never share records, so a rehearsal can't spend or stand in for a formal use. A rehearsal use carries a fresh
id, because a rehearsal may be repeated, with a new approval each time.

**Why one request may name several probes.** R1 has up to 19 probes for each harness. One approval each would be over 30
nearly identical decisions, and people stop reading those. The owner sees the full list, each probe still runs once,
and the first failure ends the request. Probes that don't fit in the 4 hours need a new request. A case attempt always has
its own approval.

A third operation would be one more registry entry. Nothing here is built for one that doesn't exist.

## The runner

- It finds the engine as the hooks do, through `server.json`, waits in the same process for the decision, and keeps its
  secret in memory. If it stops, its approval can't be picked up by another process.
- It asks the engine to record each step immediately before launching it, and launches only on a success.
- While a task runs it checks every 2 seconds. Once a check says the approval is over, or none has succeeded for 10
  seconds, the task is stopped. So a revocation takes effect within seconds, not instantly.
- It saves the engine's record of the request beside the results. Scoring refuses results whose steps don't match.

Approval adds to the other conditions and replaces none: the preflight, the pinned builds, the frozen protocol and the
separate billing check each still refuse on their own.

## What this doesn't protect against

Agent Connector, the agents and the owner all run as one Windows user, and nothing here is a boundary between them.

- **A program running as that user can get around it.** It could read the workbench key or a browser's session, write
  the ledger file directly, imitate the engine, or start an agent without this runner. The storage rules stop
  mistakes in Agent Connector's own code, not a program that edits the file.
- **The engine can't verify the requester's claims.** The revision and digests are what the runner reports. They let the
  owner compare them with the execution manifest, and fix what is recorded.
- **The exported record isn't signed.** It can be compared with the ledger, which has the same limit.

What it does give: no supported interface lets an agent issue, change, replay, extend or widen an authorization;
mistakes and ordinary misuse are refused; and each genuine run has a decision that can be traced. A stronger claim
would need a separate Windows account or hardware-backed confirmation, which is a separate decision.

## Verification

- Engine tests for each rule, including concurrent steps, replay, clock changes, and direct writes against the triggers.
- Route tests: each credential on each route, with agents refused everywhere.
- A runtime check with the real engine, the board in a browser and the real runner, using a rehearsal request.
