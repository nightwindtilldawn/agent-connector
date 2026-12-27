# A budget that is followed closely, not to the cent

Status: **addition of 26 December 2026 to the offline study**, after the owner's direction below. Nothing here is approved or built. No production billing code changed. Every ledger was disposable, every amount synthetic, every connection loopback. No provider, key, account or paid request was involved.

The owner's direction, given on 26 December 2026 while this study was being finished:

> Note: budget doesn't need to be exact

> It should be closely followed but not necessary exactly followed

The [README](README.md) and [architecture.md](architecture.md) were written for a budget that is never exceeded by the ledger's own count. This page says what that direction changes, what it leaves alone, and how far over the budget each looser form ran. The reading of the direction is the author's: a task may end somewhat over its budget, the count of what was spent must still be right, and work should not stop for reasons the count already covers.

Run `node --test experiments/billing-ledger-requests/close-budget.test.mjs` (12 cases) and `node experiments/billing-ledger-requests/bench/close.mjs` (18 runs, about two minutes). Revision 2, after an independent review.

## Answer

**The writer does not change.** One writer, the Engine on its main thread, was recommended because of the three production issues and the event loop, and none of those depends on exactness.

**Three things the exact rules required are no longer required.**

1. **Pausing the provider for what the count already covers.** Under the exact rules a charge above its ceiling, a request without usage and an Engine restart each pause the whole provider until someone recovers it. With ceilings that can be 30% too low, one task with one request at a time was paused after 2 requests, at 91 cents of 5,000. Under the close rules below, the same task ran to 4,019 cents and stopped at its own threshold.
2. **The queue that makes requests share a commit,** if records may be missing after a power cut. Leaving hold commits unsynced one by one reached about the same rate with no queue: 1,011 accepted a second against 1,069 with shared commits and 160 with one synced commit each, at 20 agents. What it gives up is the last moments before a power cut. The owner's direction is about the budget and does not say that records may be lost, so this one needs the owner's separate word.
3. **The hold itself.** A form that only reports each charge afterwards is the simplest of all, and it ran over as soon as many requests were outstanding at once. It is not recommended as the default.

**Recommended under this direction:** keep the hold before each request and apply the close rules. The shared-commit queue stays the recommendation for the rate until the owner separately accepts that holds and receipts can be missing after a power cut. If they do, unsynced hold commits are simpler and about as fast.

## The close rules

`CLOSE` in [request-holds.mjs](request-holds.mjs). Every record and every count of the exact rules stays. What changes is when the provider is paused.

| Event | Exact rules (README) | Close rules |
|---|---|---|
| A charge above its ceiling | Recorded in full. The provider pauses | Recorded in full. Work goes on while the task's count is within its reservation |
| A task's count passes its reservation | Cannot happen without the case above | The provider pauses, and the excess reaches the monthly totals through the task's estimate |
| A request without usage (timeout, disconnect) | Hold stays at its ceiling. The provider pauses | Hold stays at its ceiling, so the task has that much less. Nothing pauses |
| Engine restart | Every hold becomes unresolved. The provider pauses until the receipts arrive | Every hold becomes unresolved and stays counted. Nothing pauses |

Unchanged: the hold is committed before anything is forwarded, a known attempt returns its first decision, a conflicting attempt or receipt pauses, missing usage is never counted as zero, a task stops at its threshold, a Stop pauses, and a task is closed by `seal`.

## How far over

One task of 5,000 cents that stops at 4,000, used until nothing more may start, with a fixed number of requests always outstanding. Requests ask for 1 to 100 cents. The order is fixed, so the figures are the same on every run. The figures are cents counted when the task ended.

With true ceilings, where no charge exceeds what was asked for:

| Outstanding at once | Holds, exact or close | Report-after |
|---:|---:|---:|
| 1 | 4,038 | 4,038 |
| 5 | 4,130 | 4,130 |
| 20 | 4,639 | 4,639 |
| 50 | 4,545 | 5,212, over by 212, paused |
| 100 | 4,585 | 6,621, over by 1,621, paused |

With true ceilings the exact and the close rules gave identical results, and holds never passed the reservation.

With ceilings that can be up to 30% too low, charges drawn evenly from nothing to 130% of the ceiling:

| Outstanding at once | Holds, exact rules | Holds, close rules | Report-after |
|---:|---|---:|---:|
| 1 | Paused after 2 requests, at 91 | 4,019 | 4,019 |
| 5 | Paused after 6 requests, at 119 | 4,136 | 4,136 |
| 20 | Paused after 21 requests, at 603 | 4,707 | 4,707 |
| 50 | Paused after 51 requests, at 1,619 | 4,660 | 5,736, over by 736, paused |
| 100 | Paused after 96 requests, at 2,975 | 4,691 | 6,958, over by 1,958, paused |

