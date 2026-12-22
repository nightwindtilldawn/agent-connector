# Native owner messaging and billing

**Provider Managed is the shorter path to a supervised native exchange if the owner accepts potential charges.** Subscription Only stays the default. The earlier milestone scoped its one exchange to Subscription Only and carried that route's guarantees into the live-readiness checklist. Applying those gates to Provider Managed would exceed the contract already used for ordinary Claude Code and Codex messaging.

The [Grok adapter](../../src/grok-native-session.ts) and [scripted responder](../../test/native-session.test.ts) exercise both funding choices through in-memory ACP. The desktop preview has a synthetic billing entry. The normal engine registers no authenticated launcher while the installed execution gate is closed.

## Installed client

[Workbench](../../src/main.ts) uses the [launcher inventory](../../src/grok-profiles.ts) and one shared slot for AppContainer, the local diagnostic and the [installed client](../../src/grok-installed.ts). The [desktop release selector](../../src/native-releases.ts) starts empty on each engine run. Only an exact [reviewed entry](supervised-native.md) with five current affirmative Registry decisions is eligible. A catalog file, ordinary CLI discovery or the old supervised file alone cannot activate a launcher. Selection measures installation and sign-in metadata without reading login contents, compiling or spawning.

The adapter uses the reviewed absolute path to a unified Windows x64 executable. It checks file and directory identities, the expected SHA-256 and the staged digest. The operator verifies publisher signature, version, model and tenant during qualification. The installed route declares Provider Managed support only. Global Subscription Only therefore blocks it until the desktop owner explicitly accepts the Grok override. Registry qualifications and separate session consent still apply.

After admission, the native account adapter projects one login through the [existing sign-in parser](../../src/agents/grok-quota.ts). It rejects ambiguity, stale or switched identity and conflicting tenant information. The CLI uses its own dedicated `GROK_HOME`. No token is placed on the command line, copied to staging, returned in the evidence or stored by Connector. The account adapter correlates the fresh ACP session ID with the admitted operation on its private pipes. A UUID alone does not attest the remote account. Authentication format, actual tenant selection and server acceptance remain to be verified under separate approval.

