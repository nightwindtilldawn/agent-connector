# Native client compatibility on Windows

Use [ClientAdapter](../src/client-compatibility.ts) for every provider. The [adapter list](../src/agents/client-adapters.ts) selects installation channels and signed-out contracts. [DiagnosticLifecycle](../src/diagnostics.ts) uses the [Capability Registry](provider-capability-registry.md) for observations and decisions. No separate release database, settings switch or agent-facing writer is needed.

## What runs

| Check | Trigger | Result and limits |
|---|---|---|
| Signed native image | Engine startup, detected change and periodic verification | Require a local canonical executable, Windows cache-only signature verification, the adapter's expected signer and product where specified, file and parent identity and SHA-256. Missing version metadata remains unknown. |
| `image-x64` | Automatically on a new image or expired pass | Inspect the PE signature, machine and executable header under the file lock. This proves a file property only. |
| `stage-integrity` | Same, with independent evidence | Copy to a disposable location, rehash and remove the copy. No client launch, login, tools or network request. |
| `isolated-version` | Explicit local operator request for one exact signed digest on supported adapters | Run only `--version` in a fresh no-capability Windows AppContainer with an empty environment profile. Require pinned staging, exact output grammar, confirmed exit and cleanup. Never fall back to an ordinary process. No automatic execution for images with unknown release order. |
| `account-status`, `quota-read` | Separately enrolled [Claude diagnostic](diagnostic-compatibility.md) only | Recheck the existing signed-out contracts and plugin inventory. Passive discovery cannot enroll a client. Authenticated diagnostics require separate authorization. |

The engine watches the adapter defaults every minute and repeats full measurements at least every 15 minutes while present. Extra installations are explicit operator checks. Passive checks never select a release. A channel describes the requested source, not proof of a distribution.

| Channel | Source and launch boundary |
|---|---|
| `claude-native` | Dedicated native path shared by diagnostics, Memory and the disabled reviewer. Only the default may watch previously enrolled controls. |
| `claude-path` | Interactive executable on PATH. Recheck the source after plugin checks, before releasing the terminal. Never inherit dedicated controls. |
| `codex-native` | Native PATH entry or the active Windows package. Requery the package for launches even if an older copy survives. Availability hints are display only. |
| `grok-standalone` | Ordinary CLI override or PATH. The previous public name `grok-native` is retired. Keep its internal ledger key to retain the conservative version floor. The changed fingerprint requires fresh file checks. |
| `grok-unified` | Explicit ACP executable or named path only. No PATH fallback. Passive only pending independent distribution evidence and a demonstrated command contract. The installed release catalog still takes its own exact absolute path and digest. |
| `muse-native` | `AGENT_CONNECTOR_MUSE_EXE` or a drive-path `muse.exe` on PATH, signed by Meta Platforms, Inc. Passive file checks only. No version contract, so no route can execute it. The [scripted MSP work](muse.md) uses no installation and takes no evidence from this channel. |

If the configured Grok routes alias one file, withhold attribution. Distinct copies, filenames and a common signer cannot prove product lineage. Confirm distribution provenance independently. Do not set ACP environment variables on a running engine to perform a check. The older rehearsal uses separate enablement and its own exact build.

### Operator procedure for a future authorized check

1. Identify the intended distribution, canonical executable and expected publisher separately. For example, use `node src/client-check.ts grok-unified --installation lab "C:\lab\unified\grok.exe"` for a **passive** report. The optional pair of arguments after `--installation` names a stable instance and pins an absolute path. Keep the same instance name across moves. A new name has an independent floor and cannot carry any prior evidence or authorization. Never change it to evade a refusal.
2. Check the reported local path, channel, instance, SHA-256, identity and both file checks. Verify the digest independently. Exit 2 means unverified. The passive CLI uses an in-memory database. Keep reports local.
3. Only after separate execution approval for that exact selection, repeat the same command for `codex-native` or `grok-standalone` with `--isolated-version <sha256> <identity>` appended. Use the same existing engine ledger and one request only. Stop on missing ledger, disagreement, unknown isolation, expiry, rollback or repack. No retries or fallback. Windows AppContainer still allows files shared with all app packages.
4. The identity binds the provider, channel, instance, canonical path, parent, host, file, signed metadata and bytes. Re-resolve after staging, recheck the lease before spawn and verify the staged bytes in the helper. A later selection change invalidates the result. No account, Memory, review or session grant follows. Existing native task launchers independently pin their source through setup and check it before spawn. Direct path-based launches do not have the same OS-level staging lock as isolated checks and are not evidence against a malicious local file-swap attacker.

### Proposed version contracts for isolated probes

The first contracts recognized only bare numeric releases. The second contracts also preserve the following single-line forms, only on the explicitly requested version route.

