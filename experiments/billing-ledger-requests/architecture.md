# Who writes the Billing Ledger: three architectures measured

Status: **recommendation from offline experiments**, revision 3 (2026-12-21), after two rounds of independent review. Checked again on 26 December 2026 after merging `main` at `7a52d42d` (ledger schema 45): all tests pass and a short run of the benchmark agrees with the tables. The 88 runs below are those of 21 December at `eb1398f` and were not repeated. A third review that day corrected two rules of the benchmark's runner; what that means for these 88 runs is said under [how the load is counted](#the-three-configurations). Nothing here is approved or built. No production billing code changed. Every ledger was disposable, every amount synthetic, every connection loopback. No provider, key, account or paid request was involved.

Follows [#228](https://github.com/nightwindtilldawn/agent-connector/pull/228) (single-process probe) and feeds the billing decision in [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202). The request-hold table and its rules are in the [README](README.md).

## Recommendation

**Prototype next with one writer: the existing Engine, on its main thread, with requests that arrive together sharing one commit.**

- Agents submit reservation requests to the Engine over the loopback API it already serves. Provider calls stay in parallel in the agents; only the reservation and the settlement pass through the Engine.
- It is the simplest of the three. It adds no process, thread, lock or second connection, and it keeps the one-owner rule the Engine already enforces per data directory.
- It was correct in every run. Of the three production issues found in the direct-writer study, direct writers hit all three, and the worker thread as built here brings back one in a test and leaves another open.
- Sharing commits is what the numbers require. With one commit per request, both single-writer forms stopped at about 160 to 195 accepted reservations a second, the rate at which this disk syncs. With shared commits the main thread accepted 2,620 a second from 100 agents with a 34 ms P99.

What this evidence does not do:

- **It does not establish production capacity.** The Engine here is a stand-in that carries none of the real Engine's work. The figures compare three designs on one machine; they are not a capacity plan.
- **It does not rule a worker thread out.** In these runs the worker was never ahead of the main thread with shared commits and it did not free the event loop, because the Engine's own writes wait for the worker's lock. A worker that owned every write to the ledger was not built or measured.

On 26 December 2026 the owner allowed some budget overshoot. The [follow-up study](close-budget.md) proposes dropping three provider pauses while keeping one writer and the queue for shared, synced commits. Switching to unsynced commits would require separate owner approval because a power cut could lose holds and receipts. The experiments below use the original budget rules.

## The three configurations

| | 1. Direct writers | 2. Engine main thread | 3. Engine worker thread |
|---|---|---|---|
| Who writes holds | Every agent process, own connection | The Engine's existing connection | A worker thread's own connection |
| How agents reach it | SQLite file locks | Loopback HTTP to the Engine | Loopback HTTP, then a bounded queue of 128 |
| Writers on the ledger file | One per agent, plus the Engine | One | Two: the worker, and the Engine for everything else |

All three ran the same request-hold code and the same agents. An agent is a separate Node process in every configuration. Each cycle reserves, waits for a simulated provider call outside any transaction, then settles.

The Engine stand-in schedules a stream tick every 20 ms and a batch of non-billing writes every 50 ms. The runner sends a ping, tries a Stop on the first ping and every tenth ping thereafter, then waits 25 ms before the next ping. Slow responses reduce the number of probes. Agents share four funding accounts.

| Workload | Each agent |
|---|---|
| Steady | Starts a cycle every 200 ms on a fixed schedule, spread across agents: reserve, 100 ms provider call, settle |
| Burst | Five reservations at the same instant as every other agent, once a second |
| Overload | No schedule and no provider time: asks as fast as it is answered |

How the load is counted. These rules are tested on a virtual clock in [architectures.test.mjs](architectures.test.mjs):

- **Rates.** The target is the scheduled load. Started requests begin inside the four-second window. Accepted and refused rates count only answers received before the cutoff. Answers at or after the cutoff count separately as late. Missed requests were scheduled but never started.
- **Latency percentiles** include late answers for requests started inside the window, grouped by whether the request succeeded or was refused. The raw refusal reasons also include late refusals.
- **Historical direct-writer bursts.** The archived runner recorded when the agent resumed after a write. Later synchronous writes in the burst or a duplicate could delay that timestamp, inflate latency and move an on-time success or refusal into the late count. In the 20 ms slow-disk burst, the runner counted 57 successes inside the window and 8 late. All 65 contributed to the reported 4,404 ms P99. The original return times cannot be recovered from those totals. The current runner timestamps direct writes as they return. The tables retain the original observations. The main-thread and worker comparisons use asynchronous loopback calls.
- The cutoff is checked before every request, so nothing starts at or after it. A slot that is already a whole period late is skipped and counted as missed, never run late. In the 88 runs this was checked before waiting for a slot and not again after waking, so a wait that overslept a whole period would have run its slot late. An agent does nothing else while it waits, so that takes a stall of its whole process for 200 ms, or for a second in a burst. Whether one happened in those runs is not recorded. The runner now checks after waking too. It also now waits until the clock shows a deadline: a timer on this machine can wake a moment early, the reviewer saw one a millisecond early, so in the recorded runs a request could start that much before its slot.
- Latency runs from the slot's scheduled instant to the answer, so waiting behind earlier requests of the same burst is included. On this machine a timer alone is up to 16 ms late, which is the floor of every scheduled figure. Overload has no schedule; there latency runs from the call.
- Every hold is settled whatever the time. Settlements begun after the cutoff are drain: they are in no settlement latency, and their time is recorded apart as drain.
- The Engine's event-loop, CPU and write figures cover about the measured interval, not exactly it. In the 88 runs the runner asked for the reset and for the read over HTTP, and the Engine answered when it got to them. In the reviewer's check of one slow configuration the reset was answered 61 ms after the start and the read 215 ms after the cutoff, so some early work can be missing from those figures and some drain included. The runner now has the Engine reset and read by its own timers and record the span covered, and the runs in [close-budget.md](close-budget.md) use that. The counts of started, accepted, refused, late and missed requests are kept by the agents and are not affected.
- Each request's task, ceiling, charge and duplication come from a hash of the agent's seed and the request number, so every configuration sees the same trace whatever it refuses. Across all 88 runs: 58,584 requests started, 9.2% to a shared task, 5.4% of accepted requests re-sent, 4.7% of receipts re-sent. 18 re-sent messages got a retryable refusal (busy, unavailable or a dropped connection, not broken down) and are counted apart from replays.
- A slow disk is simulated by holding the write lock an extra 5 or 20 ms on every commit. Every writer pays it, in every configuration, and the run fails if any writer reports a different delay.
- **Lock contention.** The current runner counts the Engine's main connection once, plus each direct agent connection or the separate worker connection. It reports the runner's own direct Stop probes separately. Historical direct-writer lock waits exclude the Engine even though busy errors include it. The old main-thread calculation counted busy errors twice, but those rows recorded zero.

88 runs of 4 seconds each. Machine: Ryzen 9 9900X, 24 threads, 31 GB, Windows 11, Node 24.19.0, SQLite WAL with full sync. Raw figures are in [bench/results.json](bench/results.json). One run per cell, so small differences mean nothing.

## Results

### Steady load

Rates a second, then latency of accepted reservations in milliseconds.

| Agents | Target /s | Direct: started / accepted / refused / missed, then P50 / P95 / P99 | Main | Worker |
|---:|---:|---|---|---|
| 1 | 5 | 5 / 5 / 0 / 0, 11 / 34 / 34 | 5 / 5 / 0 / 0, 11 / 30 / 30 | 5 / 5 / 0 / 0, 12 / 30 / 30 |
| 5 | 25 | 25 / 25 / 0 / 0, 29 / 64 / 90 | 25 / 25 / 0 / 0, 12 / 20 / 26 | 25 / 25 / 0 / 0, 13 / 20 / 37 |
| 10 | 50 | 31 / 30 / 0 / 19, 115 / 366 / 1,193 | 50 / 50 / 0 / 0, 13 / 22 / 26 | 50 / 50 / 0 / 0, 12 / 24 / 30 |
| 20 | 100 | 33 / 33 / 0 / 67, 177 / 1,207 / 1,734 | 100 / 100 / 0 / 0, 14 / 24 / 28 | 100 / 100 / 0 / 0, 14 / 26 / 33 |
| 50 | 250 | 39 / 34 / 3 / 212, 229 / 2,126 / 2,284 | 183 / 178 / 0 / 68, 169 / 276 / 289 | 184 / 178 / 0 / 67, 181 / 297 / 330 |
| 100 | 500 | 57 / 39 / 13 / 444, 247 / 2,253 / 2,357 | 195 / 187 / 0 / 306, 280 / 400 / 432 | 196 / 192 / 0 / 304, 294 / 415 / 457 |

Longest event-loop block, API call P99 and latest stream tick at the Engine, in milliseconds:

| Agents | Direct: loop / API call / stream | Main: loop / API call / stream | Worker: loop / API call / stream |
|---:|---|---|---|
| 1 | 17 / 5 / 17 | 19 / 6 / 20 | 17 / 4 / 23 |
| 5 | 94 / 50 / 87 | 16 / 6 / 17 | 18 / 6 / 18 |
| 10 | 177 / 176 / 182 | 16 / 3 / 15 | 16 / 3 / 15 |
| 20 | 667 / 639 / 647 | 17 / 5 / 13 | 25 / 4 / 15 |
| 50 | 1,851 / 1,824 / 1,830 | 102 / 87 / 82 | 105 / 84 / 99 |
| 100 | 1,740 / 1,711 / 1,728 | 202 / 251 / 182 | 197 / 179 / 193 |

Direct writers stop keeping the schedule at 10 agents: of 50 a second, 31 start and 19 are never begun, because each agent is still waiting on the lock. Both single-writer forms keep the schedule at 20 and miss about a quarter of it at 50.

### Overload

| Agents | Direct: started / accepted / refused, then P50 / P95 / P99 | Main | Worker |
|---:|---|---|---|
| 1 | 227 / 227 / 0, 2 / 3 / 5 | 168 / 167 / 0, 3 / 5 / 8 | 158 / 158 / 0, 3 / 5 / 11 |
| 5 | 233 / 232 / 1, 2 / 4 / 6 | 194 / 193 / 0, 12 / 18 / 20 | 173 / 172 / 0, 11 / 30 / 34 |
| 10 | 233 / 229 / 2, 2 / 4 / 6 | 188 / 187 / 0, 25 / 33 / 37 | 166 / 165 / 0, 31 / 51 / 58 |
| 20 | 237 / 228 / 4, 2 / 4 / 679 | 188 / 185 / 0, 51 / 60 / 65 | 183 / 182 / 0, 54 / 92 / 108 |
| 50 | 251 / 229 / 11, 2 / 5 / 1,638 | 195 / 188 / 0, 129 / 150 / 206 | 191 / 185 / 0, 155 / 188 / 215 |
| 100 | 275 / 226 / 24, 2 / 4 / 555 | 205 / 193 / 0, 252 / 434 / 731 | 209 / 194 / 0, 288 / 333 / 357 |

Direct writers show a 2 ms median because whoever holds the lock keeps it. The rest wait out the 2 s busy timeout and are refused or answered late. The Engine's event loop was blocked for over 2 s at every size. One main-thread run, at one agent, shows a single 503 ms block that no other row repeats; it is unexplained.

### Burst

For the direct writers, these rates and latencies include the [historical timing limitation](#the-three-configurations) above, including in the slow-storage table.

| Agents | Target /s | Direct: started / accepted / refused / missed, then P50 / P95 / P99 | Main | Worker |
|---:|---:|---|---|---|
| 1 | 5 | 5 / 5 / 0 / 0, 26 / 31 / 31 | 5 / 5 / 0 / 0, 25 / 51 / 51 | 5 / 5 / 0 / 0, 31 / 46 / 46 |
| 5 | 25 | 25 / 25 / 0 / 0, 69 / 121 / 121 | 25 / 25 / 0 / 0, 47 / 96 / 104 | 25 / 25 / 0 / 0, 71 / 107 / 108 |
| 10 | 50 | 50 / 50 / 0 / 0, 121 / 477 / 583 | 50 / 50 / 0 / 0, 79 / 139 / 157 | 50 / 50 / 0 / 0, 146 / 170 / 170 |
| 20 | 100 | 95 / 95 / 0 / 5, 451 / 1,777 / 2,006 | 100 / 100 / 0 / 0, 138 / 266 / 312 | 100 / 100 / 0 / 0, 235 / 276 / 276 |
| 50 | 250 | 140 / 127 / 5 / 110, 673 / 2,810 / 3,993 | 208 / 203 / 0 / 43, 592 / 1,051 / 1,148 | 250 / 131 / 119 / 0, 315 / 387 / 388 |
| 100 | 500 | 161 / 125 / 7 / 339, 780 / 3,535 / 4,037 | 260 / 198 / 54 / 240, 1,068 / 1,752 / 2,035 | 304 / 202 / 83 / 196, 674 / 1,388 / 1,389 |

Latency here is from the instant the burst was due, so a request that waited behind four others shows it. Refusals differ in kind. Direct writers refuse after waiting out the busy timeout. The worker refuses at once when its queue of 128 is full. The main thread with one commit per request has no queue to bound; its refusals at 100 agents are connections the stand-in's listener dropped.

### Slow storage, and shared commits

Twenty agents. Accepted a second, then P99 and the longest event-loop block in milliseconds. The scheduled workloads target 100 a second.

| Extra per commit | Workload | Direct | Main | Worker | Main, shared commits | Worker, shared commits |
|---:|---|---|---|---|---|---|
| 5 ms | Steady | 16, 1,993, 1,653 | 30, 491, 262 | 24, 728, 355 | 100, 56, 34 | 69, 342, 65 |
| 5 ms | Burst | 25, 4,374, 999 | 35, 1,849, 881 | 25, 2,391, 1,659 | 100, 98, 36 | 100, 121, 76 |
| 5 ms | Overload | 30, 2,207, 2,246 | 30, 344, 343 | 25, 604, 451 | 307, 49, 36 | 156, 126, 66 |
| 20 ms | Steady | 10, 2,460, 1,228 | 16, 826, 559 | 13, 916, 466 | 77, 259, 66 | 36, 416, 125 |
| 20 ms | Burst | 14, 4,404, 1,890 | 25, 3,463, 1,081 | 17, 4,119, 1,243 | 100, 291, 68 | 75, 1,178, 124 |
| 20 ms | Overload | 16, 2,208, 2,246 | 15, 685, 678 | 13, 851, 817 | 151, 96, 67 | 67, 186, 86 |

With every writer paying the delay, no configuration keeps the schedule with one commit per request. With shared commits the main thread keeps it at 5 ms, and in bursts at 20 ms.

One hundred agents on the real disk:

| Workload | | Started /s | Accepted /s | Refused /s | Missed /s | P50 / P95 / P99 ms | Loop max ms | Queue max | Engine CPU, ms of about 4,000 |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|
| Burst | Main | 260 | 198 | 54 | 240 | 1,068 / 1,752 / 2,035 | 768 | 0 | 843 |
| Burst | Main, shared commits | 500 | 343 | 157 | 0 | 56 / 124 / 138 | 22 | 128 | 625 |
| Burst | Worker | 304 | 202 | 83 | 196 | 674 / 1,388 / 1,389 | 330 | 128 | 767 |
| Burst | Worker, shared commits | 500 | 215 | 286 | 0 | 52 / 112 / 141 | 28 | 128 | 485 |
| Overload | Main | 205 | 193 | 0 | 0 | 252 / 434 / 731 | 280 | 0 | 750 |
| Overload | Main, shared commits | 2,745 | 2,620 | 115 | 0 | 18 / 29 / 34 | 23 | 101 | 2,782 |
| Overload | Worker | 209 | 194 | 0 | 0 | 288 / 333 / 357 | 263 | 101 | 640 |
| Overload | Worker, shared commits | 2,239 | 2,171 | 57 | 0 | 19 / 37 / 46 | 30 | 101 | 2,563 |

In the burst, 500 reservations arrive in one instant against a queue of 128, so the refusals are mostly the bound working, with some dropped connections. The bound is a parameter, not a finding.

### What a person at the workbench sees

| 20 agents, steady, target 100 /s | Direct | Main | Worker |
|---|---:|---:|---:|
| Started /s | 33 | 100 | 100 |
| Accepted /s | 33 | 100 | 100 |
| Refused /s | 0 | 0 | 0 |
| Scheduled and never started /s | 67 | 0 | 0 |
| API call P99 | 639 ms | 5 ms | 4 ms |
| Stream tick, latest | 647 ms | 13 ms | 15 ms |
| Stop, slowest recorded | 31 ms | 19 ms | 19 ms |
| Engine's other writes, slowest | 976 ms | 6 ms | 21 ms |
| Lock waits over 1 ms | 250 | 0 | 31 |
| Longest lock wait | 1,751 ms | 0 ms | 18 ms |
| Slowest agent's cycles, against the median | 2 of 7 | 19 of 20 | 19 of 20 |
| Engine memory | 133 MB | 141 MB | 178 MB |

Stop under overload. A Stop counts only if it was recorded:

| Agents, overload | Direct: Stops recorded / failed, slowest | Main | Worker |
|---:|---|---|---|
| 1 | 1 / 0, 59 ms | 13 / 0, 8 ms | 13 / 0, 6 ms |
| 5 | 0 / 1, none | 9 / 0, 17 ms | 11 / 0, 21 ms |
| 10 | 1 / 0, 3 ms | 7 / 0, 34 ms | 9 / 0, 34 ms |
| 20 | 0 / 1, none | 5 / 0, 56 ms | 7 / 0, 82 ms |
| 50 | 0 / 1, none | 3 / 0, 127 ms | 5 / 0, 183 ms |
| 100 | 0 / 1, none | 2 / 0, 235 ms | 3 / 0, 357 ms |

With direct writers the probe was itself stuck behind the lock: in 4 of six runs its only Stop failed.

### Resources

- The Engine used 133 to 160 MB on the main thread and 155 to 218 MB with the worker.
- Each agent process used about 130 MB in every configuration, because each loads the same code.
- At 2,620 accepted a second the Engine process used 2,782 ms of CPU in a measured interval of about 4,000 ms. The worker form used 2,563 ms across both threads at 2,171 a second. Process CPU time on Windows moves in steps of about 16 ms, so small rows read as zero.

## Saturation points

| Configuration | Where it gave way in these runs | What gives way |
|---|---|---|
| 1. Direct writers | Between 5 and 10 agents steady: of a target of 50 a second, 31 started and 30 were accepted | Tail latency and the Engine's event loop. SQLite's lock is not fair |
| 2. Main thread, one commit each | Between 20 and 50 agents steady; 167 to 193 accepted a second in overload | The disk sync. Each commit blocks the event loop while it lasts |
| 3. Worker thread, one commit each | The same range; 158 to 194 a second in overload | The same disk sync, and the Engine's own writes wait on the worker |
| 2. Main thread, shared commits | Not reached at 100 agents: 2,620 a second, P99 34 ms, about 70% of one core over the interval | Not found. More agents were not run |
| 3. Worker thread, shared commits | Not reached at 100 agents: 2,171 a second, P99 46 ms | Not found. Lock waits between the two connections are present |

For scale only: one hundred agents making one model request every two seconds would offer 50 reservations a second.

## Correctness and failure

Every one of the 88 runs ended with the ledger checked: one hold per forwarded request, no hold left unsettled, no charge above its ceiling, no task over its reservation, and every duplicate answered as a replay or given a retryable refusal and counted as such. The benchmark's tasks are inserted directly, so it does not test the monthly limit. That is enforced where tasks are opened, and tested through the real `Billing` in [processes.test.mjs](processes.test.mjs).

[architectures.test.mjs](architectures.test.mjs) has 28 cases and [processes.test.mjs](processes.test.mjs) 24. [close-budget.test.mjs](close-budget.test.mjs) adds 12 for the looser rules.

| Case | Result, both single-writer forms |
|---|---|
| Eight identical concurrent requests | One hold, seven replays |
| Twenty requests for the last 70 cents | Exactly four fit |
| Client dies before sending | Nothing recorded |
| Client dies after sending, before the answer | One hold; its retry is a replay, never a second hold |
| Client dies while forwarding or before settlement | The hold goes overdue and pauses the scope; the late receipt still lands |
| Long tool run with no request outstanding | Reads as idle, however long. Only an outstanding request can be overdue |
| Engine killed under load | Every acknowledged hold was on disk. A hold can be committed without its answer arriving; the reviewer saw two in one run. Restart recovers them |
| Engine restart | The new owner marks every hold it finds unresolved; nothing is released; the scope waits for receipts |
| Worker thread killed inside a transaction | Waiting requests refused; the uncommitted hold is gone; retries succeed |
| A batch with one malformed request | The whole batch is refused and nothing is written |
| Flood of 200 against a queue of 8 | 8 admitted, 192 refused within 50 ms |
| Month rollover | Reconciliation and the limit count one period; an unsettled earlier month still blocks |
| Strict overspend or a pending subscription operation | Blocks sibling tasks, as `Billing` does |

No transaction is held across a network request in any configuration. The provider call is a timer between two separate transactions.

### Closing a task

The review of revision 1 found that a task could be closed at zero while a request was admitted. A polled final sample was read, a second connection admitted 70 cents, and the monitor then closed the task with the stale sample. That interleaving is kept as a regression test.

A task is now closed by `seal`: one write transaction that checks no request is outstanding, computes the total and writes it. In ten rounds of two processes sealing and admitting the same task at once, exactly one of them lost each time. A receipt that still arrives for a closed task is stored, changes no total, and is marked `late-after-close` for reconciliation. Nothing consumes that mark yet.

## The three production issues

| Issue from the direct-writer study | 1. Direct | 2. Main thread | 3. Worker thread, as built |
|---|---|---|---|
| No busy timeout: a second writer makes `Billing` fail, and a meter poll cancels a healthy task | Occurs | Not observed, and there is no second connection to cause it. Tested with the real `Billing`, no timeout, and 100 ms commits | **Returns.** The worker's commits cancelled the real monitor's task |
| `Billing.guard` assumes one owner | Occurs | Satisfied: a restart is the only second owner, and its recovery agrees with the holds | Satisfied |
| A settlement lands between the meter's read and the monitor's check | Occurs, for a larger amount alone and for a later timestamp alone | Not observed in 500 settlements across three polls. This holds only while the meter's read completes without yielding to the event loop | Not excluded. The worker commits between the two |

The main-thread results are one scheduling pattern each, not a proof. A meter that awaits real I/O between its read and the check would reopen the third issue on the main thread too, which is the reason to move that check into the settlement transaction.

## What the recommendation would need

For the billing owner to accept, change or reject. None of it is built.

1. The request-hold table as a migration, and its admission, settlement and sealing inside `Billing`, on the Engine's existing connection, using `Billing`'s own blocked rule in place of the subset modelled here.
2. A per-tick queue in front of it: requests that arrive in one event-loop turn share one commit, are answered only after it, and are refused at once beyond a bound.
3. The threshold check moved from the poll into the settlement transaction for request-metered routes.
4. A rule for the client when its answer is lost: a replayed attempt means "held, do not forward again".
5. On restart, holds become unresolved in the same step as the existing task recovery.
6. A consumer for receipts that arrive after a task is closed.

## Limits of this evidence

- **Concurrency is not a cost ceiling.** All three configurations record an overshoot they cannot prevent. Only a provider-enforced maximum bounds cost.
- The Engine stand-in is not the Engine. The real main thread has less room than these figures show.
- One machine, one fast disk, one run per cell, four seconds each. The slow disk is a sleep inside the write lock, not a disk.
- The pause rule here is a subset of `Billing.totals`. It leaves out the ten-second freshness rule.
- Agents are Node processes that load the ledger code. Real harnesses cannot write the ledger themselves at all, so configuration 1 would also need a helper process per agent.
- At 100-agent bursts the stand-in's HTTP listener dropped connections. They fail closed, but the real endpoint's limit is unmeasured.
- Stop is queued behind reservations. A priority lane was not tried.
- Settlement authority, reconciliation tolerance and recovery from a pause remain owner decisions, as in #228.
