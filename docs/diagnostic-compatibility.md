# Read-only client compatibility

This stage covers the dedicated Claude review diagnostic on Windows x64. A compatible upgrade can restore the two previously permitted diagnostic controls after an isolated check. The only automatic client activity uses a disposable signed-out profile. The existing local operator invocation, verified live recipient and dedicated profile are still required for an actual account read. The normal Workbench quota reader keeps its existing account and cache behavior.

## Operating the check

The local operator uses the intended engine's existing ledger. No new database is created intentionally and no schema migration or manual build entry is required. Use a disposable test ledger for engineering checks.

- `node src/agents/claude-review.ts --offline-check` measures the installation and checks status and quota without opening a real profile. A successful exit means both signed-out contracts passed. A failed or partial check exits 2. The report excludes paths and account data.
- The same check runs on demand before a separately authorized [review diagnostic](billing-qualification.md#subscription-only-independent-reviews). Its exit remains 2 even if both contracts and all available account signals are positive. Account labels and quota windows cannot prove session identity or exclude paid fallback.
- The engine revisits an installation previously measured by the operator at startup, checks file identity every minute, and repeats full measurement at least every 15 minutes while available. It also remeasures on use. A busy or unavailable installation can delay a check. The engine never runs the authenticated diagnostic automatically.

If a contract fails, stop using the affected capability. Review the change with the owner before accepting different permissions, tools, authentication, destinations, data access, billing or execution behavior. Never add a Memory build to bypass a diagnostic failure. A downgrade or different bytes reporting the previous version need review. The engine retains the highest observed version and requires a fresh check after a rollback to that build. There is no override switch to approve incompatible builds.

## Evidence and lifecycle

[DiagnosticLifecycle](../src/diagnostics.ts) coordinates the existing [Registry](provider-capability-registry.md). The installation observation contains a digest of the measured identity, the version, SHA-256, generation, check revisions and a two-minute lease. Its key hashes the installation location, provider and harness. A changed file retires dependent results, even when the version and digest match. Each operation has an independent contract generation. A changed usage contract leaves status current. Older observations remain available for audit.

The engine claims a check in an immediate transaction, releases the transaction before launching, and verifies the lease, installation and evidence again before publishing. A crashed check can be replaced after lease expiry. An expired or superseded worker cannot publish. Only the expected qualification producer, contract locator and evidence digest for the exact [profile query](../src/execution-profile.ts) count. A pass expires after seven days. Failures and conflicting sources block reuse for that generation, including after an opposing observation expires. Repeated reads never renew evidence.

No account data goes into these results. Account-scoped signals remain in the existing reader flow. Installation observations do not grant access. The diagnostic producer has no messaging, review, Memory, hosted execution or billing operations. Review dispatch additionally requires independent `automated-review` evidence alongside the existing execution and billing requirements. Real Memory, Grok and hosted execution gates are unchanged.

## Why the adapter has fixed checks

The [Claude adapter](../src/agents/claude-diagnostics.ts) retains the existing native installation location under the user's `.local/bin`. It expects the verified publisher `Anthropic, PBC`, product `Claude Code` and a numeric Windows file version with zero fourth component. An unknown signer, product, version format, redirect or unavailable verification fails closed. These checks identify the supported distribution channel. No client release number or executable hash is compiled into the decision.

[Windows inspection](../src/windows-identity.cs) uses cache-only WinVerifyTrust and reads the selected signer. It does not obtain fresh online revocation information. The helper holds a read handle denying write and delete sharing. [The runner](../src/windows-check.ts) rechecks file and directory identity and hashes a staged copy. The Windows job wrapper rehashes the locked copy before launch. Each control uses a fresh AppContainer with no network capabilities, an empty home, restricted environment and a bounded response. No ordinary-process fallback exists. Only generated control input is sent. The job must close, the disposable profile must be removed and the scratch directory must be cleaned before evidence is written. The same-account Windows trust boundary remains. Files shared with all app packages can be visible.

Claude settings address built-ins by ID. The adapter disables the six observed built-ins in both the checks and the dedicated diagnostic, including `flag` and `flag-gate`. An isolated plugin inventory must confirm that none are enabled before either control can qualify. An additional active plugin is a material change requiring review. No plugin command runs against the signed-in profile.

The status contract requires a signed-out first-party response with forced Claude login. The usage contract accepts the matching control response with no subscription, limits, model activity, cost or edits. Unexpected protocol messages fail the check. These predicates cannot establish behavior unique to a signed-in account. The authenticated operator still checks account stability around the read. A future adapter needs its own reviewed origin and offline contract.

## Offline verification

On 21 December 2026 the installed signed Claude Code 2.1.353.0 executable passed both isolated controls using an in-memory test ledger. Its SHA-256 was `133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db`. Both observations resolved true for harness version 2.1.353 without changing the Memory list. This historical observation supplies no runtime authority. No real account was exercised.

[Lifecycle tests](../test/diagnostics.test.ts) use synthetic candidates and time. [Windows tests](../test/windows-check.test.ts) exercise an unsigned fixture, argument preservation, output bounds and staged integrity. [Review tests](../test/review-preflight.test.ts) cover independent dispatch refusal.

### Separate Grok preparation

`node experiments/grok-acp/inspect-installation.mjs <absolute-path-to-grok.exe>` passively reports Windows signature and release metadata and a digest. It never executes the candidate, reads the login, writes a release or qualifies a capability. Missing metadata stays null. The X Corp. file from #217 supplied no Windows file version or product name. It matches [Standalone 1.0.106](client-qualification.md), so it cannot serve as Unified Grok Build migration evidence. Leave it unqualified. The [supervised trial](../experiments/grok-acp/supervised-native.md) still requires its own exact evidence and authorization.
