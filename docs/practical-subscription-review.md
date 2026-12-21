# Practical Subscription Review

**Disabled.** The local owner entry point returns before account, process, Registry or ledger access. No environment variable, MCP call, command switch, saved Provider Managed setting or successful test can activate it. Enabling it requires a separately approved change. The ordinary Claude queue and strict review guard are unchanged. Grok has no dependency on this feature.

## What passed

The [2.1.353 report](../experiments/claude-qualification/compatibility/2.1.353-review-offline.json) applies to a Windows x64 synthetic loopback run only. Run this from a clean checkout using the installed client with the exact measured digest.

```powershell
node experiments/claude-qualification/practical-review-check.mjs 2.1.353 133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db
node experiments/claude-qualification/practical-review-check.mjs 2.1.353 133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db quota-exhausted
```

The existing memory compatibility suite refused this candidate. Five arms reported an initialization plugin mismatch and two other arms failed. The build reported two additional built-ins, `cc-plugin-flag` and `cc-plugin-flag-gate`. Its digest remains absent from the memory and strict diagnostic build list. The separate review fixture uses an empty home and synthetic key for a local responder. The native control channel showed the expected PID, version, settings, model and standard speed. The client accepted one fixture request with all six built-ins disabled, no tools, MCP servers or added directories. It shut down. No production qualification or owner grant was recorded.

In a second fresh process a local HTTP 429 produced one request, an assistant rate-limit error and a final result labeled success. The production parser rejects both original API-key transcripts. On in-memory copies with only the synthetic API-key source changed to the expected subscription value, it accepts the exact single text response and pauses the rate-limited response before the misleading success. Neither process retried. Both exited. This verifies two local cases, with no evidence about real subscription enforcement.

Initialization reported a PID but no session ID. Check the actual child launch arguments including the assigned session ID, the PID on its own control pipe and any echoed session identifiers. Recompute login generation from status and check for changes around initialization. Require explicit Sonnet quota, even if a plan normally omits that window. Absence of applicable limits or missing login metadata blocks this release. The child has yet to demonstrate an authenticated account binding, generation and plan-specific quota schema. No authenticated result can be inferred from these fixtures.

## Intended operating boundary

A single-use, owner-approved request binds a commit, content digest, operation ID, exact executable and configuration, login generation, organization and account, model, session and expiry. The trusted operator supplies only the authorized review packet. Never give the reviewer access to the project as a tool. An eligible response still requires a human or an independent reviewer to make the actual decision. A completed response is not automatically approval.

- Execute at dequeue. Require fresh, authoritative `practical-review/1` qualification for creation, messaging, cancellation, cleanup, billing and automated review on that profile. Use the existing subscription policy and consume the operation in the existing audit log before starting. Never treat this as proof of the strict mode's whole-review guarantee. Paid and provider-controlled overrides cannot open this route.
- Revalidate the installation digest, dedicated config directory, owner authority and managed policy before each command. Use a clean environment with no inherited provider secrets, gateway or alternate provider variables. Use only the first-party personal subscription at the reviewed standard-speed model. Verify status before and after process initialization, match the account and organization, verify effective settings, and require explicit Fast mode off, no API key and extra usage off. Reject every ambiguity or change.
- Use the child process's fresh usage response. Require current applicable session, weekly and model-specific windows. Positive remaining quota is enough. No estimate of completion tokens is required. Unknown evidence blocks. A limit before or during execution yields a paused, incomplete review. No partial approval, queued follow-up, automatic resume, model substitution or paid fallback. After reset a continuation requires fresh authorization, a new operation ID, reviewed remaining work and fresh evidence. Never replay an ambiguous send.
- Allow only one prompt, limited to one turn. On withdrawal, timeout, unknown output or cleanup failure, report incomplete. Persist only the opaque attempt marker. Never log the account, prompt, secret or review text in the billing audit.

## Residual risk and activation prerequisites

[Anthropic distinguishes plan usage from API-key usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) can carry execution past plan limits, and [Fast mode](https://code.claude.com/docs/en/fast-mode) can spend credits even when quota remains. A check cannot freeze account settings or provider behavior. Another session can change settings or consume quota. Startup or auxiliary requests can precede observation and cancellation cannot reverse a submitted charge. This policy cannot guarantee a zero-dollar ceiling.

Before any activation, independently verify the real client control schema, login generation, authentication source, same-process usage freshness, model entitlement, settings and no alternate funding. Verify provider refusal on exhaustion, stop behavior and no retries or billable background work. Confirm durable replay and review packet handling on the intended installation. No real credential or provider trial is part of this change. If fields are absent, contradictory or unverifiable, keep the route off. If an enforceable spending ceiling is required, do not rely on these checks.
