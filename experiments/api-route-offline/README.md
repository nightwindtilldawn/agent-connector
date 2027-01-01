# Concurrent API requests and missing usage

For the real SDK, see the [Claude Agent desktop rehearsal](../../docs/claude-agent-offline.md).
The investigation below is historical. The [approved offline policy](../../docs/api-funded-routes.md)
now covers provisional settlement, reservations and reconciliation.

Independent offline investigation for [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202) at `1fa950f`. Run `node --test experiments/api-route-offline/requests.test.mjs`. All nine cases passed on Windows with Node 24.19.0. Everything here is synthetic. This directory is outside production and the default test glob. It creates no provider connection, real account, billing ledger, key or permission.

## Result

Checking a threshold before every request does not by itself confine exposure to one request. The barrier test admits three independent requests from a parent, worker and helper sharing the same scope before any response. The numbers are arbitrary units.

| Policy under test | Prior use | Threshold | Requests admitted | New use | Total |
|---|---:|---:|---:|---:|---:|
| Check reported usage alone | 90 | 100 | 3 of 3 | 30 | 120 |
| Account for outstanding ceilings atomically | 90 | 100 | 1 of 3 | 10 | 100 |

The second result depends on each ceiling being true. A separate test admits 100, receives 112 and retains all 112 while pausing new admissions. A local estimate cannot establish a provider-enforced maximum or exclusion of paid fallback. No billing mode becomes eligible from these results.

## Proposed constraints for the #202 owner

- Serialize forwarding in a funding scope or atomically reserve a conservative allowance for each outstanding attempt across all workers and tasks sharing that scope. Recheck cancellation and authority at dispatch. Account for both task and shared limits. An actual gateway with multiple processes needs durable coordination. The model exercises single-process interleaving.
- Give retries their own attempt IDs and reservations. Deduplicate exact repeats and bind each receipt to one immutable task, attempt and amount. Pause on conflicting replay. Explicit zero and missing usage require different handling. Keep outstanding exposure after disconnect or cancellation, including an acknowledged stop.
- Refuse unpriced work and pause a scope on lost usage until reconciled. Keep late receipts for the original reservation. The synthetic pause is sticky. Recovery authority is undecided.
- The final three tests use the existing read-only meter functions with scripted values and a virtual clock. They reject wrong IDs, funding sources, currencies, stale estimates and missing amounts. Both a failed and a successful cancellation attempt leave polling active until a delayed synthetic definitive charge arrives. This verifies interface behavior only. No provider token count was converted into a definitive charge.

## Decisions still open

Define financial finality when only aggregate statements exist, discrepancies and reconciliation tolerance, recovery after lost receipts, trustworthy price inputs, and the handling of long tool gaps without fresh meter readings. The proposal's one-request bound needs a concurrency rule, explicit retry semantics and evidence that all billable paths participate. Cross-process durability, provider-side guarantees, gateway routing and SDK behavior require separate qualification. No change to production billing, its ten-second freshness rule or Practical Subscription Review is proposed here.
