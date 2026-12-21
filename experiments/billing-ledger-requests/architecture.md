# Who writes the Billing Ledger: three architectures measured

Status: **recommendation from offline experiments** (2026-12-21). Nothing here is approved or built. No production billing code changed. Every ledger was disposable, every amount synthetic, every connection loopback. No provider, key, account or paid request was involved.

Follows [#228](https://github.com/nightwindtilldawn/agent-connector/pull/228) (single-process probe) and feeds the billing decision in [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202). The request-hold table and its rules are in the [README](README.md).

## Recommendation

**Keep one writer: the existing Engine, on its main thread, with requests that arrive together sharing one commit.**

- Agents submit reservation requests to the Engine over the loopback API it already serves. Provider calls stay in parallel in the agents; only the reservation and the settlement pass through the Engine.
- This is the simplest of the three. It adds no process, thread, lock or second connection, and it keeps the one-owner rule the Engine already enforces per data directory.
- It was correct in every run, and it avoids all three production issues found in the direct-writer study. Direct writers hit all three; the worker thread brings two of them back.
- Sharing commits is what the numbers require. Without it, any architecture stops at what the disk can sync: about 150 to 270 admissions a second on this machine. With it, the main thread reached 1,946 admissions a second at 100 agents with a 59 ms P99.

A dedicated worker thread is not supported by the evidence. It was never faster than the main thread with shared commits, and it did not free the event loop, because the Engine's own writes then wait for the worker's lock.

## The three configurations

| | 1. Direct writers | 2. Engine main thread | 3. Engine worker thread |
|---|---|---|---|
| Who writes holds | Every agent process, own connection | The Engine's existing connection | A worker thread's own connection |
| How agents reach it | SQLite file locks | Loopback HTTP to the Engine | Loopback HTTP, then a bounded queue of 128 |
| Writers on the ledger file | One per agent, plus the Engine | One | Two: the worker, and the Engine for everything else |

All three ran the same request-hold code and the same agents. An agent is a separate Node process in every configuration. Each cycle reserves, waits for a simulated provider call outside any transaction, then settles. Five percent of reservations and receipts are sent twice.

The Engine stand-in does what the real one does meanwhile: serves an API call every 25 ms, a Stop every 250 ms, a 20 ms stream tick, and a batch of non-billing rows every 50 ms on its own connection. Agents share four funding accounts; one in ten requests goes to a small task shared by a whole account.

| Workload | Each agent |
|---|---|
| Steady | Reserve, 100 ms provider call, settle, 100 ms pause: five cycles a second |
| Burst | Five reservations at the same instant, once a second |
| Overload | No provider time and no pause: asks as fast as it is answered |

88 runs of 4 seconds each. Machine: Ryzen 9 9900X, 24 threads, 31 GB, Windows 11, Node 24.19.0, SQLite WAL with full sync. Raw figures are in [bench/results.json](bench/results.json). One run per cell, so small differences mean nothing.

## Results

### Steady load

Admission latency in milliseconds, and the longest the Engine's event loop was blocked.

| Agents | Direct P50 / P95 / P99 | loop max | Main P50 / P95 / P99 | loop max | Worker P50 / P95 / P99 | loop max |
|---:|---|---:|---|---:|---|---:|
| 1 | 18 / 19 / 19 | 22 | 3 / 11 / 11 | 19 | 4 / 7 / 7 | 17 |
| 5 | 18 / 33 / 86 | 52 | 4 / 14 / 20 | 20 | 4 / 13 / 19 | 18 |
| 10 | 65 / 207 / 332 | 207 | 6 / 15 / 51 | 30 | 6 / 19 / 51 | 31 |
| 20 | 66 / 1,436 / 2,264 | 656 | 9 / 28 / 59 | 56 | 8 / 35 / 66 | 32 |
| 50 | 173 / 2,280 / 2,292 | 1,210 | 43 / 76 / 162 | 125 | 54 / 138 / 145 | 97 |
| 100 | 1,213 / 2,274 / 2,277 | 2,278 | 149 / 255 / 463 | 210 | 176 / 299 / 321 | 195 |

Admissions a second at 100 agents, against 500 offered: direct 68, main 176, worker 175.

### Overload

| Agents | Direct /s, P99, loop max | Main /s, P99, loop max | Worker /s, P99, loop max |
|---:|---|---|---|
| 1 | 195, 7, 1,537 | 154, 8, 16 | 137, 17, 24 |
| 5 | 195, 1,101, 1,642 | 164, 24, 30 | 151, 39, 34 |
| 20 | 213, 2,275, 2,278 | 164, 67, 67 | 168, 95, 66 |
| 100 | 273, 2,258, 2,261 | 199, 556, 254 | 215, 357, 211 |

Direct writers show the highest raw rate and a 2 ms median, because whoever holds the lock keeps it. The rest wait: a 2.3 s P99 is the 2 s busy timeout expiring, which refuses the request. One agent in overload was enough to block the Engine's event loop for 1.5 s.

### Burst

| Agents | Direct P50 / P99 | Main P50 / P99 | Worker P50 / P99 |
|---:|---|---|---|
| 5 | 8 / 124 | 40 / 83 | 66 / 95 |
| 20 | 7 / 1,547 | 152 / 299 | 210 / 288 |
| 100 | 8 / 7,121 | 322 / 1,755 | 17 / 588 |

At 100 agents the worker's queue refused 1,169 requests at once, which is why its latency looks good. The main thread without shared commits has no queue to bound, and 235 requests failed at the connection instead.

### Shared commits, and slow storage

A slow disk is simulated by holding the write lock an extra 5 or 20 ms on every commit. Twenty agents. Admissions a second, then P99 in milliseconds.

| Extra per commit | Workload | Direct | Main | Worker | Main, shared commits | Worker, shared commits |
|---:|---|---|---|---|---|---|
| 5 ms | Steady | 27, 2,258 | 27, 315 | 21, 483 | 78, 51 | 53, 140 |
| 5 ms | Burst | 80, 1,974 | 28, 1,858 | 25, 1,697 | 125, 84 | 93, 143 |
| 5 ms | Overload | 237, 2,274 | 29, 342 | 22, 834 | 269, 51 | 116, 172 |
| 20 ms | Steady | 23, 2,257 | 15, 684 | 14, 906 | 54, 83 | 34, 159 |
| 20 ms | Burst | 55, 4,610 | 25, 3,957 | 25, 3,236 | 100, 217 | 75, 164 |
| 20 ms | Overload | 236, 2,254 | 16, 657 | 14, 1,571 | 136, 99 | 57, 329 |

On the real disk at 100 agents:

| Workload | Main, shared commits | Worker, shared commits |
|---|---|---|
| Burst | 625 /s, P99 96 ms, loop max 23 ms | 625 /s, P99 79 ms, loop max 35 ms |
| Overload | 1,946 /s, P99 59 ms, loop max 49 ms | 1,754 /s, P99 58 ms, loop max 41 ms |

### What a person at the workbench sees

Twenty agents, steady load.

| | Direct | Main | Worker |
|---|---:|---:|---:|
| API call P99 | 408 ms | 17 ms | 12 ms |
| Stream tick, latest | 636 ms | 54 ms | 31 ms |
| Stop, slowest | 81 ms | 22 ms | 19 ms |
| Engine's other writes, slowest | 655 ms | 8 ms | 31 ms |
| Lock waits over 1 ms | 245 | 0 | 39 |
| Busy errors | 6 | 0 | 0 |
| Slowest agent's cycles, against the median | 3 of 7 | 17 of 17 | 17 of 17 |

At 100 agents in overload, Stop took up to 229 ms on the main thread and 262 ms on the worker. With direct writers it took up to 2.3 s in the 5 to 50 agent overload runs.

### Resources

- The Engine used 132 to 162 MB on the main thread and 150 to 198 MB with the worker.
- Each agent process used about 129 MB in every configuration, because each loads the same code. Direct writers need that ledger code inside every agent.
- With shared commits at 1,946 admissions a second the Engine's main thread used about 3 s of CPU in a 4 s run. That is the next ceiling.

## Saturation points

| Configuration | Saturates at | What gives way |
|---|---|---|
| 1. Direct writers | 5 to 10 agents at five cycles a second | Tail latency and the Engine's event loop, long before throughput. SQLite's lock is not fair. |
| 2. Main thread, one commit each | About 20 agents steady; 150 to 200 admissions a second | The disk sync. Each commit blocks the event loop for its duration. |
| 3. Worker thread, one commit each | The same | The same disk sync, and the Engine's own writes wait on the worker. |
| 2. Main thread, shared commits | Not reached at 100 agents; about 2,000 admissions a second | CPU on the main thread |
| 3. Worker thread, shared commits | Not reached at 100 agents; about 1,750 admissions a second | CPU, with lock waits between the two connections |

A real agent makes a model request every few seconds, not five a second. One hundred agents at one request every two seconds is 50 admissions a second.

## Correctness and failure

Every one of the 88 runs ended with the ledger checked: one hold per forwarded request, no hold left unsettled, no charge above its ceiling, every limit intact, every duplicate answered as a replay.

[architectures.test.mjs](architectures.test.mjs) has 18 cases, passing on three consecutive runs:

| Case | Result, both single-writer forms |
|---|---|
| Eight identical concurrent requests | One hold, seven replays |
| Twenty requests for the last 70 cents | Exactly four fit |
| Client dies before sending | Nothing recorded |
| Client dies after sending, before the answer | One hold; its retry is a replay, never a second hold |
| Client dies while forwarding or before settlement | The hold goes overdue and pauses the scope; the late receipt still lands |
| Long tool run with no request outstanding | Reads as idle, however long. Only an outstanding request can be overdue |
| Engine killed under load | Every acknowledged hold was on disk. In the recorded run of each of the four forms, no hold was committed without an answer |
| Engine restart | The new owner marks every hold it finds unresolved; nothing is released; the scope waits for receipts |
| Worker thread killed inside a transaction | Waiting requests refused; the uncommitted hold is gone; retries succeed |
| A batch with one malformed request | The whole batch is refused and nothing is written |
| Flood of 200 against a queue of 8 | 8 admitted, 192 refused within 50 ms |
| Underestimated ceiling and late receipt | Recorded in full; shown as a difference against a statement |

No transaction is held across a network request in any configuration. The provider call is a timer between two separate transactions.

## The three production issues

| Issue from the direct-writer study | 1. Direct | 2. Main thread | 3. Worker thread |
|---|---|---|---|
| No busy timeout: a second writer makes `Billing` fail, and a meter poll cancels a healthy task | Occurs | Cannot occur: one connection. Tested with the real `Billing` and no timeout | **Returns.** The worker's commits cancelled the real monitor's task |
| `Billing.guard` assumes one owner | Occurs | Satisfied: a restart is the only second owner, and its recovery agrees with the holds | Satisfied |
| A settlement lands between the meter's read and the monitor's check | Occurs | Cannot occur: 500 settlements across three polls stopped nothing | Not excluded. The worker commits between the two |

The worker thread would avoid its two only if all of `Billing` moved into it, which is a larger change than the one it is meant to avoid.

## What the recommendation would need

For the billing owner to accept, change or reject. None of it is built.

1. The request-hold table as a migration, and its admission and settlement inside `Billing`, on the Engine's existing connection.
2. A per-tick queue in front of it: requests that arrive in one event-loop turn share one commit, are answered only after it, and are refused at once beyond a bound.
3. The threshold check moved from the poll into the settlement transaction for request-metered routes.
4. A rule for the client when its answer is lost: a replayed attempt means "held, do not forward again".
5. On restart, holds become unresolved in the same step as the existing task recovery.

## Limits of this evidence

- **Concurrency is not a cost ceiling.** All three configurations record an overshoot they cannot prevent. Only a provider-enforced maximum bounds cost.
- The Engine stand-in is not the Engine. It carries none of the real engine's transcript reading, quotas or web clients. The real main thread has less room than these figures show.
- One machine, one fast disk, one run per cell, four seconds each.
- Agents are Node processes that load the ledger code. Real harnesses cannot write the ledger themselves at all, so configuration 1 would also need a helper process per agent.
- At 100-agent bursts the stand-in's HTTP listener dropped connections. They fail closed, but the real endpoint's limit is unmeasured.
- Stop is queued behind reservations. A priority lane was not tried.
- Settlement authority, reconciliation tolerance and recovery from a pause remain owner decisions, as in #228.
