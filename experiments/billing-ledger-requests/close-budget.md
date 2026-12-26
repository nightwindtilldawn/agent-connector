# A budget that is followed closely, not to the cent

Status: **addition of 26 December 2026 to the offline study**, after the owner's direction below. Nothing here is approved or built. No production billing code changed. Every ledger was disposable, every amount synthetic, every connection loopback. No provider, key, account or paid request was involved.

The owner's direction, given on 26 December 2026 while this study was being finished:

> Note: budget doesn't need to be exact

> It should be closely followed but not necessary exactly followed

The [README](README.md) and [architecture.md](architecture.md) were written for a budget that is never exceeded by the ledger's own count. This page says what that direction changes, what it leaves alone, and how far over the budget each looser form ran. The reading of the direction is the author's: a task may end somewhat over its budget, the count of what was spent must still be right, and work should not stop for reasons the count already covers.

Run `node --test experiments/billing-ledger-requests/close-budget.test.mjs` (10 cases) and `node experiments/billing-ledger-requests/bench/close.mjs` (18 runs, about two minutes).

## Answer

**The writer does not change.** One writer, the Engine on its main thread, was recommended because of the three production issues and the event loop, and none of those depends on exactness.

**Three things the exact rules required are no longer required.**

1. **Pausing the provider for what the count already covers.** Under the exact rules a charge above its ceiling, a request without usage and an Engine restart each pause the whole provider until someone recovers it. With ceilings that can be 30% too low, one task with one request at a time was paused after 2 requests, at 91 cents of 5,000. Under the close rules below, the same task ran to 4,019 cents and stopped at its own threshold.
2. **The queue that makes requests share a commit.** Leaving hold commits unsynced one by one reached about the same rate with no queue: 956 accepted a second against 1,041 with shared commits and 160 with one synced commit each, at 20 agents. What it gives up is the last moments before a power cut.
3. **The hold itself.** A form that only reports each charge afterwards is the simplest of all, and it ran over as soon as many requests were outstanding at once. It is not recommended as the default.

**Recommended under this direction:** keep the hold before each request, apply the close rules, and leave hold commits unsynced one by one in place of the shared-commit queue. Whether nothing may be lost in a power cut, which would keep the queue, is the billing owner's choice.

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
- **Report-after.** The last request started below the threshold, so the count is at most the threshold plus everything outstanding at that moment. It stays inside the budget only while the room above the threshold is at least the number of requests outstanding times the largest request.

The table's sizes are deliberately hard. One hundred requests of up to 100 cents outstanding against a task of 5,000 can spend the whole budget twice before the first one reports. With one to five outstanding, which is what an agent in the study's workloads has, no form went over in any row.

## Unsynced hold commits

Today the ledger syncs every commit to disk (`PRAGMA synchronous = FULL` in WAL mode). That sync is what stopped both single-writer forms at 160 to 195 reservations a second, and [architecture.md](architecture.md) answers it with a queue in which requests that arrive together share one commit.

The alternative measured here: hold commits are written to the journal and not synced one by one (`NORMAL`). The Engine's own writes stay synced, and each of them puts the holds written before it on disk too. In the benchmark the stand-in makes such a write every 50 ms.

Main thread only, same runner, agents, workloads and four-second window as the main benchmark. Accepted a second, then P50 / P95 / P99 of accepted reservations and the longest event-loop block, in milliseconds. Raw figures are in [bench/close-results.json](bench/close-results.json).

| Workload | Agents | Target /s | One synced commit each | Shared synced commits | Unsynced, one commit each |
|---|---:|---:|---|---|---|
| Steady | 1 | 5 | 5, 13 / 32 / 32, 19 | 5, 12 / 29 / 29, 18 | 5, 11 / 34 / 34, 18 |
| Steady | 20 | 100 | 100, 16 / 29 / 42, 36 | 100, 13 / 22 / 26, 20 | 100, 10 / 20 / 25, 21 |
| Burst | 1 | 5 | 5, 33 / 52 / 52, 33 | 5, 10 / 28 / 28, 18 | 5, 21 / 30 / 30, 17 |
| Burst | 20 | 100 | 100, 167 / 307 / 339, 307 | 100, 29 / 59 / 68, 18 | 100, 38 / 86 / 92, 48 |
| Overload | 1 | none | 151, 3 / 6 / 9, 13 | 154, 3 / 6 / 8, 14 | 665, 1 / 3 / 7, 16 |
| Overload | 20 | none | 160, 59 / 69 / 71, 69 | 1,041, 8 / 16 / 19, 39 | 956, 8 / 18 / 21, 33 |

