# Grok Build after the supervised exchange

**The four follow-up session types can be recorded and selected. None runs without its own review, selection and consent.** Keep the [first exchange](supervised-native.md) and its mandatory cleanup on the reviewed trial procedure. The [composition in the Windows test](../../test/grok-workbench-trial.test.ts) supplies an explicit binding to the same installed adapter with synthetic evidence. The optional desktop startup decision is stored separately from billing and qualification. Creating, reviewing, closing or spending a trial never enables another mode.

## Separate owner decisions

| Possible next session | Offline behavior | Required before activation |
| --- | --- | --- |
| Owner conversation | One authenticated ACP session, one active turn, subsequent manual messages only when idle. Stop, close, loss of eligibility and shutdown use the existing lifecycle. | Approve repeated potentially billable messages, independently verify the exact client, account, model and current release scope, and consent to Trusted Local access for this session. |
| Collaboration | Adds Messenger discovery and delivery, private MCP relay, runtime identity checks and a limited tool list. A peer can start a turn. Only an active turn can use the relay. | Separately qualify and opt into collaboration. Verify the native MCP contract, project membership, contact policy, allowed recipients and both directions of billing. Approve the risk of peer-initiated charges. |
| Team | Adds project tasks, plans, session organization, review and delegated worker requests to collaboration. Each tool call still needs desktop approval. No editing, shell or memory tools. | Review Team specifically, accept peer charges and grant project permissions separately. |
| Coding | Owner prompts can request reads of ordinary workspace files and an edit of an existing one. The Workbench displays an ACP plan and a one-time permission card. There is no peer route or shell tool. | Separately review the edit-capable configuration, actual native tool name and shape, effective tool restrictions and the file changes that the client performs. Accept the assignment and review each exact edit on desktop. |

The four configurations have distinct Registry subjects for creation, messaging, cancellation, cleanup and billing. Each of Collaboration and Team also requires a positive collaboration decision. Recovery stays disabled. No trial evidence or permission transfers.

## Time limits

The first supervised trial always has a **60-second session**, **30-second prompt**, one exact prompt and no tools. It never loads configurable durations. No release selection, environment variable or saved duration can extend it.

Only a separately enabled follow-up launcher exposes **Settings → Agents → Session duration**. The desktop owner can save whole seconds while the session is closed. Each launcher has its own entry in the existing `session-limits.json`. Missing or invalid entries use the defaults. The running product exposes a follow-up launcher only for a release with a current reviewed record of that session type.

| Limit | Default | Allowed | Clock starts |
| --- | ---: | ---: | --- |
| Session | 60 s | 60–3,600 s | At startup, including authentication |
| Prompt | 30 s | 30–600 s | Each dispatch, including permission waits |

A prompt may never exceed the session. Both limits are fixed at launch. The first deadline to expire ends the session. Loss of billing authorization, expired qualification or sign-in evidence, or an installation change still ends access earlier. Increasing duration does not refresh evidence or enable new operations.

Owner text requests one model turn per prompt. Coding, collaboration and Team request `--max-turns 3`, allowing up to three model turns **per prompt**. Neither time nor turn limits cap spending.

Subscription Only remains the default. The Grok Provider Managed override applies across the provider. Startup requires `ownerLaunch` in all four modes. Collaboration and Team enroll the running endpoint as Provider Managed without `ownerLaunch`, so an eligible peer can initiate a potentially billable turn without another owner send. The receiving agent's own billing checks apply separately to replies. Approve that exposure separately for each mode.

## Offline evidence and limits

The [native job](../../src/grok-native-process.ts) runs the [compiled test responder](../../test/fixtures/native-acp.cs) with synthetic login records. The owner test exercises cancellation between turns and revocation. The peer test uses a synthetic sender, Messenger first contact, a correlated queue notification and a real local stdio relay launched as a job descendant. It checks the observed reply at the original peer and deduplication. The coding test changes a disposable addition function, verifies its exact source and reads the plan through the Workbench conversation endpoint. It covers refusal, replay, replaced content, a paired browser, paths outside the workspace and loss of billing authorization.

The adapter checks the announced tool ID, bound turn, permission payload and current file identity before a one-time decision. It closes on tool progress without a grant, including updates without a status, while a card waits or after denial. At turn end or cancellation it rechecks the file identity, modification time and size of every announced edit without a grant. A mismatch closes the connection and discards the current claimed answer. Inspect the workspace and stop qualification on either failure.

**Detection only.** Trusted Local gives the executable the Windows account's access. These checks cannot block or undo writes. They can miss unannounced files, changes before the first observation or after the last, and edits that preserve all measured metadata. An unrelated writer can also trigger the check. The edit messages now follow the real client, as described below. [Native tool flags](https://docs.grok.com/build/cli/reference) have no effect in Unified 2.0.15. Do not enable shell execution, persistent tool grants, recovery or combined peer-driven edits under these decisions.

