# API-funded routes

On 26 December 2026 the owner chose **Monitored Budget only**, with a **mandatory metering gateway**, for a
future qualified Claude Agent session opened by the desktop owner. This narrows the [proposal in #202](https://github.com/nightwindtilldawn/agent-connector/pull/202).
Live execution remains off. No key, real account, hosted request, deployment or spending was authorized.
Existing subscriptions and the Provider Managed queues keep their own rules.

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

## Qualification path

- [The adapter](../experiments/api-route-offline/session.ts) requires an in-memory ledger and a synthetic owner.
  It uses the engine's Billing guard with a desktop-only reply path, no message delivery and no Team role.
  One session runs one sample prompt. Each run checks the Capability Registry for account entitlement and for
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
- Only a definitive, prompt-bound charge could settle the parent. The meter emits estimates only, so the
  synthetic parent stays pending until the disposable ledger is discarded. The in-memory request map models one
  writer. It does not establish crash recovery, cross-process accounting or production throughput.

## Verification

Run `node --test test/api-route.test.ts test/billing.test.ts test/registry.test.ts experiments/api-route-offline/requests.test.mjs`.
Use [the Settings capture](ui-components.md#review-checklist) for the keyboard, theme, refresh and layout checks.
The additional captures end in `api-agent`, `api-budget`, `api-decision` and `api-pending`.

## Before live use

A separate review must establish client and destination qualification, isolated credential handling, complete
gateway coverage including retries and helpers, trusted pricing, durable request holds, interruption, late usage
and definitive settlement. The [offline ledger study](https://github.com/nightwindtilldawn/agent-connector/pull/232)
is evidence for design review. An estimate must never become a final charge simply because the session ended.
Funding, the account and destination, access to real data and a supervised paid trial still require the owner.
No preference, environment variable or example result enables live use.
