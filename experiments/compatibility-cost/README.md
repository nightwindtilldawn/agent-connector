# Passive compatibility monitor cost

Run `node experiments/compatibility-cost/measure.mjs` on Windows. This is a standalone synthetic benchmark with regression assertions. It uses the real watchClients, inspectClient, DiagnosticLifecycle, SQLite and Registry. Adapters exist only in this experiment. A disposable 1 MiB file per channel supplies real file reads, SHA-256 and a stage copy. A no-op Node process models helper startup. Discovery, PE and signature checks are synthetic. No agent runs and no account is used.

## Measurements

Windows, Node 24.19.0, eb1398f, 21 December 2026. Median of three runs per column. Wall and parent CPU are milliseconds. RSS is the entire parent process at phase end in MiB, including other tests and allocator effects. CPU resolution is coarse on Windows. A zero can mean less than one accounting tick. Reads count logical 1 MiB file reads, excluding SQLite and OS caching. Stats count identity checks. No physical disk traffic, child CPU or peak working set is inferred.

| Providers | Phase | Wall | CPU | RSS | Locate | Stats | Reads | Hashes | Spawn | Stage |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 5 | startup | 148 | 109 | 150 | 30 | 5 | 15 | 10 | 5 | 5 |
| 5 | 14 idle polls | 2 | 0 | 149 | 70 | 70 | 0 | 0 | 0 | 0 |
| 5 | periodic | 94 | 62 | 150 | 20 | 5 | 5 | 5 | 5 | 0 |
| 5 | upgrade | 147 | 63 | 150 | 30 | 5 | 15 | 10 | 5 | 5 |
| 5 | restart | 101 | 47 | 156 | 20 | 5 | 5 | 5 | 5 | 0 |
| 5 | stop pending | 6 | 0 | 161 | 0 | 0 | 0 | 0 | 0 | 0 |
| 10 | startup | 233 | 188 | 149 | 60 | 10 | 30 | 20 | 10 | 10 |
| 10 | 14 idle polls | 3 | 31 | 150 | 140 | 140 | 0 | 0 | 0 | 0 |
| 10 | periodic | 150 | 125 | 144 | 40 | 10 | 10 | 10 | 10 | 0 |
| 10 | upgrade | 231 | 235 | 146 | 60 | 10 | 30 | 20 | 10 | 10 |
| 10 | restart | 149 | 109 | 148 | 40 | 10 | 10 | 10 | 10 | 0 |
| 10 | stop pending | 10 | 0 | 140 | 0 | 0 | 0 | 0 | 0 | 0 |
| 20 | startup | 494 | 391 | 169 | 120 | 20 | 60 | 40 | 20 | 20 |
| 20 | 14 idle polls | 10 | 0 | 166 | 280 | 280 | 0 | 0 | 0 | 0 |
| 20 | periodic | 289 | 203 | 150 | 80 | 20 | 20 | 20 | 20 | 0 |
| 20 | upgrade | 505 | 344 | 148 | 120 | 20 | 60 | 40 | 20 | 20 |
| 20 | restart | 280 | 234 | 154 | 80 | 20 | 20 | 20 | 20 | 0 |
| 20 | stop pending | 17 | 0 | 146 | 0 | 0 | 0 | 0 | 0 | 0 |

Startup starts at monitor creation after DB setup. Idle advances the monitor clock through fourteen one-minute ticks with a drain after each. Periodic is minute fifteen. Upgrade changes every file and identity before one poll. Restart recreates the watcher against the same ledger. Stop begins with one outstanding measurement and one live synthetic child per provider, created before timing. It aborts, waits for every child to close, and verifies no new work on the next tick. All three runs passed at all sizes. Timings are observations, never CI thresholds.

## Interpretation and decisions

- Idle did no image reads, hashes or measurement spawns. Discovery still ran every minute per channel. A resolver which invokes package discovery can cost far more than this fixture. Count those separately before choosing an optimization.
- Startup and simultaneous replacement reached 5, 10 and 20 active inspections respectively. Twenty channels made 120 location calls. One is the poll, one selects the file, the rest recheck selection around work. Keep security-sensitive revalidation. Investigate deduplicating concurrent expensive discovery within one poll and bounding concurrent helpers, with cancellation of queued work. Do not carry a prior selection across a change.
- Restart and periodic checks reused unexpired stage evidence but remeasured each image. Preserve integrity verification. The synthetic full-file read during copying belongs to this fixture. A native implementation can have different I/O costs.
- Tests cover overlapping upgrades across channels and shutdown of blocked helpers. They do not simulate a Windows certificate chain, AppContainer, long-term memory retention, real package lookup latency or full desktop startup. Repeat after the independent integration changes. No scheduling or qualification policy changes here.
