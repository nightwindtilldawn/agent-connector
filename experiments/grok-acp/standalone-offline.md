# Standalone offline qualification on Windows

18 December 2026, Windows x64, following [PR #200](https://github.com/nightwindtilldawn/agent-connector/pull/200). **Keep Workbench initialize-only.** Two standalone builds can reopen a native session with zero turns across process restarts. Neither supplied the full replay confirmation that Connector requires. No real account, model turn, billing change or provider service was involved in the runs.

## Native evidence

Use Node 24 and the prerequisites in the [native study](native-session.md). Verify the X Corp. signature before running. The [runner](native-check.mjs) checks a separate SHA-256 pin for each staged binary. We used a local copy of 1.0.106 and the authorized [public 1.0.116 artifact](https://x.ai/cli/grok-1.0.116-windows-x86_64.exe) with the digest measured in the previous study. Neither was installed or updated.

```powershell
node experiments/grok-acp/native-check.mjs "C:\staging\grok.exe" persistence
```

Supply the actual absolute path to a signed standalone build. The four launches in one run share only disposable study state, including the generated home, staged executable and job helper. Each launch rechecks the executable digest and uses private stdio, a new zero-capability AppContainer identity and a new kill-on-close job. The harness awaits job shutdown and profile removal before continuing. It removes the scratch directory on success and retains it if shutdown or profile removal cannot be confirmed. No listener, loopback exception, workspace grant, real key, MCP server or native prompt. The usual Windows access to files shared with all app packages still applies.

| Phase in a fresh process | 1.0.106 | 1.0.116 |
| --- | --- | --- |
| Create, list, confirm close | Empty list | Empty list |
| List, load original ID, confirm close | Empty list, load succeeded | Listed, load succeeded |
| List, resume original ID, stop job without session close | Listed, resumed | Listed, resumed |
| List after stop, load and close, open and close a different ID | Listed, passed | Listed, passed |
| Full replay reported for the two loads | Neither | Neither |

These are observations from repeated runs, not a guarantee of indexing time. An exploratory 1.0.106 check also returned a path error for a generated unknown ID. Do not trust a list alone to admit or discard a session. Keep the ID private and verify the session, model, workspace, ownership and replay independently. The checks require a matching entry at least once after restart, a complete single page each time, and exact identity, directory, synthetic model and zero turns on restore. No transcript, interrupted write, machine reboot or durable owner history was tested. Job termination with an idle session does not establish [cancellation during a turn](https://agentclientprotocol.com/protocol/prompt-turn).

## Scripted evidence

```powershell
node --test test/offline-acp-lifecycle.test.ts test/grok-acp.test.ts test/grok-recovery.test.ts test/grok-launcher.test.ts test/billing.test.ts
```

- The in-memory [scripted peer](../../test/grok-acp.test.ts) acknowledges a synthetic full replay. The restart test closes and reopens the SQLite database and rebuilds the adapter and recovery store in the same test process. A generated request and correlated response cross the new pipes. Existing Messenger tests also exercise first contact and reply-required exchanges.
- The route and selection token rotate while the conversation family remains stable. The old route cannot receive. An exact file read approved for one session needs a fresh decision after recovery. Cancelling while approval is pending sends ACP cancel, receives a cancelled result and clears the card. Revoking the previous route withdraws another pending card and blocks sends and recovery even after reopening the ledger. Explicit discard removes the bookmark.
- These are Connector behaviors with scripted streams. The native clients had no live model peer. Real message exchange, permission callbacks during model execution, active cancellation and replay of nonempty history remain unqualified. A permitted future test would need a vendor-supported offline transport or separately reviewed isolated guest with a synthetic peer and audited egress denial. No network exception was added.

## Support, authentication and costs

- The [CLI migration guide](https://docs.grok.com/build/whats-new) treats 1.x as legacy and describes migration and legacy rollback. We found no commitment to a maintenance period, security fixes or an end-of-support date. Retain the pins as test fixtures. Prefer requalifying a supported unified build once it can initialize without drive-root access.
- The [current overview](https://docs.grok.com/build/overview) and [headless guide](https://docs.grok.com/build/cli/headless-scripting) describe browser sign-in, device codes and API keys for scripts. An authenticated session, a subscription and permission to incur charges are separate facts.
- [Model pricing](https://docs.grok.com/build/agents-window/models-and-pricing) describes a weekly allowance shared across Grok and Build for included models on current paid plans. Third-party models on Premium and higher draw from prepaid funds. Legacy plans have different monthly pools and on-demand terms. Exceeding included usage may consume [prepaid credit and trigger automatic top-ups](https://docs.grok.com/x-subscription/prepaid-balance) if enabled. No account eligibility was checked. Neither standalone build has a verified subscription-only, zero-overage guarantee here.
- The [enterprise network guide](https://docs.grok.com/build/enterprise) identifies HTTPS on port 443, including auth.x.ai for identity and cli-chat-proxy.grok.com for chat and settings. Enterprise identity providers, api.x.ai for direct API use and code.grok.com for remote features are separate considerations. This is current product documentation, not a verified 1.x endpoint inventory or an approved allowlist. A shared host for settings and inference makes hostname filtering insufficient for billing enforcement. A future proposal would need independently enforceable operation, account and spend limits, default-deny egress and revocation. Keep network and turns disabled.

## Adapter boundary

The [shared experiment](../provider-qualification/acp-lifecycle.ts) negotiates [ACP session support](https://agentclientprotocol.com/protocol/session-setup) and [listing](https://agentclientprotocol.com/protocol/session-list) per connection. It accepts no supplied session ID, exposes no generic RPC and rejects host requests. The provider owns binary identity, isolation, allowed notices and evidence for completeness, close and restoration. A provider missing a required capability cannot pass this check. Lifecycle, discovery, replay, messaging, cancellation, authorization and spend controls need separate evidence. Future unified Grok or Muse adapters can reuse checks for supported protocols without inheriting any approval. Muse remains on hold.
