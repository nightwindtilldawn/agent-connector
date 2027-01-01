# One supervised Grok Build exchange

**Since run.** The owner approved and supervised this trial on 22 December 2026. See the [result](#result-of-the-supervised-trial). The text below is the procedure as it stood before the trial.

**State before the trial — offline only.** No real account, installation, model or charge had been approved then. The engine starts with no installed release selected. A restart clears selection and session trust. The saved billing policy has its own lifetime. Keep Subscription Only unless the owner separately approves potential charges.

## Shortest route to the first Workbench reply

Use the installed **Unified Grok Build** card in the disposable desktop Workbench. The primary machine's ordinary CLI resolved to the [Standalone 1.0.106](standalone-offline.md) digest `80d2bde3…`. The explicitly configured ACP executable matched the [historical Unified 2.0.15](README.md) digest `7e3a8ac9…`. These were passive hash comparisons. Neither file proves a current upgrade or approval. The earlier peer exchange used a different route. The operator must establish provenance and suitability for the exact chosen copy under the trial account. Do not grant access to the primary profile just to reuse its binary.

| Stage | What still gates the exchange |
| --- | --- |
| Engineering and independent review | Review this exact tree and its Windows CI. Independently verify the candidate, workspace, model, native login format, effective settings and five trial decisions below. A fixture cannot supply the installed observations. |
| Owner | Authorize temporary account use and cleanup, review actual Windows exposure, privately sign in, confirm the account and tenant, and authorize local validation. Accept Grok-specific charge risk and one-session filesystem access separately. Authorize the hosted start and prompt only after preflight. Personally revoke the dedicated login if provider controls require it. |
| Live evidence | Establish that the reviewed binary accepts cached authentication, returns the bound session and streams the correlated answer. Observe cancellation only if needed. Verify shutdown, access revocation and the usage delta independently. |
| Local workflow choices | The operator handles JSON, stopped-engine import and restart. These are current implementation constraints. No API Mode, AppContainer, provider-wide upgrade work, collaboration, recovery, extra review automation, zero-overage certificate or operation receipt is required for this route. |

Use a clean **process environment** for the test only. Choose unused loopback ports via `AGENT_CONNECTOR_PORT` and `AGENT_CONNECTOR_RELAY_PORT`. Omit `AGENT_CONNECTOR_GROK_ACP_EXE` and `AGENT_CONNECTOR_GROK_ACP_WORKSPACE` together. Older engines could otherwise auto-open the separate diagnostic and occupy the shared slot. The current engine ignores the old workspace trigger. The installed launcher uses the reviewed catalog path. Use the reviewed desktop app with the disposable data directory, verify its engine and leave the primary app and environment unchanged. A paired browser cannot control this session.

## Preconditions and owner decisions

Open the [mandatory cleanup checklist](#mandatory-cleanup-on-every-exit) before preparing the account. Assign a cleanup operator who can complete it even if the test engine fails.

1. Check the reviewed commit, integrated Registry fixes and green Windows CI again after the dependencies land. Require independent approval of that exact tree. Use the reviewed Windows x64 build in a disposable test installation. Leave the running production engine alone.
2. Obtain permission to use the approved, exclusively dedicated local Windows account and its existing access. The owner signs in privately. Check synthetic canaries, including the primary Desktop where Users had Modify access. A standard account may still reach shared files. A job controls lifecycle only. Grok, hooks and descendants can reach credentials, Connector data, files outside the workspace and network services available to that user. Stop on unexpected access or if the owner requires containment. No permission edits, copied credentials or transfer of qualification between installations.
3. Set `AGENT_CONNECTOR_DATA` for the test engine and the following commands to the **same disposable directory** with an initialized test ledger. Use a clean account and empty ordinary CLI homes, including a separate `GROK_HOME` for Connector's transcript monitor. Keep the dedicated native home, workspace and ledger separate from those homes and each other. Use a blank synthetic workspace. No production projects, paired browsers or unrelated sign-ins. Stop the test engine before importing any review.
4. Obtain separate authorization for real account use, native login and subsequent local validation of the sign-in file by the adapter. Have the owner authenticate privately with the reviewed client in the dedicated profile (`GROK_HOME` for that login only is `<home>\.grok`). Verify the actual native user ID, billing tenant, single current sign-in and intended first-party model against the owner's provider account. No API key, fallback account or token in a report. The Connector reads the login locally only on admitted start. Metadata checks alone cannot establish the server's tenant.
5. Check the provider's current plan, included usage, purchased and promotional balances, on-demand or prepaid rules, automatic refill and any outstanding charges with the owner. Record redacted before values and time. Provider Managed can incur charges during startup, background work or a turn. It has no guaranteed ceiling or refund on cancellation. It needs no API Mode, receipt or settlement guarantee. If additional spending must be impossible, **stop**. The installed profile cannot satisfy Subscription Only. Do not change provider settings.

## One attempt on the reviewed ledger

The installed route permits one explicit desktop startup for the reviewed release. Startup first checks that the sign-in file has a supported form, the selected account and an unexpired login. If not, nothing starts and the attempt stays available. Otherwise startup consumes the attempt before anything runs. Failure, cancellation, timeout, close or a crash cannot refund it. Closing, reselecting, or restarting cannot rearm it. Do not retry. A new attempt needs a new independent review with a new expiry and separate owner authorization. Both the directory and the exact test ledger file are part of the measured identity. Keep the ledger and system clock intact. This does not defend against a local administrator restoring earlier disk state or tampering with the ledger.

The only allowed ACP prompt is `Return only AC_GROK_OK_01. Do not use tools.` A successful exchange has exactly one dispatch. A refusal or an early stop may leave zero. Other text, concurrent duplicates and later messages cannot start a turn. The existing Provider Managed multi-turn implementation remains separate. There is no desktop switch to relax the installed trial.

For the newly prepared, disposable native profile only, the qualification operator must check that `<home>\.grok\config.toml` contains exactly the following UTF-8 bytes with LF line endings and one final newline, without BOM. Do not overwrite an existing profile or use real account settings for this check.

```toml
[models]
max_retries=0
[permission]
ask=["*"]
[workflows]
enabled=false
[goal]
enabled=false
[features]
ask_user_question=false
feedback=false
image_gen=false
video_gen=false
```

The retry line and the two launcher switches limit repeats. The other lines make the client ask before a file, shell or MCP call and remove tools that would act without asking.

The [Grok settings reference](https://docs.grok.com/build/settings/reference) describes this as a default and also lists per-model overrides. The [CLI reference](https://docs.grok.com/build/cli/reference) describes the turn limit. Neither proves the number of provider requests. Before approving **message**, require version-specific evidence of how many requests the chosen build and effective settings make, including on failure and timeout, and compare it with the counts measured below. Check for auxiliary requests and distinguish them from a resend. Prior [local observations](README.md) included separate title work. Stop if the client makes a request the tables below do not record, or if the allowed scope of background work remains unresolved. One Connector dispatch does not guarantee one network request or charge. See [what the message decision requires](#what-the-message-decision-requires).

**Measured offline on 22 December 2026 with Unified 2.0.15** (`7e3a8ac9…`). `max_retries=0` alone does not stop repeats. After a server error, a dropped connection or a cut-off stream the client sent the identical turn request three times. The launcher now also sets two switches. Neither the settings reference nor the CLI reference mentions them, so repeat both checks for every build. Close heavy programs first. Each takes about a minute.

```powershell
node experiments/grok-acp/request-check.mjs <absolute-path-to-grok.exe>
node experiments/grok-acp/tool-check.mjs <absolute-path-to-grok.exe>
node experiments/grok-acp/signed-in-check.mjs <absolute-path-to-grok.exe>
```

| Launcher switches | Case | Turn requests | Title requests | Summary requests |
| --- | --- | ---: | ---: | ---: |
| Both | Answer completes | 1 | 1 | 0 |
| Both | Server error, rate limit, dropped connection or cut-off stream | 1 | 1 | 0 |
| Without `GROK_TURN_TRANSIENT_RETRY=0` | Server error, dropped connection or cut-off stream | 3 | 1 | 0 |
| Without `GROK_TURN_TRANSIENT_RETRY=0` | Answer completes | 1 | 1 | 0 |
| Without `GROK_TURN_SUMMARY=0` | Answer completes | 1 | 1 | 1 |
| Without `GROK_TURN_SUMMARY=0` | Server error | 1 | 1 | 0 |

The first check recognizes each request by its content and fails on any other request, a missing title, a different repeat or an unexpected result. The session title request remains. The owner must accept it or stop. The first two checks use a custom model on a local server.

The third check, `signed-in-check.mjs`, covers the route used after signing in. This build signs in through Cursor (`cursor::session`) and then runs its turns through a second engine. The check uses an invented login and a local stand-in for Cursor's service. It takes about three minutes. Add `launcher` as a second argument to run only the launcher cases.

| Signed-in case | Requests |
| --- | ---: |
| Answer completes, or a tool call is declined | 1 turn, 1 title |
| Trial prompt through the launcher, expected answer | 1 turn, 1 title |
| Trial prompt through the launcher, owner stops the turn | 1 turn, 1 title |
| Server error, client left running | 4 |
| Server error, unavailable or empty reply, through the launcher | 1 |
| Dropped connection, through the launcher | 2 |
| Partial answer and then nothing until the 30-second turn limit, through the launcher | 2 |
| Silent service until the 30-second turn limit, through the launcher | 1 |

The launcher cases run the installed trial's own consent, sign-in check, adapter and shutdown. Only the review, the login and the service are invented.

**This route ignores `max_retries=0` and `GROK_TURN_TRANSIENT_RETRY=0`.** After a server error, an unavailable service or an empty reply, the client reports a retry and, as observed, waits more than two seconds before resending. Nothing guarantees that wait on the hosted service. The adapter closes the session at that report, and the client had ended 15 to 40 ms later. When the owner stops a turn, the client closes the model request within about 30 ms. After a dropped connection a second model request was opened at once, before the adapter could close the client. The check did not read that request, so it may be a repeat of the prompt.

The ask rule does apply. File, shell, MCP and X search calls asked first and nothing ran after a refusal. Without the rule, a file outside the workspace reached the model. For a Cursor login the client must confirm a personal, unrestricted account when it signs in. A team login, a restricted account or an empty answer ends the attempt, which is spent by then. The provider can change features remotely, so this does not prove hosted behavior, the served model or who pays.

**Tool flags have no effect on this build; the settings above do.** With the empty tool list alone, the model was offered 22 tools, and a read or `cat` of a file outside the workspace ran without asking. `--sandbox`, `--deny` and `GROK_SANDBOX` did not stop that read. With the reviewed settings the second check records:

| Model asks to | Result |
| --- | --- |
| Read, search or list outside the workspace, run a tested shell command, write, edit or delete a file, edit a notebook, call an MCP tool | One permission request for that exact call. After it was declined, the client reported a cancelled turn, no file content reached the model and no file changed |
| Run a script, generate an image, start a goal | The tool no longer exists |
| Look up MCP tools, list MCP resources, update the to-do list, wait, switch to plan mode | Runs without asking. No file changed |
| Read a resource from a configured MCP server | **Runs without asking** |
| Control: read or `cat` outside the workspace without the `ask` line | Runs without asking, and the contents reach the model |

The check covers each of the 15 remaining tools, compares files after the client has stopped and uses a [stand-in MCP server](stand-in-server.cjs). The trial itself configures no MCP server. Switching mode adds a planning tool, and Connector closes the session when the mode changes. Shell commands and paths other than those listed in the check remain unmeasured.

The trial declines every request and closes on any tool notice. These settings are the client's own rules, not isolation. Repeat both checks for every build, and still use an account that cannot reach sensitive files.

## What the message decision requires

**Amended by the owner on 22 December 2026, for the first supervised Grok trial only.** The decision used to require zero effective inference retries. This route cannot meet that: after a dropped connection the client opens a second model request before Connector can close it. The owner accepted that the client may send the synthetic prompt again after a connection failure, and that those requests and the session title request can be charged. On 23 December 2026 the owner accepted the same for the [owner, coding and collaboration session types](after-first-exchange.md#qualification-and-selection).

| Still required | How it is established |
| --- | --- |
| Connector dispatches the prompt once and never sends it again, whatever the outcome | [native-session.test.ts](../../test/native-session.test.ts), and the launcher cases of `signed-in-check.mjs` |
| Only the exact synthetic text can start the turn | The same tests |
| Connector closes the client at its first retry report | The same tests and check |
| On the reviewed build, the client opens no more model requests than [the launcher cases observed](#what-the-launcher-cases-observed) | The launcher cases of `signed-in-check.mjs`, repeated for the exact build |
| The consent text states the title request and the possible resend | [grok-native-policy.ts](../../src/grok-native-policy.ts) |

| Accepted by the owner | Limit of the acceptance |
| --- | --- |
| The client may send the synthetic prompt again after a connection failure | Observed offline: two model requests in total after a dropped connection, the second unread. Nothing bounds what the hosted service causes |
| Charges for a resent prompt and for the session title request | No ceiling is guaranteed, and cancelling does not guarantee a refund |

The amendment covers one attempt: the first supervised trial with the synthetic prompt. It does not cover a second trial, the owner, coding or collaboration session types, another build's unmeasured behavior or another provider. Each of those keeps the zero-retry requirement until the owner decides for it.

### What the launcher cases observed

These are the cases of `signed-in-check.mjs` that run the installed trial's own launcher against a local stand-in for the signed-in route. The stand-in recognizes a turn request by its tool list, and only when it answers the request. It takes the other answered request to be the session title. A request it fails or leaves unanswered is counted when it opens and is not read.

| Case | Model requests opened | What that does not establish |
| --- | --- | --- |
| Expected answer | 2: one recognized turn and one taken to be the title | Hosted behavior |
| The owner stops a running turn | 2: one recognized turn and one taken to be the title. The client closed the turn's request within about 30 ms | Hosted behavior |
| Server error, unavailable service or empty reply | 1, unread. The retry report and the close followed | Whether it was the turn or the title, and whether a second would follow on the hosted service |
| Dropped connection | 2, both unread | That the second repeats the prompt, that it is charged, or that no third follows on the hosted service |
| The service starts an answer, then sends nothing | 2: one recognized turn and one taken to be the title. No retry report. Connector closed the client at the 30-second turn limit, and no request followed in the next 3 seconds | Hosted behavior |
| The service accepts the request and never answers | 1, unread. No retry report. Connector closed the client at the 30-second turn limit, and no request followed in the next 3 seconds | Whether it was the turn or the title, and hosted behavior |

No case shows three requests. No case verifies the content of a repeated prompt. A resend after any failure other than a dropped connection is unmeasured, and so is every hosted outcome. `request-check.mjs` uses a custom model on another route and cannot establish what this route sends.

Record **message** as passed only if every row of the first table holds for the exact build, and cite this amendment in the evidence reference. Never record it as zero retries, and never record an unmeasured outcome as observed. A reviewer who finds more requests than the table above records **message** as not passed.

## Local qualification operator

Verify publisher signature, provenance, version, independently trusted SHA-256, Windows x64 compatibility and exact first-party model. Check effective managed and ancestor settings, hooks, plugins, auto-reads, staged execution and the [launch flags](../../src/grok-loopback.ts) including the [empty tool list](../../src/grok-native-process.ts), which build 2.0.15 [ignores](#one-attempt-on-the-reviewed-ledger). Confirm there is no model redirection or alternate endpoint. Stop if any of this is unknown. The software checks the digest against the operator's input. It does not attest the publisher, model entitlement or server account online.

Prepare a private `candidate.json` outside Git. Replace every example value, including the placeholder digest and expired Unix time in milliseconds. Use existing canonical paths. The expiry must be in the future and less than 24 hours after review, so the shortest permitted audit retention cannot remove a still-valid attempt marker. Use a short window for this supervised run.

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

From the reviewed checkout in PowerShell with the project's Node runtime, run the first command only after the above permissions. It hashes the binary, checks the dedicated retry file and measures the executable, login generation, directories and ledger identity. It reads no credential contents and makes no Registry entry.

```powershell
node src/native-qualification.ts prepare .\candidate.json | Set-Content -Encoding utf8 .\draft.json
```

An independent operator reviews the measured binding, source and installation-specific evidence. In a private copy named `reviewed.json`, leave `protocol` (`unified-acp/cached-token/4`), `release` and `id` intact. Older reviews cannot authorize this handshake. Fill in `reviewer`, `reviewedAt` (current Unix milliseconds) and each result's boolean `passed` and short nonsecret `evidence` reference. The [importer](../../src/native-qualification.ts) trusts the local operator's attribution and references. It cannot authenticate the reviewer or infer a pass. A user with ledger write access controls local evidence. Never accept submissions from an agent, an untrusted workspace or a paired device.

| Result | Evidence required to authorize this supervised trial |
| --- | --- |
| create | Exact binary and flags, isolated test data, supported native login, known workspace and ACP session creation |
| message | Approved model and destination, private ACP correlation, streaming, exact synthetic text, one Connector dispatch, client requests within the measured counts under [the owner's amendment](#what-the-message-decision-requires) and owner-only routing |
| cancel | Independent cancellation path for an active turn, including a bounded timeout |
| cleanup | Confirmed shutdown of the job, descendants and pipes, including failed startup |
| billing | Native account and tenant match, Provider Managed admission and revocation verified before effects |

Use installation-specific offline evidence for trial admission only where independently established. Synthetic responder tests alone cannot qualify the installed client. Unknown results stay incomplete and block selection. Record failures as false. Never record a successful hosted exchange in advance. Only with approval to import the reviewed evidence, run the following with the disposable engine stopped.

```powershell
node src/native-qualification.ts record .\reviewed.json
```

The operator writes five observations to the existing Registry and a candidate to `native-releases.json` in the test data directory. No selection, billing or trust is granted. If the catalog write fails, the Registry transaction may already be committed. Inspect history and obtain a fresh review before retrying. A manual file edit cannot supply missing Registry evidence. Changed configuration requires an engine restart.

## Desktop owner

Success requires a single assistant answer `AC_GROK_OK_01` in the new session **and** the footer confirming the expected text and completed turn. Only trailing ASCII spaces, tabs, CR and LF are ignored for comparison. The transcript retains them. Clipping, missing output, chunks from another prompt or session, cancellation or an unconfirmed completion leave the exchange unverified. No success message establishes cleanup or final cost.

1. Start the test engine. In **Settings → Agents → Grok Build · Trusted Local setup**, verify version, digest, location, model, account, tenant, workspace and expiry. **Select release** rechecks the files. It cannot start the client. Do not use the AppContainer or offline diagnostic card.
2. With separate owner approval only, in **Usage & Billing** open Grok, disable inheritance, choose **Provider Managed**, acknowledge possible additional charges and save the Grok override. Verify its saved state. Claude Code and Codex permissions do not count.
3. On **Grok Build · Trusted Local · Owner session** review the disclosure. Only with explicit consent for that account and installation, check the one-session filesystem acknowledgement and choose **Trust this installation**. Keep collaboration and both recovery modes off. Return the redacted preflight to the owner. Do not start until the owner expressly authorizes hosted startup and one potentially billable prompt.
4. Copy **Only prompt** before opening. Choose **Open hosted session → Start session**. Confirm one new session on the expected destination. Send exactly once, by hand, `Return only AC_GROK_OK_01. Do not use tools.` Verify the streamed text and final marker belong to that session. Do not retry or send a follow-up. Use Stop if still running unexpectedly or on mismatch. A fast completion leaves live cancellation unverified. The turn timeout is 30 seconds and the supervised lifetime is at most 60 seconds from startup. Stale evidence may shorten it.
5. Close and perform [mandatory cleanup](#mandatory-cleanup-on-every-exit). Check for unexpected ordinary CLI transcripts. Record incomplete output as incomplete. Never replay. Compare redacted provider readings and time with the baseline. Report delayed or missing usage as unknown. Restore a test billing override only with permission. Do not infer zero cost from a missing charge.

For another model, upgraded binary, replaced directory, refreshed login or new account, remove the selection and repeat measurement and independent qualification. A changed expiry requires a fresh review too. A later denial for the same binding supersedes the old evidence. Compatible releases need no source change. A changed login format, incompatible ACP or unsupported model syntax needs review before support can be extended.

## Mandatory cleanup on every exit

Before login, have the owner record a private baseline of the dashboard's active sessions. The [Grok sessions guide](https://docs.grok.com/build/agents-window/security/sessions) documents revocation of an individual row. It does not establish how this login will appear or independently prove refresh access has ended. Match the new session against the baseline before startup. Revoke only that row on exit and verify the result. Never use account-wide sign-out. Unresolved targeting or refresh revocation keeps cleanup incomplete.

**Qualification remains incomplete until cleanup is verified.** Start this checklist at the first preparation step, even for an offline run. Use it on success, refusal, failed sign-in, cancellation, timeout, crash and abandonment. If interrupted, resume cleanup before doing anything else. Never retry a prompt or start a new session to verify revocation.

Before any account action, record the owner-approved local account name (`AC-Grok-Qual` for this trial), SID, machine and evidence of exclusive test ownership in the run inventory. Record whether this run actually activated the account or issued a temporary password. Never substitute a primary account, a shared account or a same-name replacement. Record the disposable paths, test engine, jobs and sessions, and which grants and sign-ins the run creates. Keep only nonsecret identifiers. Confirm the owner can revoke the specific native session independently of local file deletion. If revocation would affect unrelated sessions or cannot be verified, stop before authentication.

- [ ] **Stop execution.** Block new sends, cancel any turn, close sessions, withdraw test trust and remove the release selection. Stop the disposable engine and all qualification jobs, children, helpers and pipes. Verify no occupied slot, queued work or surviving process, including after a failed start. Match jobs and sessions to the run inventory. Before ending any user session or acting by account identity, apply the Windows ownership check below. Never kill by application name alone.
- [ ] **Revoke grants.** Verify that temporary execution approvals, filesystem trust and any trial billing authorization are gone. Revoke only the dedicated Grok sign-in and associated refresh access through an approved provider control. Verify revocation independently. Deleting local login files alone proves nothing about server access. Preserve the subscription, provider billing settings and unrelated logins.
- [ ] **Retire Windows access.** Before each disable, password reset or logoff, positively match the live local name, SID, machine and exclusive test ownership against the approved inventory for that run. If the run neither acquired Windows access nor issued a password, document the evidence and mark this step inapplicable. On any mismatch or uncertain ownership, leave that account and its sessions untouched, report incomplete cleanup and continue safe independent steps. For each confirmed run account, disable it by verified SID and replace its temporary password with a distinct locally generated cryptographically random value. Use an in-memory secure password API, clear buffers and dispose secrets immediately. Never display, save, log, pass on a command line or retain replacements. Confirm the password change from account metadata and reread disabled status. End any remaining dedicated logons and verify zero sessions, zero owned processes and an unloaded profile. Never sign out a shared desktop or change groups or existing ACLs.
- [ ] **Remove artifacts.** After capturing redacted evidence, remove only confirmed test-owned login material, caches, transcripts, canaries, disposable workspaces, homes, reports containing identifiers, selection data and the stopped test ledger with its sidecars. Preserve required anti-replay and unresolved billing records until safe retirement. Never restore or reuse a trial ledger or review. Verify absence at every recorded path. Stop on ambiguous ownership or redirected paths. Never delete a whole user profile.
- [ ] **Verify and report.** Recheck the inventory after cleanup. Record UTC time, outcome, disabled and rotation checks, session and process counts, grant revocation evidence, artifact counts and outstanding issues. Report an item as inapplicable only with evidence that it never existed. Skip no independent cleanup step when another fails. Any failed, unknown or deferred cleanup item keeps the run **incomplete**. Escalate the specific blocker and retry cleanup only. A verified cleanup does not establish that the exchange succeeded or that usage settled.

Keep the account disabled. Future reuse requires fresh owner authorization, private credential setup and new qualification.

## Result of the supervised trial

An operator record from the owner's reports and local checks. It is not provider evidence.

| Item | What happened |
| --- | --- |
| Setup | Unified 2.0.15 (`7e3a8ac9…`), `grok-4.7`, Cursor sign-in, Provider Managed. Main at `9deac93` in a disposable copy with its own ledger and ports, under the disposable Windows account. |
| First attempt, 22 December 2026 | Spent without an exchange. The session was created, then closed with "This supervised exchange is unavailable." The 60-second session limit, which includes startup, is the likely cause. That was not established. |
| Second attempt, same evening | The owner extended the acceptance of a resent prompt to one more attempt and recorded a new review in person. At about 22:23 local time the Workbench showed the prompt, the reply `AC_GROK_OK_01` and the success footer. The client processes had exited a minute later. |
| Not verified | How many requests the provider received, and any charge. |
| Sign-in | Four dashboard rows appeared at sign-in. The owner's dashboard shows no last-active time, so rows cannot be told apart by use. The owner revoked the Grok Build sign-in row, confirmed it gone and chose to leave the others. |
| Windows access | 23 December 2026, 05:02 UTC: account disabled, password replaced with a random value that was never shown. 06:41 UTC: no process as the account, profile unloaded, local sign-in file removed. One logon session record that no process used remained. Windows drops it at restart. |
| Kept | The stopped test ledger with its attempt records, the review files and the client logs, in the disabled account's run folder, which is marked closed. Removing them is the owner's decision. |

**For the next operator.** Open the session from **Settings → Agents**, not from the Workbench's new-session dialog. **Start session** leaves 60 seconds in all. A spent attempt needs a new review with a new expiry, recorded while the app is stopped. The client gives its sign-in file a permission list that an administrator cannot read: `Remove-Item` was refused there, and `[IO.File]::Delete` removed it.

## Proposed routine desktop workflow

This is a proposal for later development. It confers no additional authority today.

1. In the existing Agents card, **Check installation** would select the executable, native profile and workspace, then run the current measurement routine. Show the account and model only from approved nonsecret evidence. No login inspection, launch or inferred trust from file discovery.
2. Show **Awaiting review** with the exact changes since the last review. Reuse the existing structured report and Registry. A separate eligible operator records the five results through the current operator channel. The owner cannot turn a failed or missing result into a pass. A local file name or typed reviewer name alone is not proof of independent review.
3. Once review is recorded, **Refresh** would reload the eligible choices in the running engine. Route imports through the engine's existing database owner, serialize against startup and reject changes while a session is held. Never bypass the engine lock with a second writer. Keep the current stopped-engine import until that path exists. No catalog editor in the owner UI.
4. A normal return would use **Select → Review permissions → Start** with existing, separate billing controls. List only current, independently qualified models. Changes to binary, login, model or workspace invalidate selection and session trust. Highlight the changed fields, reuse unchanged inputs and request fresh binding-specific evidence. A separately approved normal session policy would allow multi-turn use. Never promote a trial automatically.

Synthetic desktop examples show [selection in light](../../docs/screenshots/native-light-narrow-release.png) and [dark](../../docs/screenshots/native-dark-wide-release.png) themes and [consent in light](../../docs/screenshots/native-light-narrow-consent.png) and [dark](../../docs/screenshots/native-dark-wide-consent.png) themes. Only [offline checks](authenticated-offline.md) have been performed.
