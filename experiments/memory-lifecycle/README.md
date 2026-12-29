# Ordinary memory and correction handoffs

Offline Windows comparison on Node 24.19, using temporary projects and real SQLite ledgers. No working project content, paid calls, model evaluation, provider launch or sealed R1 material. The experiment tests deterministic retrieval and accounting. It cannot measure how well a model reasons about a correction.

## Reproduce

1. Run `node experiments/memory-lifecycle/run.ts` from the proposed checkout.
2. In a separate checkout at `d2f0408f4d806ae5c155dc434299ccb31065c54c` with dependencies available, copy only this script to the same relative path. Run `node experiments/memory-lifecycle/run.ts --control`. Control mode uses the former unlinked writes, prefix previews and full review history. Run this against the old code for an actual baseline.
3. Run the integration checks on the new checkout with `node --test test/session-records.test.ts test/session-memory.test.ts test/memory-preview.test.ts test/ordinary-memory-mcp.test.ts test/team/review-continuity.test.ts test/deployment-records.test.ts`.

## Workload and measured results

Each of 24 observations supports a plan and then a decision. Eight observations are hidden. Eight are corrected with a new observation and a freshly checked plan. Eight groups stay unchanged. The expected current set is 16 revalidated records and 24 unchanged ones. The intentionally obsolete set contains 16 downstream findings from removal plus 24 prior versions from correction. Search for a term following 260 compass symbols after closing and reopening the ledger. Fetch every page and retry all 40 obsolete handles individually.

| Measurement | Main | Linked writes and compact reads |
| --- | ---: | ---: |
| Current hits / all hits (precision) | 40/80 (50%) | 40/40 (100%) |
| Current hits / expected (recall) | 40/40 | 40/40 |
| Obsolete handles still readable | 40/40 | 0/40 |
| Previews containing the term | 0/80 | 40/40 |
| Largest page, formatted UTF-8 bytes | 13,498 | 3,986 |
| Full traversal, formatted UTF-8 bytes | 107,950 | 52,963 |
| Pages for full traversal | 8 | 14 |
| Visible warnings on two conflicting publications | 0/2 | 2/2 |
| Hits for 12 separately submitted identical claims | 12 | 1 |
| Standalone review history, formatted UTF-8 bytes | 13,364 | 3,224 |
| Review rounds included | 8 | 3 |

Byte counts cover the relay's formatted tool text, including cursors. The two modes return different numbers of relevant and irrelevant results. The total saving combines filtering with excerpt selection. Small pages cost more calls on this deliberately long Unicode workload. Compact reads remain opt-in.

A proposed correction relying on its own descendant was rejected. The control stored ordinary unlinked text because its API could not express a dependency. Both versions rolled back an interrupted write and preserved the previous child across reopen. The review sample retained the latest blocker, claimed repair, outstanding rerun and both changed source references. Five omitted blocking rounds and six excerpts were explicitly counted.

## Separate regression coverage

- Shared records tests cover private edits, explicit deletion, re-sharing, alternative evidence, same-author replacement, backward links, converging dependencies, disappearing dispute peers and erasure.
- Session and synthetic MCP tests exercise both permission modes, replay, loss of transport, schema transport and cross-integration access. They use local fixtures.
- The Team rehearsal restarts the engine and replaces the reviewer. It checks role-scoped abbreviated and full reads. Another fixture puts an earlier unresolved correction beside a later approval.
- The checkpoint test reuses an erased enrollment's row number, then restores across a supersession. Neither the later finding nor the superseded one may reappear. See the [lifecycle design](../../docs/memory-lifecycle.md) for limits.
