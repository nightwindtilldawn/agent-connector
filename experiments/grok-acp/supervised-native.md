# One supervised Grok Build exchange

**Current state — offline only.** No real account, installation, model or charge has been approved here. The engine starts with no installed release selected. A restart clears selection and session trust. The saved billing policy has its own lifetime. Keep Subscription Only unless the owner separately approves potential charges.

## Preconditions and owner decisions

1. Check the reviewed commit, integrated Registry fixes and green Windows CI again after the dependencies land. Require independent approval of that exact tree. Use the reviewed Windows x64 build in a disposable test installation. Leave the running production engine alone.
2. Obtain permission to use the chosen Windows account and its existing access. The owner signs in privately. Check synthetic canaries, including the primary Desktop where Users had Modify access. A standard account such as `AC-Grok-Qual` may still reach shared files. A job controls lifecycle only. Grok, hooks and descendants can reach credentials, Connector data, files outside the workspace and network services available to that user. Stop on unexpected access or if the owner requires containment. No permission edits, copied credentials or transfer of qualification between installations.
3. Set `AGENT_CONNECTOR_DATA` for the test engine and the following commands to the **same disposable directory** with an initialized test ledger. Use a clean account and empty ordinary CLI homes, including a separate `GROK_HOME` for Connector's transcript monitor. Keep the dedicated native home, workspace and ledger separate from those homes and each other. Use a blank synthetic workspace. No production projects, paired browsers or unrelated sign-ins. Stop the test engine before importing any review.
4. Obtain separate authorization for real account use, native login and subsequent local validation of the sign-in file by the adapter. Have the owner authenticate privately with the reviewed client in the dedicated profile (`GROK_HOME` for that login only is `<home>\.grok`). Verify the actual native user ID, billing tenant, single current sign-in and intended first-party model against the owner's provider account. No API key, fallback account or token in a report. The Connector reads the login locally only on admitted start. Metadata checks alone cannot establish the server's tenant.
5. Check the provider's current plan, included usage, purchased and promotional balances, on-demand or prepaid rules, automatic refill and any outstanding charges with the owner. Record redacted before values and time. Provider Managed can incur charges during startup, background work or a turn. It has no guaranteed ceiling or refund on cancellation. It needs no API Mode, receipt or settlement guarantee. If additional spending must be impossible, **stop**. The installed profile cannot satisfy Subscription Only. Do not change provider settings.

## Local qualification operator

Verify publisher signature, provenance, version, independently trusted SHA-256, Windows x64 compatibility and exact first-party model. Check effective managed and ancestor settings, hooks, plugins, auto-reads, staged execution and the [launch flags](../../src/grok-loopback.ts) including the [empty tool list](../../src/grok-native-process.ts). Confirm there is no model redirection or alternate endpoint. Stop if any of this is unknown. The software checks the digest against the operator's input. It does not attest the publisher, model entitlement or server account online.

Prepare a private `candidate.json` outside Git. Replace every example value, including the placeholder digest and expired Unix time in milliseconds. Use existing canonical paths.

```json
{
  "installation": "C:\\Example\\Grok Build\\grok.exe",
  "build": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS",
  "version": "2.1.0",
  "model": "grok-example",
  "home": "D:\\Example\\Dedicated",
  "workspace": "D:\\Example\\Workspace",
  "account": "example",
  "tenant": "example",
  "expires": 1
}
```

From the reviewed checkout in PowerShell with the project's Node runtime, run the first command only after the above permissions. It hashes the binary and measures file, login generation and directory identities. It reads no credential contents and makes no Registry entry.

```powershell
node src/native-qualification.ts prepare .\candidate.json | Set-Content -Encoding utf8 .\draft.json
```

