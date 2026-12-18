# Offline Windows native session study

**18 December 2026, Windows x64, based on PR #199.** The standalone Grok CLI 1.0.116 passed native session creation, verified close and fresh creation under the Workbench AppContainer. Unified Grok Build still fails. Keep Workbench on its existing initialize-only path. No change to client selection, accounts, spending authority, engine state or installation is proposed here.

## What failed

The [ACP guide](https://docs.grok.com/build/cli/headless-scripting) describes stdio and the normal authentication prerequisite. With a clean empty profile, initialization worked but session creation stopped at authentication. To isolate the next step we used the documented custom-model format from the installed Grok user guide (05-configuration, 11-custom-models), a synthetic value for the custom model's environment variable and a loopback URL with no server. No account credential or model prompt was supplied. This is an offline fixture, not a hosted login.

With that configuration the unified agent starts a background service for `session/new`. It returned ACP error -32603. The disposable daemon logs identified the following stack, summarized from the first diagnostic runs before cleanup.

| Stage | Evidence |
| --- | --- |
| CommonJS module resolution | Module.require → Function._load → Function._resolveFilename → Function._findPath |
| Path canonicalization | toRealPath → fs.realpathSync → binding.lstat on the drive root |
| Denial | EPERM on the Windows drive root at node:fs:2749 in 2.0.15 and node:fs:2759 in 2.0.25 and 2.0.26 |

This is a metadata check during module loading. There is no evidence of directory enumeration in this trace. The [Node resolver helper](https://github.com/nodejs/node/blob/v24.x/lib/internal/modules/helpers.js) and [filesystem implementation](https://github.com/nodejs/node/blob/v24.x/lib/fs.js) illustrate the call path. The daemon's exact embedded Node revision and first affected module remain unidentified. Fixing this first check would not establish that all later access is safe.

Both CLIs' `agent --help` describe `--no-leader` as selecting a new agent. It does not eliminate the unified daemon. The installed configuration reference likewise describes `features.shared_daemon` as controlling sharing. Passing [Node's symlink flags](https://nodejs.org/api/cli.html#--preserve-symlinks) to the parent did not change the failure. Whether the embedded runtime received or honored them is unknown. No module patches, root permissions, extra capabilities or ordinary-process fallback were used.

## Reproduction

Run from the checkout with Node 24 on Windows x64 and the .NET Framework compiler. Use a local signed executable in a staging directory separate from any installation. Check Authenticode and compare SHA-256 with [the study pins](native-check.mjs) and the vendor checksum where published. The study verifies the staged copy before launching. No download or update runs in the harness.

```powershell
node --test test/offline-acp-lifecycle.test.ts test/grok-launcher.test.ts test/grok-acp.test.ts test/billing.test.ts
node experiments/grok-acp/native-check.mjs <absolute-path-to-executable> local
```

Replace the bracketed argument with the quoted full path. Each invocation gets a new profile. Only a successful pair of distinct opens, matching workspace and model confirmations, two explicit closed outcomes and cleanup returns success. Expected refusals return nonzero. No automatic retry or fallback.

| Windows binary | Mode | Observed |
| --- | --- | --- |
| Standalone 1.0.116 | empty | Authentication required |
| Standalone 1.0.116 | local | Two distinct native sessions and two confirmed closes, repeated in another process |
| Unified 2.0.15 | empty | Authentication required |
| Unified 2.0.15 | default, local, preserve | Root metadata denied |
| Unified stable 2.0.25 | local, preserve | Root metadata denied |
| Unified alpha 2.0.26 | local | Root metadata denied |

The default command argument is `local` (custom model, no leader). Explicit `default` uses a private leader socket with the same custom model. `empty` omits the model fixture. `preserve` adds only the two Node path flags to local mode. The URL is a placeholder. Network denial comes from the verified zero-capability [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer). The child's cwd and ACP folder are the disposable home. The standard handles, kill-on-close job and token checks are those of PR #199. Files shared with all app packages can still be readable. An abnormal engine or helper failure may leave disposable files for inspection. No real workspace or MCP server is supplied.

The [vendor installer](https://x.ai/cli/unified/install.ps1) identified the [Windows stable](https://x.ai/cli/unified/latest-windows) and [alpha](https://x.ai/cli/unified-alpha/latest-windows) feeds. These pointers move. Both sampled unified downloads matched the published SHA-256 and had valid X Corp. signatures. The [standalone feed](https://x.ai/cli/stable) identified 1.0.116. Its [Windows executable](https://x.ai/cli/grok-1.0.116-windows-x86_64.exe) had a valid X Corp. signature. Its checksum sidecar was unavailable, so the pin records the measured digest. The [vendor's CLI comparison](https://docs.grok.com/build/whats-new) distinguishes the legacy and unified lines. No installed client was switched.

## Limits and decisions

- **Use standalone only for offline lifecycle qualification.** A real ACP client returned native IDs, confirmed the synthetic model and cwd, reported zero MCP tools and acknowledged both closes. An exploratory [session list](https://agentclientprotocol.com/protocol/session-list) returned no entries for the unprompted session, with or without a cwd filter. No inference, conversation persistence, resume, billing qualification or feature parity is claimed.
- **Prefer a vendor-compatible unified release.** Ask the vendor for metadata-safe module loading or a supported in-process ACP path. Retest an independently pinned build under the same token. Updating to the sampled stable or alpha alone does not help.
- **A disposable guest could own its drive root.** [Windows Sandbox](https://learn.microsoft.com/en-us/windows/security/threat-protection/windows-sandbox/windows-sandbox-configure-using-wsb-file) supports disabling networking and clipboard redirection. A disconnected VM offers more control over snapshots and audit coverage. Both require separately qualified provisioning, offline artifact transfer, restricted guest identity, denied-egress evidence and teardown. Neither was provisioned. A different home directory or a process job alone does not restrict filesystem access.
- **The official SDK is a separate path.** The [TypeScript SDK](https://docs.grok.com/build/agents-window/sdk/typescript) uses API credentials and has billed local and cloud runs. Its [changelog](https://docs.grok.com/build/agents-window/sdk/changelog) describes virtual filesystems and custom tool executors. Those narrow tool access but do not prove a credential-free native ACP session or OS-level process confinement. No SDK login or run was attempted.
- **Future providers.** The [shared ACP check](../provider-qualification/acp-lifecycle.ts) accepts private streams and provider evidence validators. The lifecycle check emits only initialize, new and close. The [standalone follow-up](standalone-offline.md) adds a separate restart check. Both limit message size, count and time, reject callbacks and never print raw provider errors. The Grok runner owns build identity, configuration, process isolation and vendor-specific confirmations. A different protocol needs its own lifecycle adapter. Muse's preserved M1-A requirements include a separate guest decision and egress auditing. This result grants no Muse admission and the owner hold remains in place.