The exact rules pause at the first charge above its ceiling. What they count after that is requests that were already outstanding.

With every charge 30% above its ceiling, the worst a ceiling that wrong can do:

| Outstanding at once | Holds, close rules | Report-after |
|---:|---:|---:|
| 1 | 4,073 | 4,073 |
| 5 | 4,292 | 4,292 |
| 20 | 5,271, over by 271, paused | 5,271, over by 271, paused |
| 50 | 5,688, over by 688, paused | 7,274, over by 2,274, paused |
| 100 | 6,424, over by 1,424, paused | 10,621, over by 5,621, paused |

What bounds each form:

- **Holds under the close rules.** Every hold fitted what the task had left when it was admitted. So the excess is at most the error of the ceilings that were outstanding, and never more than that share of the whole reservation: 30% of 5,000 here, 1,500, against 1,424 measured.
- **Report-after.** The last request started below the threshold, so the count is at most the threshold plus everything outstanding at that moment. It is certain to stay inside the budget when the room above the threshold is at least the number of requests outstanding times the largest request. A particular run can stay inside with less.

Both bounds assume what the tables assume: no charge exceeds its ceiling by more than the stated share, and no more requests are outstanding than stated.

The table's sizes are deliberately hard. One hundred requests of up to 100 cents outstanding against a task of 5,000 can spend the whole budget twice before the first one reports. With one to five outstanding, which is what an agent in the study's workloads has, no form went over in any row.

## Unsynced hold commits

Today the ledger syncs every commit to disk (`PRAGMA synchronous = FULL` in WAL mode). That sync is what stopped both single-writer forms at 160 to 195 reservations a second, and [architecture.md](architecture.md) answers it with a queue in which requests that arrive together share one commit.

The alternative measured here: hold commits are written to the journal and not synced one by one (`NORMAL`). The Engine's own writes stay synced. SQLite [documents](https://www.sqlite.org/pragma.html#pragma_synchronous) that a synced commit in WAL mode syncs the journal, which holds the earlier unsynced commits too. In the benchmark the stand-in makes such a write every 50 ms.

