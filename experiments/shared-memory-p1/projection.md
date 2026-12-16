# Offline P1 SQLite projection

Run from the repository root on Node 24.

```powershell
node --test test/p1-projection.test.ts
node experiments/shared-memory-p1/projection.ts
```

[The probe](./projection.ts) makes a disposable WAL database. A fixture maps each synthetic revision, link, check or resolution to one of two scopes using its visibility flag. A single synthetic grant binds the fixed unit and enrollment. The full path reads every record, reconstructing visibility for [P0](../shared-memory-p0/README.md). The indexed path selects only that enrollment in ledger order through the SQLite index on scope and position. Both pass complete visible history to P0 for chain validation, ranking, conflict closure and proof construction. Only seed ranking stops at 2,000 current visible revisions. The probe compares results with direct P0 assembly on the original manifest, including exact text, proof and diagnostics.

Each attempt checks the grant and assembles under a read transaction, commits, then repeats under `BEGIN IMMEDIATE`. It records a synthetic acceptance and returns the second result only after matching both proofs and text and committing. [Tests](../../test/p1-projection.test.ts) use a second connection between transactions to remove hidden evidence, revoke the grant, expose a dispute, add an unquoted visible revision or hold the write lock. They also hold a WAL read snapshot across a successful commit. No sleeps are needed.

## Local sample

One Windows run with Node 24.19.0, 10,000 synthetic revisions including one superseded visible revision. Each path gets one warmup and 30 samples per fixture, alternating which path goes first. Both fixtures use BM25, push and 2,048 bytes. Values are milliseconds, p50 / p95.

| Current visible | Path | Records per read | Load twice | Assemble twice | Recheck | Total |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 10 | Full | 10,000 | 31.13 / 37.25 | 2.79 / 4.70 | 19.53 / 24.31 | 35.95 / 43.69 |
| 10 | Indexed | 11 | 0.17 / 0.27 | 1.66 / 2.32 | 3.11 / 4.44 | 3.99 / 5.68 |
| 2,001 | Full | 10,000 | 37.53 / 48.31 | 27.35 / 37.47 | 35.80 / 46.44 | 68.74 / 85.71 |
| 2,001 | Indexed | 2,002 | 8.94 / 11.78 | 25.36 / 32.31 | 19.04 / 25.03 | 36.47 / 45.70 |

Load includes both grant lookups, reads and JSON decoding. Assembly includes both P0 runs. Recheck overlaps these measurements, covering the second transaction through commit. Total includes both transactions and the synthetic acceptance write. Database setup, index building, oracle assertions and contention are excluded. Record counts measure materialization. SQLite page reads were unmeasured.

Indexing reduced materialization most when visibility was sparse. Assembly still processes the entire visible scope, including history, on both reads. The experiment assumes coherent fixture membership and typed annotations. It does not model production authorization, grant renewal, real metering, client delivery, cross-process stress, timing isolation or provider latency. It makes no runtime or access changes.