The launcher requests an empty tool list, which build 2.0.15 [ignores](supervised-native.md#one-attempt-on-the-reviewed-ledger), and no MCP servers. It requires the [exact trial retry configuration](supervised-native.md) in the dedicated profile and refuses custom workspace settings. The [CLI flags](https://docs.grok.com/build/cli/reference) and [settings scopes](https://docs.grok.com/build/settings) need version-specific verification, including ancestor or managed configuration, hooks and automatic reads. These checks cannot contain a same-user client. Verify effective restrictions before releasing the gate. No installed session, credential file, tool behavior or hosted model has been exercised for this milestone.

## What the installed Workbench path checks

The [Settings controls](../../web/src/Settings.tsx) call the desktop [launcher routes](../../src/server.ts). The [native session](../../src/native-session.ts) consumes the single attempt before validating the login. Local expiry and token expiry can each shorten its lifetime. The [ACP adapter](../../src/messaging/integrations/grok-acp.ts) follows the [Grok headless example](https://docs.grok.com/build/cli/headless-scripting) with ACP 1, an advertised `cached_token`, headless `authenticate` and then `session/new`. It sends no credentials over ACP, never chooses the API-key method and rechecks current authority around authentication. The reviewed configuration changes when this handshake changes. The spent-attempt key stays stable.

The installed build still has to demonstrate these compatibility assumptions. A successful authentication response may carry only `null` or `{}`. An absent result, an error, a populated object or withdrawn authority stops startup before `session/new`. The trial requires a native UUID, explicit workspace and model confirmation in the open result or supported Grok metadata, and consistent values wherever repeated. Approval of `session/new` alone cannot prove the intended account. The reply must arrive in text chunks for the same native session and prompt ID, followed by `end_turn`. A stop uses `session/cancel`. The existing read-only desktop footer reports the outcome. Missing evidence cannot trigger an automatic second dispatch.

The [Windows Workbench test](../../test/grok-workbench-trial.test.ts) drives release import, desktop HTTP selection, billing, trust, hosted-start confirmation, staging, authenticated ACP, the composer, stream, stop, close and replay refusal with synthetic inputs. It uses a local executable in place of Grok and a disposable on-disk ledger. It does not drive Electron, run an installed provider or verify remote authentication, retries, charging or server-side revocation.

## Windows process transport

The [shared process transport](../../src/grok-native-process.ts) stages the selected executable in a kill-on-close Windows job with private ACP pipes. The [C# responder](../../test/fixtures/native-acp.cs), its [compiler and fake sign-in](../../test/fixtures/native-grok.ts), synthetic login records and in-memory ACP responder exist only for tests. The in-memory launcher helper remains in the adapter module for protocol tests. The installed route uses the real binary and compiles only the existing Windows job helper. Test evidence cannot qualify an installed client.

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
| Message scope | Owner replies and permitted plugin deliveries including authorized retries or fallback | Owner replies, permitted deliveries and [queued answers](../../src/agents/codex-questions.ts), excluding reviewer threads | Installed trial accepts one fixed synthetic prompt. The independent Provider Managed path supports successive owner prompts after idle. No agent delivery, queue while busy, relay, tools, automatic retries, fallback, collaboration or recovery. This is the approved initial scope. |
| Identity and access | Channel and session identity, applicable access and routing checks | Thread and outbox identity, visibility and reviewer checks | Pin sign-in generation, account, billing workspace, installation, configuration, model, directory and destination. A fresh process is launched for the owner. The separate trust decision covers one session and ends on shutdown. |
| Stop and cleanup | Plugin can stop an active turn and hold input | Submitted work may wake the app later. No targeted stop guarantee for the queue | Best-effort ACP cancellation and confirmed adapter teardown. Hold the slot on failure. An owner process is under Connector lifecycle control. No stop can promise reversal of charges. |
| Runtime | Existing native integration | Existing native integration | Installed release selection is off by default. Only synthetic tests have exercised admission. Existing CLI, Bot, AppContainer and local marker routes gain no authority. |

### Why keep a separate filesystem decision?

[Prior version-specific observations](execution-profiles.md#filesystem-trust-and-consent) found that Claude Code's tested built-in Read refused a sibling file while hooks and children could reach outside. Codex's read-only thread requested shell approval while its controller could read a sibling. This did not establish model access to that RPC. Grok Build's tested default Read and Shell both read a sibling silently. A folder picker never confines a same-account process. These observations explain the extra disclosure for the tested Grok installation. They are independent of funding. The existing [Trusted Local decision](../../docs/adr/0003-trusted-local-agent-profile.md) does not extend automatically to Grok.

## Shared enforcement

[Billing](../../src/billing.ts) still rejects global Provider Managed, missing or stale acknowledgement, unsupported providers, paired browser edits and unresolved charges. The provider may spend credits, bill additional usage or trigger existing automatic replenishment. Connector does not enforce a spending ceiling, reserve funds, meter a delegated turn or promise that cancellation prevents charges. A successful handoff is audited without attributing a cost. No receipt is expected. Unknown cost stays unknown.

The launcher supplies a declaration to [Settings](../../src/server.ts) before enrollment. It exposes no messaging endpoint. Billing checks the explicit provider override before startup and the existing guarded reply path checks it again at dispatch. The inner send and ACP boundary independently validate native identity, authorization and the exact provider revision. A revoke and immediate re-enable cannot revive a held session. An unrelated provider edit does not invalidate this decision. The profile requires its own Registry qualifications for creation, text, cancellation, cleanup and billing support. For Provider Managed the billing qualification means the ability to apply that delegated policy, with no assertion of included usage.

Both routes use the same SessionLauncher, LaunchSlot, ExecutionProfile, Registry, Integrations, ACP protocol, Billing and audit log. The scripted session lasts at most 60 seconds with a 30-second prompt timeout. These are fixture safety bounds. They do not cap spending.

### Subscription Only remains independently qualified

A distinct descriptor and evidence scope keep funding decisions separate. The single-prompt Subscription Only fixture still requires fresh first-party inclusion, allowance, exclusion of paid fallback, grants, refill, alternate credentials and on-demand usage, and enforcement through exhaustion, helpers and retries. Migration 37 persists a pending operation before bootstrap. Confirmed cleanup issues a settlement challenge. Missing final reconciliation keeps that operation unresolved even across restart. The provider's real ability to satisfy this contract remains unproven. A rejected strict exchange never silently switches routes.

## Before a real exchange

Follow the [supervised procedure](supervised-native.md) on the exact integrated tree.

1. Obtain external project review of the integrated Registry and launcher revisions, then repeat checks on the actual post-dependency tree. Review the native transport separately. It must verify the intended signed executable, actual sign-in and model, restrict tools, stop descendants, and reject incomplete replay. The fixture does not exercise real native authentication.
2. Resolve the Windows access decision and specific Grok policy scope. Obtain explicit, revocable installation and destination consent. No Claude, Codex or scripted trust transfers.
3. If the owner accepts potentially billable Provider Managed use, obtain separate authorization to change that provider's setting. Confirm the correct account and provider-controlled risk disclosure. No receipt capability, guaranteed $0 cap or API Mode is required. If any additional charge is unacceptable, stay on Subscription Only and keep hosted work blocked until its stronger guarantees are available.
4. Return the preflight result and obtain explicit approval before hosted bootstrap for one synthetic marker prompt. Check streaming and correlation, cancel on timeout, confirm cleanup and report the result. Do not retry or send real owner text automatically.
5. On every exit, including failure or abandonment during preparation, complete the [mandatory cleanup checklist](supervised-native.md#mandatory-cleanup-on-every-exit). Process shutdown alone leaves account and credential cleanup unverified.

## Reproduce

Run `node --test test/grok-installed.test.ts test/grok-native-process.test.ts test/grok-workbench-trial.test.ts` on Windows x64 with a local fixed NTFS temporary directory and the Windows .NET Framework compiler. All credentials and test data are synthetic.

Run `node --test test/native-session.test.ts test/billing.test.ts test/native-start.test.ts test/profile-launcher.test.ts test/execution-profile.test.ts` on Windows. The tests use disposable profiles and local fixtures. The billing UI test changes an unsaved draft in a synthetic window. No provider account, hosted inference or real settings change is involved.
