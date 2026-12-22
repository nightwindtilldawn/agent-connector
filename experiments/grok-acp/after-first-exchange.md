# Grok Build after the supervised exchange

**Offline only.** Keep the [first exchange](supervised-native.md) and its mandatory cleanup on the reviewed trial procedure. The running product cannot select the follow-up modes. The [composition in the Windows test](../../test/grok-workbench-trial.test.ts) supplies an explicit binding to the same installed adapter with synthetic evidence. There is no new catalog field, environment flag, URL, preference, credential store or billing mode. Creating, reviewing, closing or spending a trial never enables another mode.

## Separate owner decisions

| Possible next session | Offline behavior | Required before activation |
| --- | --- | --- |
| Owner conversation | One authenticated ACP session, one active turn, subsequent manual messages only when idle. Stop, close, loss of eligibility and shutdown use the existing lifecycle. | Approve repeated potentially billable messages, independently verify the exact client, account, model and current release scope, and consent to Trusted Local access for this session. |
| Collaboration | Adds Messenger discovery and delivery, private MCP relay, runtime identity checks and a limited tool list. A peer can start a turn. Only an active turn can use the relay. | Separately qualify and opt into collaboration. Verify the native MCP contract, project membership, contact policy, allowed recipients and both directions of billing. Approve the risk of peer-initiated charges. |
| Coding | Owner prompts can request an edit of an existing workspace file. The Workbench displays an ACP plan and a one-time permission card. There is no peer route or shell tool. | Separately review the edit-capable configuration, actual native tool name and shape, effective tool restrictions and the file changes that the client performs. Accept the assignment and review each exact edit on desktop. |

The three configurations have distinct Registry subjects for creation, messaging, cancellation, cleanup and billing. Collaboration also requires a positive collaboration decision. Recovery stays disabled. No trial evidence or permission transfers.

## Time limits

The first supervised trial always has a **60-second session**, **30-second prompt**, one exact prompt and no tools. It never loads configurable durations. No release selection, environment variable or saved duration can extend it.

Only a separately enabled follow-up launcher exposes **Settings → Agents → Session duration**. The desktop owner can save whole seconds while the session is closed. Each launcher has its own entry in the existing `session-limits.json`. Missing or invalid entries use the defaults. The running product exposes no follow-up launcher yet.

| Limit | Default | Allowed | Clock starts |
| --- | ---: | ---: | --- |
| Session | 60 s | 60–3,600 s | At startup, including authentication |
| Prompt | 30 s | 30–600 s | Each dispatch, including permission waits |

A prompt may never exceed the session. Both limits are fixed at launch. The first deadline to expire ends the session. Loss of billing authorization, expired qualification or sign-in evidence, or an installation change still ends access earlier. Increasing duration does not refresh evidence or enable new operations.

Owner text requests one model turn per prompt. Coding and collaboration request `--max-turns 3`, allowing up to three model turns **per prompt**. Neither time nor turn limits cap spending.

Subscription Only remains the default. The Grok Provider Managed override applies across the provider. Startup requires `ownerLaunch` in all three modes. Only collaboration enrolls the running endpoint as Provider Managed without `ownerLaunch`, so an eligible peer can initiate a potentially billable turn without another owner send. The receiving agent's own billing checks apply separately to replies. Approve that exposure before enabling collaboration.

## Offline evidence and limits

The [native job](../../src/grok-native-process.ts) runs the [compiled test responder](../../test/fixtures/native-acp.cs) with synthetic login records. The owner test exercises cancellation between turns and revocation. The peer test uses a synthetic sender, Messenger first contact, a correlated queue notification and a real local stdio relay launched as a job descendant. It checks the observed reply at the original peer and deduplication. The coding test changes a disposable addition function, verifies its exact source and reads the plan through the Workbench conversation endpoint. It covers refusal, replay, replaced content, a paired browser, paths outside the workspace and loss of billing authorization.

The adapter checks the announced tool ID, bound turn, permission payload and current file identity before a one-time decision. It closes on tool progress without a grant, including updates without a status, while a card waits or after denial. At turn end or cancellation it rechecks the file identity, modification time and size of every announced edit without a grant. A mismatch closes the connection and discards the current claimed answer. Inspect the workspace and stop qualification on either failure.

**Detection only.** Trusted Local gives the executable the Windows account's access. These checks cannot block or undo writes. They can miss unannounced files, changes before the first observation or after the last, and edits that preserve all measured metadata. An unrelated writer can also trigger the check. The synthetic edit format and the effect of [native tool flags](https://docs.grok.com/build/cli/reference) remain assumptions. Do not enable shell execution, persistent tool grants, recovery or combined peer-driven edits under these decisions.

## Qualification and selection

The local qualification operator accepts an optional session type after the candidate filename, for example `node src/native-qualification.ts prepare candidate.json owner`. Omit the session type for the original trial. The other choices are `coding` and `collaboration`. Use the same expiration for reviews of one current release. Each report binds its own selection ID to the mode and protocol. The trial ID and prompt are unchanged.

An independent operator must supply a reference to the successful supervised exchange in `firstExchange` and evidence for each operation on the exact proposed setup. A reference is an operator attestation. Connector cannot authenticate the contents of an external report. A consumed attempt, local rehearsal or prior account's history does not prove success. Preserve mandatory cleanup of the disposable trial account. Never put credentials or conversation text in a report.

The existing `record` command remeasures the candidate and records the results under the selected Registry subject. Recording does not expose a mode. The shipping composition in `src/grok-profiles.ts` supplies an empty list. A separately authorized and reviewed change must enable each mode. No catalog, browser request or environment variable can do that.

In the offline preview, Settings → Agents shows a separate release choice for each permitted mode. Remove the previous selection, check the account, installation, model and workspace, then make a fresh trust decision. Collaboration requires a separate checkbox for potentially billable peer turns. Confirm startup separately. Closing ends consent. Before activation, verify each contract on the actual client under separate authorization and review the integrated tree.
