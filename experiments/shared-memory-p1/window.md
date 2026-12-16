# P1 · How much history should a 2,000-row scan cover?

Run `node --test test/p1-window.test.ts` on Node 24 from the repository root.
The test prints results for each ranker and renderer using only generated rows.

## Design

[The comparison](./window.ts) starts from P0's current visible revisions in ledger
order. Both arms rank all rows through 2,000. For larger views the control takes
the newest 2,000. The alternative retains the newest 1,000 and splits the remaining
`N` rows into 1,000 contiguous strata at offsets `floor(i × N / 1000)` for
`i = 0…1000`. It takes the middle row of each stratum, choosing the older of
the two central rows on a tie. Sampling uses positions alone and preserves order.

Both arms use the same query terms and unchanged selector, then pass the ranked
revision IDs to [P0](../shared-memory-p0/packet.ts) as nominations. The test
compares the control text byte for byte with ordinary P0 selection. P0 proofs
include the nominations and can differ. Each arm has 2,048 UTF-8 bytes including
the wrapper and at most ten entries. A second pass uses 4,096 bytes **for diagnosis
only**. P0 trial settings stay unchanged. Only the rows presented to the ranker count
toward the scan limit. Projection, proof and conflict handling still need the
full visible view. This comparison makes no claim about bounded total work.

## Fixed synthetic results

Six queries have 14 target revisions in one 4,000-row ledger. Sources, revisions
and claims use distinct full-length UUIDs. A hit requires the
target ID in the final packet. Each row below reports the result for either
renderer separately. Tool and push produced identical counts.

| Ranker | Bytes | Newest hits / 14 | Stratified hits / 14 | Retained | Gained | Lost | Neither |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Substring | 2,048 | 8 | 8 | 5 | 3 | 3 | 3 |
| FTS5 BM25 | 2,048 | 8 | 8 | 5 | 3 | 3 | 3 |
| Substring | 4,096 | 8 | 9 | 6 | 3 | 2 | 3 |
| FTS5 BM25 | 4,096 | 8 | 9 | 6 | 3 | 2 | 3 |

Sampling recovered positions 2,001, 3,000 and 3,999. It omitted 1,001 and
2,000. Position 5 still ranked, but six sampled forecasts matched both terms
and crowded that observation out of the 2,048-byte packet. It fit at 4,096
bytes. The corresponding distractors
for position 6 fell between samples. Both arms missed 2,002, 3,001 and 4,000.
Positions are one-based. These labels deliberately favor observations over
forecasts to test displacement. They cannot establish general relevance or
justify a default change.

An independent fixture places hidden and superseded matches ahead of the
boundary. They consume no positions. P0 includes an unsampled visible opponent
at 4,000 with the seed at 2,001 and withholds a second seed because its unsampled
opponent has unknown scope.

A three-way dispute tests both arms with one matching seed at position 1 and
unsampled opponents at 3,998 and 4,000. Both rankers gave identical results.
At 2,048 bytes P0 skipped the entire group, leaving only the empty envelope
(135 bytes for tool, 373 for push). At 4,096 bytes all three claims, all three
disputed pairs and the caution fit together (2,196 bytes for tool, 2,434 for
push). No selector, live data path or R1 run is added.
