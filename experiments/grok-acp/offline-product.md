# Trusted Local offline rehearsal

The [roadmap](execution-profiles.md) records the earlier qualification study. This implementation covers only the approved offline milestone. No production trust policy, API key, provider access or deployment is included.

## Scope and owner decisions

Trusted Local is the sole offline session in Settings. A workspace environment variable cannot open it. The new desktop-only route requires the selected x64 executable, the matching qualification evidence and explicit consent to the displayed installation, configuration and destination. Same-account Grok can read outside the folder without asking. Configured helper programs can create files elsewhere. A disposable home, closed tool surface and Windows job reduce exposure but do not impose a network boundary or contain malicious same-account software.

The desktop owner grants permission for this engine lifetime only. Withdrawal invalidates the current decision before waiting for teardown. Pending starts and old browser actions cannot inherit later consent. A failed stop keeps the integration slot occupied until cleanup succeeds. Close ends the session. Withdraw also invalidates permission to open the next one. No change grants memory, account access, project knowledge, task roles, or trust for Claude Code, Codex or any other profile.

## Integration

- [ExecutionProfile](../../src/execution-profile.ts) binds a versioned opaque subject to each descriptor and operation. The shared Registry stores technical evidence in exact harness and version scope. The audited owner decision stays separate. The four required offline capabilities cover creation, owner messages, cancellation and cleanup. Collaboration, graceful recovery and crash recovery each need separate confirmation and selection. No producer qualifies them for this product. Hosted billing cannot be enabled here.
- [Grok registration](../../src/grok-profiles.ts) checks the installed file against the pinned build. Startup cannot write qualification evidence. On first use, a separate desktop decision authorizes one disposable diagnostic with an in-memory zero-budget billing fixture. It creates a native session, checks a scripted answer, interrupts another stream and confirms cleanup before recording the four observations. Failure, Close during the check or unconfirmed cleanup leaves the installation unqualified. Passing the check rotates the decision revision and leaves trust off. The owner must acknowledge the disclosure again before allowing offline sessions.
- The installation key includes a digest of host name, OS release, file device, file identity, creation time and modification time. It scopes local observations and is not a hardware attestation or defense against a malicious same-account process. Moving, replacing or updating the executable requires a new assessment. The launcher rechecks the file identity and hashes the staged binary again. The installed Grok Build route and Trusted Local share one registration slot and retain independent grants and settings.
- [Offline runtime](../../src/grok-local.ts) reuses the Windows job, ACP integration, session limits, Workbench replies, interrupt and shutdown. It passes no MCP servers, home profile, task or user-supplied command to the client. The fixed loopback responder has no upstream and emits no tools. Tool requests are refused. The engine keeps typed text in memory and sends only a random prompt marker. A scripted reply verifies the round trip and can be interrupted. It is not a model answer.
- [Billing](../../src/billing.ts) retains Subscription Only as the default. A local-only declaration narrows eligibility. Each dispatch still needs a fresh local proof with no remote fallback. An offline override can use zero amounts in Strict mode and an empty source list. No setting enables a paid operation on this route. The [API Mode handoff](https://github.com/nightwindtilldawn/agent-connector/pull/202#issuecomment-7895385638) requests one operation identity across retries and auxiliary requests, a stop on new forwarding and retention of reserves until the definitive matching receipt. The [Registry handoff](https://github.com/nightwindtilldawn/agent-connector/pull/203#issuecomment-7895386378) covers the shared implementation on #203–205. There is no second gateway, billing system or credential store.
- [Replay checks](../../src/messaging/integrations/grok-acp.ts) reject a missing or partial provider signal. Independent marker mismatch prevents checkpointing even if the provider claims full replay. Recovered displays carry an unverified or incomplete warning. A text match cannot establish final tool effects, charges or a safe retry. The product has no recovery store attached.

## Offline verification

Run the following from a dedicated checkout on Windows with Node 24, the .NET Framework compiler and the existing pinned client. The native rehearsal uses an in-memory ledger, synthetic consent and generated data. The separate crash diagnostic should report incomplete history when the last streamed chunk is missing. Never retry the lost prompt automatically.

```powershell
$exe = Join-Path $env:LOCALAPPDATA 'AgentConnector\GrokQualification\bin\2.0.15\grok.exe'
node experiments/grok-acp/local-product.mjs $exe
node experiments/grok-acp/profile-check.mjs $exe close
node experiments/grok-acp/profile-check.mjs $exe crash
node --test experiments/provider-qualification/api-settlement.mjs experiments/provider-qualification/route-evidence.mjs
npm.cmd run check
npm.cmd run build:web
node experiments/ui-components/capture.mjs --label after --checks --out dist/ui-review
```

An independent review of the integrated tree and separate owner decisions are required before expanding this scope. A successful offline test is not permission for a hosted trial.
