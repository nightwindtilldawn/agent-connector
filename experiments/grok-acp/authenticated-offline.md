# Supervised native subscription qualification

This milestone is offline. The engine does not register the new launcher. No executable, URL, login, key, existing profile, environment variable or settings switch can enable a hosted exchange here. The [Grok adapter](../../src/grok-subscription.ts) uses two in-memory streams. The [test responder](../../test/native-subscription.test.ts) uses a generated sign-in in a disposable folder. Passing tests qualify the control flow only.

## Boundary

[Native subscription sessions](../../src/native-subscription.ts) use SessionLauncher, a shared LaunchSlot, ExecutionProfile, the Registry, Integrations and Billing. The trusted adapter supplies effective native authentication and current operation evidence. A sign-in generation must change even when a previous account returns. Installation identity, build, disclosure, account, billing workspace, sign-in generation, local workspace, model, configuration and destination scope the decision. Only a fresh owner decision can start another session. Desktop routing stays in the existing server. No tools, relay, collaboration, memory, replay, graceful recovery or crash recovery are registered. Close remains available after revocation.

The check requires confirmed creation, messaging, cancellation, cleanup and billing for this exact scripted profile. A capability never supplies owner consent. A local check, another provider's permission or an unrelated result cannot qualify this route. The real Windows identity would retain normal access outside the selected folder. This fixture cannot attest filesystem isolation.

## Operation and settlement

1. Validate a fresh effective sign-in, confirmed first-party inclusion, remaining allowance and enforceable exclusion of grants, paid fallback, alternate credentials, auto top-up and on-demand charges. The evidence must cover startup, one prompt, all auxiliary work, retries, cancellation, cleanup and crossing the allowance boundary. The evidence interface is an internal contract. No provider source has been qualified to implement it.
2. Claim one operation in the existing Billing ledger before ACP initialization. Migration 37 adds a pending record keyed by provider. It holds opaque identifiers, revision and timestamps, with no credential or message content. No synthetic paid reservation is created. Pending records block overlapping admission and survive ordinary audit retention and restart.
3. Recheck before session creation and dispatch, during streaming and on the ACP poll. Require consistent workspace, session identity and model confirmations. Reject leading command and attachment markers at the owner text boundary. Accept just one plain text prompt. Revoke on identity, billing revision, configuration or qualification changes. The prompt timeout is 30 seconds and the session limit is 60 seconds.
4. Best-effort cancel an active prompt before closing. Retry failed cleanup before releasing the slot. Only confirmed cleanup creates a fresh settlement challenge. A trusted adapter must obtain a final operation-specific reconciliation after that point covering every associated request. Missing or conflicting evidence leaves a durable hold. Neither cancellation, prompt completion nor a balance delta settles it. A process crash leaves an unresolved hold. No automatic retry or restore exists.

## Before any live qualification

Require a separately reviewed real adapter with authoritative installation and sign-in binding, explicit first-party model selection, a verified filesystem decision and fresh owner disclosure. Confirm a provider-enforced included-only route and authoritative reconciliation for the exact account and operation. No account-specific values belong in this document. A provider cap alone is insufficient. See the [billing controls](https://docs.grok.com/x-subscription/spending-caps), [prepaid and grant rules](https://docs.grok.com/x-subscription/prepaid-balance) and [overage rules](https://docs.grok.com/build/agents-window/help/account-and-billing/overages).

After review of the integrated revision and separate owner approval, qualify one synthetic prompt, verify a correlated response or cancel the same turn on timeout, close and reconcile. An interrupted or ambiguous exchange cannot qualify normal messaging. Real owner text needs its own approval.

## Reproduce offline

Run `node --test test/native-subscription.test.ts` on Windows with project dependencies available. The scripted credential, workspace and ledger are synthetic. No provider login is needed.
