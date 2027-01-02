# Owner authorization of operations

**Status:** the engine, routes and Workbench controls are built (`src/operations.ts`, `src/operation-registry.ts`, migration 19).
Codex, the independent reviewer, approved the code at `d5ec5da`. The engine, routes and board were
[accepted at runtime](../experiments/operation-acceptance/README.md) at `353b558`, with no agent session or model run. No runner uses it yet. The owner approved the direction on 12 December
2026. Use **Task workspace → Operations** to review requests. The engine records and enforces each decision.

Some work may start only when the owner says so, for exactly what they were shown. The first case is Experiment
R1, which runs genuine agents. This replaces R1's signed-file mechanism, so there is one place to approve, one record
and one set of rules.

## Who may do what

| Who | Credential | May |
|---|---|---|
| Requester (R1's runner) | The hook key, plus a secret it makes for its own request | Ask, read its own request, record a step, end its own request |
| Desktop app's Workbench | The app's bearer | Approve, decline, revoke |
| Workbench in a paired browser | A browser session | View, decline, revoke. Not approve |
| Agent tools | Agent key and grants | Nothing. No agent tool or route touches an authorization |

- **Anyone holding the hook key can ask**, and every agent's hooks can read it. Asking shows a card in the Workbench and does
  nothing else. Nothing sent with it can approve, lengthen or widen anything.
- **Approval needs the desktop app** because `npm run open` prints a sign-in link for a browser. An agent with a shell can
  run that command, so a browser session doesn't show that the owner is there.

## A request

1. The requester sends an operation, its scope, and the SHA-256 of a random secret that only its own process holds.
2. The engine checks the scope against its registry, stores the request as `pending`, and shows it in the Workbench.
3. The Workbench shows the request's number, which the requester also prints, so the owner can tell their request from another
   for the same thing. It also shows what the engine derived from the scope: each use by name, the revision, the digests, how long the
   approval lasts, and that only included usage may be spent. Nothing in it is the requester's own wording.
4. The owner approves or declines. The Workbench sends back the request's id, operation and the digest of the scope it
   showed, and the engine refuses a decision that doesn't match all three.
5. The requester records each step with the engine before doing it. No record, no step.

**States.** `pending` becomes `approved`, `declined`, `withdrawn` or `expired`. `approved` becomes `ended`, `revoked` or
`expired`. Every other state is final.

## Rules the engine enforces

1. **Only the registry's operations exist.** An entry fixes the scope's exact fields, the steps each use has, how many
   uses a request may name, and the approval's length. The requester can't choose the length or the billing rule.
2. **A scope never changes.** A different scope is a different request, with its own approval.
3. **A step needs a live approval**: approved, not ended or revoked, inside its window, and naming that use and step.
4. **Each step happens once, ever**, under any approval. A use is named the same way whatever the request, revision or
   bundle, so none of those makes it new. Its first step reserves it for that request. An interrupted use stays spent.
   Recording a step that is already recorded is refused, including a retry by the same requester, so a lost answer can
   never permit a second launch.
5. **An approval that isn't used expires.** A request waits 30 minutes for a decision. An approval lasts as long as its
   registry entry says, and at most 4 hours. Neither can be extended.
6. **The clock can't help.** A time earlier than anything recorded, a refusal included, is refused. If the clock was once
   far ahead, operations stay refused until it catches up.
7. **One request at a time** per operation, pending or approved.
8. **A rerun needs its first attempt.** A case's second attempt can be asked for only once the first is in the ledger. The
   runner also checks that the first ended in an infrastructure fault, as the protocol requires.
9. **Everything is recorded**: each request, decision, step, ending and refusal, in the same transaction as the change.
   Requests and steps are kept for good. The audit log keeps refusals as long as it keeps everything else.

Rules 2 to 5 and 7 are also storage constraints (migration 19), as they are for claims: no code path can skip them.
If the engine can't be reached or answers unexpectedly, nothing starts.

## The registry's entries

| | `r1-execution` | `r1-rehearsal` |
|---|---|---|
| Purpose | The formal experiment | Runtime acceptance on synthetic cases |
| Uses in one request | One case attempt, or one harness's probes (see below) | One synthetic run |
| Steps | A case attempt: each arm's preparer and receiver. A probe: one run | The same four tasks, or one probe |
| Also in the scope | Runner revision, protocol digest, bundle digest | Runner revision, synthetic case digest |
| Length | The uses' own limits plus 15 minutes, at most 4 hours. `context.deletion` runs two receivers, so it counts twice | The same |
| Billing | Included usage only | Included usage only |

The two never share records, and an approval for one is refused for the other. A rehearsal use carries a fresh id,
because a rehearsal may be repeated, with a new approval each time. The rehearsal command takes no path: it builds its
own synthetic cases, so it can't open the sealed ones.

**Open decision for the owner: several probes in one request.** R1 has up to 19 probes for each harness. One approval
each would be over 30 nearly identical decisions, and people stop reading those. The proposal is that one request may
name several probes of one harness. The owner sees the whole list, which is fixed and has no repeats. The probes run
one after another, each once, and the first failure ends the request. Until the owner agrees, a request names exactly
one use. A case attempt always has its own approval.

### Deployments and restorations

Two entries of [development coordination](development-coordination.md):

| | `deployment` | `restoration` |
|---|---|---|
| Uses in one request | One plan | One plan |
| Steps | `deployment` | `restoration` |
| Also in the scope | The commit it goes to, its tree, the digest of the plan | The same |
| Length | 5 minutes: it is used at once by the command that waits for it | The same |

**The engine vouches for the scope.** Before a request is shown, and again when it is approved, the engine finds the plan in the deployment history. It refuses one that isn't there, one whose commit or digest is
another, and one with something in its way. So here the owner doesn't rely on what the requester says it will do: the page shows the engine's own plan. The use is spent a second time in the deployment history,
which a restoration doesn't replace. The command ends its request as soon as it has used it, so the next plan can be asked for.

**Waiting survives a lost answer, and a step doesn't.** While the command waits it only reads its request, so where no answer comes it reads again, also from an engine that was started again meanwhile, until the request runs out.
The request itself and its step are asked for once each. Where either answer is lost nothing starts, and after a lost step the plan may have to be made again. A command that gives up ends its request where it can. Where the engine didn't confirm that it is closed, the command says that one may still be open.

## The runner

- It finds the engine as the hooks do, through `server.json`, waits in the same process for the decision, and keeps its
  secret in memory. If it stops, its approval can't be picked up by another process.
- It asks the engine to record each step immediately before launching it, and launches only on a success.
- While a task runs it checks every 2 seconds. Once a check says the approval is over, or none has succeeded for 10
  seconds, the task is stopped. So a revocation takes effect within seconds, and work already sent can't be recalled.
- Every existing check before a launch, a disclosure or a retry stays, and reads the latest of those answers and the
  approval's end. Elapsed time is measured by a clock that can't be set.
- It uses only the engine of the normal data folder, and refuses to run if another folder is configured. A different
  folder would be an empty history.
- It saves the engine's record of each request beside the results. Scoring compares every record with the ledger, in both
  directions: interrupted and invalidated attempts included, and a recorded step with no result is reported.

**Kept from the mechanism this replaces.** Approval adds to these and replaces none:
- a clean checkout at the reviewed revision, and the genuine entry point;
- the sealed preflight, run before the approval is used, with the pinned builds and the frozen protocol;
- one bundle digest for the whole experiment;
- probes that don't apply are refused;
- enough time left in the approval before each launch;
- test authority that execution refuses;
- the separate billing check.

## What this doesn't protect against

Agent Connector, the agents and the owner all run as one Windows user, and nothing here is a boundary between them.

- **A program running as that user can get around it**, and an agent with a shell is such a program. It could read the
  workbench key and act as the desktop app, control the app's window, write the ledger file directly, imitate the
  engine, read the runner's memory, or start an agent without this runner. The storage rules stop mistakes in Agent
  Connector's own code, not a program that edits the file.
- **The engine can't verify the requester's claims.** The revision and digests are what the runner reports. They let the
  owner compare them with the execution manifest, and fix what is recorded.
- **The exported record isn't signed.** It can be compared with the ledger, which has the same limit.

What it does give: no agent tool, hook, command or browser sign-in that Agent Connector provides can issue, change,
replay, extend or widen an authorization. Mistakes and ordinary misuse are refused, and each genuine run has a decision
that can be traced. It separates credentials. It doesn't prove that a person clicked.

## Verification

- Engine tests for each rule, including concurrent steps, replay, clock changes, and direct writes against the triggers.
- Route tests: each credential on each route. A browser session can't approve, and agents are refused everywhere.
- A rehearsal approval is refused for a formal use, and the other way round.
- A runtime check with the real engine and the board, as the desktop app and as a browser: accepted on 12 December 2026
  ([evidence](../experiments/operation-acceptance/README.md)). It ran no agent and used no runner.
- The same check with the real runner, using a rehearsal request: not done. The runner isn't independently approved.
