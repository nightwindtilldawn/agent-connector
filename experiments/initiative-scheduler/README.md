# Isolated response scheduler experiment

> Archived experiment. Use the [pinned source and fixtures](../initiative-archive.md) for all commands and file paths below.

**Result on Windows with Node 24.19.0 — qualification failed.** Keep all initiative operations unregistered. No part of this experiment is wired into the application. It does not open the user's database, install a relay, enable any project or contact an agent.

Run `node experiments/initiative-scheduler/run.mjs` and `node experiments/initiative-scheduler/recovery.mjs` from the checkout. Both scripts use disposable files and generated sessions. Exit zero means the experiment completed its assertions. Neither script can grant qualification. Keep the JSON output from every run, including cancellations and failures.

## Socket experiment

The real application listener stays untouched. A temporary loopback HTTP listener continues to answer a control route. Only the test controller can allocate the peer ticket for an already connected measurement worker. A missing ticket, unexpected upgrade or buffered data fails before handoff. No HTTP payload selects the project, principal, operation or answer. One process receives one socket with the original port checks and no retained parent writer. The handoff uses Node IPC and the clock uses monotonic nanoseconds. Connection pairing in this harness is a fixture assumption. It cannot prove production identity, build provenance or grant continuity. Ordinary application routes and MCP delivery still require separate qualification.

The scheduled operation uses actual discovery, owner-reviewed proposal intake or exact published join on a disposable ledger. The fixture supplies the policy and grant evidence. No models, transcripts, real project records or provider permissions are involved. The engine and measurement client run independently of the response writer. Synthetic fault cases cover an engine stall before the transaction, a delayed response after commit, delay inside SQLite's commit authorization, a stalled writer and a disconnect after dispatch. A blocked engine never has to release a lock to let the child send the fallback.

The dispatch timestamp precedes sending work to the engine. All reported offsets are relative to that timestamp plus 1,000,000,000 ns, including queueing and IPC. The writer frames the full response before recording readiness. It uses a normal timer, then a timer with early wake and event-loop polling, then early wake with the answer preselected as soon as the complete frame is available. Polling costs CPU. Each method checks the deadline again at output. A prepared result can be discarded.

- `domainCompletionNs` records engine completion. `readyNs` records the fully framed answer at the writer. A missing frame has no readiness time.
- `wakeNs`, `gateNs` and `decisionNs` record first wake, gate observation and result selection. In the preselected method the choice can precede the final gate.
- `beforeNs` and `afterNs` bracket the socket end call, including the final fallback selection. A positive lower bound proves late release. A negative upper bound proves an early call. A bracket containing zero is inconclusive. No rounding, grace period or subtraction of syscall cost is allowed.
- `finishNs` measures local flush. `firstNs` and `lastNs` measure the client's data callbacks. They do not assert final MCP delivery.
- `internalCode` is recorded only in the local test evidence. Only `clientCode` was observed on the wire. A committed attempt can return a transient result or disconnect. Reconciliation requires an exact, freshly admitted retry. A test acknowledgement to collect writer diagnostics is separate from the socket response.

## Recovery experiment

The harness uses an experiment-only generation and unresolved record in the same synthetic SQLite file. This marker is committed before the domain action. Fallback never waits for a new lock. Connection-local triggers check at intake and before the W1 revision update. A new coordinator treats any remaining marker as a failure. A second open connection observes that closure. Reopening the fixture does not rewrite its policy. No recovery path clears the marker or automatically replays stored work.

Nine cases cover exit before and after reservation, interruption inside a transaction, exit after commit, a delay on each side of the last revision check, two more delays around commit authorization, and an outstanding write lock with a second connection. Restart checks include matching receipt after a fresh bind, a changed request, a different caller, loss of eligibility, refusal of fresh effects, row counts, W1 revision, integrity and foreign keys. The test compares committed receipts internally and never delivers a late success over the socket.

This is not a complete persistent failure mechanism. Triggers are local to each instrumented connection. The fixture deliberately leaves all reservations unresolved, exercises the intake guard for an unseen request under a latch and has no qualified success or latch-clearing path. It cannot prove all connections are fenced between process loss and restart. The SQLite authorizer checks preparation of COMMIT. Delay injected after that check can still allow the actual commit later.

## Observations

A complete three-method run included 27 attempts. The three deliberate disconnects committed once each. All 24 socket writes were late and only a single padded transient result reached each connected client. In all 12 prompt or near-deadline cases the answer was ready before the gate. The table summarizes only the four cases per method with a ready result before the deadline, namely `discovery`, `propose`, `join` and `near`. It reports the time from target to the lower bound on the socket call.

| Method | Minimum delay | Maximum delay |
| --- | ---: | ---: |
| Ordinary timer | 3.7774 ms | 10.8278 ms |
| Early polling | 0.0454 ms | 0.1144 ms |
| Preselected answer | 0.0295 ms | 0.1285 ms |

The other five cases per method are excluded from these descriptive ranges only. They are `engine-stall`, `after-commit`, `late-commit` (1,200 ms stall in commit authorization), `writer-stall` and `disconnect`. All failures count. The [27 raw attempts](observations.jsonl) and [nine recovery observations](recovery.jsonl) are synthetic. The disconnect case deliberately closes the client after 450 ms, after its initial dispatch and commit. It does not model cancellation before dispatch. For the three late-commit injections the client completed the transient response before the engine returned the internal receipt. In the recovery run, a later authorization check stopped the delayed final statement. Another delay immediately after authorization still allowed a late commit. No success-path or maximum-load claim follows from these observations.

The original timing experiment and A5 protocol remain unchanged. None of these measurements count toward the additional A3 paired or workload gates. Do not proceed to A4 on this evidence.
