# Offline P1 retrieval comparison

Run `node --test test/p1-retrieval.test.ts` on Node 24 from the repository root.
Use `compareRetrieval(manifest, task, input)` only with synthetic P0 fixtures. The input
is a P0 packet request without a selector or nominations. This experiment makes no
changes to the selector registry, authorization, production defaults or R1.

- `ineligible` returns no arms when the automatic query length or `contextTerms` gate fails.
  A two-character Han string or A8 alone remains ineligible. Other invalid request
  parameters on eligible queries still fail P0 validation.
- For eligible queries, `substring` and `bm25` are unchanged P0 controls. For `candidate`,
  rank the newest 2,000 current visible revisions using BM25. When the query includes a
  Han literal or code name, append remaining revisions in the same window in ledger order.
  Filter the union by **all** distinct whitespace-separated parts, including short qualifiers
  and stop words. Han runs of at least two characters use substring matching. ASCII terms
  start with a letter. Only single underscores between nonempty alphanumeric segments
  are supported. Names with a digit, underscore, lower-to-upper transition or consecutive capitals use exact
  case. Other ASCII words use case-insensitive matching. Both require whole identifier tokens.
- `ambiguous` withholds a lone literal or code of at most three characters when matches
  span separate evidence groups within the scan window. `abstain` covers unsupported
  syntax, over 20 distinct parts, no hits, a skipped packet, or a lost qualifier.
  `ids` are pre-packing diagnostics only. P0 renders the nominations, checks visible
  conflicts beyond the window and charges the actual wrapper bytes. `selected` requires
  at least one intact matching quote per emitted group using original token boundaries.
  Loss of any group's anchor withholds the entire candidate packet.

## Fixed synthetic stress set

The five fixture rows and labels are in the test. Each of 17 eligible queries runs
separately through tool and push with 2,048 bytes each. Both renderers gave these
counts independently. A hit means the labeled revision was present in the packet.

| Arm       | First hit / 10 | Hit anywhere / 10 | Nonempty on expected abstentions / 7 |
| --------- | -------------: | ----------------: | -----------------------------------: |
| Substring |              5 |                10 |                                    7 |
| BM25      |              8 |                 8 |                                    6 |
| Candidate |              9 |                 9 |                                    1 |

The candidate misses `maintenance-mode` because the grammar rejects hyphens. It
returns unrelated statements about cooling and a heating permit for `cooling permit`.
Co-occurrence cannot establish meaning, negation or scope. Short ambiguity outside the
scan window is unobserved. Separate boundary tests cover ineligibility, history, hidden
rows, conflict closure and truncated identifiers. These authored cases cannot establish
real-world prevalence, agent utility or a basis for changing the default.