- Unsynced commits and shared commits are within one run's noise of each other at 20 agents. Both are about six times one synced commit each in overload.
- A single agent gains only from unsynced commits, 665 against 154, because one requester has nobody to share a commit with. In that run 27 requests a second were refused at the shared task's threshold, which that agent used up. All 18 runs ended with the ledger checked, by the same check as the main benchmark.
- In overload the Engine used 2,577 ms of CPU in the 4,000 ms interval with unsynced commits, 2,000 ms with shared commits and 874 ms with one synced commit each.

What can be lost:

- **The Engine process dies.** Nothing. An Engine killed under load had every acknowledged hold in the ledger, 732 in the recorded run, and the integrity check passed.
- **A power cut or an operating-system crash.** Holds and receipts committed since the last synced write can be missing afterwards. The budget is then under-counted by those requests until their receipts arrive. SQLite documents this mode as keeping the database consistent and giving up durability only. That was not tested here: no power cut was produced.

Three things this would need that are not built:

- `synchronous` belongs to the connection. Production would switch it the other way round: the connection stays synced and only hold transactions are relaxed. That is the same pragma and was not measured separately.
- How long holds stay unsynced depends on how often the real Engine writes something else. That interval is unmeasured. A timer that syncs is the obvious bound.
- A receipt for an attempt the ledger no longer knows must be recorded, not refused. `settle` as built refuses it as an unknown attempt. `report` below records it.

## Report-after

`report` and `mayStart` in [request-holds.mjs](request-holds.mjs). Nothing is asked before a request and nothing is held. Each charge is written once, when it is known, and the answer says whether the task may start another request. From the task's existing stop threshold on it may not, so the room between the threshold and the reservation is what requests already outstanding may still use.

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
| 2 | A per-tick queue in which requests share one commit | Not required. Unsynced hold commits where the rate or a slow disk asks for more than one synced commit each. The queue instead, if nothing may be lost in a power cut |
| 3 | The threshold check moved into the settlement transaction | Unchanged |
| 4 | A replayed attempt means "held, do not forward again" | Unchanged |
| 5 | On restart, holds become unresolved | And stay counted, with no pause |
| 6 | A consumer for receipts that arrive after a task is closed | And for receipts whose hold was lost |
| 7 | | The close rules in place of the exact ones: the provider pauses when a task passes its reservation, not before |

## Still the owner's to decide

- **How close is close.** As built, the close rules pause on the first cent over a task's reservation. A tolerance, such as pausing above 105%, is one comparison and is not built. No number was given.
- **The monthly limit.** It is enforced where tasks are opened, by the real `Billing.reserve`, and that is unchanged and exact. A task that runs over takes the month over by the same amount, through the task's estimate.
- **Power cuts.** Whether holds may be missing after one, which decides between unsynced commits and the queue.
- Settlement authority and recovery from a pause, as before. Under the close rules there are fewer pauses to recover from.

## Limits of this evidence

- The overshoot figures come from one fixed order of requests in one process, not from separate processes or real time. Request sizes and the 5,000-cent task are arbitrary. The bounds above are what generalizes.
- The sync benchmark is 18 runs at 1 and 20 agents, one run per cell. Larger sizes were not run, because the machine had about 9 GB free that day and each agent process uses about 130 MB. Other work was running on the machine, so these rows compare with each other and not with the tables of 21 December.
- The simulated slow disk of the main benchmark was not used. It is a sleep inside every commit, which is exactly what an unsynced commit would not pay, so the result would have been assumed and not measured.
- The close rules and unsynced commits were built for the main thread only.
- The Engine stand-in is not the Engine, as in architecture.md.
- Concurrency is still not a cost ceiling. Only a provider-enforced maximum bounds cost.
