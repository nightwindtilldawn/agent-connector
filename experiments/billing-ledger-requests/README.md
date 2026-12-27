# Request-level reservations in the existing Billing Ledger

Offline follow-up to [#228](https://github.com/nightwindtilldawn/agent-connector/pull/228), which left multi-process coordination open. Run `node --test experiments/billing-ledger-requests/processes.test.mjs`. All 24 cases pass on Windows with Node 24.19.0, at `eb1398f`. Revision 2, after an independent review. Run again on 26 December 2026 after merging `main` at `7a52d42d` (ledger schema 45): all 24 pass, and the three issues under [What has to change](#what-has-to-change) are still observed.

Everything is synthetic. Each test builds a disposable ledger in the temp folder with the real schema (`openDb`) and drives the real `Billing.guard`, `reserve` and monitor. Workers are separate Node processes with their own connections. Nothing here touches a provider, gateway, key, account or the production ledger, and `src/` is unchanged. The directory is outside the default test glob.

**Continued in [architecture.md](architecture.md):** direct writers compared with a single writer on the Engine's main thread and on a worker thread, under identical workloads. The recommendation there is a single writer on the main thread, not the direct-writer form this page first tested.

**Then in [close-budget.md](close-budget.md):** on 26 December 2026 the owner said the budget is to be followed closely, not to the cent. That page says which of the rules below can go, and how far over each looser form ran. The rules on this page are the exact ones.

## Answer

Yes for concurrency. One extra table in the same ledger and the `BEGIN IMMEDIATE` form Shared Working State already uses give atomic request-level admission across processes. No second budget database, lock service or retry loop is needed.

Three parts of the existing engine assume a single process and have to change before a second process writes billing state. They are listed under [What has to change](#what-has-to-change).

## The candidate

`request-holds.mjs` adds `billing_requests`: one row per forwarded attempt, keyed by task and attempt, with a ceiling, a state (`held`, `unresolved`, `settled`) and a unique receipt.

- **No double counting.** `billing_tasks.reserved` stays the only amount counted against the month. A request hold draws on its own task's reservation and on nothing else. The provider total in Usage & Billing does not move when holds are added or settled.
- **Admission** is one write transaction: look up the attempt, check the pause, compare the ceiling with what the task has left, insert the hold. It commits before anything is forwarded.
- **Idempotency** follows the messenger's rule: a known attempt returns its first decision. A different request under the same attempt, or a different amount for the same receipt, pauses the scope.
- **Pause** reuses `stopping=1`, which already blocks the whole provider until a definitive charge. The check modelled here is a subset of `Billing.totals`: stopping or earlier-month unsettled tasks, a strict overspend and a pending subscription operation. It leaves out the ten-second freshness rule. Production must ask `Billing` itself.
- **Overshoot** is written to the task's `estimate` in the same transaction, so the existing `MAX(reserved, estimate)` total sees it. The estimate holds what has been charged. Outstanding exposure is a different figure: charges plus the ceilings still held. With 52 charged against a hold of 40 and 60 still held, exposure is 112 against a reservation of 100 while the estimate is 52.
- **Closing a task** is one write transaction (`seal`): no request outstanding, total computed, total written. A polled sample never closes a task, because an admission can land between the read and its use. That race was found in review and is kept as a regression test.

## Results

With 70 of 100 already spent, three processes each ask for 15 at the same moment. The process that opened the task exits before these races so its meter cannot write during the comparison. Separate tests below exercise polling with concurrent writes.

| Arm | Admitted | Total | Losers |
|---|---:|---:|---|
| Threshold check, no transaction | 3 | 115 | none |
| Holds counted, no transaction | 3 | 115 | none |
| Holds counted, deferred transaction | 1 | 85 | fail at once with `SQLITE_BUSY` or `SQLITE_BUSY_SNAPSHOT`, even with a 5 s busy timeout |
| `BEGIN IMMEDIATE`, no busy timeout | 1 | 85 | fail at once with `SQLITE_BUSY` |
| `BEGIN IMMEDIATE`, 5 s busy timeout | 2 | 100 | one clean refusal |

Other cases, all passing:

| Case | Result |
|---|---|
| Five processes open tasks through the real `Billing.guard` at once (monthly 100, task 40) | Three admitted at 40, 40 and 20; two refused; reserved 100 |
| Four processes send the same attempt, then the same receipt | One hold and one charge; three replays |
| Retry under a new attempt | Needs its own capacity |
| Timeout without usage | Hold stays at its ceiling, scope pauses, a late receipt lands on the original hold |
| Cancellation | No new request for the task; forwarded requests stay outstanding |
| Process killed inside the transaction | No hold, no lock; the next admission succeeds within a second; integrity check passes |
| Process killed after commit | Hold remains and other processes see it; a restarted worker's repeat is a replay; only a receipt releases it |
| Ceiling of 40, charge of 52 | 52 recorded, scope paused |
| Six processes, three tasks, 900 operations in a tight loop | No limit broken after any operation |
| Budget status from a read-only connection | One consistent snapshot; a write attempt is refused |

## What has to change

Each of these was observed, not inferred.

1. **`openDb` sets no busy timeout.** With a second writer, `Billing` fails closed with "Billing ledger unavailable", and a meter poll that meets another process's write cancels a healthy task. A 5 s timeout removed both.
2. **`Billing.guard` assumes one owner.** At start it treats every unsettled task of its integration as left by a restart and stops it. A second process that guards the same integration stopped the first one's live task and paused the provider.
3. **The polled monitor and ledger-written estimates collide.** `Billing.observe` rejects a sample below the stored estimate. A settlement that lands between the meter's read and that check stopped a task that had used 5 of 100 cents as "unreliable usage". For a request-metered route the threshold check belongs in the settlement transaction, not in a poll.

## Limits of this result

- **Concurrency is not a cost ceiling.** The ledger guarantees that admitted ceilings never exceed the task and monthly limits. Whether a ceiling is true is the provider's and the price table's business. The 40-against-52 case shows a correct ledger recording an overshoot it could not prevent.
- **Waiting is synchronous.** In the tight-loop stress, five to eleven of 900 operations waited over 50 ms and the slowest waited 1.6 to 2.1 s, with the engine's event loop blocked meanwhile. SQLite's busy handler is not fair. Real request rates are far lower, but the timeout should be short and a timeout should refuse.
- **Local disk, one machine.** WAL does not work across a network share.
- **The ten-second freshness rule** is not applied to request admission here. Long tool gaps remain the open question #228 names.
- **Task finality** uses an assumption: the ledger's own count, with no outstanding request, closes the task. Settlement authority, reconciliation tolerance and recovery from a pause are still owner decisions.
- A receipt that arrives after its task closed is stored, changes no total and is marked `late-after-close`. Nothing consumes that mark yet.
- Reconciliation and the monthly check are bound to one period and follow `Billing.totals`' carry-over of unsettled earlier months.