- Codex may report `codex-cli X.Y.Z-alpha.N` or `codex-cli X.Y.Z-alpha.N.M`. Compare numeric identifiers in order. A longer matching sequence follows a shorter one. A stable release follows its prereleases. Unknown labels, leading zeroes and unexpected fields fail closed.
- Standalone Grok may report `grok X.Y.Z (hhhhhhhhhhhh)` with twelve lowercase hexadecimal characters. Preserve that identifier as `X.Y.Z+hhhhhhhhhhhh` in evidence. It cannot order releases or replace a SHA-256 digest. A changed identifier or executable at the same release requires review.

If Windows reports a numeric file version, the original agreement rule still applies. An annotated claim cannot silently override that metadata. Automatic diagnostic controls retain their numeric version requirement. No version result grants execution, access to an account or eligibility for a legacy release profile. See [contract tests](../test/isolated-version-contracts.test.ts).

The [restart tests](../test/client-restart.test.ts) use separate processes and disposable SQLite ledgers. A previous pass can avoid repeating unchanged passive work. Each explicit version request still requires its own process, exact digest and signature checks. Failed probes retain the last accepted version and digest as a floor. They cannot supply a current version. A metadata-free downgrade is detectable only once the isolated command returns. Passive checks alone never establish release order. The floor survives engine and operator restarts with the same ledger. Deleting, replacing or restoring an older ledger is outside this protection.

## Evidence and revocation

- The channel is stable across package moves. Bind each operation through `profileQuery` to its own descriptor, contract revision, installation generation and operation epoch. The installation fingerprint includes the canonical path, pinned parent, host and file identity, signed metadata and exact digest. The passive scope can carry `unreported` for missing file versions. A version result requires the exact adapter grammar and an ordered release. Previously accepted bytes cannot claim another version after an intervening release.
- Different bytes at the same path, a moved installation, loss of origin verification, removal or rollback retire the previous binding. Reinstallation needs fresh checks. An unchanged check can survive an unrelated contract edit. A delayed failure cannot retire a newer inventory. Check the live generation at consumption. Registry history alone is never a pass.
- Each version request retires its prior result before starting and holds a bounded lease. Reject competing checks, stale completions, changes during probing, version regression and contradictory version or digest observations. Controls with changing permissions, billing or authentication require fresh review. Never infer a capability from the existence of another observation.
- No offline check may qualify messaging, cancellation, collaboration, recovery, billing, live Memory, execution or automated review. Strict and practical review require independent automated-review evidence from `strict-review/1` and `practical-review/1` respectively. Practical activation remains disabled.
- Existing exact release restrictions on legacy execution and historical experiments still apply. In particular the Trusted Local Grok rehearsal runs with the user's filesystem permissions. Its old approval cannot authorize a new client. Neither it nor the historical Memory qualification scripts are prerequisites for these offline checks. No upgrade grants trust, selects a model or renews a session.

## Adding a provider

Implement a reviewed adapter for its native location, stable channel, origin policy and any independently authorized controls. Keep its environment allowlisted, parsers strict and failure output redacted. Register it in the adapter list. Use the common signed image, staging, shutdown, lifecycle and Registry functions. A new kind of effect needs its own reviewed contract. Never alias it to a file check. The [synthetic fourth provider](../test/client-compatibility.test.ts) exercises the existing contracts without changing shared code.

## Migration record · 21 December 2026

An offline Windows x64 scan of the three installed clients in a disposable ledger verified these signed executables, their x64 headers and identical staged bytes. None was launched. The following values are observations only.

| Native client | Signer | File version | SHA-256 |
|---|---|---|---|
| Claude Code | Anthropic, PBC | 2.1.353.0 | `133e0a0bcd1da2ce0184474e050d8976e76b8697e499b46b537adb4af905c9db` |
| Codex | OpenAI OpCo, LLC | Unknown | `eec68e349be489dae916a63c8d63ded1e5ed4467d8938672f48fd8fcd3f47e57` |
| Standalone Grok CLI 1.0.106 | X Corp. | Unknown | `80d2bde377c06d205cabf823505a0f603321c3f1b5c19d728bba7d3ea39fd206` |

Correction to #217 and the separate parser experiment — the ordinary resolver selected the [historical Standalone executable](../experiments/grok-acp/native-check.mjs) byte for byte. The [Standalone record](../experiments/grok-acp/standalone-offline.md) identifies 1.0.106. The later isolated output `grok 1.0.106 (f5c6f2a85b5a)` belongs to that same CLI. The [Unified 2.0.15 rehearsal](../experiments/grok-acp/README.md) used `7e3a8ac9…`. Neither scan nor version output establishes an upgrade of Unified Grok Build. Its current installation remains unverified. No ACP, billing, identity, model or session evidence transfers.