An independent operator reviews the measured binding, source and installation-specific evidence. In a private copy named `reviewed.json`, leave `release` and `id` intact. Fill in `reviewer`, `reviewedAt` (current Unix milliseconds) and each result's boolean `passed` and short nonsecret `evidence` reference. The [importer](../../src/native-qualification.ts) trusts the local operator's attribution and references. It cannot authenticate the reviewer or infer a pass. A user with ledger write access controls local evidence. Never accept submissions from an agent, an untrusted workspace or a paired device.

| Result | Evidence required to authorize this supervised trial |
| --- | --- |
| create | Exact binary and flags, isolated test data, supported native login, known workspace and ACP session creation |
| message | Approved model and destination, private ACP correlation, streaming and owner-only routing |
| cancel | Independent cancellation path for an active turn, including a bounded timeout |
| cleanup | Confirmed shutdown of the job, descendants and pipes, including failed startup |
| billing | Native account and tenant match, Provider Managed admission and revocation verified before effects |

Use installation-specific offline evidence for trial admission only where independently established. Synthetic responder tests alone cannot qualify the installed client. Unknown results stay incomplete and block selection. Record failures as false. Never record a successful hosted exchange in advance. Only with approval to import the reviewed evidence, run the following with the disposable engine stopped.

```powershell
node src/native-qualification.ts record .\reviewed.json
```

The operator writes five observations to the existing Registry and a candidate to `native-releases.json` in the test data directory. No selection, billing or trust is granted. If the catalog write fails, the Registry transaction may already be committed. Inspect history and obtain a fresh review before retrying. A manual file edit cannot supply missing Registry evidence. Changed configuration requires an engine restart.

## Desktop owner

1. Start the test engine. In **Settings → Agents → Grok Build · Trusted Local setup**, verify version, digest, location, model, account, tenant, workspace and expiry. **Select release** rechecks the files. It cannot start the client. Do not use the AppContainer or offline diagnostic card.
2. With separate owner approval only, in **Usage & Billing** open Grok, disable inheritance, choose **Provider Managed**, acknowledge possible additional charges and save the Grok override. Verify its saved state. Claude Code and Codex permissions do not count.
3. On **Grok Build · Trusted Local · Owner session** review the disclosure. Only with explicit consent for that account and installation, check the one-session filesystem acknowledgement and choose **Trust this installation**. Keep collaboration and both recovery modes off. Return the redacted preflight to the owner. Do not start until the owner expressly authorizes hosted startup and one potentially billable prompt.
4. Choose **Open hosted session → Start session**. Confirm one new session on the expected destination. Send exactly once, by hand, `Return only AC_GROK_OK_01. Do not use tools.` Verify the streamed text and final marker belong to that session. Do not retry or send a follow-up. Use Stop if still running unexpectedly or on mismatch. A fast completion leaves live cancellation unverified. The turn timeout is 30 seconds and the supervised lifetime is at most 60 seconds from startup. Stale evidence may shorten it.
5. Close, withdraw any remaining trust and **Remove selection**. Verify the process tree and pipes have closed, the slot is available and no pending send or ordinary CLI transcript appeared. Retry cleanup alone on failure. Record incomplete output as incomplete. Never replay. Compare redacted provider readings and time with the baseline. Report delayed or missing usage as unknown. Restore a test billing override only with permission. Do not infer zero cost from a missing charge.

For another model, upgraded binary, replaced directory, refreshed login or new account, remove the selection and repeat measurement and independent qualification. A changed expiry requires a fresh review too. A later denial for the same binding supersedes the old evidence. Compatible releases need no source change. A changed login format, incompatible ACP or unsupported model syntax needs review before support can be extended.

Synthetic desktop examples show [selection in light](../../docs/screenshots/native-light-narrow-release.png) and [dark](../../docs/screenshots/native-dark-wide-release.png) themes and [consent in light](../../docs/screenshots/native-light-narrow-consent.png) and [dark](../../docs/screenshots/native-dark-wide-consent.png) themes. Only [offline checks](authenticated-offline.md) have been performed.
