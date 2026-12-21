# Native owner messaging and billing

**Provider Managed is the shorter path to a supervised native exchange if the owner accepts potential charges.** Subscription Only stays the default. The earlier milestone scoped its one exchange to Subscription Only and carried that route's guarantees into the live-readiness checklist. Applying those gates to Provider Managed would exceed the contract already used for ordinary Claude Code and Codex messaging.

The [Grok adapter](../../src/grok-native-session.ts) and [scripted responder](../../test/native-session.test.ts) exercise both funding choices through in-memory ACP. The desktop preview has a synthetic billing entry. The normal engine does not register either authenticated launcher. No switch, key, URL or account setting enables hosted traffic here.

## Windows process transport

The [process adapter](../../src/grok-native-process.ts) runs the [checked-in C# peer](../../test/fixtures/native-acp.cs) through the same kill-on-close Windows job and private ACP pipes as the Trusted Local client. The only factory creates a disposable workspace, synthetic sign-in and compiled peer. It accepts no executable, profile path, account credentials or network destination. Registry evidence for this transport is separate from in-memory checks and from any future installed client.

The adapter checks directory and file identities, hashes the staged copy, revalidates authority across asynchronous setup and supplies an explicit environment to the compilers and client. It sends no provider keys and requests no MCP servers. The shared Windows drive check runs a fixed local PowerShell query. A disposable home does not confine same-account file access. File identity checks detect ordinary replacement and do not defend against a malicious same-user process.

The [Windows tests](../../test/grok-native-process.test.ts) exercise both decisions, correlated streaming, cancellation, a second turn, client exit with a descendant holding a file open, cleanup, changed sign-in, replacement of the executable and Close during startup. The job wrapper owns the handle. Abrupt death of Connector itself, authentic sign-in evidence, actual Grok tool behavior and hosted billing remain unqualified. No recovery or unattended messaging is enabled.

## Comparison against the current engine

| Check | [Claude Code](../../src/messaging/integrations/claude.ts) | [Codex](../../src/messaging/integrations/codex.ts) | [Grok Build Trusted Local](../../src/native-session.ts) |
| --- | --- | --- | --- |
| Provider key | `claude` | `codex` | `grok` for the declared `grok-acp` owner route only |
| Explicit billing approval | Desktop owner, one provider override, current revision, risk acknowledgement | Same | Same. Claude or Codex consent never satisfies this test. |
| Ordinary Provider Managed admission | Supported plugin channel with queue permission | Supported app-server queue with queue permission | Explicitly approved launcher plus separately consented desktop replies |
| Receipts, spend cap, zero overage, balance or settlement required | None | None | None. No budget or subscription operation is created. |
| Existing unresolved work | Blocks switch and admission | Same | Same, including unresolved strict subscription trials from before a switch |
| Startup | [New session](../../src/native-start.ts) verifies project and policy, opens an interactive terminal for native prompts | Same project checks, creates an empty saved thread without a model turn | SessionLauncher verifies canonical workspace and a matching profile lease. Owner launch appears in Billing before an ACP queue exists. Recheck and audit before bootstrap because session creation can start background work. |
| Message scope | Owner replies and permitted plugin deliveries including authorized retries or fallback | Owner replies, permitted deliveries and [queued answers](../../src/agents/codex-questions.ts), excluding reviewer threads | Owner text only, successive prompts after idle. No agent delivery, queue while busy, relay, tools, automatic retries, fallback, collaboration or recovery. This is the approved initial scope. |
| Identity and access | Channel and session identity, applicable access and routing checks | Thread and outbox identity, visibility and reviewer checks | Pin sign-in generation, account, billing workspace, installation, configuration, model, directory and destination. A fresh process is launched for the owner. The separate trust decision covers one session and ends on shutdown. |
| Stop and cleanup | Plugin can stop an active turn and hold input | Submitted work may wake the app later. No targeted stop guarantee for the queue | Best-effort ACP cancellation and confirmed adapter teardown. Hold the slot on failure. An owner process is under Connector lifecycle control. No stop can promise reversal of charges. |
| Runtime | Existing native integration | Existing native integration | Scripted qualification only. Existing CLI, Bot, AppContainer and local marker routes gain no authority. |

### Why keep a separate filesystem decision?

[Prior version-specific observations](execution-profiles.md#filesystem-trust-and-consent) found that Claude Code's tested built-in Read refused a sibling file while hooks and children could reach outside. Codex's read-only thread requested shell approval while its controller could read a sibling. This did not establish model access to that RPC. Grok Build's tested default Read and Shell both read a sibling silently. A folder picker never confines a same-account process. These observations explain the extra disclosure for the tested Grok installation. They are independent of funding. The existing [Trusted Local decision](../../docs/adr/0003-trusted-local-agent-profile.md) does not extend automatically to Grok.

## Shared enforcement

[Billing](../../src/billing.ts) still rejects global Provider Managed, missing or stale acknowledgement, unsupported providers, paired browser edits and unresolved charges. The provider may spend credits, bill additional usage or trigger existing automatic replenishment. Connector does not enforce a spending ceiling, reserve funds, meter a delegated turn or promise that cancellation prevents charges. A successful handoff is audited without attributing a cost. No receipt is expected. Unknown cost stays unknown.

The launcher supplies a declaration to [Settings](../../src/server.ts) before enrollment. It exposes no messaging endpoint. Billing checks the explicit provider override before startup and the existing guarded reply path checks it again at dispatch. The inner send and ACP boundary independently validate native identity, authorization and the exact provider revision. A revoke and immediate re-enable cannot revive a held session. An unrelated provider edit does not invalidate this decision. The profile requires its own Registry qualifications for creation, text, cancellation, cleanup and billing support. For Provider Managed the billing qualification means the ability to apply that delegated policy, with no assertion of included usage.

Both routes use the same SessionLauncher, LaunchSlot, ExecutionProfile, Registry, Integrations, ACP protocol, Billing and audit log. The scripted session lasts at most 60 seconds with a 30-second prompt timeout. These are fixture safety bounds. They do not cap spending.

### Subscription Only remains independently qualified

A distinct descriptor and evidence scope keep funding decisions separate. The single-prompt Subscription Only fixture still requires fresh first-party inclusion, allowance, exclusion of paid fallback, grants, refill, alternate credentials and on-demand usage, and enforcement through exhaustion, helpers and retries. Migration 37 persists a pending operation before bootstrap. Confirmed cleanup issues a settlement challenge. Missing final reconciliation keeps that operation unresolved even across restart. The provider's real ability to satisfy this contract remains unproven. A rejected strict exchange never silently switches routes.

## Before a real exchange

1. Obtain external project review of the integrated Registry and launcher revisions, then repeat checks on the actual post-dependency tree. Review the native transport separately. It must verify the intended signed executable, actual sign-in and model, restrict tools, stop descendants, and reject incomplete replay. The fixture does not exercise real native authentication.
2. Resolve the Windows access decision and specific Grok policy scope. Obtain explicit, revocable installation and destination consent. No Claude, Codex or scripted trust transfers.
3. If the owner accepts potentially billable Provider Managed use, obtain separate authorization to change that provider's setting. Confirm the correct account and provider-controlled risk disclosure. No receipt capability, guaranteed $0 cap or API Mode is required. If any additional charge is unacceptable, stay on Subscription Only and keep hosted work blocked until its stronger guarantees are available.
4. Return the preflight result and obtain explicit approval before hosted bootstrap for one synthetic marker prompt. Check streaming and correlation, cancel on timeout, confirm cleanup and report the result. Do not retry or send real owner text automatically.

## Reproduce

Run `node --test test/grok-native-process.test.ts` on Windows x64 with a local fixed NTFS temporary directory and the Windows .NET Framework compiler. It uses synthetic credentials and an in-memory database.

Run `node --test test/native-session.test.ts test/billing.test.ts test/native-start.test.ts test/profile-launcher.test.ts test/execution-profile.test.ts` on Windows. The tests use disposable profiles and local fixtures. The billing UI test changes an unsaved draft in a synthetic window. No provider account, hosted inference or real settings change is involved.