These runs use the main thread and the same [measurement rules](architecture.md#the-three-configurations) as the main benchmark. Each cell gives successful reservations per second, then P50 / P95 / P99 latency and the longest event-loop block in milliseconds. The rate counts successes answered before the four-second cutoff. Latency includes every successful reservation started inside the window, even when the answer arrived late. Raw figures are in [bench/close-results.json](bench/close-results.json).

| Workload | Agents | Target /s | One synced commit each | Shared synced commits | Unsynced, one commit each |
|---|---:|---:|---|---|---|
| Steady | 1 | 5 | 5, 13 / 37 / 37, 18 | 5, 12 / 34 / 34, 17 | 5, 8 / 33 / 33, 21 |
| Steady | 20 | 100 | 100, 16 / 26 / 31, 20 | 100, 13 / 22 / 27, 15 | 100, 10 / 19 / 25, 18 |
| Burst | 1 | 5 | 5, 20 / 47 / 47, 22 | 5, 11 / 39 / 39, 19 | 5, 8 / 39 / 39, 18 |
| Burst | 20 | 100 | 100, 167 / 302 / 336, 299 | 100, 31 / 65 / 65, 18 | 100, 32 / 82 / 90, 47 |
| Overload | 1 | none | 160, 3 / 5 / 8, 13 | 153, 3 / 5 / 8, 19 | 702, under 1 / 3 / 6, 25 |
| Overload | 20 | none | 160, 59 / 70 / 79, 74 | 1,069, 8 / 15 / 20, 20 | 1,011, 8 / 17 / 21, 24 |

- At 20 agents in overload, unsynced commits and shared commits are both more than six times one synced commit each. One run per cell cannot tell the two apart.
- A single agent gains only from unsynced commits, 702 against 153, because one requester has nobody to share a commit with. In that run 29 requests a second were refused at the shared task's threshold, which that agent used up. All 18 runs ended with the ledger checked, by the same check as the main benchmark.
- In overload at 20 agents the Engine used 2,595 ms of CPU with unsynced commits, 1,875 ms with shared commits and 1,047 ms with one synced commit each, over spans of 4,000, 3,989 and 4,047 ms.
- The Engine's figures are reset and read by its own timers at the start and the cutoff of the window, and each run records the span they cover: 3,986 to 4,047 ms in these 18. The runs of 21 December in architecture.md were made before that correction.

What can be lost:

- **The Engine process dies.** Nothing. An Engine killed under load had every acknowledged hold in the ledger, several hundred in each run, and the integrity check passed.
- **A power cut or an operating-system crash.** Holds and receipts committed since the last synced write can be missing afterwards. The budget is then under-counted by those requests until their receipts arrive. SQLite documents this mode as keeping the database consistent and giving up durability only, under its own assumptions about the disk. None of that was measured here: no power cut was produced.

Three things this would need that are not built:

- `synchronous` belongs to the connection. Production would switch it the other way round: the connection stays synced and only hold transactions are relaxed. That is the same pragma and was not measured separately.
- How long holds stay unsynced depends on how often the real Engine writes something else. That interval is unmeasured. A timer that syncs is the obvious bound.
- A receipt for an attempt the ledger no longer knows must be recorded, not refused. `settle` as built refuses it as an unknown attempt. `report` below records it.

## Report-after

`report` and `mayStart` in [request-holds.mjs](request-holds.mjs). Nothing is asked before a request and nothing is held. Each charge is written once, when it is known, and the answer says whether the task may start another request. A repeat with the same attempt, receipt and amount is a replay. Anything else the ledger knows under that attempt or that receipt is a conflict, which pauses and changes no count: another receipt, another amount, or an attempt that is held and has to be settled. From the task's existing stop threshold on it may not, so the room between the threshold and the reservation is what requests already outstanding may still use.

It is the least code and adds no wait before a request. It is not recommended as the default, for what it gives up:

- A request that never reports leaves no trace. Missing usage becomes zero, which is the case #228 and the README refuse.
- Nothing can be told overdue, because nothing is known to be outstanding.
- A client that lost an answer cannot learn "held, do not forward again".
- It runs over once many requests are outstanding, as the tables show.

It fits a task with few requests outstanding and a threshold set at least their number times the largest request below the reservation.

## What the recommendation would need now

The six items of [architecture.md](architecture.md), as this direction changes them. None of it is built.

| | architecture.md | Under this direction |
|---|---|---|
| 1 | The request-hold table as a migration, with admission, settlement and sealing inside `Billing` | Unchanged |
| 2 | A per-tick queue in which requests share one commit | Stays, unless the owner separately accepts that records can be missing after a power cut. Then unsynced hold commits replace it |
| 3 | The threshold check moved into the settlement transaction | Unchanged |
| 4 | A replayed attempt means "held, do not forward again" | Unchanged |
| 5 | On restart, holds become unresolved | And stay counted, with no pause |
| 6 | A consumer for receipts that arrive after a task is closed | And for receipts whose hold was lost |
| 7 | | The close rules in place of the exact ones: the provider pauses when a task passes its reservation, not before |

## Still the owner's to decide

- **How close is close.** As built, the close rules pause on the first cent over a task's reservation. A tolerance, such as pausing above 105%, is one comparison and is not built. No number was given.
- **The monthly limit.** It is enforced where tasks are opened, by the real `Billing.reserve`, and that is unchanged and exact. A task that runs over adds the same amount to what the month counts, through the task's estimate. Whether that passes the monthly limit depends on how much the month had left.
- **Power cuts.** Whether holds and receipts may be missing after one. A budget that need not be exact does not say so. This decides between unsynced commits and the queue.
- Settlement authority and recovery from a pause, as before. Under the close rules there are fewer pauses to recover from.

## Limits of this evidence

- The overshoot figures come from one fixed order of requests in one process, not from separate processes or real time. Request sizes and the 5,000-cent task are arbitrary. The bounds above are what generalizes.
- The sync benchmark is 18 runs at 1 and 20 agents, one run per cell, which cannot establish how much a cell varies. Larger sizes were not run, because the machine had about 9 GB free that day and each agent process uses about 130 MB. Other work was running on the machine, and the runner was corrected after review, so these rows compare with each other and not with the tables of 21 December. One later correction came after these 18 runs: every wait is now a wait until the clock shows its deadline, because a timer can wake about a millisecond early. No recorded row has a reset or a read before its deadline.
- The simulated slow disk of the main benchmark was not used. It is a sleep inside every commit, which is exactly what an unsynced commit would not pay, so the result would have been assumed and not measured.
- The close rules and unsynced commits were built for the main thread only.
- The Engine stand-in is not the Engine, as in architecture.md.
- Concurrency is still not a cost ceiling. Only a provider-enforced maximum bounds cost.
