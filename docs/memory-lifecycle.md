# When a shared finding stops applying

A session reads an owner-approved measurement, uses it to propose a plan, then records a decision based on that plan. When the owner stops sharing the measurement, the plan and decision must drop out of agent reads too. A new measurement needs a new check. A private edit must reveal nothing about its existence.

## Existing contracts

- [Ordinary Shared Memory](ordinary-mcp-memory.md) uses explicit publications in one enrollment. [ADR 0005](adr/0005-ordinary-mcp-memory.md) and [ADR 0006](adr/0006-project-trusted-memory.md) govern access. Read and Contribute stay separate. The engine checks the binding, project and current permissions inside the existing call path and checks the binding again before commit.
- Task evidence already has [approved source references, metered reads and a bounded context](retrieval-and-citations.md). The [Stage 8A results](stage-8a-pilot-results.md) gave no basis to assume that adding more context improves an answer. The [R1 protocol](delivery-experiment-protocol-v3.md) and its selectors, treatment assignments and archive remain unchanged. The [roadmap](roadmap.md) reserves broader Stage 8B tiers and model-assisted retrieval for separate evidence.
- [Shared Working State](working-state.md) owns task decisions. [Review continuity](team-review-continuity.md) reconstructs the account from proposals, review verdicts and event order. No agent contribution can decide a task, confer authority, or replace a review.

These changes reuse the existing 4 KiB handoff limit. The immediate view is a projection. Readers can retrieve full sources or full authorized rounds on demand. The ledger retains history according to its existing removal and erasure rules. There is no parallel memory store.

## Explicit links

`project_memory_contribute` still accepts plain `body` and `grounds`. With **both** current permissions, a session can add links using exact `{revision,digest}` pairs from `project_memory_get`. An input handle cannot supply enrollment, author, verification, position, time, owner action or a file path.

| Field | Meaning | If the target stops applying |
| --- | --- | --- |
| `dependsOn` | One to eight distinct current shared sources or findings on which this submission relies | This submission and every downstream dependent leave agent search and exact reads |
| `supersedes` | Replace one current contribution by this same integration and session | The older version stays retired even if the replacement is later dismissed. To revalidate later, submit a fresh finding |
| `disputes` | Flag a specific contradiction. Both sides remain unverified and readable | The bilateral warning disappears. The counterclaim stands on its own grounds unless its own evidence also retires |

A given target has one role per submission. Cite a basis with `dependsOn` and a different challenged conclusion with `disputes`. A dispute never gives its author a veto. No text classifier guesses contradictions, equivalence, correction intent, elapsed validity or file state. An old unlinked finding can still be wrong. Verify the observation time, underlying evidence and external source revision before relying on it. The engine cannot detect a source edit it has never been told about. Include a commit or other source version in the shared evidence where relevant. Do not enter secrets or local paths.

### Example

1. Read the exact approved measurement M. Publish plan P with `dependsOn: [M]`. Publish decision D with `dependsOn: [P]`. These are reported conclusions. Neither grants permission.
2. A second session publishes independent grounds against P with `disputes: P`. Both records carry `disputed`. Exact reads return up to four newest visible peers and `moreDisputes` if necessary. Check both accounts. Search and individual reads include no private revision history.
3. The owner privately corrects M. P and D stay exactly as they were. When the owner **stops sharing** M or deletes it, P and D disappear from agent reads. The owner can inspect and remove their stale contributions. Already delivered text may remain in clients.
4. Read a newly shared measurement, rerun the check, and submit a new plan linked to the new publication. Recheck D separately. Nothing automatically reattaches, even when the owner shares the very same revision again. To replace a still-current plan, its own author can instead name `supersedes: P` along with fresh evidence.

## Ledger and recovery

Migration 54 adds an indexed relationship table to the existing SQLite ledger. Existing rows acquire no inferred edges. Both endpoints must exist in the same enrollment. A child position must be greater than every parent position. This rules out cycles at storage. Before writing a correction the engine also computes retirement **as if** the older publication were already retired, rejecting reliance on its descendants. The call transaction covers the contribution, all links, audit and final transport check. A retry with a different edge set fails. Multiple submissions under distinct keys preserve independent owner records.

The retired set starts with hidden publications and explicit supersessions. A recursive SQL union follows only dependency edges and visits a converging path once. Filtering precedes agent reads, cursor validation and limits. An invalid cursor requires a fresh search. The owner history retains non-dismissed stale and superseded rows. Withdrawal closes the enrollment, and erasure cascades to its links. Membership is recomputed on reads, so a restart has no stale cache to recover. Manual permissions still expire on restart.

During [checkpoint restoration](adr/0010-development-coordination.md), publications and edges follow the existing intersection rule. SQLite can reuse positions after erasure. Restoration also compares enrollment, revision, owner action and request identity. If the older copy has no place for a later supersession, the restored copy records the original as an ordinary hidden tombstone. It cannot republish the withdrawn conclusion. The later correction itself is absent from the earlier checkpoint. Preserve the newer backup for recovery. Never start an older executable against the upgraded database.

## Small first reads

- `project_memory_search({query, compact:true})` keeps the newest-first ordering and literal all-terms filter. It selects one contiguous window of up to 240 Unicode code points, maximizing distinct terms, then preferring their tightest span and earliest match. A nonzero `offset` counts code points. Read the full revision for qualifiers. Distant terms may not fit together.
- Compact search groups identical same-author findings by digest, grounds and exact link set **before** paging. It preserves distinct owner publications and disputed targets. The newest non-dismissed representative is chosen before filtering retirements. Replacing it suppresses that group in compact previews until the owner dismisses the superseded publication. Default search retains separate publications and prefix excerpts. Supersession retires only the named publication and its dependents. For a repeated claim, check each distinct publication in default search.
- The compact page including cursor fits 4,096 bytes of the relay's formatted UTF-8 JSON. Repeat the same query and mode with `before: next`. More pages can be necessary. This is a byte bound on one page, not a token allowance for the entire interaction.
- `list_tasks({compactReviews:true})` operates on the existing role-filtered task view. Each standalone history has its own 4 KiB ceiling. The rest of the task list and current proposal are outside it. A recent verdict, earlier blocker, worker response, limitations and changed evidence take priority. Omission counts direct readers to full rounds. A reported fix is never treated as verified. A different claimant's proposal cannot answer a prior worker's findings.

See the [paired experiment and regression evidence](../experiments/memory-lifecycle/README.md).
