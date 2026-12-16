# P1 SQLite projection with overlapping scopes

The [probe](scope-index.ts) asks how much work a scope index saves when a record can match several memberships. It creates a disposable WAL database containing generated data for **one enrollment**. The two scopes are fixture labels inside that enrollment. The [product store](../../src/knowledge/task-reads.ts) still binds a unit to one collection and audience. Project knowledge remains owner-only.

Run from the repository root with Node 24.

```powershell
node --test test/p1-scope-index.test.ts
node experiments/shared-memory-p1/scope-index.ts
```

## What must agree

The [P0 assembler](../shared-memory-p0/packet.ts) receives the original manifest with independent visibility flags as the oracle. The database discards those flags. The full query decodes every record and computes visibility by membership. The indexed query looks up the unit and enrollment's granted scopes, then collects matching ledger positions. SQL `IN` removes repeat matches before loading bodies. Descending position restores ledger order even for equal text and timestamps.

This assumes a coherent generated ledger. Each payload agrees with its stored kind and item, and all revisions of a source share the same membership. The probe does not authenticate annotations or detect every inconsistency in those inputs. Links, resolutions and checks use separate keys by kind and ID. Both paths leave current revision validation, exact supporting revisions and conflict closure to P0. Only ranking stops at 2,000 visible current revisions. Comparisons include packet text, proof and diagnostics.

Each attempt assembles once in a read transaction and again under `BEGIN IMMEDIATE`. Triggers count changes to the bound grant or its scopes' memberships. Even a revoke followed by an identical restore cancels the attempt. That sequence tests a race in the fixture only. The product cannot reuse a revoked unit. A matching generation, proof and text allow the second transaction to record a synthetic acceptance. The result returns after commit.

[Tests](../../test/p1-scope-index.test.ts) use a second connection to vary memberships, grants, evidence and write contention. They check that hidden changes leave acceptance intact, an unquoted visible edit cancels it, and a correction invalidates a check based on the old revision. They also cover a visible fork, a hidden resolution and a nonmatching opponent outside the ranking window.

## Local sample

Windows, Node 24.19.0, SQLite 3.53.3. Each fixture has 10,000 revisions including one visible predecessor. Scope A covers every visible source. Scope B overlaps both sides of the dispute and about half the fillers. Each path gets one warmup and 30 measurements with alternating order. All runs use BM25, push and 2,048 bytes. Times are milliseconds at p50 / p95.

| Current visible | Path | Records per read | Load twice | Recheck | Total |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10 | Full | 10,000 | 30.07 / 42.96 | 17.64 / 30.52 | 34.95 / 54.14 |
| 10 | Indexed | 11 | 0.15 / 0.27 | 2.90 / 6.95 | 3.82 / 7.98 |
| 2,001 | Full | 10,000 | 34.31 / 42.03 | 28.96 / 34.95 | 55.77 / 67.76 |
| 2,001 | Indexed | 2,002 | 7.32 / 9.83 | 14.08 / 19.01 | 26.86 / 34.96 |
| 9,000 | Full | 10,000 | 41.45 / 52.99 | 59.93 / 74.47 | 112.99 / 135.89 |
| 9,000 | Indexed | 9,001 | 40.45 / 46.43 | 56.57 / 68.91 | 113.91 / 127.04 |

`EXPLAIN QUERY PLAN` showed primary key searches on the grant and membership, a covering `by_item` lookup on kind and item, and a ledger rowid search from the resulting list. The command prints the plan for inspection. Records count payloads decoded per read. Load includes both grant checks, queries and JSON decoding. Recheck covers the second transaction through commit, overlapping load. Total includes both assemblies. Setup, index construction, assertions and contention are excluded.

The index helped most with sparse visibility. At 9,000 current visible revisions the median totals were within 1 ms. Both paths still assemble the whole visible view twice. This sample gives no threshold for switching plans. Timing isolation, multiprocess load, live authorization, billing and delivery remain unmeasured.

## Cost of maintaining the secondary index

The same command also creates two disposable WAL databases with identical grants, generation triggers and primary keys. Only one has `by_item`. Both start with 10,000 revisions, 2,001 current visible sources in A and all other sources hidden. Each `BEGIN IMMEDIATE` batch appends 100 corrections and moves those 100 sources between A and B. Both scopes stay granted. The inputs are generated and serialized once outside the timer. Timing includes statements, triggers and commit. One warmup batch remains in each database, then 30 timed pairs alternate which database goes first.

| Schema | Initial pages | Final pages | Batch ms p50 / p95, run 1 | Batch ms p50 / p95, run 2 |
| --- | ---: | ---: | ---: | ---: |
| Primary keys only | 568 | 720 | 3.01 / 10.03 | 5.94 / 12.07 |
| Plus `by_item` | 656 | 821 | 3.74 / 6.58 | 5.95 / 11.95 |

After 3,100 corrections the index added 101 logical pages (404 KiB at 4,096 bytes per page), up from 88 pages initially. `PRAGMA page_count` excludes separate WAL and shared-memory files. It cannot tell us physical bytes written. Median batch timings varied more between runs than the difference between schemas, so these samples give no reliable write penalty. They measure one repeated batch pattern without contention.

Both generations reached 3,101. After timing, a full read without the index and an indexed read with it each matched direct P0 assembly on all appended corrections. The latest claim `old-30` still disputed `off` beyond the ranking window. The [short test](../../test/p1-scope-index.test.ts) repeats the comparison without enforcing any timing threshold.
