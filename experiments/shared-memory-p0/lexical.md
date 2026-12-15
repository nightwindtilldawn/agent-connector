# P1 · Offline lexical comparison

Run `node --test test/p0-lexical.test.ts` from the repository root with Node 24. The first test prints and asserts the counts. Only generated records are used. There is no new selector registration, grant, tool or delivery path.

All three methods consider the newest 2,000 **current visible** rows from the same synthetic view. The shared diagnostic shortlist holds at most three hits in 2,048 UTF-8 bytes for the comparison. It charges the JSON array of whole revision IDs and bodies, skipping any row that cannot fit. This measures candidate selection only. Real reference metadata, quotes, frames, conflict closure and agent behavior are outside this comparison.

- Both controls use `contextTerms` and the existing selectors. No eligible words gives `null`, representing an ineligible automatic query. An empty result after ranking is recorded separately.
- The opt-in diagnostic accepts whitespace-separated literal Han runs of at least two code points and case-sensitive ASCII identifiers containing a camel-case transition, underscore or letter followed by digit. Han runs require contiguous text. Code names require full ASCII identifier tokens. Every term must match the same row. An unsupported term causes abstention. A lone two-code-point query with multiple matching rows inside the window is ambiguous even if only one fits. Matches outside the window are unknown.
- `轮询` and `E7` alone still fail the existing automatic term requirement. An offline match never changes that decision.

## Frozen toy counts

Three synthetic rows include a weather note, a queue note and a near-match distractor. Twelve positive queries each have one intended source. Four negatives have no exact combined match, and one ambiguous query calls for abstention. Hit denominators include ineligible or unsupported queries. The last column counts control rejection or diagnostic abstention across all 17 queries.

| Method             | First hit / 12 | Hit within three / 12 | Nonempty negative / 5 | Rejected or abstained / 17 |
| ------------------ | -------------: | --------------------: | --------------------: | -------------------------: |
| Substring          |              4 |                     9 |                     2 |                          6 |
| FTS5 BM25          |              8 |                     8 |                     1 |                          6 |
| Literal diagnostic |              9 |                     9 |                     0 |                          4 |

The fixtures deliberately target short and identifier-like queries. The literal strategy misses ordinary English, case variants and spaced prose. It has no Chinese segmentation, semantic ambiguity detection, or Unicode identifier parser. The controls use different query eligibility and matching semantics. These counts do not select a default or imply real-task savings. A future comparison would require independently written queries under equal eligibility and actual delivery budgets.

Other tests cover hidden rows, corrections, the 2,000-row boundary, escaped multibyte costs, near misses and ambiguous short queries. Grant behavior remains covered separately by [the store regression](../../test/p0-baseline.test.ts).
