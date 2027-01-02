# Managed Grok Build qualification

> Historical qualification record. The desktop no longer registers the AppContainer connection check.
> Only the explicit experiment and synthetic tests use the container fixture. The application still
> uses Windows isolation for client checks. See the [current setup](../../README.md#your-own-grok-build-sessions).


The [Trusted Local offline rehearsal](offline-product.md) runs separately from the managed AppContainer launcher described below. Its synthetic responder, installation consent and desktop-only controls grant no hosted or peer access.

See the [20 December execution profile assessment](execution-profiles.md) for the separate native, API-funded and isolated candidates, offline checks and remaining owner decisions.

Agent Connector uses native ACP over a private stdio connection for this experiment. The adapter uses the existing integration registry, project and session rules, first-contact approval, message journal and plan reports. It creates a separate session in the launched agent, assigns a fresh Connector session ID, and keeps the ACP ID private to the engine and native client. Workbench registration is opt-in. Grok CLI sender and Grok Bot viewer registrations are independent.

## Workbench isolation and billing

The [native session study](native-session.md) reproduces the unified daemon failure and verifies an isolated standalone CLI lifecycle. The [standalone follow-up](standalone-offline.md) covers discovery, zero-turn recovery and scripted peer tests. Neither experiment changes Workbench admission.

The Windows Workbench performs an offline ACP 1 handshake only. The launcher stages the pinned executable, checks the copy's digest and starts a fresh [Windows AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer) inside the kill-on-close job. Before resuming the suspended client, it checks the token for the expected package SID, AppContainer status and zero capabilities. Setup failure stops launch. There is no ordinary-process fallback.

Only the private standard handles are inherited. The per-launch SID receives read and execute access to the staged program and modify access to the temporary home. Windows also provides its own package storage and access to resources already shared with all app packages. Do not treat this as a VM or an assurance about files with broad ACLs. No workspace, installation or signed-in profile ACL changes. Close waits for process and pipe closure, then deletes the private Windows profile and scratch tree. Failed cleanup retains ownership for retry. An engine crash can leave a profile and temporary files on disk. New launches never reuse them.

While testing 2.0.15 in this container, ACP initialization succeeded. Requesting a native session started a service that tried to inspect the drive root and failed with EPERM. Workbench therefore stops at initialization. Its address identifies an offline connection. The selected folder remains Connector metadata. No workspace path, signed-in profile, MCP server, API key, model request or native session creation is supplied. Admission and dispatch deny every turn independently of the billing wrapper. Neither a preference, a cap nor the historical supervised confirmation can change this.

Run the Windows tests with Node 24 outside any sandbox that prevents nested AppContainers. Use `node --test test/grok-launcher.test.ts test/grok-acp.test.ts test/billing.test.ts` for the disposable child, protected marker, local listener, protocol and billing checks. Use `node experiments/grok-acp/peer-smoke.mjs --discovery <absolute-path-to-pinned-grok.exe>` for the real executable, refusal, cleanup and fresh identity. Neither check requires a login. The separate loopback experiment uses its own launcher source and requires localhost access. It does **not** provide Workbench isolation.

## Recovery and capabilities

| Capability | Local qualification on Windows | Offline Workbench |
|---|---|---|
| Session lifecycle | Pinned Grok Build 2.0.15, real ACP pipes and MCP relay, scripted model on localhost | Initialize, discover and close only. Recovery is refused before process startup. |
| Messages | Both request and correlated reply reached `observed` before and after restarting the private engine | Hosted prompts and replies that start a turn are blocked in every billing mode. |
| Tasks | Grok claimed and proposed work. As a designated workstream leader it offered a different task to the test peer, which accepted. | No hosted task run. A designation grants no inference permission. |
| Reviews | A designated workstream reviewer could advise on another integration's proposal. Reviewing its own prior claim after recovery was refused. | No hosted review run. Only the owner can complete a task. |
| Model behavior | The script chooses tool arguments and verdicts. This checks transport, identity and workflow enforcement. | No model execution. Hosted operation remains unqualified. |

The local model is a disposable test server. Workbench has no general local inference endpoint in this integration. Ordinary [Grok CLI](../../docs/grok-cli-integration.md) is a separate sender-only route. Grok Bot remains a viewer.

### Local recovery after an engine restart

Only the isolated loopback experiment uses native recovery. The adapter verifies the workspace, model, native ID and full replay status before publishing a new address. The loopback server counts every request except `GET /v1/models` before routing, including refused and unknown requests. It checks the count after load and again before the first new prompt. Both counts must be zero. This result applies only to the pinned local configuration. There is no evidence that a hosted load would avoid auxiliary inference.

The transcript shows up to 100 recent user and assistant entries as approximate history. Adjacent text chunks combine only when their role and explicit message ID match. Missing boundaries and timestamps cannot be reconstructed. Replay does not count as new usage, confirm delivery, restore tool permissions or resume interrupted work.

The new address requires fresh discovery and first contact. Grants, designations, claims and pending replies stay with the original address. Revoking any address of the same conversation blocks loading and ends the live pipe. The adapter checks the ledger before sending and monitors changes by other writers. Relatedness can disqualify a reviewer. It grants no rights.

The local store keeps one bookmark in `grok-recovery.json` in its private data directory. It holds the native ID, directory identity, build digest, conversation lineage and selection token. It contains no chat text, credentials or relay grants. Shutdown preserves it. A failed load leaves it available for retry. Explicit close retires it after shutdown, including during a pending load. When a launcher supplies a recovery store, only the desktop owner can select or discard a bookmark. Starting fresh requires discarding it first. Discarding leaves native history with Grok.

### Task coordination after recovery

A recovered address starts without a Leader or Reviewer designation. Recovery never reassigns a claim, renews a deadline, accepts a pending offer or takes over an in-progress review. Check the original address in the task board. An active claim remains reserved until its usual deadline or an authorized resolution. Revoke an abandoned claim before reassignment and check pending proposals first. Resolve the old designation and any affected offers or reviews before granting a replacement.

For workstream roles, explicitly grant the new address the required role in the task's delegated scope. Recovery cannot resume a suspended scope or make a project role apply to a delegated task. The same native conversation remains ineligible to review any task it previously held, even after a different worker takes over. Only an independent proposal can be reviewed under a fresh designation. Grok adds no database migration. Project and delegated workstream checks run against schema 33.

### Reproduce the December 15 local check

Run `node experiments/grok-acp/peer-smoke.mjs --loopback <absolute-path-to-pinned-grok.exe>` on Windows with Node 24 and the .NET Framework compiler. Run separately from the full test suite to avoid startup timeouts. Two private Node processes use the same disposable engine directory, SQLite ledger and generated Grok home. The first exits before the second starts its server. Each uses a new relay and a scripted loopback endpoint. The test also checks stop, the generated sibling read, turn limits and a stalled prompt in a fresh session. No production engine, signed-in profile or hosted inference is required.

For deterministic checks run `node --test test/grok-coordination.test.ts test/grok-recovery.test.ts test/grok-acp.test.ts test/workbench-auth.test.ts`. These cover desktop-only selection, malformed or stale records, changed directories, revoked access, incorrect load confirmations, blocked hosted turns and old-address replies.

## Owner walkthrough before hosted acceptance

**Hosted execution is disabled in this candidate.** Opening a managed connection permits offline discovery and lifecycle checks. Neither a billing preference nor a supervised file can authorize a hosted prompt.

1. On the same account and workspace, distinguish [unified prepaid usage](https://docs.grok.com/x-subscription/prepaid-balance) from legacy on-demand charges. A monthly cap measures consumption. It does not describe the wallet or automatic funding. Do not set a minimum cap or enable top-ups for this test.
2. The pinned client cannot verify spendable credit, grants, automatic top-up or effective fallback. An included weekly pool, first-party model and dashboard observations cannot prove Subscription Only through completion. A future adapter must verify that paid or other non-included routes are excluded.
3. Provider Managed could allow provider-controlled charges only on a separately qualified route with explicit desktop owner risk acceptance. It would offer no Connector spending ceiling. This revision advertises no such capability and never treats this mode as subscription proof.

**The owner approved the [review defaults](#review-limits-and-qualification-on-december-12) on December 12.** Each message gets six model turns, ten working minutes, ten minutes per approval and thirty minutes overall. The desktop owner can change these limits. Stopping depends on reported events and cannot guarantee a spending ceiling. Changing these settings grants no authority to run hosted tests.

### Hosted evidence gap (December 15, documentation only)

[Prepaid balance and automatic top-ups](https://docs.grok.com/x-subscription/prepaid-balance) explains that disabling automatic purchases leaves existing credit spendable. [Usage-based charges](https://docs.grok.com/build/agents-window/help/account-and-billing/overages) also describes delays in spending-limit enforcement and separate third-party routing costs. Neither setting establishes an included-only route.

The next offline check is to evaluate documented, machine-verifiable evidence of an enforced included-only route for the exact profile, model, fallback and continuations. Reject missing, stale or contradictory evidence. Separately require runtime isolation and an owner decision before any hosted trial. Local pass results do not change these conditions.

### Hosted acceptance procedure (requires separate owner approval)

1. On a future reviewed build with a qualified subscription-only route, after preflight passes, record the reviewed revision and pinned build, the effective account controls and the starting included and paid meters. Obtain explicit approval for one synthetic exchange. Do not use a supervised waiver, add credit or enable a worker.
2. Use a separate, non-administrator Windows account with a clean profile, a disposable engine and synthetic files only. Verify that the account cannot read a harmless marker in a protected sibling account or access production data, credentials or shares. Stop if that boundary fails. A new workspace or a different home directory alone is insufficient. Grok has read outside the workspace without a permission card.
3. In that account repeat the executable, model, account and spending checks immediately before sending. Stop on any mismatch, uncertain reading or paid fallback. Open a local session in the workbench. Approve only the expected first contact and the one-time correlated reply. Decline unrelated requests. Record journal states and any native approval prompts without message contents. Treat a missing read prompt as unverified.
4. Stop on unexpected activity. Confirm close, process cleanup and a fresh identity on reopening without a second prompt. Compare included usage, paid usage, balance and top-ups after reconciliation. Require zero additional charges and no purchases. Leave acceptance pending for delayed or ambiguous data. Never restart production for this check.

Provider references include [usage charges and legacy plans](https://docs.grok.com/build/agents-window/help/account-and-billing/overages) and [monthly spending controls](https://docs.grok.com/x-subscription/spending-caps). A zero setting may be unavailable on some accounts.

## Evidence on December 10, 2026

- Windows x64, Grok Build unified **2.0.15**, SHA-256 `7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91`. Downloaded from the vendor's stable feed into scratch storage. The published hash matched and Windows validated the timestamped X Corp. signature. [Vendor installation instructions](https://docs.grok.com/build/agents-window/help/getting-started/install)
- The isolated process ran `grok --no-auto-update agent stdio` with its own leader socket and an unsigned-in scratch profile. It negotiated ACP 1 and advertised session load, list, resume and close, plus HTTP and SSE MCP. `session/new` with empty `mcpServers` returned `-32000 Authentication required`. The Windows process tree was stopped with the shared teardown helper. No model prompt or credential was sent. [Grok ACP documentation](https://docs.grok.com/build/cli/headless-scripting#ACP)
- The dedicated Premium profile subsequently completed one live inbound turn. The CLI reported Premium with 6.46% used before dispatch, and the ACP session confirmed `grok-4.7`. The real Messenger sent an owner-authored synthetic message in a disposable workspace. Grok returned `PREMIUM_OK` and `end_turn`, the journal moved from `queued` to `observed`, and Windows process-tree shutdown was confirmed. The reply appeared on the ACP stream. The subsequent peer test is recorded below.
- The offline fixture exercises hold, approve, decline, hierarchy checks, busy-session refusal, a prompt correlated to its completion, plan updates and default refusal of native host callbacks. It also tests that wrong IDs, oversized frames and timeouts close the adapter without recording a delivery receipt. Run `node --test test/grok-acp.test.ts` from the checkout.

## Historical managed sessions and scripted fixtures

The following descriptions of native sessions, model selection, the signed-in profile, MCP tools and approval flows refer to earlier trials or the standalone scripted experiment. The current Workbench stops after initialization.

The standard MCP relay receives a per-launch secret. The engine checks its Windows loopback connection and ancestry against the owned live child at bind and on each agent call. Messaging uses the existing grants, project placement, first-contact approvals and journal. The registration declares messaging, plan, task and guideline tools. Shared Memory still requires a separately qualified profile and owner authorization.

Historically the launcher inspected a weekly allowance and a cap field. This did not establish subscription proof and no longer enables any hosted route.

### Lifecycle, busy turns and approvals (12 December, fixtures and an isolated engine)

The Settings card is drawn from the engine's list of launchers (`GET /api/v1/workbench/launchers`), and opening or closing goes through one route by launcher id. The launcher holds one session. Opening the same workspace again returns it. Another workspace is refused until the session is closed. A session that ended on its own is stopped, its process tree confirmed gone and its registration removed before another starts. A failed launch reports its original error and logs cleanup failures separately. If shutdown cannot be confirmed, the launcher retains the registration and temporary folder. **Close** or **Open** retries cleanup before releasing ownership. Go to session only navigates to an existing session.

The Windows .NET Framework 4.x compiler builds the unsigned helper from `src/grok-job.cs` in each private launch directory. Windows application control or antivirus rules may block it. If the compiler, helper or job is unavailable, the client cannot launch. Check local application-control logs if startup reports a closed ACP pipe. Keep protections enabled.

Before starting the client the helper joins a private Windows job with kill-on-close enabled and breakaway disabled. Only the helper holds the job handle. It exits when the client exits. **Close** targets the wrapper through its original process handle. Even an external wrapper exit closes the job and terminates surviving members. The launcher waits for the tracked wrapper's close event, including pipe closure, before releasing ownership. A snapshot of short-lived children can go stale, so cleanup no longer depends on a `taskkill /T` result or particular exit code. If closure is unconfirmed, retain the registration and scratch and retry. This applies only to this wrapper. A generic child exit gives no such guarantee. Job membership provides no file isolation.

The session takes one prompt at a time. A reply to a request Grok itself sent waits in the journal and is delivered when the turn ends, after current permissions are checked again. With `reply_delivery: "pull"` Grok can also collect it during the turn. Any other message is refused while a turn runs, with "The managed Grok session is in a turn."; the sender tries again later. Nothing queues fresh requests. The one-minute discovery cache only controls refresh. A previously available session stays routable during refresh. Correlated replies can wait through long turns and through another prompt starting during release. Each actual dispatch requires fresh spending evidence, including after a wait. A prior refusal still blocks dispatch. If a new check is in flight, the reply stays in the journal until the current result is known. A supervised one-message confirmation never provides a deferred return channel. If the session closes while a reply is still waiting, the reply is refused and its text cleared: at once when the session's registration is gone, and after the pull design's ten minutes while a stop is still unconfirmed.

### Review limits and qualification on December 12

In **Settings → Agents → Grok Build → Integration details → Offline sessions → Review limits**, the desktop owner can change the following values while the session is closed. The engine validates and saves whole numbers per launcher in `session-limits.json` and audits the change. A paired browser can inspect the values. Closing and reopening applies a new snapshot.

| Per-message setting | Default | Range |
| --- | ---: | ---: |
| Model turns | 6 | 1–20 |
| Working minutes | 10 | 1–30 |
| Minutes per approval | 10 | 1–30 |
| Total minutes | 30 | 1–120 |

Total time must cover working time. It starts at managed dispatch before the Premium check and continues through every approval. An unanswered card is declined. A working or overall timeout sends cancellation for an active prompt, closes the connection, withdraws approvals and initiates process-tree shutdown. Only a confirmed stop releases the registration. A supervised one-message launch retains the earlier of its own expiry and the configured deadline, at most two model turns and two working minutes.

One model turn means a model response, including a response asking for tool calls. A separate title request was observed. **The native flag alone is unreliable.** With `--max-turns 2`, the pinned client performed four successful scripted reads and requested another response. Connector also counts the session's intermediate `response_completed` events, cancelling if a tool continuation reaches the selected threshold. This is reactive. Already started work, retries, missing events and auxiliary calls prevent a guaranteed request or cost ceiling. The workbench uses prompt-bound `turn_completed` totals once per message, including provider-reported model calls. These counters can omit interrupted turns and are unsuitable for paid reconciliation.

**Read permission.** When Grok actually requests a matching native file read, the desktop owner can allow that file for this session. The preceding tool notice must belong to this prompt. The resulting permission can cover later prompts from **any sender in this session**. Close the session to revoke it. Each reuse checks the native tool identity, exact path, workspace, link status and file identity again. Connector answers with `allow_once`, logs grants and reuses without file paths, and forgets them on disconnect. No broad shell, MCP, edit or persistent provider grant is issued. The supervised exception has no session grant. A request outside this narrow shape still needs a decision or is declined. The real client read generated files directly, including a file outside the test project. **This feature only governs requests sent to Connector.** It cannot isolate the filesystem or prevent a file changing after the check. Use a disposable workspace and restrict the operating-system account accordingly. The native read card path has fixture coverage only.

**Billing compatibility.** The managed registration supplies a provider ID and a refusal reason only. The unified registry must deny operations without a qualified capability, even under Provider Managed. The standalone launcher also denies delivery at dispatch. Preserve exact-instance removal and deferred replies during integration. The earlier synthetic cap checks are superseded.

**Desktop check.** The built page ran in a hidden Electron 45.5.0 window against a disposable workbench. Both light and dark themes rendered four editable values with the defaults and no horizontal overflow. The number input rejected 21 turns and the engine persisted a change to four.

**Windows acceptance.** Run the following from this worktree with the absolute path to the qualified binary. The interactive signed-in checks below submit no model prompts.

- `node experiments/grok-acp/peer-smoke.mjs --discovery <exe>` verified the pinned 2.0.15 handshake, selected model, MCP discovery, Premium refusal, confirmed process shutdown, fresh session ID on reopen and reuse in the same folder.
- `node experiments/grok-acp/peer-smoke.mjs --codex-route <exe>` bound the real Codex relay, discovered the managed session and received its spending refusal before first contact.
- `node experiments/grok-acp/peer-smoke.mjs --loopback <exe>` used the actual pinned ACP client, a generated key, temporary home, scripted model on localhost and private peer. First contact was held then approved. Grok's one-time MCP permission covered only the correlated reply. The relay's process identity was corroborated. Both journal entries reached `observed`. The exchange reported two model calls and 18 fixture tokens. Native Stop cancelled a stalled prompt and the session returned to idle. The next prompt recovered a randomly generated marker from a sibling file outside the workspace without an approval card. The following prompt was cancelled at its second intermediate response. A fresh client rejected the old ID and timed out a stalled response under a three-second fixture deadline. Both process trees were stopped and their registrations removed. This validates client and transport behavior with generated data. It does not exercise a hosted xAI model.

The signed-in profile still fails the spending gate. A hosted workbench turn, account controls and native read-card behavior remain unverified. Do not run a paid trial to clear them. Keep production unchanged pending independent review and owner approval.

## Bidirectional evidence

On December 10 the pinned Grok Build received a generated peer's first-contact-approved request and sent `PEER_OK` back through MCP. Grok's queue notification echoed the host-generated prompt UUID at turn start. This let the journal confirm receipt before the model invoked `send_message(reply_to)`. The fixture approved only the exact one-time MCP action for that reply. The real loopback agent API corroborated the relay identity, both journal entries reached observed, and Windows confirmed tree shutdown. The peer was scripted. The subsequent spending check was added for unattended workbench use.

Run `node --test test/grok-acp.test.ts` for offline checks. Use the current offline discovery instructions above. The `--premium` mode cannot pass this gate. These modes use a disposable private engine and project. Native plan rendering and stop status are fixture-tested. No separate SDK dependency is required.

Run `node experiments/grok-acp/peer-smoke.mjs --codex-route <absolute-executable>` from an open Codex chat to check its own route. This mode uses the normal Codex integration, a read-only connection to the current engine ledger for session, access and project checks, and a private temporary journal. It verifies MCP binding, managed Grok discovery, Codex reply availability, and a first-contact send. This version requires refusal before first-contact approval.

The Codex operator subsequently saw the framed `PEER_OK` reply in the originating chat, with the expected parent message ID. The [supervised trial record](supervised-codex-roundtrip.json) identifies both messages and the Premium readings before and after. The dedicated profile reported unlimited additional spending. The owner explicitly approved waiving the ordinary spending refusal for one supervised synthetic exchange. The private engine stopped afterward. The current workbench refuses hosted prompts.

Route mode places a temporary `.grok-route-*` directory directly inside the Codex workspace so the existing project membership check applies. Normal shutdown removes it. A forcibly interrupted run can leave that directory behind.

### Historical supervised exchange on a prepaid Premium account

The earlier authorization was consumed. The managed launcher no longer reads the supervised switch or file. This history supplies no current authorization.