### What the real client does

Measured offline on 22 December 2026 with Unified 2.0.15 (`7e3a8ac9…`), the [reviewed profile settings](supervised-native.md#one-attempt-on-the-reviewed-ledger), a scripted local model and generated files:

```powershell
node experiments/grok-acp/coding-check.mjs <absolute-path-to-grok.exe>
```

| Model asks to | Approval card | Session |
| --- | --- | --- |
| Read an ordinary workspace file, then replace one match | One, for the edit | Stays open |
| Update the to-do list, then make an edit the owner declines | One, for the edit | Stays open. File unchanged |
| Read a long or missing workspace file | No | Stays open |
| Read a hidden file, or a file outside the workspace | No. Connector declines it | Turn ends, session stays open. Contents did not reach the model |
| Replace every match, write a new file or run a shell command | No | Closed. No file changed |

### Workspace reads

The client asks before each read because of the reviewed settings, not because of `--tools Edit`, which has no effect. Connector answers without a card and never grants standing access:

- **Allowed:** ordinary files up to 1 MB inside the workspace. A path that does not exist is left to the client to report.
- **Declined:** links, folders, hidden files, names that look like secrets, other drives and network paths, and anything outside the workspace.
- **Session ends:** a read that completes without permission, a changed or repeated report, or any tool other than a read, a to-do update or a single edit.

Each request appears in the conversation and the audit log. The file's text is not stored. Declining ends the turn because the client treats it as a cancellation. An allowed file's text goes to the provider, like the rest of the conversation. If a future build stopped asking, Connector could only end the session after the read, so repeat both checks for every build and use an account that cannot reach sensitive files.

Search, folder listings and shell commands still end the session.

### Messages to other agents

The earlier collaboration mode also expected a format this client does not send, so the first real reply would have closed the session. The client announces `use_tool`, then names the Connector tool, and reorders fields between messages. Connector now compares the content and still shows a card for each call. Looking up the available tools runs without a card.

```powershell
node experiments/grok-acp/peer-check.mjs <absolute-path-to-grok.exe>
```

With a stand-in messaging server, an allowed call ran once and a declined call did not run. A changed, unapproved or unknown call ends the session. If the client changes its report after an allowed call, the session ends but the message may already have been delivered. The client also reads resources from a messaging server without asking. Connector serves none; settle this before it does.

These checks answer the cached login step themselves and use a custom local model. They do not qualify the signed-in client. Client startup is slow on a busy computer. Opening a session once took 17 seconds, beyond the 15-second limit, while other software used the whole processor.

## Qualification and selection

The local qualification operator accepts an optional session type after the candidate filename, for example `node src/native-qualification.ts prepare candidate.json owner`. Omit the session type for the original trial. The other choices are `coding` and `collaboration`. Use the same expiration for reviews of one current release. A conversation review may last up to 30 days. The single trial keeps its limit of one day, the shortest audit retention, because its attempt record lives in the audit log. Each report binds its own selection ID to the mode and protocol. The trial ID and prompt are unchanged.

An independent operator must supply a reference to the successful supervised exchange in `firstExchange` and evidence for each operation on the exact proposed setup. A reference is an operator attestation. Connector cannot authenticate the contents of an external report. A consumed attempt, local rehearsal or prior account's history does not prove success. Preserve mandatory cleanup of the disposable trial account. Never put credentials or conversation text in a report.

The `record` command and the desktop selector use the same list in `src/native-releases.ts`. It holds `owner`, `coding`, `collaboration` and `team`. A session type outside the list is refused before anything is recorded. Being listed grants nothing by itself: each session type still needs its own reviewed record on the exact setup, a release selection and fresh desktop consent. No catalog, browser request or environment variable can do that. The offline tests supply their own list to remeasure synthetic candidates and record simulated reviews. Renewing the trial does not renew a mode. Decisions expire independently, and the catalog expiration must match the decision.

The current Cursor login can resend a prompt on a dropped connection. On 22 December 2026 the owner accepted that for the first supervised trial, see [what the message decision requires](supervised-native.md#what-the-message-decision-requires). On 23 December 2026 the owner accepted the same for the owner, coding and collaboration session types, and that their turns can be charged. Each of those sessions states it in its disclosure. Connector still sends each prompt once, and a `retry_state` report from the client still closes the session.

In the offline preview, Settings → Agents shows a separate release choice for each permitted mode. Remove the previous selection, check the account, installation, model and workspace, then make a fresh trust decision. Collaboration requires a separate checkbox for potentially billable peer turns. Confirm startup separately. Closing ends consent. Before activation, verify each contract on the actual client under separate authorization and review the integrated tree.

## Everyday setup on the owner's account

On 23 December 2026 the owner chose to run these sessions in the ordinary app under their own Windows account. [`grok-setup.mjs`](grok-setup.mjs) prepares that, from the checkout the app runs from:

```powershell
node experiments/grok-acp/grok-setup.mjs check
node experiments/grok-acp/grok-setup.mjs login
node experiments/grok-acp/grok-setup.mjs models
node experiments/grok-acp/grok-setup.mjs review
```

| Command | What it does |
| --- | --- |
| `check` | Creates the sign-in folder and default workspace under `%LOCALAPPDATA%\AgentConnector\GrokSessions`, apart from the ordinary Grok CLI's, writes the reviewed settings once and verifies the configured client build. |
| `login` | The owner's private sign-in with that client. Only a fixed list of environment names is passed on. |
| `models` | Lists the models the signed-in account offers, with the environment a session gets and a temporary folder of its own. |
| `review` | With Agent Connector closed, measures the setup and records the owner's decision for each session type. Name types to limit it, and `--workspace <folder>` to review another workspace. |

**A person types the review.** Piped input is refused. Each session type needs a typed `pass`, collaboration and Team also a typed `peers` for turns that approved agents start, and the sitting a final `RECORD`. The tool shows the account, route and expiry of the sign-in and nothing else of it. It selects no release, trusts nothing and changes no billing setting.

**What is recorded says what it rests on.** Each operation gets its own text: the offline check in `test/grok-workbench-trial.test.ts` that covers it, and the words "Live run not checked in this review". Stopping rests on checks that press Stop during a turn and while a card waits. Billing records the owner's acceptance of charges and resends, and that charges were not checked. The review claims nothing about earlier use of the setup. The supervised exchange is cited as history only, with its own Windows account and model. The tool prints every text before asking.

**While a review of the same setup is current, the product accepts further decisions only under its expiry.** The tool finds that review before asking anything and uses its expiry. With under 15 minutes left it stops and says when to run again.

**An import that ends with an error can still have recorded its decisions.** The tool then stops, names the report in question and what was not attempted, and leaves `review-unreconciled.json`. The next review refuses to start until the owner has checked Settings and passes `--reconciled`; the marker goes only when that sitting is confirmed with `RECORD`, and only if it is still the warning that sitting saw when it began. One review records at a time. A rehearsal keeps a marker of its own.

**One release per client, sign-in folder, workspace, model and account.** Another model or workspace is another review. A review lasts just under 30 days, the limit for a conversation review. A sitting within that time adds a skipped type under the same expiry. Restarting the app clears the selection in Settings.

### Account models and billing

Before your first review, run the `models` command above to see the model IDs your account offers. Use the exact ID when reviewing a session. For example, `node experiments/grok-acp/grok-setup.mjs review owner --model grok-4.6` suggests that model for the interactive review. Verify the sign-in, model, folder and session type before recording it.

After a review, choose a session type in **Settings → Agents → Grok Build → Integration details**. If more than one setup matches, choose the account and workspace. **Load account models** asks that setup’s verified client for its list. It sends no prompt, starts no conversation and grants no permissions. The list stays in the open Settings view. A selected session or saved startup target stays bound to its original model. To change models, turn off automatic startup and remove any current selection first. Removing a selection stops its session.

The menu shows names only. The group and the notice below the selection explain the likely billing route.

- **Grok** models can use the included allowance on eligible plans. Extra usage may cost money.
- **Third party** models such as Claude, GPT and Gemini are billed separately from the Grok allowance.
- **Check plan** covers Composer and unfamiliar model families whose subscription treatment Connector cannot establish.

This guidance follows [Cursor pricing](https://cursor.com/en-US/pricing) and [xAI subscription pricing](https://docs.x.ai/x-subscription/pricing). The client lists model IDs without a per-model entitlement or balance. Connector uses model families for display only. A model in the list may still be unavailable for the account or session. An unreviewed choice shows the command for reviewing it. The new model needs its own review and trust. Billing, tool permissions and startup decisions remain separate.

### First live sessions

Each step is the owner's, in the app, after `review` and a restart:

1. In **Settings → Agents → Grok Build → Integration details**, choose **Session type** and **Model**. Verify **Account and workspace**, then choose **Use model**. Use **Remove selection** before changing the model or session type.
2. **Settings → Usage & Billing → Grok** now offers Provider Managed. Review the charges and save the override if you accept them. Return to **Agents**.
3. **Session duration:** the default is 60 seconds in all, startup included. Set up to 3,600 seconds for the session and 600 for a prompt while no session is open.
4. **Trust this installation**, then **Open hosted session → Start session**. For collaboration or Team, tick the separate acknowledgement that approved agents can start turns that can be charged.
5. Close the session when done. Closing ends this session's consent. A restart clears the selection unless you enabled automatic Team startup.

### Team setup and startup

Quit Connector. From the checkout the app runs from, supply the actual workspace for the project. The default review still covers only the original three modes.

```powershell
node experiments/grok-acp/grok-setup.mjs review team --workspace "C:\path\to\workspace"
```

Review the exact installation, account, model and workspace. Only the owner can accept the client and possible peer charges. Restart the desktop app. In **Settings → Agents → Grok Build → Integration details**, select the reviewed **Team** release. If an offline helper occupies the single Grok slot, close it under **Offline sessions** first. Follow the billing, duration and trust steps above. Choose **Open hosted session** to start now. Grant the new session the appropriate project access and role in Team. A leader can request workers only under a separate owner delegation. Worker and reviewer must be different sessions. Project leaders can see Team session metadata. The transcript stays desktop-only.

**Start with Agent Connector** is optional and off by default. After trusting Team, use the switch on the Grok Build card and confirm **Allow future starts**. When the desktop app starts its own engine, it can open one new session with the same reviewed setup. Startup and subsequent turns may cost money. No prompt, inbox, assignment, leader designation or review role is replayed. Standalone engines and browser connections do not trigger a start. If the desktop attaches to an existing engine, Settings shows the saved startup target. Turn off automatic startup before selecting a different release. Expired or changed qualifications, a changed client or sign-in and failed launches stop automatic startup. Changing billing or session limits, withdrawing trust or removing the selection clears the decision. Closing a session leaves future starts enabled. Turning the switch off leaves the current session open.

Ledger migration 49 adds an initially empty startup table with the provider, release identifier and a fingerprint of the review, billing revision and duration. It stores no native login. Back up the stopped application's data before upgrading. To roll back the behavior, turn startup off and remove the release. For a binary rollback, stop Connector and restore the matching pre-upgrade data with its previous application version. Preserve any newer data separately.

What to try first, one type per session: two or three messages in an owner conversation with **Stop** during one of them. In coding, ask for a change to an existing file in the workspace and decide the card. In collaboration, have one approved agent send one message and check its reply arrives. Anything the client does outside these contracts closes the session. Record what happened in this file.

[`test/grok-setup.test.ts`](../../test/grok-setup.test.ts) rehearses the review with an invented sign-in and a stand-in client. The rehearsal switch works only with that invented account, never starts the client, and labels what it records as a rehearsal.

## Connect a saved chat

In the desktop Workbench, close the original client and choose **Connect…** on a saved Grok Build chat.
The discovery row stays read-only. The confirmed conversation opens under a fresh managed address for the
same native ID. Use the composer or Stop there. Close it in Integration details before returning to Grok.
Connection sends no prompt. Provider Managed charges can include startup, background requests and retries.
Personal allows owner turns. Collaboration also permits approved peer turns through the existing relay.
Neither grants Team roles, prior tool approvals or automatic startup.

**Qualification is separate and currently unproven on a real client.** Existing reports cannot enable
Connect. Only after an independent operator has verified the same installed build, login, model, mode and
workspace, the owner or collaboration report can include a top-level `external` decision with boolean
`passed` and a nonempty `evidence` reference alongside the normal results. Record the complete review
together. The Registry uses a separate external-load/1 subject and the same review time and expiry.
A new review without that decision leaves discovery read-only. Normal trust, billing, a matching desktop
confirmation and a free launch slot remain necessary. This is separate from crash and graceful recovery.

Before a pass, require evidence that the authenticated client lists the exact ID in the dedicated profile,
loads it exclusively (including a competing writer check), preserves model and workspace, isolates subsequent
desktop-only text from discovery, and imports no old approvals, tools or pending actions. Verify complete
text replay, billing including auxiliary requests, Stop, revocation and cleanup on that route. If the chat
exists only in the monitored profile, the client cannot guarantee exclusive continuation, or any check is
unknown, withhold the pass. Never share profile paths, copy a login or database, or start a substitute chat.

The two-minute quiet period reduces accidental overlap. It cannot prove the original client closed.
The initial scope is one workspace, up to 1 MiB of UTF-8 JSONL and 1–100 text entries within the existing 1,500-character
display limit each. A single malformed line or non-text block prevents connection. The client must complete its listing within ten pages and return the ID exactly once. A missing listing, incomplete
or conflicting replay, changed review, account or installation, or withdrawn permission blocks the route.
Offline tests use a synthetic host and synthetic Messenger peer. They establish no hosted compatibility.
