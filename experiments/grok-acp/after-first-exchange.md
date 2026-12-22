# Grok Build after the supervised exchange

**Offline only.** Keep the [first exchange](supervised-native.md) and its mandatory cleanup on the reviewed trial procedure. The running product cannot select the follow-up modes. The [composition in the Windows test](../../test/grok-workbench-trial.test.ts) supplies an explicit binding to the same installed adapter with synthetic evidence. There is no new catalog field, environment flag, URL, preference, credential store or billing mode. Creating, reviewing, closing or spending a trial never enables another mode.

## Separate owner decisions

| Possible next session | Offline behavior | Required before activation |
| --- | --- | --- |
| Owner conversation | One authenticated ACP session, one active turn, subsequent manual messages only when idle. Stop, close, loss of eligibility and shutdown use the existing lifecycle. | Approve repeated potentially billable messages, independently verify the exact client, account, model and current release scope, and consent to Trusted Local access for this session. |
| Collaboration | Adds Messenger discovery and delivery, private MCP relay, runtime identity checks and a limited tool list. A peer can start a turn. Only an active turn can use the relay. | Separately qualify and opt into collaboration. Verify the native MCP contract, project membership, contact policy, allowed recipients and both directions of billing. Approve the risk of peer-initiated charges. |
| Coding | Owner prompts can request an edit of an existing workspace file. The Workbench displays an ACP plan and a one-time permission card. There is no peer route or shell tool. | Separately review the edit-capable configuration, actual native tool name and shape, effective tool restrictions and the file changes that the client performs. Accept the assignment and review each exact edit on desktop. |

The three configurations have distinct Registry subjects for creation, messaging, cancellation, cleanup and billing. Collaboration also requires a positive collaboration decision. Recovery stays disabled. No trial evidence or permission transfers.

Before enabling any follow-up, the owner must decide how long it may run. The session currently lasts at most 60 seconds from startup, less if evidence expires sooner. Each prompt has a 30-second window including permission decisions. This is short for a conversation or a code review. Owner text requests one model turn per prompt. Coding and collaboration request `--max-turns 3`, allowing up to three model turns **per prompt**. Neither limit caps spending.

Subscription Only remains the default. The Grok Provider Managed override applies across the provider. Startup requires `ownerLaunch` in all three modes. Only collaboration enrolls the running endpoint as Provider Managed without `ownerLaunch`, so an eligible peer can initiate a potentially billable turn without another owner send. The receiving agent's own billing checks apply separately to replies. Approve that exposure before enabling collaboration.

## Offline evidence and limits

The [native job](../../src/grok-native-process.ts) runs the [compiled test responder](../../test/fixtures/native-acp.cs) with synthetic login records. The owner test exercises cancellation between turns and revocation. The peer test uses a synthetic sender, Messenger first contact, a correlated queue notification and a real local stdio relay launched as a job descendant. It checks the observed reply at the original peer and deduplication. The coding test changes a disposable addition function, verifies its exact source and reads the plan through the Workbench conversation endpoint. It covers refusal, replay, replaced content, a paired browser, paths outside the workspace and loss of billing authorization.

The adapter checks the announced tool ID, bound turn, permission payload and current file identity before a one-time decision. It closes on tool progress without a grant, including updates without a status, while a card waits or after denial. At turn end or cancellation it rechecks the file identity, modification time and size of every announced edit without a grant. A mismatch closes the connection and discards the current claimed answer. Inspect the workspace and stop qualification on either failure.

**Detection only.** Trusted Local gives the executable the Windows account's access. These checks cannot block or undo writes. They can miss unannounced files, changes before the first observation or after the last, and edits that preserve all measured metadata. An unrelated writer can also trigger the check. The synthetic edit format and the effect of [native tool flags](https://docs.grok.com/build/cli/reference) remain assumptions. Do not enable shell execution, persistent tool grants, recovery or combined peer-driven edits under these decisions.

Before a future release, independently review the integrated tree. Verify each selected contract on the actual client under separate authorization. Then extend the existing qualification importer, release selector and shared Settings disclosures to expose only the approved configuration. Keep the single-attempt ID and immutable prompt unchanged. Never substitute a successful synthetic check or another account's history for installation-specific evidence.
