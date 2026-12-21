# Who writes the Billing Ledger: three architectures measured

Status: **recommendation from offline experiments**, revision 2 (2026-12-21), after an independent review of revision 1. Nothing here is approved or built. No production billing code changed. Every ledger was disposable, every amount synthetic, every connection loopback. No provider, key, account or paid request was involved.

Follows [#228](https://github.com/nightwindtilldawn/agent-connector/pull/228) (single-process probe) and feeds the billing decision in [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202). The request-hold table and its rules are in the [README](README.md).

## Recommendation

**Prototype next with one writer: the existing Engine, on its main thread, with requests that arrive together sharing one commit.**

- Agents submit reservation requests to the Engine over the loopback API it already serves. Provider calls stay in parallel in the agents; only the reservation and the settlement pass through the Engine.
- It is the simplest of the three. It adds no process, thread, lock or second connection, and it keeps the one-owner rule the Engine already enforces per data directory.
- It was correct in every run. Of the three production issues found in the direct-writer study, direct writers hit all three, and the worker thread as built here brings back one in a test and leaves another open.
- Sharing commits is what the numbers require. With one commit per request, both single-writer forms stopped at about 165 to 205 accepted reservations a second, the rate at which this disk syncs. With shared commits the main thread accepted 2,540 a second from 100 agents with a 34 ms P99.

What this evidence does not do:

- **It does not establish production capacity.** The Engine here is a stand-in that carries none of the real Engine's work. The figures compare three designs on one machine; they are not a capacity plan.
- **It does not rule a worker thread out.** In these runs the worker was never ahead of the main thread with shared commits and it did not free the event loop, because the Engine's own writes wait for the worker's lock. A worker that owned every write to the ledger was not built or measured.

## The three configurations

| | 1. Direct writers | 2. Engine main thread | 3. Engine worker thread |
|---|---|---|---|
| Who writes holds | Every agent process, own connection | The Engine's existing connection | A worker thread's own connection |
| How agents reach it | SQLite file locks | Loopback HTTP to the Engine | Loopback HTTP, then a bounded queue of 128 |
| Writers on the ledger file | One per agent, plus the Engine | One | Two: the worker, and the Engine for everything else |

All three ran the same request-hold code and the same agents. An agent is a separate Node process in every configuration. Each cycle reserves, waits for a simulated provider call outside any transaction, then settles.

The Engine stand-in does what the real one does meanwhile: serves an API call every 25 ms, a Stop every 250 ms, a 20 ms stream tick, and a batch of non-billing rows every 50 ms on its own connection. Agents share four funding accounts.

| Workload | Each agent |
|---|---|
| Steady | Starts a cycle every 200 ms on a fixed schedule, spread across agents: reserve, 100 ms provider call, settle |
| Burst | Five reservations at the same instant as every other agent, once a second |
| Overload | No schedule and no provider time: asks as fast as it is answered |

How the load is counted:

- Cycles are scheduled from the start time. An agent that falls behind does not catch up, and nothing starts after the four-second cutoff. Settlements still outstanding at the cutoff are drained and kept out of the figures.
- **Offered** is what the schedule asks for. **Accepted** and **refused** are counted apart, and every latency below is for accepted reservations only.
- Each request's task, ceiling, charge and duplication come from a hash of the agent's seed and the request number, so every configuration sees the same trace whatever it refuses. Across all 88 runs: 58,135 requests, 9.3% to a shared task, 5.3% of accepted requests re-sent, 4.6% of receipts re-sent. 18 re-sent messages were refused as busy and are counted apart from replays.
- A slow disk is simulated by holding the write lock an extra 5 or 20 ms on every commit. Every writer pays it, in every configuration, and the run fails if any writer reports a different delay.

88 runs of 4 seconds each. Machine: Ryzen 9 9900X, 24 threads, 31 GB, Windows 11, Node 24.19.0, SQLite WAL with full sync. Raw figures are in [bench/results.json](bench/results.json). One run per cell, so small differences mean nothing.

## Results

### Steady load

| Agents | Offered on schedule | Direct: accepted /s, P50 / P95 / P99 ms | Main: accepted /s, P50 / P95 / P99 ms | Worker: accepted /s, P50 / P95 / P99 ms |
|---:|---:|---|---|---|
| 1 | 5 /s | 5, 3 / 5 / 5 | 5, 4 / 9 / 9 | 5, 4 / 9 / 9 |
| 5 | 25 /s | 25, 19 / 50 / 65 | 25, 4 / 8 / 10 | 25, 4 / 18 / 19 |
| 10 | 50 /s | 31, 49 / 454 / 1,321 | 50, 5 / 9 / 12 | 50, 5 / 10 / 19 |
| 20 | 100 /s | 34, 65 / 990 / 1,959 | 100, 6 / 13 / 17 | 100, 7 / 19 / 21 |
| 50 | 250 /s | 38, 81 / 1,852 / 2,274 | 175, 84 / 100 / 105 | 173, 97 / 128 / 158 |
| 100 | 500 /s | 46, 216 / 2,195 / 2,274 | 205, 176 / 215 / 234 | 197, 221 / 283 / 300 |

Longest event-loop block, API call P99 and latest stream tick at the Engine, in milliseconds:

| Agents | Direct: loop / API call / stream | Main: loop / API call / stream | Worker: loop / API call / stream |
|---:|---|---|---|
| 1 | 16 / 4 / 16 | 16 / 5 / 16 | 17 / 4 / 16 |
| 5 | 65 / 50 / 76 | 16 / 6 / 15 | 17 / 3 / 16 |
| 10 | 282 / 281 / 270 | 17 / 5 / 18 | 18 / 3 / 15 |
| 20 | 564 / 533 / 543 | 19 / 4 / 17 | 27 / 4 / 24 |
| 50 | 654 / 636 / 634 | 105 / 97 / 85 | 94 / 83 / 91 |
| 100 | 990 / 955 / 970 | 193 / 220 / 173 | 205 / 194 / 200 |

Direct writers stop keeping the schedule at 10 agents. Both single-writer forms keep it at 20 and fall short at 50.

### Overload

| Agents | Direct: accepted /s, refused /s, P50 / P95 / P99 ms | Main: accepted /s, refused /s, P50 / P95 / P99 ms | Worker: accepted /s, refused /s, P50 / P95 / P99 ms |
|---:|---|---|---|
| 1 | 219, 0, 2 / 3 / 6 | 165, 0, 3 / 5 / 7 | 159, 0, 3 / 5 / 8 |
| 5 | 222, 1, 2 / 4 / 6 | 183, 0, 13 / 18 / 21 | 168, 0, 11 / 29 / 36 |
| 10 | 227, 3, 2 / 4 / 9 | 183, 0, 26 / 33 / 36 | 172, 0, 27 / 49 / 58 |
| 20 | 228, 6, 2 / 4 / 1,014 | 183, 0, 53 / 61 / 63 | 175, 0, 58 / 94 / 108 |
| 50 | 226, 21, 2 / 4 / 1,526 | 191, 0, 130 / 146 / 156 | 176, 0, 164 / 204 / 246 |
| 100 | 191, 43, 3 / 7 / 1,769 | 191, 0, 274 / 358 / 672 | 194, 0, 312 / 434 / 504 |

Direct writers show a 2 ms median because whoever holds the lock keeps it. The rest wait out the 2 s busy timeout and are refused. With one agent in overload the Engine's event loop was blocked for 2.3 s.

### Burst

| Agents | Direct: accepted /s, refused /s, P50 / P95 / P99 ms | Main: accepted /s, refused /s, P50 / P95 / P99 ms | Worker: accepted /s, refused /s, P50 / P95 / P99 ms |
|---:|---|---|---|
| 1 | 5, 0, 6 / 30 / 30 | 5, 0, 13 / 19 / 19 | 5, 0, 14 / 19 / 19 |
| 5 | 25, 0, 6 / 72 / 120 | 25, 0, 39 / 72 / 79 | 25, 0, 65 / 81 / 83 |
| 10 | 50, 0, 7 / 290 / 467 | 50, 0, 68 / 130 / 144 | 50, 0, 125 / 145 / 145 |
| 20 | 100, 0, 6 / 662 / 1,651 | 100, 0, 142 / 267 / 296 | 100, 0, 192 / 271 / 272 |
| 50 | 148, 11, 6 / 769 / 2,069 | 215, 0, 179 / 730 / 913 | 144, 107, 318 / 420 / 420 |
| 100 | 191, 34, 6 / 1,217 / 2,095 | 238, 56, 353 / 1,046 / 1,246 | 228, 140, 380 / 721 / 807 |

Refusals differ in kind. Direct writers refuse after waiting out the busy timeout. The worker refuses at once when its queue of 128 is full. The main thread with one commit per request has no queue to bound; its refusals at 100 agents are connections the stand-in's listener dropped.

### Slow storage, and shared commits

Twenty agents. Accepted a second, then P99 and the longest event-loop block in milliseconds.

| Extra per commit | Workload | Direct | Main | Worker | Main, shared commits | Worker, shared commits |
|---:|---|---|---|---|---|---|
| 5 ms | Steady | 15, 1,547, 1,775 | 31, 283, 267 | 25, 530, 343 | 100, 39, 85 | 71, 161, 66 |
| 5 ms | Burst | 33, 2,337, 672 | 44, 1,790, 847 | 29, 1,930, 671 | 100, 66, 38 | 100, 117, 65 |
| 5 ms | Overload | 33, 2,211, 2,267 | 33, 341, 339 | 29, 517, 359 | 306, 49, 36 | 98, 129, 67 |
| 20 ms | Steady | 12, 2,317, 1,984 | 18, 606, 626 | 15, 1,188, 705 | 78, 82, 66 | 41, 319, 123 |
| 20 ms | Burst | 25, 1,727, 2,269 | 25, 3,453, 1,098 | 25, 4,007, 1,557 | 100, 218, 131 | 88, 494, 125 |
| 20 ms | Overload | 16, 2,280, 2,263 | 19, 686, 658 | 15, 807, 700 | 154, 98, 67 | 67, 192, 109 |

With every writer paying the delay, no configuration keeps a 100-a-second schedule with one commit per request. Shared commits do at 5 ms on the main thread.

One hundred agents on the real disk:

| Workload | | Accepted /s | Refused /s | P50 / P95 / P99 ms | Loop max ms | Queue max | Engine CPU ms of 4,000 |
|---|---|---:|---:|---|---:|---:|---:|
| Burst | Main | 238 | 56 | 353 / 1,046 / 1,246 | 326 | 0 | 1,063 |
| Burst | Main, shared commits | 334 | 166 | 47 / 80 / 90 | 21 | 128 | 578 |
| Burst | Worker | 228 | 140 | 380 / 721 / 807 | 325 | 128 | 1,078 |
| Burst | Worker, shared commits | 218 | 282 | 53 / 88 / 97 | 36 | 128 | 516 |
| Overload | Main | 191 | 0 | 274 / 358 / 672 | 294 | 0 | 907 |
| Overload | Main, shared commits | 2,540 | 104 | 18 / 30 / 34 | 26 | 101 | 2,906 |
| Overload | Worker | 194 | 0 | 312 / 434 / 504 | 279 | 101 | 828 |
| Overload | Worker, shared commits | 2,181 | 58 | 20 / 37 / 44 | 34 | 101 | 3,250 |

In the burst, 500 reservations arrive in one instant against a queue of 128, so most of the refusals are the bound working. The rest are dropped connections. The bound is a parameter, not a finding.

### What a person at the workbench sees

| 20 agents, steady | Direct | Main | Worker |
|---|---:|---:|---:|
| Accepted of 100 offered /s | 34 | 100 | 100 |
| API call P99 | 533 ms | 4 ms | 4 ms |
| Stream tick, latest | 543 ms | 17 ms | 24 ms |
| Stop, slowest recorded | 46 ms | 11 ms | 19 ms |
| Engine's other writes, slowest | 560 ms | 7 ms | 27 ms |
| Lock waits over 1 ms | 259 | 0 | 35 |
| Longest lock wait | 2,257 ms | 0 ms | 24 ms |
| Slowest agent's cycles, against the median | 2 of 7 | 20 of 20 | 20 of 20 |
| Engine memory | 133 MB | 141 MB | 179 MB |

Stop under overload. A Stop counts only if it was recorded:

| Agents, overload | Direct: Stops recorded / failed, slowest | Main | Worker |
|---:|---|---|---|
| 1 | 0 / 1, none | 13 / 0, 5 ms | 13 / 0, 4 ms |
| 5 | 1 / 0, 1,859 ms | 9 / 0, 17 ms | 12 / 0, 18 ms |
| 10 | 1 / 0, 3 ms | 7 / 0, 33 ms | 9 / 0, 31 ms |
| 20 | 0 / 1, none | 5 / 0, 57 ms | 8 / 0, 82 ms |
| 50 | 0 / 1, none | 3 / 0, 132 ms | 5 / 0, 202 ms |
| 100 | 0 / 1, none | 2 / 0, 276 ms | 3 / 0, 313 ms |

With direct writers the probe was itself stuck behind the lock: in four of six runs its only Stop failed.

### Resources

- The Engine used 133 to 170 MB on the main thread and 151 to 213 MB with the worker.
- Each agent process used about 130 MB in every configuration, because each loads the same code.
- At 2,540 accepted a second the Engine's main thread used 2.9 s of CPU in a 4 s run. That is the next ceiling.

## Saturation points

| Configuration | Where it gave way in these runs | What gives way |
|---|---|---|
| 1. Direct writers | Between 5 and 10 agents steady: 31 of 50 a second accepted | Tail latency and the Engine's event loop. SQLite's lock is not fair |
| 2. Main thread, one commit each | Between 20 and 50 agents steady; 165 to 205 accepted a second | The disk sync. Each commit blocks the event loop while it lasts |
| 3. Worker thread, one commit each | The same range; 159 to 197 a second | The same disk sync, and the Engine's own writes wait on the worker |
| 2. Main thread, shared commits | Not reached in latency at 100 agents: 2,540 a second, P99 34 ms | CPU on the main thread, at about three quarters used |
| 3. Worker thread, shared commits | Not reached in latency at 100 agents: 2,181 a second, P99 44 ms | CPU, with lock waits between the two connections |

For scale only: one hundred agents making one model request every two seconds would offer 50 reservations a second.

## Correctness and failure

Every one of the 88 runs ended with the ledger checked: one hold per forwarded request, no hold left unsettled, no charge above its ceiling, no task over its reservation, and every duplicate answered as a replay or refused as busy and counted as such. The benchmark's tasks are inserted directly, so it does not test the monthly limit. That is enforced where tasks are opened, and tested through the real `Billing` in [processes.test.mjs](processes.test.mjs).

[architectures.test.mjs](architectures.test.mjs) has 21 cases and [processes.test.mjs](processes.test.mjs) 24.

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
