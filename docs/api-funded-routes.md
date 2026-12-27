# API-funded routes

On 26 December 2026 the owner chose **Monitored Budget only**, with a **mandatory metering gateway**, for a
future qualified Claude Agent session opened by the desktop owner. This narrows the [proposal in #202](https://github.com/nightwindtilldawn/agent-connector/pull/202).
Live execution remains off. No key, real account, hosted request, deployment or spending was authorized.
Existing subscriptions and the Provider Managed queues keep their own rules.

The owner also approved **provisional settlement for offline qualification**. A complete gateway measurement
can release a prompt reservation. Provider confirmation is tracked at the monthly account level. This policy
does not enable the route or change the definitive receipt rule for other adapters.

## Try the offline example

In Settings → Agents, expand Claude Agent to see the prerequisites. In Settings → Usage & Billing → API billing,
expand Claude Agent and choose a sample. The example has no connection to a live provider. Its fields and results
stay on the page and are discarded when you leave. A paired browser can read the status. New session shows a
disabled option. No live launcher, account or billing override is registered.

| Try | Expected result with default amounts |
|---|---|
| Edit with approval | The first request counts $0.02. Allow once brings the estimate to $0.04. Deny or Stop leaves it at $0.02. No file changes. |
| Two simultaneous requests | Two $0.03 allowances fit below the $0.08 stop threshold. The total estimate is $0.04. Set the prompt budget to $0.06 and only the first fits. |
| Missing usage report | The example advances its clock ten seconds. The retry is refused and the $0.03 remains outstanding. |

The sample tariff is fictional. The page uses the same request accounting as the offline adapter, with a scripted
clock and direct test replies so you can take your time reading the approval. Page inputs never supply billing
evidence, actual charges or owner consent. No cost is inferred from subscription usage.

After a completed example, open **Compare a sample monthly statement**. With the default $0.04 estimate,
enter $0.54 to see an automatic adjustment or $0.55 to see the pause. Edit the percentage or minimum to try
another tolerance. Settings here are local to the example.

Run `node experiments/api-route-offline/demo.ts` for the Engine rehearsal. It uses an in-memory ledger,
two prompts, three synthetic statements and a one-second comparison interval. The first adjustment brings
the $0.06 estimate to $0.08. A $0.60 report pauses spending. A corrected $0.06 report clears that pause.
No key, subscription profile, real file edit, model call or payment is involved.

## Qualification path

- [The adapter](../experiments/api-route-offline/session.ts) requires an in-memory ledger and a synthetic owner.
  It uses the engine's Billing guard with a desktop-only reply path, no message delivery and no Team role.
  Each successive sample prompt gets a fresh approval and reservation. Each run checks the Capability Registry for account entitlement and for
  compatibility and qualification of the exact harness version. It retains the reference and rechecks permission,
  evidence and the parent reservation before dispatch. A permission change, cancellation or expired decision stops
  the follow-up. A new build needs its own evidence.
- [The loopback fixture](../experiments/api-route-offline/loopback.ts) binds a temporary local endpoint to one
  fixed sample per attempt and closes it after the exchange. Only the scripted transport can report usage.
  No SDK, native client, user prompt, tool execution, real profile or external endpoint is involved.
- [The gateway](../src/api-routes/gateway.ts) reserves before dispatch. A prompt's outstanding requests and
  counted estimates share its allowance, bounded by the earlier of the prompt and monthly stop thresholds.
  The request holds are inside the parent reservation. Exact repeats do not dispatch again. A conflicting replay,
  uncertain delivery, stale usage, revoked permission or an unknown price blocks further work. Late reports still
  count after a stop. A stop threshold cannot guarantee a maximum charge.
- The loopback adapter uses [the Engine ledger](../src/billing-requests.ts). The Settings example keeps
  its own in-memory map and never writes the ledger. The sample meter emits estimates only.

## Request accounting in the Engine

Only a trusted adapter marked `requestMetered` can open a request-metered prompt through `Billing.guard`.
The rule must be Monitored Budget with API as the sole source and the owner's acceptance of possible overspending.
Migration 50 preserves earlier reservations and leaves them outside this path. No live integration opts in.

1. The gateway calls `Billing.requests.forward` with the prompt ID, a stable attempt ID, the identity of
   the priced request and its integer ceiling in USD cents. A helper or a new provider retry needs its own
   attempt. Repeating the same attempt never sends it again. Changing its identity or price stops the prompt.
2. All gateways on the Engine connection share one queue. Up to 128 operations can wait. On each turn the
   Engine takes up to 64 admissions and usage reports in one `BEGIN IMMEDIATE` transaction. Each operation sees
   earlier writes in that batch. The Engine uses its existing directory lock, local SQLite WAL and
   `synchronous=FULL`. A full queue or failed transaction gives no permission to send. The caller can retry
   with the original identifiers. A failed transaction rolls back the audit entries as well.
3. The parent remains the monthly reservation. Held ceilings plus reported estimates must fit the prompt's
   stop threshold. Across the provider, outstanding ceilings, open estimates and settled charges must also fit
   the monthly stop threshold. The gateway rechecks permission and the hold after commit, immediately before
   initiating transport. It never waits for the provider inside the transaction.
4. A trusted usage report replaces its hold and updates the parent's estimate together. A provider receipt
   can count once. Conflicting evidence stops open work even if it rounds to the same cent. Request and
   receipt identities and usage details are stored as digests. Overshoots are recorded in full.
5. Stop, withdrawal of permission, stale usage or uncertain delivery retain the outstanding ceilings. Startup
   stops unfinished prompts before integrations start, even if the original adapter is absent. A crash between
   commit and dispatch can leave an unused hold. The Engine never guesses whether a send succeeded. A late
   report can still be recorded against the original attempt. If a stop write fails, every gateway on the
   connection honors the stop while the monitor retries it. The provider stays paused while stopped prompts
   await a definitive charge, including across a month boundary.

## Provisional settlement and monthly spending

Migration 51 keeps metered usage, prompt estimates and provider statements separate. Only the explicitly
priced, in-memory qualification route can opt in. The [sample tariff](../src/api-routes/pricing.ts)
`sample-usd-v1` prices each input token at 100 millionths of a dollar and each output token at 200.
Use a new version for a price change. The gateway reserves whole cents conservatively and retains fractional
costs across requests and prompts before rounding the total up for budget checks.

The trusted adapter calls `Billing.requests.complete` at the end of a prompt. The writer checks the number
of requests, all usage reports and their prices, the absence of in-flight sends and the state of the prompt.
A clean decline ends the prompt with just the work already metered. Unknown pricing, missing usage, stale
telemetry, uncertain delivery and conflicting evidence cannot create a provisional settlement. An ordinary
meter estimate, timeout or cancellation cannot release funds. A provisional cost never populates the
provider-confirmed task charge. The original definitive-charge adapters and their exact, read-only
`Billing.requests.reconcile` diagnostic are unchanged.

The [statement reader](../src/billing-statements.ts) accepts cumulative USD amounts for a specific provider,
dedicated account and UTC month, with an inclusive coverage time. It runs immediately and every 15 minutes
by default when a source is supplied. The offline session accepts scripted reports only for its own account.
No live source is configured. An incomplete prompt or one spanning the cutoff defers comparison. A duplicate
report has no effect. A newer total replaces the earlier correction, leaving subsequent prompts estimated.
A provider can explicitly revise the same cutoff using an increasing revision.

Compare the reported cents with the covered total rounded to the nearest cent. The default tolerance is
the larger of 5% of that estimate or $0.50. Set `tolerance: { percent, minimumCents }` on the reader to change it.
Differences within that amount, including equality, adjust the monthly balance automatically. Larger differences
raise an audit entry and pause new spending for the provider, even across a month boundary. A disputed reduction
does not free funds. A corrected report within tolerance clears that discrepancy only. The original budget and
stop percentage still apply to adjusted spending, open estimates and outstanding holds. Tolerance adds no capacity.

## Verification

Run `node --test test/billing-statements.test.ts test/billing-requests.test.ts test/api-route.test.ts test/billing.test.ts test/registry.test.ts experiments/api-route-offline/requests.test.mjs`.
The writer tests use disposable file ledgers and interrupt a child process on both sides of the hold and
usage commits. They check integrity, restart behavior, duplicate prevention, late reports and reconciliation.
Use [the Settings capture](ui-components.md#review-checklist) for the keyboard, theme, refresh and layout checks.
The additional captures end in `api-agent`, `api-budget`, `api-decision`, `api-statement` and `api-pending`.

## Before live use

A separate review must establish client and destination qualification, isolated credential handling, complete
gateway coverage including retries and helpers, trusted provider pricing and reporting, interruption, late usage
and how to resolve missing receipts with the provider. The [offline ledger study](https://github.com/nightwindtilldawn/agent-connector/pull/232)
is evidence for design review. An estimate must never become a final charge simply because the session ended.
Funding, the account and destination, access to real data and a supervised paid trial still require the owner.
No preference, environment variable or example result enables live use.
